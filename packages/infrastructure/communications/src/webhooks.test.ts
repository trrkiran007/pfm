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
        // A15 (R28 M2): the code is now a short token (a free-text code becomes touchbaze_failed, tested below).
        { id: 'tb-evt-3', messageId: 'tb-msg-3', status: 'failed', errorCode: 'NUMBER_NOT_ON_WHATSAPP' },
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

describe('COM-15 / ADR-0018 webhook readers (contract-tester additions, slice 4)', () => {
  it('COM-15: a signed Touchbaze batch with no events is unreadable (400), never an empty success', async () => {
    const empty = JSON.stringify({ events: [] });
    expect(
      await reader().read('touchbaze', delivery(empty, { 'x-touchbaze-signature': signTouchbaze(SECRET, empty) })),
    ).toEqual({ valid: true, kind: 'unreadable', bodyHash: sha(empty) });
  });
});

describe('COM-07 / ADR-0018 SNS signature versions (contract-tester additions, slice 4)', () => {
  it('ADR-0018: only SignatureVersion 1 and 2 are accepted; a v2 signature relabelled as version 3 is refused', async () => {
    const env = snsNotification(delivered, { version: '2' });
    expect(await reader().read('ses', delivery({ ...env, SignatureVersion: '3' }))).toEqual({
      valid: false,
      reason: 'missing_signature',
    });
  });
});

describe('ADR-0018 the pinned host needs a real region shape (contract-tester additions, slice 4)', () => {
  it('ADR-0018: a configured region that is not an AWS region shape pins nothing (sns.<bucket>.s3.amazonaws.com is an S3 bucket host)', () => {
    expect(isPinnedSnsUrl('https://sns.evil.s3.amazonaws.com/x.pem', 'evil.s3', 'certificate')).toBe(false);
    expect(
      isPinnedSnsUrl('https://sns.evil.s3.amazonaws.com/?Action=ConfirmSubscription', 'evil.s3', 'subscribe'),
    ).toBe(false);
    expect(isPinnedSnsUrl('https://sns.ap-south-1.amazonaws.com/x.pem', 'ap-south-1', 'certificate')).toBe(true);
  });
});

describe('ADR-0018 the SNS signing certificate is a leaf (contract-tester additions, slice 4)', () => {
  it('ADR-0018: a CA certificate named sns.amazonaws.com, valid and issued by the anchor, is untrusted (not a leaf)', async () => {
    const caCert = ca.issue({
      notBefore: new Date(NOW.getTime() - DAY),
      notAfter: new Date(NOW.getTime() + DAY),
      ca: true,
    });
    const r = reader();
    certs.set(CERT_URL, caCert.pem);
    expect(await r.read('ses', delivery(snsNotification(delivered, { key: caCert.privateKey })))).toEqual({
      valid: false,
      reason: 'untrusted_certificate',
    });
  });
});

describe('ADR-0018 SNS replay window needs a timestamp (contract-tester additions, slice 4)', () => {
  it('ADR-0018: a signed notification without a Timestamp (or with an unreadable one) is stale, never accepted', async () => {
    for (const ts of [undefined, 'not-a-time']) {
      const fields: Record<string, string> = {
        Type: 'Notification',
        MessageId: '8f0b7c1e-0000-4000-8000-0000000000ts',
        TopicArn: TOPIC,
        Message: delivered,
      };
      if (ts) fields.Timestamp = ts;
      const env = signSnsEnvelope(fields, leaf.privateKey, { certUrl: CERT_URL });
      expect(await reader().read('ses', delivery(env)), String(ts)).toEqual({ valid: false, reason: 'stale_message' });
    }
  });
});

describe('COM-07 the SNS string to sign (contract-tester additions, slice 4)', () => {
  it('COM-07: a notification with a Subject is signed over the Subject too (verifies as SNS signs it)', async () => {
    const env = signSnsEnvelope(
      {
        Type: 'Notification',
        MessageId: '8f0b7c1e-0000-4000-8000-0000000000s1',
        Subject: 'Amazon SES Email Event Notification',
        TopicArn: TOPIC,
        Message: delivered,
        Timestamp: NOW.toISOString(),
      },
      leaf.privateKey,
      { certUrl: CERT_URL },
    );
    expect((await reader().read('ses', delivery(env))).valid).toBe(true);
  });

  it('NFR-13: a signed field sent with another JSON type (a number for a string) does not verify', async () => {
    const env = signSnsEnvelope(
      {
        Type: 'Notification',
        MessageId: '12345',
        TopicArn: TOPIC,
        Message: delivered,
        Timestamp: NOW.toISOString(),
      },
      leaf.privateKey,
      { certUrl: CERT_URL },
    );
    expect(await reader().read('ses', delivery({ ...env, MessageId: 12345 }))).toEqual({
      valid: false,
      reason: 'bad_signature',
    });
  });
});

describe('ADR-0018 the provider instant of an SES event (contract-tester additions, slice 4)', () => {
  it('ADR-0018: the callback carries the SES event instant (used for ordering), not the later SNS publish instant', async () => {
    const eventAt = new Date(NOW.getTime() - 90_000);
    const msg = sesEvent({ eventType: 'Delivery', sesMessageId: 'ses-at', ourMessageId: OUR_ID, at: eventAt });
    const r = await reader().read('ses', delivery(snsNotification(msg, { at: NOW })));
    expect(r.valid && r.kind === 'callbacks' ? r.callbacks[0]?.providerAt : r).toEqual(eventAt);
  });
});

describe('ADR-0018 certificate source, cache and confirmer edges (contract-tester additions, slice 4)', () => {
  it('ADR-0018 / R28 M4: a failed certificate fetch is cached for 5 minutes per URL (no refetch storm), then fetched again', async () => {
    let calls = 0;
    let now = NOW.getTime();
    const cached = new CachingSnsCertificateSource(
      {
        pem: async () => {
          calls += 1;
          if (calls === 1) throw new Error('temporarily unavailable');
          return 'pem';
        },
      },
      32,
      () => now,
    );
    await expect(cached.pem(CERT_URL)).rejects.toThrow();
    await expect(cached.pem(CERT_URL)).rejects.toThrow();
    expect(calls).toBe(1);
    now += 5 * 60_000 + 1;
    expect(await cached.pem(CERT_URL)).toBe('pem');
    expect(calls).toBe(2);
  });

  it('ADR-0018: the cache is bounded (the oldest URL is evicted past the maximum)', async () => {
    const seen: string[] = [];
    const cached = new CachingSnsCertificateSource({ pem: async (u) => (seen.push(u), 'pem') }, 2);
    for (const u of ['a', 'b', 'c', 'a']) await cached.pem(`https://sns.${REGION}.amazonaws.com/${u}.pem`);
    expect(seen.map((u) => u.slice(-5))).toEqual(['a.pem', 'b.pem', 'c.pem', 'a.pem']);
  });

  it('ADR-0018: the HTTPS source refuses an error status and an oversized body', async () => {
    const answer = { status: 200, body: '-----BEGIN CERTIFICATE-----' };
    const fetchFn = (async () => new Response(answer.body, { status: answer.status })) as unknown as typeof fetch;
    const s = new HttpsSnsCertificateSource(REGION, fetchFn);
    answer.status = 404;
    await expect(s.pem(CERT_URL)).rejects.toThrow();
    answer.status = 200;
    answer.body = `-----BEGIN CERTIFICATE-----${'A'.repeat(17 * 1024)}`;
    await expect(s.pem(CERT_URL)).rejects.toThrow();
  });

  it('ADR-0018: a ConfirmSubscription answered with an error status is not confirmed', async () => {
    const fetchFn = (async () => new Response('denied', { status: 403 })) as unknown as typeof fetch;
    const c = new PinnedSnsSubscriptionConfirmer(REGION, fetchFn);
    expect(await c.confirm(`https://sns.${REGION}.amazonaws.com/?Action=ConfirmSubscription&TopicArn=t&Token=x`)).toBe(
      false,
    );
  });

  it('NFR-13: a signed envelope of a type SNS does not document is a signature failure, not an ignored delivery', async () => {
    const env = signSnsEnvelope(
      { Type: 'Unknown', MessageId: 'sns-x', TopicArn: TOPIC, Message: 'x', Timestamp: NOW.toISOString() },
      leaf.privateKey,
      { certUrl: CERT_URL },
    );
    expect(await reader().read('ses', delivery(env))).toEqual({ valid: false, reason: 'bad_signature' });
  });
});

describe('COM-15 / CLAUDE.md 10 (defect F2) a Touchbaze failure reason never carries the number into the stored code', () => {
  it('COM-15: a failed status whose free-text reason names the recipient number yields a code without that number', async () => {
    const failed = JSON.stringify({
      id: 'tb-evt-pii',
      messageId: 'tb-msg-pii',
      status: 'failed',
      reason: 'Recipient +919800000001 is not a WhatsApp user',
    });
    const r = await reader().read(
      'touchbaze',
      delivery(failed, { 'x-touchbaze-signature': signTouchbaze(SECRET, failed) }),
    );
    expect(r.valid && r.kind === 'callbacks' ? r.callbacks.map((c) => c.status) : r).toEqual(['failed']);
    // Today the code is `touchbaze_recipient_919800000001_is_not_a_whatsapp_user`: stored in provider_callback.error_code and,
    // through applyCallback, in message.failure_code and message_event.code (both visible in the delivery log).
    expect(JSON.stringify(r)).not.toContain('9800000001');
  });
});

describe('R28 M2 the Touchbaze failure code reads errorCode only', () => {
  it('COM-15: a synthetic number in errorCode, or free text there, is touchbaze_failed; the reason is never read', async () => {
    const batch = JSON.stringify({
      events: [
        { id: 'tb-n1', messageId: 'tb-m1', status: 'failed', errorCode: 'to_919800000001' },
        { id: 'tb-n2', messageId: 'tb-m2', status: 'failed', errorCode: 'Number +91 9800000001 invalid' },
        { id: 'tb-n3', messageId: 'tb-m3', status: 'failed', reason: 'recipient_blocked' },
        { id: 'tb-n4', messageId: 'tb-m4', status: 'failed', errorCode: 'RECIPIENT_BLOCKED', reason: '+919800000001' },
      ],
    });
    const r = await reader().read(
      'touchbaze',
      delivery(batch, { 'x-touchbaze-signature': signTouchbaze(SECRET, batch) }),
    );
    expect(r.valid && r.kind === 'callbacks' ? r.callbacks.map((c) => c.errorCode) : r).toEqual([
      'touchbaze_failed',
      'touchbaze_failed',
      'touchbaze_failed',
      'touchbaze_recipient_blocked',
    ]);
    expect(JSON.stringify(r)).not.toMatch(/9800000001/);
  });
});

describe('R29 m7 a Touchbaze delivery carries at most 100 events', () => {
  it('COM-15: 100 events are read; 101 are unreadable (400)', async () => {
    const of = (n: number) =>
      JSON.stringify({
        events: Array.from({ length: n }, (_, i) => ({ id: `tb-c${i}`, messageId: `tb-m${i}`, status: 'sent' })),
      });
    const ok = of(100);
    const r = await reader().read('touchbaze', delivery(ok, { 'x-touchbaze-signature': signTouchbaze(SECRET, ok) }));
    expect(r.valid && r.kind === 'callbacks' ? r.callbacks.length : r).toBe(100);
    const over = of(101);
    expect(
      await reader().read('touchbaze', delivery(over, { 'x-touchbaze-signature': signTouchbaze(SECRET, over) })),
    ).toEqual({ valid: true, kind: 'unreadable', bodyHash: sha(over) });
  });
});

describe('R29 m6 / OQ-378 a previous Touchbaze secret is accepted during rotation', () => {
  it('OQ-378: a body signed with the previous secret verifies; one signed with neither does not', async () => {
    const r = reader({
      touchbaze: {
        secret: SECRET,
        previousSecret: 'synthetic-touchbaze-previous-secret',
        header: 'x-touchbaze-signature',
        algorithm: 'sha256',
      },
    });
    const body = JSON.stringify({ id: 'tb-rot', messageId: 'tb-rot-m', status: 'sent' });
    expect(
      (
        await r.read(
          'touchbaze',
          delivery(body, { 'x-touchbaze-signature': signTouchbaze('synthetic-touchbaze-previous-secret', body) }),
        )
      ).valid,
    ).toBe(true);
    expect(
      await r.read('touchbaze', delivery(body, { 'x-touchbaze-signature': signTouchbaze('another-secret', body) })),
    ).toEqual({ valid: false, reason: 'bad_signature' });
  });
});

describe('R28 M5 callbacks of untracked sends are left out and counted', () => {
  it('ADR-0018: a Touchbaze event whose reference is untracked is skipped; the others are read', async () => {
    const batch = JSON.stringify({
      events: [
        { id: 'tb-u1', messageId: 'tb-um1', clientReference: `untracked-${OUR_ID}`, status: 'delivered' },
        { id: 'tb-u2', messageId: 'tb-um2', clientReference: OUR_ID, status: 'delivered' },
      ],
    });
    const r = await reader().read(
      'touchbaze',
      delivery(batch, { 'x-touchbaze-signature': signTouchbaze(SECRET, batch) }),
    );
    expect(r.valid && r.kind === 'callbacks' ? [r.untracked, r.callbacks.map((c) => c.providerEventId)] : r).toEqual([
      1,
      ['tb-u2'],
    ]);
  });

  it('ADR-0018: an SES event tagged ps_kind=untracked is skipped (no callback, counted)', async () => {
    const msg = sesEvent({
      eventType: 'Delivery',
      sesMessageId: 'ses-untracked',
      ourMessageId: `untracked-${OUR_ID}`,
      at: NOW,
      tags: { ps_kind: ['untracked'] },
    });
    const r = await reader().read('ses', delivery(snsNotification(msg)));
    expect(r.valid && r.kind === 'callbacks' ? [r.untracked, r.callbacks] : r).toEqual([1, []]);
  });
});

describe('R30 / OQ-377 SignatureVersion 1 can be refused (refused by default in production)', () => {
  it('OQ-377: with acceptSignatureV1 false a v1 envelope is a signature failure; v2 still verifies', async () => {
    const r = reader({
      ses: {
        region: REGION,
        topicArn: TOPIC,
        maxAgeSeconds: 3600,
        trustAnchorsPem: [ca.pem],
        acceptSignatureV1: false,
      },
    });
    expect(await r.read('ses', delivery(snsNotification(delivered, { version: '1' })))).toEqual({
      valid: false,
      reason: 'missing_signature',
    });
    expect((await r.read('ses', delivery(snsNotification(delivered, { version: '2' })))).valid).toBe(true);
  });
});

describe('R30 / OQ-376 SES open and click events', () => {
  const open = sesEvent({ eventType: 'Open', sesMessageId: 'ses-open', ourMessageId: OUR_ID, at: NOW });

  it('OQ-376: with open/click tracking on, an Open is read', async () => {
    const r = await reader().read('ses', delivery(snsNotification(open)));
    expect(r.valid && r.kind === 'callbacks' ? r.callbacks.map((c) => c.status) : r).toEqual(['read']);
  });

  it('OQ-376: with tracking off (the launch configuration) an Open or a Click is ignored, never a status', async () => {
    const r = reader({
      ses: { region: REGION, topicArn: TOPIC, maxAgeSeconds: 3600, trustAnchorsPem: [ca.pem], openClickAsRead: false },
    });
    const click = sesEvent({ eventType: 'Click', sesMessageId: 'ses-click', ourMessageId: OUR_ID, at: NOW });
    const env = snsNotification(open);
    expect(await r.read('ses', delivery(env))).toEqual({
      valid: true,
      kind: 'ignored',
      bodyHash: sha(JSON.stringify(env)),
    });
    expect((await r.read('ses', delivery(snsNotification(click)))).valid && true).toBe(true);
    expect(await r.read('ses', delivery(snsNotification(click)))).toMatchObject({ kind: 'ignored' });
  });
});

describe('ADR-0018 the synthetic test kit is not part of the production package (tester observation)', () => {
  it('ADR-0018: the package index exports no test kit (it has its own test-only entry)', async () => {
    const prod = (await import('./index.js')) as Record<string, unknown>;
    for (const name of ['SyntheticAuthority', 'signSnsEnvelope', 'sesEvent', 'signTouchbaze'])
      expect(prod[name], name).toBeUndefined();
    // The import loads the whole package index (drizzle, the AWS SDK, BullMQ): instant warm, about 8 s cold on the CI runner.
  }, 60_000);
});
