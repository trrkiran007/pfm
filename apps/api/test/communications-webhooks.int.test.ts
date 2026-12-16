import {
  SyntheticAuthority,
  sesEvent,
  signSnsEnvelope,
  signTouchbaze,
} from '@propsquare/infrastructure-communications/test-kit';
import { createLogger, loadEnv } from '@propsquare/platform';
import { generateKeyPairSync } from 'node:crypto';
import { Writable } from 'node:stream';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildServices } from '../src/composition/build';
import { startHarness, type Harness } from './support/harness';
import { buildWorld, type World } from './support/world';

/**
 * I7 slice 4 (COM-07, COM-15, ADR-0018 "Webhooks", OQ-333, NFR-07, NFR-08, NFR-13): `POST /webhooks/messaging/{provider}` on the
 * real pipeline. The raw body is verified before anything else: a bad or missing signature (and for SNS a certificate off the
 * pinned host, an expired or forged certificate, a replayed message) is 401 MESSAGING_WEBHOOK_SIGNATURE_INVALID, writes no row,
 * is counted and alerted, and is limited per source address. A verified callback stores a projection (ids, status, code,
 * instants, body hash) with its outbox event under the message's tenant, never an address, number or text, in the database or
 * the logs. Unknown or disabled providers are 404. Synthetic keys, certificates and secrets only, generated at runtime.
 */
let h: Harness;
let w: World;
const lines: string[] = [];
const monitor: Array<{ kind: 'count' | 'alert'; name: string; attrs: Record<string, string> }> = [];
const confirmed: string[] = [];
const REGION = 'ap-south-1';
const TOPIC = 'arn:aws:sns:ap-south-1:000000000000:synthetic-ses-events';
const CERT_URL = `https://sns.${REGION}.amazonaws.com/SimpleNotificationService-synthetic.pem`;
// R29 m6: at least 32 bytes (the production check in the fail-closed tests uses it too).
const SECRET = `synthetic-tb-webhook-secret-${Date.now().toString(36)}-0000`;
const ADDRESS = 'webhook.synthetic.resident@example.test';
const MOBILE = '+919800077777';
const DAY = 86_400_000;
let authority: SyntheticAuthority;
let leaf: ReturnType<SyntheticAuthority['issue']>;
const certs = new Map<string, string>();
const fetched: string[] = [];

beforeAll(async () => {
  const now = new Date();
  authority = new SyntheticAuthority(now);
  leaf = authority.issue({ notBefore: new Date(now.getTime() - DAY), notAfter: new Date(now.getTime() + 30 * DAY) });
  certs.set(CERT_URL, leaf.pem);
  const sink = new Writable({
    write(chunk: Buffer, _e, cb) {
      lines.push(chunk.toString('utf8'));
      cb();
    },
  });
  h = await startHarness({
    trustProxy: 1,
    logger: createLogger({
      service: 'propsquare-api-webhooks',
      version: '0.0.0-test',
      level: 'debug',
      destination: sink,
    }),
    env: {
      TOUCHBAZE_WEBHOOK_SECRET: SECRET,
      SES_SNS_REGION: REGION,
      SES_SNS_TOPIC_ARN: TOPIC,
      SES_SNS_TRUST_ANCHORS_PEM: authority.pem,
    },
    snsCertificates: {
      pem: async (url) => {
        fetched.push(url);
        const pem = certs.get(url);
        if (!pem) throw new Error('not found');
        return pem;
      },
    },
    snsSubscriptions: { confirm: async (url) => (confirmed.push(url), true) },
    communicationsMonitor: {
      count: (name, attrs) => void monitor.push({ kind: 'count', name, attrs: { ...attrs } }),
      alert: (name, attrs) => void monitor.push({ kind: 'alert', name, attrs: { ...attrs } }),
    },
  });
  w = await buildWorld(h);
}, 240_000);
afterAll(async () => {
  await h?.close();
});
beforeEach(() => {
  monitor.length = 0;
  certs.set(CERT_URL, leaf.pem);
});

let ip = 0;
/** Each test posts from its own synthetic source address (the per-source limit is per address). */
const source = () => `198.51.100.${(++ip % 250) + 1}`;

const post = (provider: string, body: string, headers: Record<string, string> = {}, from = source()) => {
  let r = request(h.server)
    .post(`/api/v1/webhooks/messaging/${provider}`)
    .set('content-type', provider === 'ses' ? 'text/plain; charset=UTF-8' : 'application/json')
    .set('x-forwarded-for', from);
  for (const [k, v] of Object.entries(headers)) r = r.set(k, v);
  return r.send(body);
};

/** A sent email (and a sent WhatsApp message) of tenant alpha, as dispatch leaves them (synthetic; no contact stored). */
async function sentMessage(tenantId: string, propertyId: string, channel: 'email' | 'whatsapp', providerId: string) {
  const q = (sql: string, params: unknown[]) => h.db.superPool.query(sql, params);
  const source = h.ids.next();
  const notificationId = h.ids.next();
  const messageId = h.ids.next();
  await q(
    `INSERT INTO communications.notification (id, tenant_id, property_id, source_event_id, source_type, template_key,
       notification_type, recipient_key, data, decisions)
     VALUES ($1, $2, $3, $4, 'receivables.notification.requested.v1', 'receivables.invoice.issued', 'invoice_posted', $5, '{}', '[]')`,
    [notificationId, tenantId, propertyId, source, `member:${h.ids.next()}`],
  );
  await q(
    `INSERT INTO communications.message (id, tenant_id, property_id, notification_id, source_event_id, recipient_kind,
       recipient_id, channel, template_key, notification_type, data, status, attempts, provider_message_id)
     VALUES ($1, $2, $3, $4, $5, 'member', $6, $7, 'receivables.invoice.issued', 'invoice_posted', '{}', 'sent', 1, $8)`,
    [messageId, tenantId, propertyId, notificationId, source, h.ids.next(), channel, providerId],
  );
  return messageId;
}

const callbackRows = async (where = 'true', params: unknown[] = []) =>
  (await h.db.superPool.query(`SELECT * FROM communications.provider_callback WHERE ${where}`, params)).rows;
const callbackCount = async () =>
  Number((await h.db.superPool.query(`SELECT count(*)::int AS n FROM communications.provider_callback`)).rows[0]?.n);

function sns(message: string, o: { at?: Date; certUrl?: string; key?: typeof leaf.privateKey; id?: string } = {}) {
  return JSON.stringify(
    signSnsEnvelope(
      {
        Type: 'Notification',
        MessageId: o.id ?? h.ids.next(),
        TopicArn: TOPIC,
        Message: message,
        Timestamp: (o.at ?? new Date()).toISOString(),
      },
      o.key ?? leaf.privateKey,
      { certUrl: o.certUrl ?? CERT_URL },
    ),
  );
}

const failures = () => monitor.filter((m) => m.name === 'messaging_webhook_verification_failed');

describe('COM-07 / ADR-0018 POST /webhooks/messaging/ses (SNS)', () => {
  it('COM-07: a signed delivery event is 200 {received: 1}; the projection and its outbox event are stored under the tenant; no PII', async () => {
    const messageId = await sentMessage(w.alpha.tenantId, w.alpha.p1, 'email', `ses-${h.ids.next()}`);
    const body = sns(
      sesEvent({
        eventType: 'Delivery',
        sesMessageId: 'ses-a',
        ourMessageId: messageId,
        at: new Date(),
        destination: ADDRESS,
      }),
    );
    const res = await post('ses', body);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ received: 1 });
    const [row] = await callbackRows('message_id = $1', [messageId]);
    expect(row).toMatchObject({
      tenant_id: w.alpha.tenantId,
      property_id: w.alpha.p1,
      provider: 'ses',
      status: 'delivered',
    });
    const outbox = await h.db.superPool.query(
      `SELECT payload FROM communications.outbox_event WHERE type = 'communications.provider-callback.received.v1' AND aggregate_id = $1`,
      [row!.id],
    );
    expect(outbox.rows).toEqual([{ payload: { callbackId: row!.id, messageId } }]);
    expect(JSON.stringify(await callbackRows())).not.toContain(ADDRESS);
    expect(lines.join('')).not.toContain(ADDRESS);
  });

  it('BR-COM-02: the same SNS message delivered again (a retry within the window) is 200 and stored once', async () => {
    const messageId = await sentMessage(w.alpha.tenantId, w.alpha.p1, 'email', `ses-${h.ids.next()}`);
    const body = sns(
      sesEvent({ eventType: 'Delivery', sesMessageId: 'ses-b', ourMessageId: messageId, at: new Date() }),
    );
    expect((await post('ses', body)).status).toBe(200);
    expect((await post('ses', body)).status).toBe(200);
    expect(await callbackRows('message_id = $1', [messageId])).toHaveLength(1);
  });

  it.each([
    [
      'missing signature',
      () => JSON.stringify({ ...JSON.parse(sns('{}')), Signature: undefined }),
      'missing_signature',
    ],
    [
      'a changed message',
      () => {
        const env = JSON.parse(sns(sesEvent({ eventType: 'Delivery', sesMessageId: 'x', at: new Date() })));
        return JSON.stringify({ ...env, Message: env.Message.replace('Delivery', 'Bounce') });
      },
      'bad_signature',
    ],
    [
      'a certificate off the pinned host',
      () => sns('{}', { certUrl: 'https://sns.ap-south-1.amazonaws.com.evil.test/x.pem' }),
      'untrusted_certificate',
    ],
    ['a replayed (old) message', () => sns('{}', { at: new Date(Date.now() - 2 * 3600_000) }), 'stale_message'],
  ])(
    'NFR-13: %s is 401 MESSAGING_WEBHOOK_SIGNATURE_INVALID, no row, counted (the alert is a rate rule)',
    async (_n, make, reason) => {
      const before = await callbackCount();
      const res = await post('ses', make());
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('MESSAGING_WEBHOOK_SIGNATURE_INVALID');
      expect(await callbackCount()).toBe(before);
      // A15 (R29 m3): a 401 is counted; the alert is a rate rule on the counter, no longer one alert per request.
      expect(failures()).toEqual([
        { kind: 'count', name: 'messaging_webhook_verification_failed', attrs: { provider: 'ses', reason } },
      ]);
    },
  );

  it('ADR-0018: an expired or a forged certificate is 401 (untrusted_certificate)', async () => {
    const now = Date.now();
    const expired = authority.issue({ notBefore: new Date(now - 10 * DAY), notAfter: new Date(now - DAY) });
    certs.set(CERT_URL, expired.pem);
    expect((await post('ses', sns('{}', { key: expired.privateKey }))).status).toBe(401);
    const forged = authority.issue({
      notBefore: new Date(now - DAY),
      notAfter: new Date(now + DAY),
      signWith: leaf.privateKey,
    });
    certs.set(CERT_URL, forged.pem);
    expect((await post('ses', sns('{}', { key: forged.privateKey }))).status).toBe(401);
    // A15 (R29 m3): counted once per 401; the alert is a rate rule on the counter (no per-request alert).
    expect(failures().map((f) => `${f.kind}:${f.attrs.reason}`)).toEqual([
      'count:untrusted_certificate',
      'count:untrusted_certificate',
    ]);
  });

  it('ADR-0018: a subscription confirmation is confirmed through the port at its pinned URL; 200 {received: 0}', async () => {
    const url = `https://sns.${REGION}.amazonaws.com/?Action=ConfirmSubscription&TopicArn=${encodeURIComponent(TOPIC)}&Token=synthetic`;
    const env = signSnsEnvelope(
      {
        Type: 'SubscriptionConfirmation',
        MessageId: h.ids.next(),
        Token: 'synthetic',
        TopicArn: TOPIC,
        Message: 'You have chosen to subscribe',
        SubscribeURL: url,
        Timestamp: new Date().toISOString(),
      },
      leaf.privateKey,
      { certUrl: CERT_URL },
    );
    const res = await post('ses', JSON.stringify(env));
    expect([res.status, res.body]).toEqual([200, { received: 0 }]);
    expect(confirmed).toContain(url);
  });

  it('COM-07: a signed notification that is not an SES event is 400 VALIDATION_FAILED and stores nothing', async () => {
    const before = await callbackCount();
    const res = await post('ses', sns('just text'));
    expect([res.status, res.body.error?.code]).toEqual([400, 'VALIDATION_FAILED']);
    expect(await callbackCount()).toBe(before);
  });

  it('ADR-0018: an event for no message of ours is kept unmatched (no tenant) and answered 200', async () => {
    const res = await post(
      'ses',
      sns(sesEvent({ eventType: 'Delivery', sesMessageId: `orphan-${h.ids.next()}`, at: new Date() })),
    );
    expect(res.status).toBe(200);
    expect((await callbackRows('tenant_id IS NULL')).length).toBeGreaterThan(0);
  });
});

describe('COM-15 / OQ-333 POST /webhooks/messaging/touchbaze', () => {
  it('COM-15: a signed status is 200; matched by the provider id; the number and the secret never reach the database or the logs', async () => {
    const providerId = `tb-${h.ids.next()}`;
    const messageId = await sentMessage(w.alpha.tenantId, w.alpha.p1, 'whatsapp', providerId);
    const body = JSON.stringify({ id: h.ids.next(), messageId: providerId, status: 'read', to: MOBILE });
    const res = await post('touchbaze', body, { 'x-touchbaze-signature': signTouchbaze(SECRET, body) });
    expect([res.status, res.body]).toEqual([200, { received: 1 }]);
    expect(await callbackRows('message_id = $1', [messageId])).toEqual([
      expect.objectContaining({ provider: 'touchbaze', status: 'read', tenant_id: w.alpha.tenantId }),
    ]);
    const all = JSON.stringify(await callbackRows()) + lines.join('');
    expect(all).not.toContain(MOBILE);
    expect(all).not.toContain(SECRET);
  });

  it('NFR-13: a wrong or missing signature is 401, no row, counted (provider and reason only; the alert is a rate rule)', async () => {
    const body = JSON.stringify({ id: 'x', messageId: 'y', status: 'delivered' });
    const before = await callbackCount();
    expect((await post('touchbaze', body, { 'x-touchbaze-signature': signTouchbaze('wrong', body) })).status).toBe(401);
    expect((await post('touchbaze', body)).status).toBe(401);
    expect(await callbackCount()).toBe(before);
    // A15 (R29 m3): counted, no per-request alert.
    expect(failures().map((f) => `${f.kind}:${f.attrs.provider}:${f.attrs.reason}`)).toEqual([
      'count:touchbaze:bad_signature',
      'count:touchbaze:missing_signature',
    ]);
  });
});

describe('ADR-0018 / NFR-07 provider, limits and isolation', () => {
  it('ADR-0018: an unknown provider is 404 NOT_FOUND (no reader is consulted, nothing stored)', async () => {
    const before = await callbackCount();
    const res = await post('twilio', '{}');
    expect([res.status, res.body.error.code]).toEqual([404, 'NOT_FOUND']);
    expect(await callbackCount()).toBe(before);
  });

  it('API-05: the webhook is exempt from the client-version check (no X-Client-Version header is needed)', async () => {
    const res = await post('twilio', '{}');
    expect(res.status).not.toBe(426);
  });

  it('NFR-07: failed signatures are limited per source address: past 60 a minute the answer is 429 RATE_LIMITED', async () => {
    const from = '203.0.113.77';
    const body = JSON.stringify({ status: 'delivered' });
    let last = 0;
    for (let i = 0; i < 61; i++)
      last = (await post('touchbaze', body, { 'x-touchbaze-signature': 'sha256=00' }, from)).status;
    expect(last).toBe(429);
    // Another source is not limited.
    expect((await post('touchbaze', body, { 'x-touchbaze-signature': 'sha256=00' })).status).toBe(401);
  });

  it('NFR-08 @isolation: a callback for tenant A is stored under tenant A only; tenant B reads nothing and its message is untouched', async () => {
    const a = await sentMessage(w.alpha.tenantId, w.alpha.p1, 'email', `ses-${h.ids.next()}`);
    const b = await sentMessage(w.beta.tenantId, w.beta.p1, 'email', `ses-${h.ids.next()}`);
    const res = await post(
      'ses',
      sns(sesEvent({ eventType: 'Delivery', sesMessageId: 'ses-iso', ourMessageId: a, at: new Date() })),
    );
    expect(res.status).toBe(200);
    expect(await callbackRows('message_id = $1', [b])).toEqual([]);
    const [row] = await callbackRows('message_id = $1', [a]);
    expect(row?.tenant_id).toBe(w.alpha.tenantId);
    const seen = await h.get(`/properties/${w.beta.p1}/messages/${a}`, w.beta.admin.accessToken);
    expect(seen.status).toBe(404);
  });
});

describe('OQ-333 fail closed: outside development and test a chosen provider needs its webhook settings', () => {
  const b64 = (n: number) => Buffer.alloc(32, n).toString('base64');
  const pem = () => generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const build = (over: Record<string, string>) =>
    buildServices({
      env: loadEnv({
        DATABASE_URL: h.db.url('ps_app'),
        REDIS_URL: 'redis://127.0.0.1:6399',
        AUDIT_KEK: b64(21),
        RECEIVABLES_KEK: b64(33),
        MFA_SECRET_KEY: b64(22),
        AUTH_OTP_PEPPER: b64(23),
        AUTH_JWT_PRIVATE_KEY: pem(),
        S3_ENDPOINT: 'http://127.0.0.1:9',
        S3_ACCESS_KEY_ID: 'synthetic',
        S3_SECRET_ACCESS_KEY: 'synthetic',
        NODE_ENV: 'production',
        // A15 fixture (R32 m7, OQ-389): production also needs the destination HMAC key, and `none` the email-OTP override.
        COMMUNICATIONS_DESTINATION_HMAC_KEY: b64(46),
        MESSAGING_EMAIL_OTP_DISABLED: 'true',
        ...over,
      }),
      pool: h.db.appPool,
    });

  it('OQ-333: SES chosen without SES_SNS_TOPIC_ARN, or Touchbaze without TOUCHBAZE_WEBHOOK_SECRET, refuses to start', async () => {
    await expect(build({ MESSAGING_EMAIL_PROVIDER: 'ses', SES_REGION: REGION })).rejects.toThrow(/SES_SNS_TOPIC_ARN/);
    await expect(build({ MESSAGING_WHATSAPP_PROVIDER: 'touchbaze' })).rejects.toThrow(/TOUCHBAZE_WEBHOOK_SECRET/);
  });

  it('R29 m5: outside development and test the providers are named explicitly (unset or fake refuses to start; none starts)', async () => {
    await expect(build({})).rejects.toThrow(/MESSAGING_EMAIL_PROVIDER/);
    await expect(build({ MESSAGING_EMAIL_PROVIDER: 'none' })).rejects.toThrow(/MESSAGING_WHATSAPP_PROVIDER/);
    await expect(build({ MESSAGING_EMAIL_PROVIDER: 'fake', MESSAGING_WHATSAPP_PROVIDER: 'none' })).rejects.toThrow(
      /fake/,
    );
    const none = await build({ MESSAGING_EMAIL_PROVIDER: 'none', MESSAGING_WHATSAPP_PROVIDER: 'none' });
    expect(none.services.communications.webhooks).toBeDefined();
  });

  it('R29 m6 / R30 OQ-377: a short Touchbaze secret, or NODE_TLS_REJECT_UNAUTHORIZED=0, refuses to start', async () => {
    const both = { MESSAGING_EMAIL_PROVIDER: 'none', MESSAGING_WHATSAPP_PROVIDER: 'touchbaze' };
    await expect(build({ ...both, TOUCHBAZE_WEBHOOK_SECRET: 'short-synthetic' })).rejects.toThrow(/32 bytes/);
    await expect(
      build({ ...both, TOUCHBAZE_WEBHOOK_SECRET: SECRET, TOUCHBAZE_WEBHOOK_SECRET_PREVIOUS: 'short-synthetic' }),
    ).rejects.toThrow(/TOUCHBAZE_WEBHOOK_SECRET_PREVIOUS/);
    await expect(
      build({ ...both, TOUCHBAZE_WEBHOOK_SECRET: SECRET, NODE_TLS_REJECT_UNAUTHORIZED: '0' }),
    ).rejects.toThrow(/NODE_TLS_REJECT_UNAUTHORIZED/);
  });

  it('R30 / OQ-378: with TOUCHBAZE_WEBHOOK_SECRET_PREVIOUS set, a body signed with either secret verifies (a rotation)', async () => {
    const PREVIOUS = `synthetic-tb-previous-secret-${h.ids.next()}`;
    const built = await build({
      MESSAGING_EMAIL_PROVIDER: 'none',
      MESSAGING_WHATSAPP_PROVIDER: 'touchbaze',
      TOUCHBAZE_WEBHOOK_SECRET: SECRET,
      TOUCHBAZE_WEBHOOK_SECRET_PREVIOUS: PREVIOUS,
    });
    const body = JSON.stringify({ id: `tb-${h.ids.next()}`, messageId: `tb-${h.ids.next()}`, status: 'delivered' });
    for (const secret of [SECRET, PREVIOUS, 'synthetic-neither-secret-of-thirty-two-bytes']) {
      const r = await built.services.communications.webhooks.receive(
        'touchbaze',
        { rawBody: Buffer.from(body), headers: { 'x-touchbaze-signature': signTouchbaze(secret, body) } },
        { requestId: h.ids.next(), ip: source(), userAgent: null },
      );
      expect(r.ok, secret === SECRET ? 'current' : secret === PREVIOUS ? 'previous' : 'neither').toBe(
        secret !== 'synthetic-neither-secret-of-thirty-two-bytes',
      );
    }
  });

  it('ADR-0018: an SNS region that is not an AWS region shape refuses to start', async () => {
    await expect(
      build({
        MESSAGING_EMAIL_PROVIDER: 'ses',
        MESSAGING_WHATSAPP_PROVIDER: 'none',
        SES_REGION: 'evil.s3',
        SES_SNS_TOPIC_ARN: TOPIC,
      }),
    ).rejects.toThrow(/SES_SNS_REGION/);
  });

  it('OQ-333: with the settings present it starts', async () => {
    const built = await build({
      MESSAGING_EMAIL_PROVIDER: 'ses',
      SES_REGION: REGION,
      SES_SNS_TOPIC_ARN: TOPIC,
      // A15 fixture (OQ-389): the SES sender is built at start-up outside development and test, so its settings are present.
      SES_FROM_ADDRESS: 'noreply@example.test',
      SES_ACCESS_KEY_ID: 'SYNTHETICACCESSKEY',
      SES_SECRET_ACCESS_KEY: 'synthetic-secret-access-key',
      MESSAGING_WHATSAPP_PROVIDER: 'touchbaze',
      TOUCHBAZE_WEBHOOK_SECRET: SECRET,
    });
    expect(built.services.communications.webhooks).toBeDefined();
  });
});

describe('R28 M4 the per-source limit is looked at before any certificate fetch', () => {
  it('NFR-07: once a source has failed 60 times in the minute, its next delivery is 429 without fetching a certificate', async () => {
    const from = '203.0.113.78';
    const bad = JSON.stringify({ ...JSON.parse(sns('{}')), Signature: undefined });
    for (let i = 0; i < 60; i++) expect((await post('ses', bad, {}, from)).status).toBe(401);
    const unseen = `https://sns.${REGION}.amazonaws.com/SimpleNotificationService-unseen-${h.ids.next()}.pem`;
    fetched.length = 0;
    const res = await post('ses', sns('{}', { certUrl: unseen }), {}, from);
    expect(res.status).toBe(429);
    expect(fetched).toEqual([]);
    // Another source is not limited: its delivery is verified (and fetches).
    expect((await post('ses', sns('{}', { certUrl: unseen }))).status).toBe(401);
    expect(fetched).toEqual([unseen]);
  });
});
