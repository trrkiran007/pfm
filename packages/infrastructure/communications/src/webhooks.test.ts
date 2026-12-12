import type { WebhookDelivery } from '@propsquare/application-communications';
import { createHash } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  SyntheticAuthority,
  sesEvent,
  signSnsEnvelope,
  signTouchbaze,
  type SyntheticCertificate,
} from './sns-test-kit';
import {
  CachingSnsCertificateSource,
  HttpsSnsCertificateSource,
  PinnedSnsSubscriptionConfirmer,
  ProviderWebhookReader,
  isPinnedSnsUrl,
  type SnsCertificateSource,
} from './webhooks';

/**
 * I7 slice 4 (COM-07, COM-15, ADR-0018 "Webhooks", OQ-333): the provider webhook readers. Touchbaze: an HMAC of the raw body with
 * the configured header and algorithm, compared in constant time. SES through SNS: SignatureVersion 1 and 2, the signing
 * certificate only from `https://sns.<region>.amazonaws.com/…pem`, fetched through a port and cached by URL, valid now, issued for
 * sns.amazonaws.com by a configured trust anchor (synthetic here), the configured topic only, and a replay window. Only ids, a
 * status, a code and instants come out: never an address or text.
 */
const NOW = new Date('2026-12-12T06:00:00.000Z');
const clock = { now: () => NOW };
const REGION = 'ap-south-1';
const TOPIC = 'arn:aws:sns:ap-south-1:000000000000:synthetic-ses-events';
const CERT_URL = `https://sns.${REGION}.amazonaws.com/SimpleNotificationService-synthetic.pem`;
const SECRET = 'synthetic-touchbaze-webhook-secret';
const OUR_ID = '0193a1c2-7b4e-7c1d-9f00-00000000c0de';
const DAY = 86_400_000;

let ca: SyntheticAuthority;
let leaf: SyntheticCertificate;
const fetched: string[] = [];
let certs: Map<string, string>;
const source: SnsCertificateSource = {
  pem: async (url) => {
    fetched.push(url);
    const pem = certs.get(url);
    if (!pem) throw new Error('not found');
    return pem;
  },
};

beforeAll(() => {
  ca = new SyntheticAuthority(NOW);
  leaf = ca.issue({ notBefore: new Date(NOW.getTime() - DAY), notAfter: new Date(NOW.getTime() + 30 * DAY) });
});

function reader(over: Partial<ConstructorParameters<typeof ProviderWebhookReader>[0]> = {}) {
  certs = new Map([[CERT_URL, leaf.pem]]);
  fetched.length = 0;
  return new ProviderWebhookReader({
    touchbaze: { secret: SECRET, header: 'x-touchbaze-signature', algorithm: 'sha256' },
    ses: { region: REGION, topicArn: TOPIC, maxAgeSeconds: 3600, trustAnchorsPem: [ca.pem] },
    certificates: source,
    clock,
    ...over,
  });
}

const delivery = (body: string | object, headers: Record<string, string> = {}): WebhookDelivery => ({
  rawBody: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)),
  headers,
});
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

function snsNotification(
  message: string,
  o: {
    key?: SyntheticCertificate['privateKey'];
    version?: '1' | '2';
    at?: Date;
    certUrl?: string;
    topic?: string;
    id?: string;
  } = {},
) {
  return signSnsEnvelope(
    {
      Type: 'Notification',
      MessageId: o.id ?? '8f0b7c1e-0000-4000-8000-000000000001',
      TopicArn: o.topic ?? TOPIC,
      Message: message,
      Timestamp: (o.at ?? NOW).toISOString(),
    },
    o.key ?? leaf.privateKey,
    { version: o.version, certUrl: o.certUrl ?? CERT_URL },
  );
}

const delivered = sesEvent({ eventType: 'Delivery', sesMessageId: 'ses-0001', ourMessageId: OUR_ID, at: NOW });

describe('COM-15 / OQ-333 Touchbaze webhook signature (HMAC of the raw body, constant time)', () => {
  const body = JSON.stringify({
    id: 'tb-evt-1',
    messageId: 'tb-msg-1',
    clientReference: OUR_ID,
    status: 'delivered',
    timestamp: NOW.toISOString(),
    to: '+919800000001',
  });

  it('COM-15: a body signed with the configured secret is read as one callback; the number never comes out', async () => {
    const r = await reader().read(
      'touchbaze',
      delivery(body, { 'x-touchbaze-signature': signTouchbaze(SECRET, body) }),
    );
    expect(r).toEqual({
      valid: true,
      kind: 'callbacks',
      bodyHash: sha(body),
      callbacks: [
        {
          provider: 'touchbaze',
          providerEventId: 'tb-evt-1',
          clientReference: OUR_ID,
          providerMessageId: 'tb-msg-1',
          status: 'delivered',
          errorCode: null,
          providerAt: NOW,
        },
      ],
    });
    expect(JSON.stringify(r)).not.toContain('9800000001');
  });

  it('COM-15: the bare hex digest is accepted as well; a batch of events gives one callback each', async () => {
    const batch = JSON.stringify({
      events: [
        { id: 'tb-evt-2', messageId: 'tb-msg-2', status: 'read', timestamp: NOW.toISOString() },
        { id: 'tb-evt-3', messageId: 'tb-msg-3', status: 'failed', errorCode: 'Number Not On WhatsApp' },
      ],
    });
    const hex = signTouchbaze(SECRET, batch).slice('sha256='.length);
    const r = await reader().read('touchbaze', delivery(batch, { 'x-touchbaze-signature': hex }));
    expect(r.valid && r.kind === 'callbacks' ? r.callbacks.map((c) => [c.status, c.errorCode]) : r).toEqual([
      ['read', null],
      ['failed', 'touchbaze_number_not_on_whatsapp'],
    ]);
  });

  it('NFR-13: missing header is missing_signature; a wrong secret, a changed body or a wrong algorithm is bad_signature', async () => {
    const r = reader();
    expect(await r.read('touchbaze', delivery(body))).toEqual({ valid: false, reason: 'missing_signature' });
    expect(
      await r.read('touchbaze', delivery(body, { 'x-touchbaze-signature': signTouchbaze('another-secret', body) })),
    ).toEqual({ valid: false, reason: 'bad_signature' });
    expect(
      await r.read(
        'touchbaze',
        delivery(body.replace('delivered', 'read'), { 'x-touchbaze-signature': signTouchbaze(SECRET, body) }),
      ),
    ).toEqual({ valid: false, reason: 'bad_signature' });
    expect(
      await r.read('touchbaze', delivery(body, { 'x-touchbaze-signature': signTouchbaze(SECRET, body, 'sha512') })),
    ).toEqual({ valid: false, reason: 'bad_signature' });
    expect(await r.read('touchbaze', delivery(body, { 'x-touchbaze-signature': 'sha256=zz' }))).toEqual({
      valid: false,
      reason: 'bad_signature',
    });
  });

  it('OQ-333: the header name and the algorithm come from configuration', async () => {
    const r = reader({ touchbaze: { secret: SECRET, header: 'x-signature', algorithm: 'sha512' } });
    const sig = signTouchbaze(SECRET, body, 'sha512');
    expect((await r.read('touchbaze', delivery(body, { 'x-signature': sig }))).valid).toBe(true);
    expect(await r.read('touchbaze', delivery(body, { 'x-touchbaze-signature': sig }))).toEqual({
      valid: false,
      reason: 'missing_signature',
    });
  });

  it('COM-15: a signed body that is not a callback is unreadable (400), never a signature failure', async () => {
    const junk = 'not json';
    expect(
      await reader().read('touchbaze', delivery(junk, { 'x-touchbaze-signature': signTouchbaze(SECRET, junk) })),
    ).toEqual({ valid: true, kind: 'unreadable', bodyHash: sha(junk) });
  });

  it('ADR-0018: a provider without settings is not enabled (its route answers 404)', () => {
    expect(reader({ touchbaze: null }).enabled('touchbaze')).toBe(false);
    expect(reader({ ses: null }).enabled('ses')).toBe(false);
    expect(reader().enabled('ses')).toBe(true);
  });
});

describe('COM-07 / ADR-0018 SES through SNS: signature, pinned certificate host, trust, topic and replay window', () => {
  it.each(['1', '2'] as const)(
    'COM-07: SignatureVersion %s verifies; the delivery is one callback with our id, the SES id and the event instant',
    async (version) => {
      const env = snsNotification(delivered, { version });
      const r = await reader().read('ses', delivery(env));
      expect(r).toEqual({
        valid: true,
        kind: 'callbacks',
        bodyHash: sha(JSON.stringify(env)),
        callbacks: [
          {
            provider: 'ses',
            providerEventId: '8f0b7c1e-0000-4000-8000-000000000001',
            clientReference: OUR_ID,
            providerMessageId: 'ses-0001',
            status: 'delivered',
            errorCode: null,
            providerAt: NOW,
          },
        ],
      });
      expect(JSON.stringify(r)).not.toContain('example.test');
    },
  );

  it('COM-07: a permanent bounce fails with its code; a complaint is a complaint; the address never comes out', async () => {
    const bounce = sesEvent({
      eventType: 'Bounce',
      sesMessageId: 'ses-0002',
      at: NOW,
      bounceType: 'Permanent',
      destination: 'bounced.resident@example.test',
    });
    const r = await reader().read('ses', delivery(snsNotification(bounce)));
    expect(r.valid && r.kind === 'callbacks' ? r.callbacks[0] : r).toMatchObject({
      status: 'failed',
      errorCode: 'ses_bounce_permanent',
      clientReference: null,
    });
    expect(JSON.stringify(r)).not.toContain('example.test');
    const complaint = sesEvent({ eventType: 'Complaint', sesMessageId: 'ses-0003', at: NOW });
    const c = await reader().read('ses', delivery(snsNotification(complaint, { id: 'sns-2' })));
    expect(c.valid && c.kind === 'callbacks' ? c.callbacks[0]?.status : c).toBe('complaint');
  });

  it('COM-07: the classic notification shape (notificationType) is read as well', async () => {
    const classic = JSON.stringify({
      notificationType: 'Delivery',
      mail: { timestamp: NOW.toISOString(), messageId: 'ses-0004', destination: ['x@example.test'] },
      delivery: { timestamp: NOW.toISOString() },
    });
    const r = await reader().read('ses', delivery(snsNotification(classic)));
    expect(r.valid && r.kind === 'callbacks' ? r.callbacks[0] : r).toMatchObject({
      status: 'delivered',
      providerMessageId: 'ses-0004',
    });
  });

  it('NFR-13: a changed message, a missing signature or a key that is not the certificate is rejected', async () => {
    const env = snsNotification(delivered);
    const r = reader();
    expect(await r.read('ses', delivery({ ...env, Message: env.Message!.replace('Delivery', 'Open') }))).toEqual({
      valid: false,
      reason: 'bad_signature',
    });
    const { Signature: _s, ...unsigned } = env;
    expect(await r.read('ses', delivery(unsigned))).toEqual({ valid: false, reason: 'missing_signature' });
    const other = ca.issue({ notBefore: new Date(NOW.getTime() - DAY), notAfter: new Date(NOW.getTime() + DAY) });
    expect(await r.read('ses', delivery(snsNotification(delivered, { key: other.privateKey })))).toEqual({
      valid: false,
      reason: 'bad_signature',
    });
    expect(await r.read('ses', delivery('not json'))).toEqual({ valid: false, reason: 'missing_signature' });
  });

  it('ADR-0018: a certificate URL off the pinned host is untrusted and never fetched', async () => {
    const r = reader();
    for (const url of [
      'https://sns.us-east-1.amazonaws.com/cert.pem',
      'http://sns.ap-south-1.amazonaws.com/cert.pem',
      'https://sns.ap-south-1.amazonaws.com.evil.test/cert.pem',
      'https://evil.test/sns.ap-south-1.amazonaws.com/cert.pem',
      'https://user@sns.ap-south-1.amazonaws.com/cert.pem',
      'https://sns.ap-south-1.amazonaws.com:8443/cert.pem',
      'https://sns.ap-south-1.amazonaws.com/cert.txt',
    ]) {
      expect(await r.read('ses', delivery(snsNotification(delivered, { certUrl: url }))), url).toEqual({
        valid: false,
        reason: 'untrusted_certificate',
      });
    }
    expect(fetched).toEqual([]);
  });

  it('ADR-0018: an expired, not yet valid, wrongly named or forged certificate is untrusted', async () => {
    const cases: SyntheticCertificate[] = [
      ca.issue({ notBefore: new Date(NOW.getTime() - 10 * DAY), notAfter: new Date(NOW.getTime() - DAY) }),
      ca.issue({ notBefore: new Date(NOW.getTime() + DAY), notAfter: new Date(NOW.getTime() + 10 * DAY) }),
      ca.issue({
        commonName: 'sns.evil.test',
        notBefore: new Date(NOW.getTime() - DAY),
        notAfter: new Date(NOW.getTime() + DAY),
      }),
      ca.issue({
        notBefore: new Date(NOW.getTime() - DAY),
        notAfter: new Date(NOW.getTime() + DAY),
        signWith: leaf.privateKey,
      }),
      new SyntheticAuthority(NOW).issue({
        notBefore: new Date(NOW.getTime() - DAY),
        notAfter: new Date(NOW.getTime() + DAY),
      }),
    ];
    for (const [i, cert] of cases.entries()) {
      const r = reader();
      certs.set(CERT_URL, cert.pem);
      expect(await r.read('ses', delivery(snsNotification(delivered, { key: cert.privateKey }))), String(i)).toEqual({
        valid: false,
        reason: 'untrusted_certificate',
      });
    }
  });

  it('ADR-0018: an unfetchable certificate is untrusted', async () => {
    const r = reader();
    certs.clear();
    expect(await r.read('ses', delivery(snsNotification(delivered)))).toEqual({
      valid: false,
      reason: 'untrusted_certificate',
    });
  });

  it('ADR-0018: another topic is foreign_topic; a message older than the window (a replay) or from the future is stale', async () => {
    const r = reader();
    expect(await r.read('ses', delivery(snsNotification(delivered, { topic: `${TOPIC}-other` })))).toEqual({
      valid: false,
      reason: 'foreign_topic',
    });
    expect(
      await r.read('ses', delivery(snsNotification(delivered, { at: new Date(NOW.getTime() - 3601_000) }))),
    ).toEqual({ valid: false, reason: 'stale_message' });
    expect(
      await r.read('ses', delivery(snsNotification(delivered, { at: new Date(NOW.getTime() + 600_000) }))),
    ).toEqual({ valid: false, reason: 'stale_message' });
    expect(
      (await r.read('ses', delivery(snsNotification(delivered, { at: new Date(NOW.getTime() - 3500_000) })))).valid,
    ).toBe(true);
  });

  it('ADR-0018: a subscription confirmation is read with its SubscribeURL; an unsubscribe confirmation is ignored', async () => {
    const subscribe = `https://sns.${REGION}.amazonaws.com/?Action=ConfirmSubscription&TopicArn=${encodeURIComponent(TOPIC)}&Token=synthetic`;
    const env = signSnsEnvelope(
      {
        Type: 'SubscriptionConfirmation',
        MessageId: 'sns-sub-1',
        Token: 'synthetic',
        TopicArn: TOPIC,
        Message: 'You have chosen to subscribe',
        SubscribeURL: subscribe,
        Timestamp: NOW.toISOString(),
      },
      leaf.privateKey,
      { certUrl: CERT_URL },
    );
    const r = await reader().read('ses', delivery(env));
    expect(r).toMatchObject({ valid: true, kind: 'subscription', subscribeUrl: subscribe });
    const un = signSnsEnvelope({ ...env, Type: 'UnsubscribeConfirmation' }, leaf.privateKey, { certUrl: CERT_URL });
    expect(await reader().read('ses', delivery(un))).toMatchObject({ valid: true, kind: 'ignored' });
  });

  it('COM-07: a signed notification whose message is not an SES event is unreadable', async () => {
    expect(await reader().read('ses', delivery(snsNotification('hello')))).toMatchObject({
      valid: true,
      kind: 'unreadable',
    });
  });

  it('ADR-0018: without a configured trust anchor the pinned-host certificate is trusted on its name and validity', async () => {
    const r = reader({ ses: { region: REGION, topicArn: TOPIC, maxAgeSeconds: 3600, trustAnchorsPem: [] } });
    expect((await r.read('ses', delivery(snsNotification(delivered)))).valid).toBe(true);
  });
});

describe('ADR-0018 the certificate cache, the pinned host check and the subscription confirmer', () => {
  it('ADR-0018: the certificate of one URL is fetched once (cached by URL)', async () => {
    let calls = 0;
    const cached = new CachingSnsCertificateSource({ pem: async () => (++calls, 'pem') });
    expect(await cached.pem(CERT_URL)).toBe('pem');
    expect(await cached.pem(CERT_URL)).toBe('pem');
    expect(calls).toBe(1);
  });

  it('ADR-0018: the HTTPS source refuses an unpinned URL before any request and never follows redirects', async () => {
    const seen: Array<[string, RequestInit | undefined]> = [];
    const fetchFn = (async (url: string, init?: RequestInit) => {
      seen.push([url, init]);
      return new Response('-----BEGIN CERTIFICATE-----', { status: 200 });
    }) as unknown as typeof fetch;
    const s = new HttpsSnsCertificateSource(REGION, fetchFn);
    await expect(s.pem('https://evil.test/x.pem')).rejects.toThrow();
    expect(seen).toEqual([]);
    await s.pem(CERT_URL);
    expect(seen[0]?.[0]).toBe(CERT_URL);
    expect(seen[0]?.[1]?.redirect).toBe('error');
  });

  it('ADR-0018: isPinnedSnsUrl accepts only https on sns.<region>.amazonaws.com', () => {
    expect(isPinnedSnsUrl(CERT_URL, REGION, 'certificate')).toBe(true);
    expect(
      isPinnedSnsUrl('https://sns.ap-south-1.amazonaws.com/?Action=ConfirmSubscription&Token=x', REGION, 'subscribe'),
    ).toBe(true);
    expect(isPinnedSnsUrl('https://sns.ap-south-1.amazonaws.com/?Action=Unsubscribe', REGION, 'subscribe')).toBe(false);
    expect(isPinnedSnsUrl('https://sns.ap-south-1.amazonaws.com.evil.test/x.pem', REGION, 'certificate')).toBe(false);
  });

  it('ADR-0018: the confirmer calls only a pinned ConfirmSubscription URL, without redirects', async () => {
    const seen: string[] = [];
    const fetchFn = (async (url: string, init?: RequestInit) => {
      seen.push(`${url} ${init?.redirect}`);
      return new Response('<ConfirmSubscriptionResponse/>', { status: 200 });
    }) as unknown as typeof fetch;
    const c = new PinnedSnsSubscriptionConfirmer(REGION, fetchFn);
    expect(await c.confirm('https://evil.test/?Action=ConfirmSubscription')).toBe(false);
    const good = `https://sns.${REGION}.amazonaws.com/?Action=ConfirmSubscription&TopicArn=t&Token=x`;
    expect(await c.confirm(good)).toBe(true);
    expect(seen).toEqual([`${good} error`]);
  });
});
