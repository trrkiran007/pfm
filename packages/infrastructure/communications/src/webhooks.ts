import type {
  MessagingWebhookReader,
  SnsSubscriptionConfirmer,
  WebhookDelivery,
  WebhookReading,
} from '@propsquare/application-communications';
import {
  TOUCHBAZE_MAX_EVENTS,
  isUntrackedReference,
  sesStatusOf,
  touchbazeErrorCode,
  touchbazeStatusOf,
  type CallbackProvider,
  type NormalizedCallback,
} from '@propsquare/domain-communications';
import type { Clock } from '@propsquare/shared-kernel';
import { X509Certificate, createHash, createHmac, createVerify, timingSafeEqual } from 'node:crypto';

/**
 * I7 slice 4 (COM-07, COM-15, ADR-0018 "Webhooks", OQ-333): the provider webhook readers. The signature is verified before
 * anything is parsed into a callback; only ids, a status, a code and instants come out (never an address, a number or text).
 *
 * Touchbaze (provisional, as its send adapter: OQ proposal of slice 4): a shared-secret HMAC of the raw body in a configured header
 * with a configured algorithm, `<algorithm>=<hex>` or the bare hex, compared in constant time.
 *
 * SES through SNS: SignatureVersion 1 (SHA1withRSA) and 2 (SHA256withRSA) over the documented string to sign; the signing
 * certificate only from `https://sns.<region>.amazonaws.com/<…>.pem` (pinned host, checked before any fetch), fetched through a
 * port and cached by URL, valid now, issued for `sns.amazonaws.com`, and (when trust anchors are configured) issued and signed by
 * one of them; the configured topic only; a message older than the replay window (or from the future) is stale.
 */

export interface TouchbazeWebhookConfig {
  readonly secret: string;
  /** R29 m6 / OQ-378: the previous secret, accepted as well while a rotation is under way. */
  readonly previousSecret?: string;
  /** Lower-case header name. */
  readonly header: string;
  readonly algorithm: 'sha256' | 'sha512';
}

export interface SesSnsWebhookConfig {
  readonly region: string;
  readonly topicArn: string;
  readonly maxAgeSeconds: number;
  /** PEM certificates the SNS signing certificate must be issued by; empty: pinned host, name and validity only. */
  readonly trustAnchorsPem?: readonly string[];
  /** R30 / OQ-377: SignatureVersion 1 (SHA1withRSA) is accepted only when true (absent: accepted; production config: false). */
  readonly acceptSignatureV1?: boolean;
  /** R30 / OQ-376: SES Open and Click count as read only when true (absent: true; the launch configuration: false, ignored). */
  readonly openClickAsRead?: boolean;
}

/** ADR-0018: where the SNS signing certificate comes from (HTTPS in production, a fake in tests). */
export interface SnsCertificateSource {
  pem(url: string): Promise<string>;
}

const FUTURE_SKEW_MS = 5 * 60_000;
const REGION = /^[a-z]{2}(-[a-z]+)+-\d{1,2}$/;
/** ADR-0018: an AWS region shape (`ap-south-1`); anything else pins nothing and refuses to start. */
export const isAwsRegion = (region: string): boolean => REGION.test(region);
/** R28 M4: how long a failed certificate fetch is remembered per URL. */
const FAILED_FETCH_TTL_MS = 5 * 60_000;
const MAX_CERT_BYTES = 16 * 1024;
const FETCH_TIMEOUT_MS = 5_000;

/** ADR-0018: only https on `sns.<region>.amazonaws.com`, default port, no credentials; a `.pem` path or a ConfirmSubscription call. */
export function isPinnedSnsUrl(raw: string, region: string, kind: 'certificate' | 'subscribe'): boolean {
  if (!REGION.test(region)) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.hostname !== `sns.${region}.amazonaws.com`) return false;
  if (url.port !== '' || url.username !== '' || url.password !== '') return false;
  return kind === 'certificate'
    ? url.pathname.endsWith('.pem') && url.search === ''
    : url.pathname === '/' && url.searchParams.get('Action') === 'ConfirmSubscription';
}

export class HttpsSnsCertificateSource implements SnsCertificateSource {
  constructor(
    private readonly region: string,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async pem(url: string): Promise<string> {
    if (!isPinnedSnsUrl(url, this.region, 'certificate')) throw new Error('unpinned SNS certificate URL');
    const res = await this.fetchFn(url, { redirect: 'error', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`SNS certificate fetch answered ${res.status}`);
    const text = await res.text();
    if (text.length > MAX_CERT_BYTES || !text.includes('-----BEGIN CERTIFICATE-----'))
      throw new Error('not a certificate');
    return text;
  }
}

/**
 * ADR-0018: one fetch per certificate URL (bounded). R28 M4: a failed fetch is remembered for 5 minutes per URL (bounded too), so
 * a flood naming one pinned URL does not fetch again and again; after that the next delivery fetches again.
 */
export class CachingSnsCertificateSource implements SnsCertificateSource {
  private readonly cache = new Map<string, Promise<string>>();
  private readonly failed = new Map<string, number>();

  constructor(
    private readonly inner: SnsCertificateSource,
    private readonly max = 32,
    private readonly nowMs: () => number = Date.now,
  ) {}

  pem(url: string): Promise<string> {
    const hit = this.cache.get(url);
    if (hit) return hit;
    const until = this.failed.get(url);
    if (until !== undefined) {
      if (this.nowMs() <= until) return Promise.reject(new Error('SNS certificate fetch failed recently'));
      this.failed.delete(url);
    }
    if (this.cache.size >= this.max) this.cache.delete(this.cache.keys().next().value as string);
    const p = this.inner.pem(url);
    this.cache.set(url, p);
    p.catch(() => {
      this.cache.delete(url);
      if (this.failed.size >= this.max) this.failed.delete(this.failed.keys().next().value as string);
      this.failed.set(url, this.nowMs() + FAILED_FETCH_TTL_MS);
    });
    return p;
  }
}

/** ADR-0018: a subscription is confirmed only at a pinned ConfirmSubscription URL, without redirects. */
export class PinnedSnsSubscriptionConfirmer implements SnsSubscriptionConfirmer {
  constructor(
    private readonly region: string,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async confirm(subscribeUrl: string): Promise<boolean> {
    if (!isPinnedSnsUrl(subscribeUrl, this.region, 'subscribe')) return false;
    try {
      const res = await this.fetchFn(subscribeUrl, {
        redirect: 'error',
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      return res.ok;
    } catch {
      return false;
    }
  }
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);
const rec = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const instant = (v: unknown): Date | null => {
  const s = str(v);
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
};
const boundedId = (v: unknown): string | null => {
  const s = str(v);
  return s && s.length <= 200 ? s : null;
};
const parseJson = (raw: Uint8Array): unknown => {
  try {
    return JSON.parse(Buffer.from(raw).toString('utf8'));
  } catch {
    return undefined;
  }
};

const SNS_NOTIFICATION_FIELDS = ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type'] as const;
const SNS_SUBSCRIPTION_FIELDS = [
  'Message',
  'MessageId',
  'SubscribeURL',
  'Timestamp',
  'Token',
  'TopicArn',
  'Type',
] as const;

/** The SNS string to sign (AWS documentation): `name\nvalue\n` for each present field, in the fixed order of the type. */
export function snsStringToSign(env: Record<string, unknown>): string | null {
  const type = env.Type;
  const names =
    type === 'Notification'
      ? SNS_NOTIFICATION_FIELDS
      : type === 'SubscriptionConfirmation' || type === 'UnsubscribeConfirmation'
        ? SNS_SUBSCRIPTION_FIELDS
        : null;
  if (!names) return null;
  let text = '';
  for (const n of names) {
    const v = env[n];
    if (v === undefined) continue;
    if (typeof v !== 'string') return null;
    text += `${n}\n${v}\n`;
  }
  return text;
}

const SES_DETAIL: Record<string, string> = {
  Send: 'send',
  Delivery: 'delivery',
  Bounce: 'bounce',
  Complaint: 'complaint',
  Reject: 'reject',
  Open: 'open',
  Click: 'click',
  'Rendering Failure': 'failure',
  DeliveryDelay: 'deliveryDelay',
};

export class ProviderWebhookReader implements MessagingWebhookReader {
  private readonly anchors: X509Certificate[];

  constructor(
    private readonly d: {
      readonly touchbaze: TouchbazeWebhookConfig | null;
      readonly ses: SesSnsWebhookConfig | null;
      readonly certificates: SnsCertificateSource;
      readonly clock: Clock;
    },
  ) {
    this.anchors = (d.ses?.trustAnchorsPem ?? []).map((pem) => new X509Certificate(pem));
  }

  enabled(provider: CallbackProvider): boolean {
    return provider === 'touchbaze' ? this.d.touchbaze !== null : this.d.ses !== null;
  }

  async read(provider: CallbackProvider, delivery: WebhookDelivery): Promise<WebhookReading> {
    if (provider === 'touchbaze') {
      if (!this.d.touchbaze) return { valid: false, reason: 'missing_signature' };
      return this.readTouchbaze(this.d.touchbaze, delivery);
    }
    if (!this.d.ses) return { valid: false, reason: 'missing_signature' };
    return this.readSes(this.d.ses, delivery);
  }

  // ----------------------------------------------------------------------------------------------------------- Touchbaze ----

  private readTouchbaze(c: TouchbazeWebhookConfig, delivery: WebhookDelivery): WebhookReading {
    const given = delivery.headers[c.header.toLowerCase()];
    if (!given) return { valid: false, reason: 'missing_signature' };
    const hex = given.startsWith(`${c.algorithm}=`) ? given.slice(c.algorithm.length + 1) : given;
    const presented = /^[0-9a-fA-F]+$/.test(hex) ? Buffer.from(hex, 'hex') : Buffer.alloc(0);
    // R29 m6 / OQ-378: the current secret, or the previous one during a rotation; each compared in constant time.
    const secrets = c.previousSecret ? [c.secret, c.previousSecret] : [c.secret];
    const verified = secrets.some((secret) => {
      const expected = createHmac(c.algorithm, secret).update(delivery.rawBody).digest();
      return presented.length === expected.length && timingSafeEqual(presented, expected);
    });
    if (!verified) return { valid: false, reason: 'bad_signature' };
    const bodyHash = createHash('sha256').update(delivery.rawBody).digest('hex');
    const json = rec(parseJson(delivery.rawBody));
    const list = json ? (Array.isArray(json.events) ? json.events : [json]) : null;
    // R29 m7: at most TOUCHBAZE_MAX_EVENTS per delivery.
    if (!list || list.length === 0 || list.length > TOUCHBAZE_MAX_EVENTS)
      return { valid: true, kind: 'unreadable', bodyHash };
    const callbacks: NormalizedCallback[] = [];
    let untracked = 0;
    for (const item of list) {
      const e = rec(item);
      const raw = e ? str(e.status) : null;
      if (!e || !raw) return { valid: true, kind: 'unreadable', bodyHash };
      const clientReference = boundedId(e.clientReference);
      // R28 M5: the callback of an untracked send (a template test) is left out and counted.
      if (isUntrackedReference(clientReference)) {
        untracked += 1;
        continue;
      }
      const status = touchbazeStatusOf(raw);
      callbacks.push({
        provider: 'touchbaze',
        providerEventId: boundedId(e.id),
        clientReference,
        providerMessageId: boundedId(e.messageId),
        status,
        // R28 M2: only `errorCode`, only as a short token; the free-text `reason` is never read.
        errorCode: status === 'failed' ? touchbazeErrorCode(e.errorCode) : null,
        providerAt: instant(e.timestamp),
      });
    }
    return { valid: true, kind: 'callbacks', bodyHash, callbacks, ...(untracked > 0 ? { untracked } : {}) };
  }

  // ----------------------------------------------------------------------------------------------------------------- SES ----

  private async readSes(c: SesSnsWebhookConfig, delivery: WebhookDelivery): Promise<WebhookReading> {
    const env = rec(parseJson(delivery.rawBody));
    if (!env) return { valid: false, reason: 'missing_signature' };
    const signature = str(env.Signature);
    const certUrl = str(env.SigningCertURL);
    const version = env.SignatureVersion;
    // R30 / OQ-377: version 1 only when the configuration accepts it (refused by default in production).
    const v1 = version === '1' && c.acceptSignatureV1 !== false;
    if (!signature || !certUrl || (!v1 && version !== '2')) return { valid: false, reason: 'missing_signature' };
    const text = snsStringToSign(env);
    if (text === null) return { valid: false, reason: 'bad_signature' };
    if (!isPinnedSnsUrl(certUrl, c.region, 'certificate')) return { valid: false, reason: 'untrusted_certificate' };
    const now = this.d.clock.now();
    const cert = await this.certificate(certUrl, now);
    if (!cert) return { valid: false, reason: 'untrusted_certificate' };
    let verified = false;
    try {
      verified = createVerify(version === '1' ? 'RSA-SHA1' : 'RSA-SHA256')
        .update(text, 'utf8')
        .verify(cert.publicKey, signature, 'base64');
    } catch {
      verified = false;
    }
    if (!verified) return { valid: false, reason: 'bad_signature' };
    if (env.TopicArn !== c.topicArn) return { valid: false, reason: 'foreign_topic' };
    const at = instant(env.Timestamp);
    if (!at || now.getTime() - at.getTime() > c.maxAgeSeconds * 1000 || at.getTime() - now.getTime() > FUTURE_SKEW_MS)
      return { valid: false, reason: 'stale_message' };
    const bodyHash = createHash('sha256').update(delivery.rawBody).digest('hex');
    if (env.Type === 'SubscriptionConfirmation') {
      const subscribeUrl = str(env.SubscribeURL);
      return subscribeUrl
        ? { valid: true, kind: 'subscription', bodyHash, subscribeUrl }
        : { valid: true, kind: 'unreadable', bodyHash };
    }
    if (env.Type === 'UnsubscribeConfirmation') return { valid: true, kind: 'ignored', bodyHash };
    const callback = this.sesCallback(c, env, at);
    if (callback === 'untracked') return { valid: true, kind: 'callbacks', bodyHash, callbacks: [], untracked: 1 };
    if (callback === 'ignored') return { valid: true, kind: 'ignored', bodyHash };
    return callback
      ? { valid: true, kind: 'callbacks', bodyHash, callbacks: [callback] }
      : { valid: true, kind: 'unreadable', bodyHash };
  }

  private sesCallback(
    c: SesSnsWebhookConfig,
    env: Record<string, unknown>,
    snsAt: Date,
  ): NormalizedCallback | 'untracked' | 'ignored' | null {
    const msg = rec(typeof env.Message === 'string' ? parseJson(Buffer.from(env.Message, 'utf8')) : undefined);
    if (!msg) return null;
    const eventType = str(msg.eventType) ?? str(msg.notificationType);
    const mail = rec(msg.mail);
    const sesId = mail ? boundedId(mail.messageId) : null;
    if (!eventType || !mail || !sesId) return null;
    const detail = rec(msg[SES_DETAIL[eventType] ?? '']);
    const bounceType = detail && eventType === 'Bounce' ? str(detail.bounceType) : null;
    const tags = rec(mail.tags);
    const ours = tags && Array.isArray(tags.ps_message) ? boundedId(tags.ps_message[0]) : null;
    // R28 M5: a send without a message (a template test) carries ps_kind=untracked: skipped and counted.
    const kind = tags && Array.isArray(tags.ps_kind) ? tags.ps_kind[0] : null;
    if (kind === 'untracked' || isUntrackedReference(ours)) return 'untracked';
    // R30 / OQ-376: open and click tracking is off at launch: such an event is not a status.
    if ((eventType === 'Open' || eventType === 'Click') && c.openClickAsRead === false) return 'ignored';
    const { status, errorCode } = sesStatusOf(eventType, bounceType);
    return {
      provider: 'ses',
      providerEventId: boundedId(env.MessageId),
      clientReference: ours,
      providerMessageId: sesId,
      status,
      errorCode,
      providerAt: instant(detail?.timestamp) ?? snsAt,
    };
  }

  /** The signing certificate, when it is valid now, issued for sns.amazonaws.com and (if anchors are set) by an anchor. */
  private async certificate(url: string, now: Date): Promise<X509Certificate | null> {
    let cert: X509Certificate;
    try {
      cert = new X509Certificate(await this.d.certificates.pem(url));
    } catch {
      return null;
    }
    const from = new Date(cert.validFrom).getTime();
    const to = new Date(cert.validTo).getTime();
    if (!(from <= now.getTime() && now.getTime() <= to)) return null;
    const cn = cert.subject
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.startsWith('CN='));
    if (cn !== 'CN=sns.amazonaws.com' || cert.ca) return null;
    if (this.anchors.length > 0 && !this.anchors.some((a) => cert.checkIssued(a) && cert.verify(a.publicKey)))
      return null;
    return cert;
  }
}
