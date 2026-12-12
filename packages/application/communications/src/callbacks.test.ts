import type { OutboxEvent, RequestMeta } from '@propsquare/application-kernel';
import type { CallbackProvider, NormalizedCallback } from '@propsquare/domain-communications';
import type { Uuid } from '@propsquare/shared-kernel';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  BACKFILL_WAIT_ALERT,
  CommunicationsEvents,
  MESSAGING_WEBHOOK_SOURCE_FAILURES_PER_MINUTE,
  MESSAGING_WEBHOOKS_PER_MINUTE,
  MessagingWebhookService,
  RecordedWhatsAppConsent,
  UnmatchedCallbackCheck,
  WEBHOOK_UNMATCHED_ALERT,
  WEBHOOK_VERIFICATION_FAILED_ALERT,
  WEBHOOK_VERIFICATION_FAILED_METRIC,
  type CommunicationsDeliveryTx,
  type CommunicationsScope,
  type MessagingWebhookDeps,
  type ProviderCallbackRow,
  type WebhookDelivery,
  type WebhookReading,
} from './index';

/**
 * I7 slice 4 (COM-07, COM-15, ADR-0018 "Webhooks", OQ-144 pattern, OQ-333, NFR-08, NFR-13): the messaging webhook use case, the
 * unmatched-callback check and the batched consent read (R27 / OQ-374), against in-memory ports. The signature check and the
 * payload parsing are the reader's (infrastructure); the use case decides what is stored, where, and what is answered.
 */
const ID = (n: number) => `0195f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const TENANT = ID(1);
const PROPERTY = ID(3);
const MESSAGE = ID(10);
const HASH = 'b'.repeat(64);
const T0 = new Date('2026-12-12T10:00:00.000Z');
const meta: RequestMeta = { requestId: 'req-1', ip: '203.0.113.9', userAgent: null };

interface World {
  now: Date;
  seq: number;
  readings: WebhookReading[];
  readCalls: CallbackProvider[];
  enabled: Set<CallbackProvider>;
  scopes: Map<string, { tenantId: string; propertyId: string | null; messageId: string }>;
  resolves: { provider: string; clientReference: string | null; providerMessageId: string | null }[];
  stored: (ProviderCallbackRow & { tenantId: string; propertyId: string | null })[];
  unmatched: ProviderCallbackRow[];
  outbox: OutboxEvent[];
  txScopes: CommunicationsScope[];
  confirms: string[];
  hits: Map<string, number>;
  metrics: { metric: string; attrs: Record<string, string> }[];
  alerts: { name: string; attrs: Record<string, string> }[];
  overdue: { provider: CallbackProvider; count: number }[];
  overdueCalls: { before: Date; at: Date }[];
  settings: { unmatchedGraceMinutes: number; backfillWaitAlertMinutes: number } | null;
}
let w: World;

const callback = (over: Partial<NormalizedCallback> = {}): NormalizedCallback => ({
  provider: 'touchbaze',
  providerEventId: 'evt-1',
  clientReference: MESSAGE,
  providerMessageId: 'tb-msg-1',
  status: 'delivered',
  errorCode: null,
  providerAt: new Date('2026-12-12T09:59:58.000Z'),
  ...over,
});

const verified = (callbacks: NormalizedCallback[]): WebhookReading => ({
  valid: true,
  kind: 'callbacks',
  bodyHash: HASH,
  callbacks,
});

const delivery: WebhookDelivery = {
  rawBody: new TextEncoder().encode('{"synthetic":true}'),
  headers: { 'x-touchbaze-signature': 'sig' },
};

function deps(): MessagingWebhookDeps {
  const tx = (tenantId: string) =>
    ({
      outbox: { append: async (e: OutboxEvent) => void w.outbox.push(e) },
      callbacks: {
        insert: async (row: ProviderCallbackRow & { propertyId: string | null }) => {
          if (w.stored.some((s) => s.provider === row.provider && s.eventKey === row.eventKey)) return false;
          w.stored.push({ ...row, tenantId });
          return true;
        },
      },
    }) as unknown as CommunicationsDeliveryTx;
  return {
    uow: {
      run: async (scope, fn) => {
        w.txScopes.push(scope);
        return fn(tx(scope.tenantId!));
      },
    },
    ids: { next: () => ID(++w.seq) as Uuid },
    clock: { now: () => w.now },
    reader: {
      enabled: (p) => w.enabled.has(p),
      read: async (p) => {
        w.readCalls.push(p);
        return w.readings.shift() ?? { valid: false, reason: 'missing_signature' };
      },
    },
    scopes: {
      resolve: async (input) => {
        w.resolves.push({ ...input });
        return (
          (input.clientReference ? w.scopes.get(`ref:${input.clientReference}`) : undefined) ??
          (input.providerMessageId ? w.scopes.get(`${input.provider}:${input.providerMessageId}`) : undefined) ??
          null
        );
      },
    },
    unmatched: {
      record: async (row) => {
        if (w.unmatched.some((u) => u.provider === row.provider && u.eventKey === row.eventKey)) return false;
        w.unmatched.push(row);
        return true;
      },
      alertOverdue: async (before, at) => {
        w.overdueCalls.push({ before, at });
        return w.overdue;
      },
    },
    subscriptions: { confirm: async (url) => (w.confirms.push(url), true) },
    limiter: {
      hit: async (key, limit) => {
        const n = (w.hits.get(key) ?? 0) + 1;
        w.hits.set(key, n);
        return { allowed: n <= limit };
      },
    },
    monitor: {
      count: (metric, attrs) => void w.metrics.push({ metric, attrs: { ...attrs } }),
      alert: (name, attrs) => void w.alerts.push({ name, attrs: { ...attrs } }),
    },
    settings: { get: async () => w.settings ?? { unmatchedGraceMinutes: 15, backfillWaitAlertMinutes: 30 } },
  };
}

beforeEach(() => {
  w = {
    now: T0,
    seq: 100,
    readings: [],
    readCalls: [],
    enabled: new Set(['touchbaze', 'ses']),
    scopes: new Map([[`ref:${MESSAGE}`, { tenantId: TENANT, propertyId: PROPERTY, messageId: MESSAGE }]]),
    resolves: [],
    stored: [],
    unmatched: [],
    outbox: [],
    txScopes: [],
    confirms: [],
    hits: new Map(),
    metrics: [],
    alerts: [],
    overdue: [],
    overdueCalls: [],
    settings: null,
  };
});

describe('COM-07 / OQ-333 POST /webhooks/messaging/{provider}: provider and signature', () => {
  it('COM-07: an unknown provider is 404 NOT_FOUND before anything is read; it counts against the source', async () => {
    const s = new MessagingWebhookService(deps());
    for (const p of ['smtp', 'meta', '', 'TOUCHBAZE']) {
      const r = await s.receive(p, delivery, meta);
      expect(r).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    }
    expect(w.readCalls).toEqual([]);
    expect(w.hits.get(`messaging-webhook-source:${meta.ip}`)).toBe(4);
  });

  it('OQ-333: a provider that is not enabled here is 404 (fail closed) and nothing is read', async () => {
    w.enabled.delete('ses');
    const r = await new MessagingWebhookService(deps()).receive('ses', delivery, meta);
    expect(r).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(w.readCalls).toEqual([]);
  });

  it('NFR-13: a bad or missing signature is 401 MESSAGING_WEBHOOK_SIGNATURE_INVALID: no row, counted and alerted (ids only)', async () => {
    const s = new MessagingWebhookService(deps());
    for (const reason of ['missing_signature', 'bad_signature', 'untrusted_certificate', 'stale_message'] as const) {
      w.readings.push({ valid: false, reason });
      const r = await s.receive('touchbaze', delivery, meta);
      expect(r).toMatchObject({ ok: false, error: { code: 'MESSAGING_WEBHOOK_SIGNATURE_INVALID' } });
    }
    expect(w.stored).toEqual([]);
    expect(w.unmatched).toEqual([]);
    expect(w.outbox).toEqual([]);
    expect(w.txScopes).toEqual([]);
    expect(w.resolves).toEqual([]);
    expect(w.metrics.filter((m) => m.metric === WEBHOOK_VERIFICATION_FAILED_METRIC)).toHaveLength(4);
    expect(w.alerts.filter((a) => a.name === WEBHOOK_VERIFICATION_FAILED_ALERT)).toHaveLength(4);
    expect(w.alerts[0]!.attrs).toEqual({ provider: 'touchbaze', reason: 'missing_signature' });
  });

  it('NFR-07: failures are limited per source address: past the limit the answer is 429 RATE_LIMITED', async () => {
    const s = new MessagingWebhookService(deps());
    let last: Awaited<ReturnType<MessagingWebhookService['receive']>> | null = null;
    for (let i = 0; i <= MESSAGING_WEBHOOK_SOURCE_FAILURES_PER_MINUTE; i++) {
      w.readings.push({ valid: false, reason: 'bad_signature' });
      last = await s.receive('touchbaze', delivery, meta);
    }
    expect(last).toMatchObject({ ok: false, error: { code: 'RATE_LIMITED' } });
    // Another source is not limited by this one.
    w.readings.push({ valid: false, reason: 'bad_signature' });
    const other = await s.receive('touchbaze', delivery, { ...meta, ip: '198.51.100.7' });
    expect(other).toMatchObject({ ok: false, error: { code: 'MESSAGING_WEBHOOK_SIGNATURE_INVALID' } });
  });

  it('NFR-07: verified deliveries are limited per provider (a flood is 429, nothing stored past the limit)', async () => {
    const s = new MessagingWebhookService(deps());
    w.hits.set('messaging-webhook:touchbaze', MESSAGING_WEBHOOKS_PER_MINUTE);
    w.readings.push(verified([callback()]));
    const r = await s.receive('touchbaze', delivery, meta);
    expect(r).toMatchObject({ ok: false, error: { code: 'RATE_LIMITED' } });
    expect(w.stored).toEqual([]);
  });

  it('COM-07: a verified body that is not a callback the provider documents is 400 VALIDATION_FAILED and stores nothing', async () => {
    w.readings.push({ valid: true, kind: 'unreadable', bodyHash: HASH });
    const r = await new MessagingWebhookService(deps()).receive('touchbaze', delivery, meta);
    expect(r).toMatchObject({ ok: false, error: { code: 'VALIDATION_FAILED' } });
    expect(w.stored).toEqual([]);
    expect(w.unmatched).toEqual([]);
  });
});

describe('COM-07 / ADR-0018 a verified callback: projection, tenant lookup and outbox', () => {
  it('ADR-0018: matched by our message id: stored under that tenant with its outbox event in one transaction; 200', async () => {
    w.readings.push(verified([callback()]));
    const r = await new MessagingWebhookService(deps()).receive('touchbaze', delivery, meta);
    expect(r).toEqual({ ok: true, value: { received: 1 } });
    expect(w.resolves).toEqual([{ provider: 'touchbaze', clientReference: MESSAGE, providerMessageId: 'tb-msg-1' }]);
    expect(w.txScopes).toEqual([{ tenantId: TENANT, propertyId: PROPERTY, userId: null }]);
    expect(w.stored).toHaveLength(1);
    const row = w.stored[0]!;
    // OQ-144 pattern: the projection holds ids, a status, a code, instants and a hash; nothing else.
    expect(Object.keys(row).sort()).toEqual(
      [
        'bodyHash',
        'clientReference',
        'errorCode',
        'eventKey',
        'id',
        'messageId',
        'propertyId',
        'provider',
        'providerAt',
        'providerMessageId',
        'receivedAt',
        'status',
        'tenantId',
      ].sort(),
    );
    expect(row).toMatchObject({
      tenantId: TENANT,
      propertyId: PROPERTY,
      messageId: MESSAGE,
      provider: 'touchbaze',
      eventKey: 'id:evt-1',
      status: 'delivered',
      bodyHash: HASH,
      receivedAt: T0,
    });
    expect(w.outbox).toEqual([
      {
        type: CommunicationsEvents.ProviderCallbackReceived,
        tenantId: TENANT,
        propertyId: PROPERTY,
        aggregateId: row.id,
        payload: { callbackId: row.id, messageId: MESSAGE },
      },
    ]);
  });

  it('ADR-0018: without an echoed reference it is matched by the provider message id', async () => {
    w.scopes.set('ses:ses-msg-9', { tenantId: TENANT, propertyId: null, messageId: MESSAGE });
    w.readings.push(
      verified([
        callback({ provider: 'ses', clientReference: null, providerMessageId: 'ses-msg-9', providerEventId: null }),
      ]),
    );
    const r = await new MessagingWebhookService(deps()).receive('ses', delivery, meta);
    expect(r).toEqual({ ok: true, value: { received: 1 } });
    expect(w.stored[0]).toMatchObject({ messageId: MESSAGE, eventKey: `sha256:${HASH}`, propertyId: null });
    expect(w.txScopes).toEqual([{ tenantId: TENANT, propertyId: null, userId: null }]);
  });

  it('BR-COM-02: the same event delivered again is stored once and writes one outbox event; still 200', async () => {
    const s = new MessagingWebhookService(deps());
    w.readings.push(verified([callback()]), verified([callback()]));
    expect(await s.receive('touchbaze', delivery, meta)).toEqual({ ok: true, value: { received: 1 } });
    expect(await s.receive('touchbaze', delivery, meta)).toEqual({ ok: true, value: { received: 1 } });
    expect(w.stored).toHaveLength(1);
    expect(w.outbox).toHaveLength(1);
  });

  it('ADR-0018: a callback no message matches yet is kept as unmatched (no tenant, no transaction, no event); 200', async () => {
    w.readings.push(verified([callback({ clientReference: null, providerMessageId: 'tb-early' })]));
    const r = await new MessagingWebhookService(deps()).receive('touchbaze', delivery, meta);
    expect(r).toEqual({ ok: true, value: { received: 1 } });
    expect(w.txScopes).toEqual([]);
    expect(w.outbox).toEqual([]);
    expect(w.unmatched).toHaveLength(1);
    expect(w.unmatched[0]).toMatchObject({ messageId: null, providerMessageId: 'tb-early', eventKey: 'id:evt-1' });
    expect(w.metrics).toContainEqual({
      metric: 'messaging_callback',
      attrs: { provider: 'touchbaze', matched: 'false' },
    });
  });

  it('ADR-0018: a client reference that is not a UUID is not looked up as one (only the provider id is used)', async () => {
    w.readings.push(verified([callback({ clientReference: 'not-a-uuid', providerMessageId: 'tb-x' })]));
    await new MessagingWebhookService(deps()).receive('touchbaze', delivery, meta);
    expect(w.resolves).toEqual([{ provider: 'touchbaze', clientReference: null, providerMessageId: 'tb-x' }]);
  });

  it('ADR-0018: an SNS subscription confirmation is confirmed through the port; nothing is stored', async () => {
    const url = 'https://sns.ap-south-1.amazonaws.com/?Action=ConfirmSubscription&TopicArn=x&Token=y';
    w.readings.push({ valid: true, kind: 'subscription', bodyHash: HASH, subscribeUrl: url });
    const r = await new MessagingWebhookService(deps()).receive('ses', delivery, meta);
    expect(r).toEqual({ ok: true, value: { received: 0 } });
    expect(w.confirms).toEqual([url]);
    expect(w.stored).toEqual([]);
    expect(w.unmatched).toEqual([]);
  });

  it('ADR-0018: a verified message that is not a status (an unsubscribe confirmation) is acknowledged and ignored', async () => {
    w.readings.push({ valid: true, kind: 'ignored', bodyHash: HASH });
    const r = await new MessagingWebhookService(deps()).receive('ses', delivery, meta);
    expect(r).toEqual({ ok: true, value: { received: 0 } });
    expect(w.stored).toEqual([]);
  });
});

describe('ADR-0018 the unmatched-callback check (grace period on the simulated clock)', () => {
  it('ADR-0018: callbacks still unmatched after the stored grace period are alerted once per provider with their count', async () => {
    w.settings = { unmatchedGraceMinutes: 20, backfillWaitAlertMinutes: 30 };
    w.overdue = [
      { provider: 'touchbaze', count: 2 },
      { provider: 'ses', count: 1 },
    ];
    const r = await new UnmatchedCallbackCheck(deps()).run();
    expect(r).toEqual({ alerted: 3 });
    expect(w.overdueCalls).toEqual([{ before: new Date('2026-12-12T09:40:00.000Z'), at: T0 }]);
    expect(w.alerts).toEqual([
      { name: WEBHOOK_UNMATCHED_ALERT, attrs: { provider: 'touchbaze', count: '2' } },
      { name: WEBHOOK_UNMATCHED_ALERT, attrs: { provider: 'ses', count: '1' } },
    ]);
  });

  it('ADR-0018: nothing overdue raises nothing; the default grace is 15 minutes when the stored value is unusable', async () => {
    w.settings = { unmatchedGraceMinutes: 0, backfillWaitAlertMinutes: 30 };
    const r = await new UnmatchedCallbackCheck(deps()).run();
    expect(r).toEqual({ alerted: 0 });
    expect(w.overdueCalls[0]!.before).toEqual(new Date('2026-12-12T09:45:00.000Z'));
    expect(w.alerts).toEqual([]);
  });
});

describe('R27 / OQ-374 the consent check reads the members of all users in one batched residency read', () => {
  it('OQ-374: consentedUsers asks residency once for the whole list and counts a member consent for its user', async () => {
    const U1 = ID(51);
    const U2 = ID(52);
    const U3 = ID(53);
    const M2 = ID(62);
    const calls: { kind: string; userIds?: readonly string[] }[] = [];
    const consented: string[][] = [];
    const consent = new RecordedWhatsAppConsent({
      uow: {
        run: async (_s, fn) =>
          fn({
            consent: {
              consented: async (rs: readonly { kind: string; id: string }[]) => {
                consented.push(rs.map((r) => `${r.kind}:${r.id}`));
                return new Set([U1, M2].filter((id) => rs.some((r) => r.id === id)));
              },
            },
          } as never),
      },
      members: {
        memberIdForUser: async () => {
          calls.push({ kind: 'single' });
          return null;
        },
        memberIdsForUsers: async ({ userIds }) => {
          calls.push({ kind: 'batch', userIds });
          return new Map([[U2, M2]]);
        },
      },
    });
    const out = await consent.consentedUsers(TENANT, [U1, U2, U3, U1], PROPERTY);
    expect([...out].sort()).toEqual([U1, U2].sort());
    expect(calls).toEqual([{ kind: 'batch', userIds: [U1, U2, U3] }]);
    expect(consented).toEqual([[`user:${U1}`, `user:${U2}`, `user:${U3}`, `member:${M2}`]]);
  });

  it('OQ-374: without a property no member is read at all', async () => {
    const calls: string[] = [];
    const consent = new RecordedWhatsAppConsent({
      uow: { run: async (_s, fn) => fn({ consent: { consented: async () => new Set<string>() } } as never) },
      members: {
        memberIdForUser: async () => (calls.push('single'), null),
        memberIdsForUsers: async () => (calls.push('batch'), new Map()),
      },
    });
    await consent.consentedUsers(TENANT, [ID(51)], null);
    expect(calls).toEqual([]);
  });
});

describe('R26 / OQ-371 the backfill-wait alert name', () => {
  it('OQ-371: the ops alert is notification_backfill_wait', () => {
    expect(BACKFILL_WAIT_ALERT).toBe('notification_backfill_wait');
  });
});
