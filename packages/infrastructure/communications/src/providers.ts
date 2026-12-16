import type {
  ChannelSendResult,
  EmailChannel,
  EmailMessage,
  WhatsAppChannel,
  WhatsAppMessage,
} from '@propsquare/application-communications';
import { PROVIDER_TIMEOUT_MS, isUntrackedReference } from '@propsquare/domain-communications';
import { createHash, createHmac } from 'node:crypto';
import { connect as netConnect, type Socket } from 'node:net';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';

/**
 * I7 slice 3 (COM-01, COM-15, BR-COM-04; ADR-0018 "Providers"): the production adapters of the channel ports. Platform-level
 * credentials come from configuration (the vault), are never stored in a tenant table, logged or returned (OQ-333). No address,
 * number or message text is ever placed in an error code or a log line: a failure carries a short provider code only. A call is
 * bounded by PROVIDER_TIMEOUT_MS (the dispatch lease covers it). Transient (network, timeout, 429, 5xx, SMTP 4xx) retries under
 * BR-COM-04; permanent (other 4xx, SMTP 5xx, an unusable address) fails at once.
 */

const transient = (code: string): ChannelSendResult => ({ ok: false, failure: 'transient', code });
const permanent = (code: string): ChannelSendResult => ({ ok: false, failure: 'permanent', code });
const httpFailure = (prefix: string, status: number): ChannelSendResult =>
  status === 429 || status >= 500 ? transient(`${prefix}_${status}`) : permanent(`${prefix}_${status}`);
const thrown = (prefix: string, e: unknown): ChannelSendResult =>
  transient((e as { name?: string })?.name === 'TimeoutError' ? `${prefix}_timeout` : `${prefix}_unreachable`);

/** A single address without line breaks, spaces or angle brackets (header injection is impossible by construction). */
const ADDRESS_RE =
  /^[^\s<>()",;:\\@]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;
export const isPlainAddress = (v: string): boolean => v.length <= 254 && ADDRESS_RE.test(v);

// ----------------------------------------------------------------------------------------------- AWS Signature V4 -----------

export interface SigV4Credentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string | undefined;
}

const sha256Hex = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
const hmac = (key: Buffer | string, v: string) => createHmac('sha256', key).update(v).digest();

/**
 * AWS Signature Version 4 for one request (headers are lower-cased; every given header is signed). Returns the headers to send,
 * `authorization` and `x-amz-date` included. Pure apart from hashing; `amzDate` is `YYYYMMDDTHHMMSSZ`.
 */
export function signV4(input: {
  readonly method: string;
  readonly host: string;
  readonly path: string;
  readonly query?: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly region: string;
  readonly service: string;
  readonly amzDate: string;
  readonly credentials: SigV4Credentials;
}): Record<string, string> {
  const date = input.amzDate.slice(0, 8);
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.headers)) headers[k.toLowerCase()] = v.trim().replace(/\s+/g, ' ');
  headers.host = input.host;
  headers['x-amz-date'] = input.amzDate;
  if (input.credentials.sessionToken) headers['x-amz-security-token'] = input.credentials.sessionToken;
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((n) => `${n}:${headers[n]}\n`).join('');
  const signedHeaders = names.join(';');
  const canonicalRequest = [
    input.method,
    input.path,
    input.query ?? '',
    canonicalHeaders,
    signedHeaders,
    sha256Hex(input.body),
  ].join('\n');
  const scope = `${date}/${input.region}/${input.service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', input.amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const kDate = hmac(`AWS4${input.credentials.secretAccessKey}`, date);
  const kSigning = hmac(hmac(hmac(kDate, input.region), input.service), 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(toSign).digest('hex');
  return {
    ...headers,
    authorization: `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

const amzDateOf = (d: Date) =>
  d
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');

// ----------------------------------------------------------------------------------------------- Amazon SES (v2) ------------

export interface SesConfig {
  /** India region by default (OQ-17): `ap-south-1`. */
  readonly region: string;
  readonly credentials: SigV4Credentials;
  /** The platform sender (OQ-333), a verified identity. */
  readonly from: string;
  readonly configurationSet?: string | undefined;
  /** Tests only: a local endpoint instead of `https://email.<region>.amazonaws.com`. */
  readonly endpoint?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly now?: () => Date;
}

/** COM-01: Amazon SES v2 `SendEmail` (simple content); our message id travels as the `ps_message` tag (ADR-0018 matching). */
export class SesEmailChannel implements EmailChannel {
  constructor(private readonly c: SesConfig) {
    if (!isPlainAddress(c.from)) throw new Error('SES sender must be a plain address');
  }

  async send(m: EmailMessage): Promise<ChannelSendResult> {
    if (!isPlainAddress(m.to)) return permanent('invalid_address');
    const base = new URL(this.c.endpoint ?? `https://email.${this.c.region}.amazonaws.com`);
    const path = '/v2/email/outbound-emails';
    const body = JSON.stringify({
      FromEmailAddress: this.c.from,
      Destination: { ToAddresses: [m.to] },
      Content: {
        Simple: {
          Subject: { Data: m.subject, Charset: 'UTF-8' },
          Body: { Text: { Data: m.text, Charset: 'UTF-8' }, Html: { Data: m.html, Charset: 'UTF-8' } },
          // I7 slice 5 (OQ-322): a receipt notice attaches its PDF (named by attachmentName, never a number).
          ...(m.attachments?.length
            ? {
                Attachments: m.attachments.map((a) => ({
                  FileName: attachmentName(a.fileName),
                  ContentType: a.contentType,
                  ContentDisposition: 'ATTACHMENT',
                  ContentTransferEncoding: 'BASE64',
                  RawContent: Buffer.from(a.content).toString('base64'),
                })),
              }
            : {}),
        },
      },
      // R28 M5: a send without a message (a template test) is marked, so the webhook skips its status callbacks.
      EmailTags: [
        { Name: 'ps_message', Value: m.clientReference },
        ...(isUntrackedReference(m.clientReference) ? [{ Name: 'ps_kind', Value: 'untracked' }] : []),
      ],
      ...(this.c.configurationSet ? { ConfigurationSetName: this.c.configurationSet } : {}),
    });
    const headers = signV4({
      method: 'POST',
      host: base.host,
      path,
      headers: { 'content-type': 'application/json' },
      body,
      region: this.c.region,
      service: 'ses',
      amzDate: amzDateOf((this.c.now ?? (() => new Date()))()),
      credentials: this.c.credentials,
    });
    delete headers.host;
    try {
      const res = await fetch(new URL(path, base), {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(this.c.timeoutMs ?? PROVIDER_TIMEOUT_MS),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        return httpFailure('ses', res.status);
      }
      const json = (await res.json().catch(() => null)) as { MessageId?: unknown } | null;
      // R25 M3: a 2xx is an accepted send; without a usable MessageId it is kept with no provider id (dispatch alerts
      // provider_response_unparsed) and never retried, since a retry would send the email twice.
      return typeof json?.MessageId === 'string' && json.MessageId.length > 0 && json.MessageId.length <= 200
        ? { ok: true, providerMessageId: json.MessageId }
        : { ok: true, providerMessageId: null };
    } catch (e) {
      return thrown('ses', e);
    }
  }
}

// ----------------------------------------------------------------------------------------------- SMTP -----------------------

export interface SmtpConfig {
  readonly host: string;
  readonly port: number;
  /** Implicit TLS (port 465). Otherwise STARTTLS is used when the server offers it, and required when `requireTls`. */
  readonly secure: boolean;
  readonly requireTls: boolean;
  readonly username?: string | undefined;
  readonly credential?: string | undefined;
  readonly from: string;
  /** The EHLO name and the Message-ID domain. */
  readonly heloName: string;
  readonly timeoutMs?: number | undefined;
  /** Tests only: trust a self-signed local server. */
  readonly rejectUnauthorized?: boolean | undefined;
  readonly now?: () => Date;
}

class SmtpReply extends Error {
  constructor(readonly code: number) {
    super(`smtp ${code}`);
  }
}

/** One SMTP conversation over a socket: reads complete (multi-line) replies. */
class SmtpConversation {
  private buffer = '';
  private waiting: ((line: { code: number; lines: string[] } | Error) => void) | null = null;
  private pending: string[] = [];
  private failed: Error | null = null;

  constructor(private socket: Socket | TLSSocket) {
    this.attach(socket);
  }

  attach(socket: Socket | TLSSocket): void {
    this.socket = socket;
    this.buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      this.buffer += chunk;
      let i: number;
      while ((i = this.buffer.indexOf('\r\n')) >= 0) {
        this.pending.push(this.buffer.slice(0, i));
        this.buffer = this.buffer.slice(i + 2);
      }
      this.flush();
    });
    const fail = (e: Error) => {
      this.failed = e;
      const w = this.waiting;
      this.waiting = null;
      w?.(e);
    };
    socket.on('error', fail);
    socket.on('close', () => fail(new Error('closed')));
  }

  private flush(): void {
    if (!this.waiting) return;
    const end = this.pending.findIndex((l) => /^\d{3} /.test(l) || /^\d{3}$/.test(l));
    if (end < 0) return;
    const lines = this.pending.splice(0, end + 1);
    const w = this.waiting;
    this.waiting = null;
    w({ code: Number(lines[end]!.slice(0, 3)), lines });
  }

  reply(): Promise<{ code: number; lines: string[] }> {
    return new Promise((resolve, reject) => {
      this.waiting = (r) => (r instanceof Error ? reject(r) : resolve(r));
      if (this.failed && this.pending.length === 0) {
        this.waiting = null;
        reject(this.failed);
        return;
      }
      this.flush();
    });
  }

  async command(line: string, expect: (code: number) => boolean): Promise<{ code: number; lines: string[] }> {
    this.socket.write(`${line}\r\n`);
    const r = await this.reply();
    if (!expect(r.code)) throw new SmtpReply(r.code);
    return r;
  }

  write(data: string): void {
    this.socket.write(data);
  }

  get raw(): Socket | TLSSocket {
    return this.socket;
  }
}

const b64 = (v: string) => Buffer.from(v, 'utf8').toString('base64');
const wrap76 = (v: string) => v.replace(/.{1,76}/g, '$&\r\n');
const encodedWord = (v: string) => `=?UTF-8?B?${b64(v)}?=`;

/** The RFC 5322 message: multipart/alternative, every part base64 (no line can start with a dot or exceed the limit). */
/** OQ-322: an attachment's file name is a plain name (no quote, separator or line break can reach a header). */
export function attachmentName(fileName: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(fileName)) throw new Error('attachment file name is not a plain name');
  return fileName;
}

export function smtpMessage(m: EmailMessage, from: string, domain: string, date: Date): string {
  const boundary = `ps-${createHash('sha256').update(m.clientReference).digest('hex').slice(0, 24)}`;
  const attachments = m.attachments ?? [];
  const headers = [
    `From: ${from}`,
    `To: ${m.to}`,
    `Subject: ${encodedWord(m.subject)}`,
    `Date: ${date.toUTCString()}`,
    `Message-ID: <${m.clientReference}@${domain}>`,
    `X-PropSquare-Message: ${m.clientReference}`,
    'MIME-Version: 1.0',
  ];
  if (attachments.length === 0)
    return [
      ...headers,
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
      '',
      ...alternative(m, boundary),
    ].join('\r\n');
  // I7 slice 5 (OQ-322): multipart/mixed around the alternative text and the attached PDF(s).
  const mixed = `${boundary}-m`;
  return [
    ...headers,
    `Content-Type: multipart/mixed; boundary="${mixed}"`,
    '',
    `--${mixed}`,
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    ...alternative(m, boundary),
    ...attachments.flatMap((a) => {
      const name = attachmentName(a.fileName);
      return [
        `--${mixed}`,
        `Content-Type: ${a.contentType}; name="${name}"`,
        `Content-Disposition: attachment; filename="${name}"`,
        'Content-Transfer-Encoding: base64',
        '',
        wrap76(Buffer.from(a.content).toString('base64')),
      ];
    }),
    `--${mixed}--`,
    '',
  ].join('\r\n');
}

function alternative(m: EmailMessage, boundary: string): string[] {
  return [
    `--${boundary}`,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrap76(b64(m.text)),
    `--${boundary}`,
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrap76(b64(m.html)),
    `--${boundary}--`,
    '',
  ];
}

/** COM-01: plain SMTP submission (EHLO, STARTTLS, AUTH PLAIN, MAIL, RCPT, DATA). The provider id is our Message-ID. */
export class SmtpEmailChannel implements EmailChannel {
  constructor(private readonly c: SmtpConfig) {
    if (!isPlainAddress(c.from)) throw new Error('SMTP sender must be a plain address');
    if (!/^[A-Za-z0-9.-]+$/.test(c.heloName)) throw new Error('SMTP EHLO name must be a host name');
  }

  private open(): Promise<Socket | TLSSocket> {
    return new Promise((resolve, reject) => {
      const opts = { host: this.c.host, port: this.c.port };
      const s = this.c.secure
        ? tlsConnect({ ...opts, servername: this.c.host, rejectUnauthorized: this.c.rejectUnauthorized ?? true }, () =>
            resolve(s),
          )
        : netConnect(opts, () => resolve(s));
      s.once('error', reject);
    });
  }

  async send(m: EmailMessage): Promise<ChannelSendResult> {
    if (!isPlainAddress(m.to)) return permanent('invalid_address');
    let socket: Socket | TLSSocket | null = null;
    const timeout = this.c.timeoutMs ?? PROVIDER_TIMEOUT_MS;
    let timer: NodeJS.Timeout | undefined;
    const run = async (): Promise<ChannelSendResult> => {
      socket = await this.open();
      const s = new SmtpConversation(socket);
      const greeting = await s.reply();
      if (greeting.code !== 220) throw new SmtpReply(greeting.code);
      let ehlo = await s.command(`EHLO ${this.c.heloName}`, (c) => c === 250);
      const offersTls = ehlo.lines.some((l) => /^250[ -]STARTTLS/i.test(l));
      if (!this.c.secure && (offersTls || this.c.requireTls)) {
        if (!offersTls) return permanent('smtp_no_starttls');
        await s.command('STARTTLS', (c) => c === 220);
        const plain = s.raw as Socket;
        plain.removeAllListeners('data');
        const secured = await new Promise<TLSSocket>((resolve, reject) => {
          const t = tlsConnect(
            { socket: plain, servername: this.c.host, rejectUnauthorized: this.c.rejectUnauthorized ?? true },
            () => resolve(t),
          );
          t.once('error', reject);
        });
        socket = secured;
        s.attach(secured);
        ehlo = await s.command(`EHLO ${this.c.heloName}`, (c) => c === 250);
      }
      if (this.c.username && this.c.credential) {
        const token = Buffer.from(`\u0000${this.c.username}\u0000${this.c.credential}`, 'utf8').toString('base64');
        await s.command(`AUTH PLAIN ${token}`, (c) => c === 235);
      }
      await s.command(`MAIL FROM:<${this.c.from}>`, (c) => c === 250);
      await s.command(`RCPT TO:<${m.to}>`, (c) => c === 250 || c === 251);
      await s.command('DATA', (c) => c === 354);
      s.write(smtpMessage(m, this.c.from, this.c.heloName, (this.c.now ?? (() => new Date()))()));
      await s.command('.', (c) => c === 250);
      s.write('QUIT\r\n');
      return { ok: true, providerMessageId: `<${m.clientReference}@${this.c.heloName}>` };
    };
    try {
      return await Promise.race([
        run(),
        new Promise<ChannelSendResult>((resolve) => {
          timer = setTimeout(() => resolve(transient('smtp_timeout')), timeout);
        }),
      ]);
    } catch (e) {
      if (e instanceof SmtpReply) return e.code >= 500 ? permanent(`smtp_${e.code}`) : transient(`smtp_${e.code}`);
      return transient('smtp_unreachable');
    } finally {
      if (timer) clearTimeout(timer);
      (socket as Socket | TLSSocket | null)?.destroy();
    }
  }
}

// ----------------------------------------------------------------------------------------------- Touchbaze Engage -----------

export interface TouchbazeConfig {
  /** The Engage API base URL (from configuration; the sandbox in staging). */
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly timeoutMs?: number | undefined;
}

/** E.164 without spaces. */
const E164_RE = /^\+[1-9]\d{6,14}$/;

/**
 * COM-15: Touchbaze Engage template messages. PROVISIONAL request shape (I7.md "External confirmations": the API documentation is
 * awaited; OQ-367): `POST {baseUrl}/v1/messages` with a bearer key and `{ to, type: 'template', template: { name, language,
 * variables }, clientReference }`; the provider id is the answer's `id` or `messageId`. Only this adapter changes when confirmed.
 */
export class TouchbazeWhatsAppChannel implements WhatsAppChannel {
  constructor(private readonly c: TouchbazeConfig) {
    const u = new URL(c.baseUrl);
    if (u.protocol !== 'https:' && u.hostname !== 'localhost' && u.hostname !== '127.0.0.1')
      throw new Error('Touchbaze base URL must be https');
  }

  async send(m: WhatsAppMessage): Promise<ChannelSendResult> {
    if (!E164_RE.test(m.to)) return permanent('invalid_number');
    try {
      const res = await fetch(new URL('/v1/messages', this.c.baseUrl), {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.c.apiKey}` },
        body: JSON.stringify({
          to: m.to,
          type: 'template',
          template: { name: m.providerTemplateName, language: m.language, variables: m.variables },
          clientReference: m.clientReference,
        }),
        signal: AbortSignal.timeout(this.c.timeoutMs ?? PROVIDER_TIMEOUT_MS),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        return httpFailure('touchbaze', res.status);
      }
      const json = (await res.json().catch(() => null)) as { id?: unknown; messageId?: unknown } | null;
      const id = typeof json?.id === 'string' ? json.id : typeof json?.messageId === 'string' ? json.messageId : null;
      // R25 M3: as SES: a 2xx without a usable id is accepted with no provider id (alerted by dispatch), never retried.
      return id && id.length > 0 && id.length <= 200
        ? { ok: true, providerMessageId: id }
        : { ok: true, providerMessageId: null };
    } catch (e) {
      return thrown('touchbaze', e);
    }
  }
}

// ----------------------------------------------------------------------------------------------- Per-provider limiter ------

/**
 * ADR-0018 "Providers": at most `max` calls of one provider in flight in this process; the rest wait their turn.
 *
 * R25 M2: a message may carry `deadline` (the lease minus the provider timeout). A call still waiting at its deadline leaves the
 * queue and answers `transient('limiter_timeout')` without calling the provider, so a sweep that took the message over after its
 * lease expired is the only one to send it. The deadline is read on `clock` (the dispatcher's clock) when the turn comes, and a
 * timer ends the wait in real time.
 */
export function limitConcurrency<C extends { send(m: never): Promise<ChannelSendResult> }>(
  channel: C,
  max: number,
  clock: () => Date = () => new Date(),
): C {
  let active = 0;
  const queue: (() => void)[] = [];
  const pastDeadline = (deadline: Date | undefined) =>
    deadline !== undefined && clock().getTime() >= deadline.getTime();
  /** Resolves true with a slot taken, or false when the deadline passed first (no slot taken). */
  const acquire = (deadline: Date | undefined): Promise<boolean> => {
    if (active < max) {
      active++;
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const turn = () => {
        if (timer) clearTimeout(timer);
        active++;
        resolve(true);
      };
      queue.push(turn);
      if (deadline) {
        timer = setTimeout(
          () => {
            const i = queue.indexOf(turn);
            if (i >= 0) {
              queue.splice(i, 1);
              resolve(false);
            }
          },
          Math.max(0, deadline.getTime() - clock().getTime()),
        );
        timer.unref?.();
      }
    });
  };
  const release = () => {
    active--;
    queue.shift()?.();
  };
  // The wrapper keeps the adapter's prototype (its kind stays visible to the composition checks); only `send` is limited.
  const limited = Object.create(channel) as C;
  Object.defineProperty(limited, 'send', {
    value: async (m: never) => {
      const deadline = (m as { deadline?: Date | undefined }).deadline;
      if (pastDeadline(deadline)) return transient('limiter_timeout');
      if (!(await acquire(deadline))) return transient('limiter_timeout');
      try {
        // The turn may come after the deadline (the clock moved while waiting): give it back without calling the provider.
        if (pastDeadline(deadline)) return transient('limiter_timeout');
        return await channel.send(m);
      } finally {
        release();
      }
    },
  });
  return limited;
}
