import { createServer as createHttpServer, type IncomingMessage, type Server } from 'node:http';
import { createServer as createNetServer, type Server as NetServer, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SesEmailChannel,
  SmtpEmailChannel,
  TouchbazeWhatsAppChannel,
  isPlainAddress,
  limitConcurrency,
  signV4,
  smtpMessage,
} from './providers';

/**
 * I7 slice 3 (COM-01, COM-15, BR-COM-04, ADR-0018 "Providers"): the SES, SMTP and Touchbaze adapters against local fake servers
 * (no network, no real credentials: the AWS documentation's example key only). Our message id travels as the client reference;
 * transient and permanent failures are told apart; no address or text ever appears in a failure code.
 */
const MESSAGE = {
  clientReference: '0195f3a0-0000-7000-8000-000000000123',
  to: 'resident@example.test',
  subject: 'Invoice SY/2026-27/000001',
  text: 'Dear resident,\n.\nYour invoice is ready.',
  html: '<p>Your invoice is ready.</p>',
};
const servers: (Server | NetServer)[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(() => r(undefined)))));
});

const readBody = (req: IncomingMessage) =>
  new Promise<string>((resolve) => {
    let b = '';
    req.setEncoding('utf8');
    req.on('data', (c: string) => (b += c));
    req.on('end', () => resolve(b));
  });

async function http(
  handler: (req: IncomingMessage, body: string) => { status: number; json?: unknown; delayMs?: number },
): Promise<{ url: string; seen: { headers: IncomingMessage['headers']; body: string; path: string }[] }> {
  const seen: { headers: IncomingMessage['headers']; body: string; path: string }[] = [];
  const s = createHttpServer(async (req, res) => {
    const body = await readBody(req);
    seen.push({ headers: req.headers, body, path: req.url ?? '' });
    const r = handler(req, body);
    if (r.delayMs) await new Promise((x) => setTimeout(x, r.delayMs));
    res.writeHead(r.status, { 'content-type': 'application/json' });
    res.end(r.json === undefined ? '' : JSON.stringify(r.json));
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  return { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, seen };
}

describe('ADR-0018 AWS Signature V4', () => {
  it('COM-01: the signer reproduces the AWS SigV4 test suite "get-vanilla" signature', () => {
    const h = signV4({
      method: 'GET',
      host: 'example.amazonaws.com',
      path: '/',
      headers: {},
      body: '',
      region: 'us-east-1',
      service: 'service',
      amzDate: '20150830T123600Z',
      credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' },
    });
    expect(h.authorization).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31',
    );
  });
});

const ses = (url: string, timeoutMs?: number) =>
  new SesEmailChannel({
    region: 'ap-south-1',
    credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' },
    from: 'notices@propsquare.test',
    endpoint: url,
    timeoutMs,
    now: () => new Date('2026-12-11T04:30:00.000Z'),
  });

describe('COM-01 Amazon SES v2 adapter', () => {
  it('COM-01: a signed SendEmail carries our message id as the ps_message tag; the SES MessageId is the provider id', async () => {
    const srv = await http(() => ({ status: 200, json: { MessageId: 'ses-0001' } }));
    expect(await ses(srv.url).send(MESSAGE)).toEqual({ ok: true, providerMessageId: 'ses-0001' });
    const [req] = srv.seen;
    expect(req?.path).toBe('/v2/email/outbound-emails');
    expect(req?.headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20261211\/ap-south-1\/ses\/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=[0-9a-f]{64}$/,
    );
    const body = JSON.parse(req!.body) as Record<string, unknown>;
    expect(body).toMatchObject({
      FromEmailAddress: 'notices@propsquare.test',
      Destination: { ToAddresses: ['resident@example.test'] },
      EmailTags: [{ Name: 'ps_message', Value: MESSAGE.clientReference }],
    });
  });

  it('R28 M5: an untracked send (a template test) also carries ps_kind=untracked, so its status callbacks are skipped', async () => {
    const srv = await http(() => ({ status: 200, json: { MessageId: 'ses-0002' } }));
    const ref = 'untracked-0193a1c2-7b4e-7c1d-9f00-000000000777';
    await ses(srv.url).send({ ...MESSAGE, clientReference: ref });
    const body = JSON.parse(srv.seen[0]!.body) as Record<string, unknown>;
    expect(body.EmailTags).toEqual([
      { Name: 'ps_message', Value: ref },
      { Name: 'ps_kind', Value: 'untracked' },
    ]);
  });

  it('BR-COM-04: 429 and 5xx are transient; another 4xx is permanent; a timeout or refused connection is transient', async () => {
    for (const [status, expected] of [
      [429, { ok: false, failure: 'transient', code: 'ses_429' }],
      [503, { ok: false, failure: 'transient', code: 'ses_503' }],
      [400, { ok: false, failure: 'permanent', code: 'ses_400' }],
    ] as const) {
      const srv = await http(() => ({ status, json: { message: 'resident@example.test rejected' } }));
      expect(await ses(srv.url).send(MESSAGE)).toEqual(expected);
    }
    const slow = await http(() => ({ status: 200, json: { MessageId: 'late' }, delayMs: 300 }));
    expect(await ses(slow.url, 50).send(MESSAGE)).toEqual({ ok: false, failure: 'transient', code: 'ses_timeout' });
    expect(await ses('http://127.0.0.1:1').send(MESSAGE)).toEqual({
      ok: false,
      failure: 'transient',
      code: 'ses_unreachable',
    });
  });

  it('COM-01: an address that is not one plain address is refused before any call (permanent invalid_address)', async () => {
    const srv = await http(() => ({ status: 200, json: { MessageId: 'x' } }));
    for (const to of ['a@b.test\r\nBcc: x@y.test', 'two@a.test, b@c.test', 'no-at-sign', '<a@b.test>'])
      expect(await ses(srv.url).send({ ...MESSAGE, to })).toEqual({
        ok: false,
        failure: 'permanent',
        code: 'invalid_address',
      });
    expect(srv.seen).toHaveLength(0);
    expect(isPlainAddress('resident@example.test')).toBe(true);
  });
});

/** A tiny SMTP server: answers by a script keyed on the command verb; records the conversation. */
async function smtpServer(
  answers: Partial<Record<string, string>> = {},
): Promise<{ port: number; commands: string[]; data: string[] }> {
  const commands: string[] = [];
  const data: string[] = [];
  const s = createNetServer((sock: Socket) => {
    sock.setEncoding('utf8');
    let inData = false;
    let buf = '';
    let current = '';
    // The adapter closes the socket right after QUIT without waiting for the goodbye; the reset that may follow is expected.
    sock.on('error', () => undefined);
    sock.write('220 fake.smtp.test ready\r\n');
    sock.on('data', (chunk: string) => {
      buf += chunk;
      let i: number;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            data.push(current);
            current = '';
            sock.write(answers.DOT ?? '250 2.0.0 queued as Q1\r\n');
          } else current += `${line}\r\n`;
          continue;
        }
        commands.push(line);
        const verb = line.split(/[ :]/)[0]!.toUpperCase();
        if (verb === 'EHLO') sock.write(answers.EHLO ?? '250-fake.smtp.test\r\n250 AUTH PLAIN\r\n');
        else if (verb === 'DATA') {
          sock.write(answers.DATA ?? '354 go ahead\r\n');
          inData = !answers.DATA;
        } else if (verb === 'QUIT') sock.end('221 bye\r\n');
        else sock.write(answers[verb] ?? (verb === 'AUTH' ? '235 ok\r\n' : '250 ok\r\n'));
      }
    });
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  return { port: (s.address() as AddressInfo).port, commands, data };
}

const smtp = (port: number, over: Record<string, unknown> = {}) =>
  new SmtpEmailChannel({
    host: '127.0.0.1',
    port,
    secure: false,
    requireTls: false,
    from: 'notices@propsquare.test',
    heloName: 'propsquare.test',
    now: () => new Date('2026-12-11T04:30:00.000Z'),
    ...over,
  });

describe('COM-01 SMTP adapter', () => {
  it('COM-01: EHLO, AUTH PLAIN, MAIL, RCPT, DATA; the message is multipart base64 with our Message-ID; the provider id is that Message-ID', async () => {
    const srv = await smtpServer();
    const out = await smtp(srv.port, { username: 'synthetic-user', credential: 'synthetic-value' }).send(MESSAGE);
    expect(out).toEqual({ ok: true, providerMessageId: `<${MESSAGE.clientReference}@propsquare.test>` });
    // QUIT is written after the accepted DATA; the socket closes without waiting for the goodbye.
    expect(srv.commands.map((c) => c.split(' ')[0]).slice(0, 5)).toEqual(['EHLO', 'AUTH', 'MAIL', 'RCPT', 'DATA']);
    expect(srv.commands[3]).toBe('RCPT TO:<resident@example.test>');
    const message = srv.data[0]!;
    expect(message).toContain(`Message-ID: <${MESSAGE.clientReference}@propsquare.test>`);
    expect(message).toContain('Content-Transfer-Encoding: base64');
    expect(message.split('\r\n').some((l) => l.startsWith('.'))).toBe(false);
  });

  it('BR-COM-04: a 5xx recipient answer is permanent, a 4xx is transient, no server is transient', async () => {
    const rejected = await smtpServer({ RCPT: '550 5.1.1 no such user resident@example.test\r\n' });
    expect(await smtp(rejected.port).send(MESSAGE)).toEqual({ ok: false, failure: 'permanent', code: 'smtp_550' });
    const busy = await smtpServer({ MAIL: '451 4.3.0 try later\r\n' });
    expect(await smtp(busy.port).send(MESSAGE)).toEqual({ ok: false, failure: 'transient', code: 'smtp_451' });
    expect(await smtp(1).send(MESSAGE)).toEqual({ ok: false, failure: 'transient', code: 'smtp_unreachable' });
  });

  it('OQ-17: TLS required but not offered is refused (permanent smtp_no_starttls) before any address is sent', async () => {
    const srv = await smtpServer();
    expect(await smtp(srv.port, { requireTls: true }).send(MESSAGE)).toEqual({
      ok: false,
      failure: 'permanent',
      code: 'smtp_no_starttls',
    });
    expect(srv.commands.some((c) => c.startsWith('RCPT'))).toBe(false);
  });

  it('COM-01: a header-injection address is refused before connecting', async () => {
    const srv = await smtpServer();
    expect(await smtp(srv.port).send({ ...MESSAGE, to: 'a@b.test\r\nRCPT TO:<x@y.test>' })).toEqual({
      ok: false,
      failure: 'permanent',
      code: 'invalid_address',
    });
    expect(srv.commands).toEqual([]);
  });

  it('COM-01: the subject is an RFC 2047 encoded word', () => {
    const m = smtpMessage(
      { ...MESSAGE, subject: 'Rent — ₹12,500' },
      'notices@propsquare.test',
      'propsquare.test',
      new Date(0),
    );
    expect(m).toContain(`Subject: =?UTF-8?B?${Buffer.from('Rent — ₹12,500').toString('base64')}?=`);
  });
});

const touchbaze = (url: string) => new TouchbazeWhatsAppChannel({ baseUrl: url, apiKey: 'synthetic-test-key' });
const WA = {
  clientReference: MESSAGE.clientReference,
  to: '+919999900001',
  providerTemplateName: 'ps_invoice_v1',
  language: 'en',
  variables: ['Resident', 'SY/2026-27/000001'],
};

describe('COM-15 Touchbaze Engage adapter (provisional request shape, OQ-367)', () => {
  it('COM-15: a template message carries our message id as clientReference; the answer id is the provider id', async () => {
    const srv = await http(() => ({ status: 202, json: { id: 'tb-1' } }));
    expect(await touchbaze(srv.url).send(WA)).toEqual({ ok: true, providerMessageId: 'tb-1' });
    expect(srv.seen[0]?.headers.authorization).toBe('Bearer synthetic-test-key');
    expect(JSON.parse(srv.seen[0]!.body)).toEqual({
      to: '+919999900001',
      type: 'template',
      template: { name: 'ps_invoice_v1', language: 'en', variables: ['Resident', 'SY/2026-27/000001'] },
      clientReference: MESSAGE.clientReference,
    });
  });

  it('BR-COM-04: 5xx transient, 4xx permanent; a number that is not E.164 is refused before any call', async () => {
    const down = await http(() => ({ status: 502 }));
    expect(await touchbaze(down.url).send(WA)).toEqual({ ok: false, failure: 'transient', code: 'touchbaze_502' });
    const bad = await http(() => ({ status: 422 }));
    expect(await touchbaze(bad.url).send(WA)).toEqual({ ok: false, failure: 'permanent', code: 'touchbaze_422' });
    expect(await touchbaze(bad.url).send({ ...WA, to: '99999 00001' })).toEqual({
      ok: false,
      failure: 'permanent',
      code: 'invalid_number',
    });
    expect(() => touchbaze('http://engage.example.test')).toThrow(/https/);
  });
});

describe('ADR-0018 per-provider concurrency limiter', () => {
  it('ADR-0018: at most N sends of one provider are in flight', async () => {
    let active = 0;
    let peak = 0;
    const slow = {
      send: async (_m: unknown) => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 20));
        active--;
        return { ok: true as const, providerMessageId: 'x' };
      },
    };
    const limited = limitConcurrency(slow, 2);
    await Promise.all(Array.from({ length: 6 }, () => limited.send(MESSAGE as never)));
    expect(peak).toBe(2);
  });
});

describe('R25 M3 an accepted send without a usable provider id', () => {
  it('R25 M3 / ADR-0018: SES 2xx without a MessageId (or an unreadable body) is accepted with no provider id, never retried', async () => {
    const empty = await http(() => ({ status: 200, json: {} }));
    expect(await ses(empty.url).send(MESSAGE)).toEqual({ ok: true, providerMessageId: null });
    const blank = await http(() => ({ status: 200 }));
    expect(await ses(blank.url).send(MESSAGE)).toEqual({ ok: true, providerMessageId: null });
    const long = await http(() => ({ status: 200, json: { MessageId: 'x'.repeat(201) } }));
    expect(await ses(long.url).send(MESSAGE)).toEqual({ ok: true, providerMessageId: null });
  });

  it('R25 M3 / ADR-0018 / OQ-367: Touchbaze 2xx without an id (or messageId) is accepted with no provider id, never retried', async () => {
    const empty = await http(() => ({ status: 202, json: { status: 'queued' } }));
    expect(await touchbaze(empty.url).send(WA)).toEqual({ ok: true, providerMessageId: null });
    const blank = await http(() => ({ status: 200 }));
    expect(await touchbaze(blank.url).send(WA)).toEqual({ ok: true, providerMessageId: null });
  });
});

describe('R25 M2 the limiter wait has a deadline', () => {
  it('R25 M2 / BR-COM-02: a send still waiting at its deadline answers transient limiter_timeout without calling the provider', async () => {
    let release!: () => void;
    const calls: string[] = [];
    const slow = {
      send: async (m: { clientReference: string }) => {
        calls.push(m.clientReference);
        if (calls.length === 1) await new Promise<void>((r) => (release = r));
        return { ok: true as const, providerMessageId: `p-${m.clientReference}` };
      },
    };
    const limited = limitConcurrency(slow, 1);
    const first = limited.send({ ...MESSAGE, clientReference: 'a' } as never);
    const late = limited.send({ ...MESSAGE, clientReference: 'b', deadline: new Date(Date.now() + 30) } as never);
    expect(await late).toEqual({ ok: false, failure: 'transient', code: 'limiter_timeout' });
    release();
    expect(await first).toEqual({ ok: true, providerMessageId: 'p-a' });
    // The slot is free again and the timed-out waiter left the queue: the next send runs at once.
    expect(await limited.send({ ...MESSAGE, clientReference: 'c' } as never)).toEqual({
      ok: true,
      providerMessageId: 'p-c',
    });
    expect(calls).toEqual(['a', 'c']);
  });

  it('R25 M2: a deadline already past (by the limiter clock) answers at once, even with a free slot', async () => {
    const calls: string[] = [];
    const ok = {
      send: async (m: { clientReference: string }) => (
        calls.push(m.clientReference),
        { ok: true as const, providerMessageId: 'x' }
      ),
    };
    const now = new Date('2026-12-12T05:00:00.000Z');
    const limited = limitConcurrency(ok, 1, () => now);
    expect(
      await limited.send({ ...MESSAGE, clientReference: 'old', deadline: new Date(now.getTime() - 1) } as never),
    ).toEqual({ ok: false, failure: 'transient', code: 'limiter_timeout' });
    expect(
      await limited.send({ ...MESSAGE, clientReference: 'new', deadline: new Date(now.getTime() + 1_000) } as never),
    ).toEqual({
      ok: true,
      providerMessageId: 'x',
    });
    expect(calls).toEqual(['new']);
  });
});
