import {
  MessagingWebhookService,
  PREFERENCE_BACKFILL_CONSUMER,
  type NoticeRequestInput,
  type WebhookReading,
} from '@propsquare/application-communications';
import type { EventEnvelope } from '@propsquare/contracts';
import {
  FakeEmailChannel,
  FakeWhatsAppChannel,
  PgCallbackScopeResolver,
  PgCommunicationsDeliveryUnitOfWork,
  PgCommunicationsOpsSettings,
} from '@propsquare/infrastructure-communications';
import { UuidV7Generator, type ScheduleQueue } from '@propsquare/platform';
import type { Clock } from '@propsquare/shared-kernel';
import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildDispatcher, communicationsWorkerPorts, type WorkerDeps } from '../src/composition/build';
import {
  backfillJobIdOf,
  CALLBACK_PURGE_JOB,
  communicationsScheduledJobs,
  WEBHOOK_UNMATCHED_CHECK_JOB,
} from '../src/communications/jobs';
import { seedTenant } from './support/bookings';
import { startWorkerDb, type WorkerDb } from './support/db';
import { workerDeps } from './support/deps';

/**
 * I7 slice 4 (COM-07, ADR-0018 "Webhooks", R26 / OQ-371, NFR-08) through the real worker: a callback the webhook stored is applied
 * by the worker's consumer of `communications.provider-callback.received.v1` under the event's tenant (forward-only, once); a job
 * naming another tenant changes nothing (@isolation); the unmatched check is a platform job alerting on the stored grace period;
 * a deferred intake asks the queue to replace a failed backfill job, and alerts when the notice waited past the stored threshold.
 */
let db: WorkerDb;
const ids = new UuidV7Generator();
const kek = randomBytes(32);
let now = new Date('2026-12-12T04:30:00.000Z');
const clock: Clock = { now: () => now };
const UNIT = ids.next();
const alerts: Array<{ name: string; attrs: Record<string, string> }> = [];

beforeAll(async () => {
  db = await startWorkerDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const boundary = {
  properties: {
    facts: async (_t: string, list: readonly string[]) =>
      list.map((id) => ({
        id,
        name: 'Synthetic Meadows',
        status: 'active',
        timezone: 'Asia/Kolkata',
        notificationTypes: ['invoice_posted'],
      })),
  },
  plans: { enabledChannels: async () => ['in_app', 'email'], monthlyNotificationLimit: async () => null },
  members: {
    getMembers: async (_t: string, _p: string, list: readonly string[]) =>
      list.map((id) => ({
        id,
        name: 'Synthetic Resident',
        email: 'cb.resident@example.test',
        mobile: null,
        status: 'active',
      })),
  },
  display: {
    invoices: async (_t: string, _p: string, list: readonly string[]) =>
      list.map((id) => ({
        id,
        number: 'SY/2026-27/000077',
        totalMinor: '100000',
        balanceMinor: '100000',
        dueDate: '2026-12-20',
        unitId: UNIT,
      })),
    receipts: async () => [],
    payments: async () => [],
    bookings: async () => [],
    unitCodes: async (_t: string, _p: string, list: readonly string[]) =>
      new Map(list.map((id) => [id, 'A-101'] as const)),
    tenantName: async () => 'Synthetic Estates',
  },
};

function harness(backfillQueue?: ScheduleQueue) {
  const deps: WorkerDeps = {
    ...workerDeps(db, kek),
    // R28 M1 / R29 nit: the platform jobs (re-match, alert, purge) call their definer functions as ps_system.
    systemPool: db.systemPool,
    clock,
    messaging: { email: new FakeEmailChannel(), whatsapp: new FakeWhatsAppChannel() },
    deliveryQueries: boundary,
    jitter: () => 0,
    sagaMonitor: { count: () => undefined, alert: (name, attrs) => void alerts.push({ name, attrs: { ...attrs } }) },
    ...(backfillQueue ? { backfillQueue } : {}),
  };
  return { deps, dispatcher: buildDispatcher(deps), ports: communicationsWorkerPorts(deps) };
}

async function backfilledTenant(): Promise<string> {
  const tenant = await seedTenant(db);
  await db.superPool.query(
    `INSERT INTO communications.inbox_event (consumer, event_id, tenant_id) VALUES ($1, $2, $2)`,
    [PREFERENCE_BACKFILL_CONSUMER, tenant],
  );
  return tenant;
}

const request = (tenantId: string, propertyId: string, occurredAt?: Date): NoticeRequestInput => {
  const eventId = ids.next();
  return {
    eventId,
    eventType: 'receivables.notification.requested.v1',
    tenantId,
    propertyId,
    ...(occurredAt ? { occurredAt } : {}),
    request: {
      templateKey: 'receivables.invoice.issued',
      idempotencyKey: eventId,
      recipient: { kind: 'member', memberId: ids.next() },
      channel: 'email',
      unitId: null,
      data: { invoiceId: ids.next(), dueDate: '2026-12-20', totalMinor: '100000' },
    },
  };
};

async function sentEmail(h: ReturnType<typeof harness>, tenantId: string, propertyId: string): Promise<string> {
  const r = request(tenantId, propertyId);
  await h.ports.intake.handle(r);
  const [m] = (
    await db.superPool.query<{ id: string }>(
      `SELECT id FROM communications.message WHERE source_event_id = $1 AND channel = 'email'`,
      [r.eventId],
    )
  ).rows;
  await h.ports.dispatch.dispatch({ tenantId, propertyId, messageId: m!.id });
  return m!.id;
}

/** The webhook use case as the API binds it, with a reader that hands over the given (already verified) callbacks. */
function webhook(reading: WebhookReading) {
  return new MessagingWebhookService({
    uow: new PgCommunicationsDeliveryUnitOfWork({ pool: db.appPool, kek, ids, clock }),
    ids,
    clock,
    reader: { enabled: () => true, read: async () => reading },
    scopes: new PgCallbackScopeResolver(db.appPool),
    subscriptions: { confirm: async () => true },
    limiter: { hit: async () => ({ allowed: true }), peek: async () => ({ allowed: true }) },
    monitor: { count: () => undefined, alert: (name, attrs) => void alerts.push({ name, attrs: { ...attrs } }) },
    settings: new PgCommunicationsOpsSettings(db.appPool),
  });
}

async function storeDelivered(messageId: string, status: 'delivered' | 'read' = 'delivered') {
  const body = `cb-${ids.next()}`;
  const r = await webhook({
    valid: true,
    kind: 'callbacks',
    bodyHash: createHash('sha256').update(body).digest('hex'),
    callbacks: [
      {
        provider: 'ses',
        providerEventId: ids.next(),
        clientReference: messageId,
        providerMessageId: null,
        status,
        errorCode: null,
        providerAt: now,
      },
    ],
  }).receive('ses', { rawBody: Buffer.from(body), headers: {} }, { requestId: 'r', ip: '192.0.2.1', userAgent: null });
  if (!r.ok) throw new Error(r.error.code);
}

async function callbackEvents(tenantId: string): Promise<EventEnvelope[]> {
  const { rows } = await db.superPool.query<{
    id: string;
    property_id: string | null;
    aggregate_id: string;
    payload: Record<string, unknown>;
    occurred_at: Date;
  }>(
    `SELECT id, property_id, aggregate_id, payload, occurred_at FROM communications.outbox_event
      WHERE tenant_id = $1 AND type = 'communications.provider-callback.received.v1' ORDER BY id`,
    [tenantId],
  );
  return rows.map((r) => ({
    id: r.id,
    type: 'communications.provider-callback.received.v1',
    occurredAt: new Date(r.occurred_at).toISOString(),
    tenantId,
    propertyId: r.property_id,
    aggregateId: r.aggregate_id,
    payload: r.payload,
    traceparent: null,
  }));
}

const statusOf = async (id: string) =>
  (await db.superPool.query<{ status: string }>(`SELECT status FROM communications.message WHERE id = $1`, [id]))
    .rows[0]?.status;
const eventsOf = async (id: string) =>
  (
    await db.superPool.query<{ m: string }>(
      `SELECT coalesce(from_status, 'null') || '->' || to_status AS m FROM communications.message_event WHERE message_id = $1
        ORDER BY at, array_position(ARRAY['queued', 'sent', 'delivered', 'read', 'failed', 'cancelled'], to_status)`,
      [id],
    )
  ).rows.map((r) => r.m);

describe('COM-07 / ADR-0018 the worker applies stored callbacks', () => {
  it('COM-07: the consumer moves sent -> delivered once; a redelivered event changes nothing', async () => {
    const h = harness();
    const tenant = await backfilledTenant();
    const property = ids.next();
    const id = await sentEmail(h, tenant, property);
    await storeDelivered(id);
    const [event] = await callbackEvents(tenant);
    await h.dispatcher.deliver(event!, 1, async () => undefined);
    await h.dispatcher.deliver(event!, 2, async () => undefined);
    expect(await statusOf(id)).toBe('delivered');
    expect(await eventsOf(id)).toEqual(['null->queued', 'queued->sent', 'sent->delivered']);
  });

  it('NFR-08 @isolation: an event naming another tenant finds no callback and changes nothing (worker processing isolation)', async () => {
    const h = harness();
    const a = await backfilledTenant();
    const b = await backfilledTenant();
    const property = ids.next();
    const id = await sentEmail(h, a, property);
    await storeDelivered(id, 'read');
    const [event] = await callbackEvents(a);
    await h.dispatcher.deliver({ ...event!, tenantId: b, propertyId: null }, 1, async () => undefined);
    expect(await statusOf(id)).toBe('sent');
    const [row] = (
      await db.superPool.query<{ processed_at: Date | null }>(
        `SELECT processed_at FROM communications.provider_callback WHERE message_id = $1`,
        [id],
      )
    ).rows;
    expect(row?.processed_at).toBeNull();
    // Under its own tenant the same event applies it.
    await h.dispatcher.deliver(event!, 1, async () => undefined);
    expect(await statusOf(id)).toBe('read');
  });
});

describe('ADR-0018 the unmatched-callback check runs as a platform job', () => {
  it('ADR-0018: an unmatched callback older than the stored grace (15 minutes) is alerted once by the system job', async () => {
    const h = harness();
    await db.superPool.query(
      `UPDATE communications.provider_callback SET alerted_at = now() WHERE tenant_id IS NULL AND alerted_at IS NULL`,
    );
    await webhook({
      valid: true,
      kind: 'callbacks',
      bodyHash: 'a'.repeat(64),
      callbacks: [
        {
          provider: 'ses',
          providerEventId: ids.next(),
          clientReference: null,
          providerMessageId: `orphan-${ids.next()}`,
          status: 'delivered',
          errorCode: null,
          providerAt: now,
        },
      ],
    }).receive('ses', { rawBody: Buffer.from('x'), headers: {} }, { requestId: 'r', ip: null, userAgent: null });
    const job = communicationsScheduledJobs({
      backfill: h.ports.backfill,
      callbacks: { unmatched: h.ports.unmatchedCheck },
    }).find((j) => j.name === WEBHOOK_UNMATCHED_CHECK_JOB);
    if (!job || job.kind !== 'system') throw new Error('shape');
    alerts.length = 0;
    now = new Date(now.getTime() + 16 * 60_000);
    await job.run({ now, slot: now });
    await job.run({ now, slot: now });
    expect(alerts).toEqual([{ name: 'webhook_unmatched', attrs: { provider: 'ses', count: '1' } }]);
  });
});

describe('R26 / OQ-371 the deferred intake and the backfill job', () => {
  it('R26: a deferred intake asks the queue to replace a failed backfill job of the tenant, and alerts past 30 minutes of waiting', async () => {
    const calls: string[] = [];
    const queue: ScheduleQueue = {
      add: async (_n, _p, jobId) => void calls.push(`add:${jobId}`),
      addReplacingFailed: async (_n, _p, jobId) => void calls.push(`replace:${jobId}`),
    };
    const h = harness(queue);
    const tenant = await seedTenant(db);
    alerts.length = 0;
    const waited = request(tenant, ids.next(), new Date(now.getTime() - 31 * 60_000));
    await expect(h.ports.intake.handle(waited)).rejects.toMatchObject({ deferred: true });
    expect(calls).toEqual([`replace:${backfillJobIdOf(tenant)}`]);
    expect(alerts).toEqual([{ name: 'notification_backfill_wait', attrs: { tenantId: tenant } }]);
    alerts.length = 0;
    await expect(h.ports.intake.handle(request(tenant, ids.next(), now))).rejects.toMatchObject({ deferred: true });
    expect(alerts).toEqual([]);
  });

  it('R26: the event handler hands the envelope instant to intake (so the alert needs no clock of the producer)', async () => {
    const h = harness({ add: async () => undefined, addReplacingFailed: async () => undefined });
    const tenant = await seedTenant(db);
    alerts.length = 0;
    const r = request(tenant, ids.next());
    const event: EventEnvelope = {
      id: r.eventId,
      type: 'receivables.notification.requested.v1',
      occurredAt: new Date(now.getTime() - 45 * 60_000).toISOString(),
      tenantId: tenant,
      propertyId: r.propertyId,
      aggregateId: ids.next(),
      payload: r.request as unknown as Record<string, unknown>,
      traceparent: null,
    };
    await expect(h.dispatcher.deliver(event, 1, async () => undefined)).rejects.toBeDefined();
    expect(alerts.map((a) => a.name)).toContain('notification_backfill_wait');
  });
});

describe('R28 M1 the platform job re-matches before it alerts (worker composition on ps_system)', () => {
  it('ADR-0018: a callback left unmatched for a provider id a message now carries is re-matched, applied by the consumer, never alerted', async () => {
    const h = harness();
    await db.superPool.query(
      `UPDATE communications.provider_callback SET alerted_at = now() WHERE tenant_id IS NULL AND alerted_at IS NULL`,
    );
    const tenant = await backfilledTenant();
    const property = ids.next();
    const id = await sentEmail(h, tenant, property);
    const [m] = (
      await db.superPool.query<{ provider_message_id: string }>(
        `SELECT provider_message_id FROM communications.message WHERE id = $1`,
        [id],
      )
    ).rows;
    await webhook({
      valid: true,
      kind: 'callbacks',
      bodyHash: 'b'.repeat(64),
      callbacks: [
        {
          provider: 'ses',
          providerEventId: ids.next(),
          clientReference: null,
          providerMessageId: m!.provider_message_id,
          status: 'delivered',
          errorCode: null,
          providerAt: now,
        },
      ],
    }).receive('ses', { rawBody: Buffer.from('y'), headers: {} }, { requestId: 'r', ip: null, userAgent: null });
    // As if it slipped past the lock: back to unmatched (the owner may, in a test only).
    await db.superPool.query(
      `UPDATE communications.provider_callback SET tenant_id = NULL, property_id = NULL, message_id = NULL, matched_at = NULL
        WHERE provider_message_id = $1`,
      [m!.provider_message_id],
    );
    await db.superPool.query(`DELETE FROM communications.outbox_event WHERE tenant_id = $1 AND type = $2`, [
      tenant,
      'communications.provider-callback.received.v1',
    ]);
    const job = communicationsScheduledJobs({
      backfill: h.ports.backfill,
      callbacks: { unmatched: h.ports.unmatchedCheck, purge: h.ports.callbackPurge },
    }).find((j) => j.name === WEBHOOK_UNMATCHED_CHECK_JOB);
    if (!job || job.kind !== 'system') throw new Error('shape');
    alerts.length = 0;
    now = new Date(now.getTime() + 16 * 60_000);
    await job.run({ now, slot: now });
    expect(alerts).toEqual([]);
    const events = await callbackEvents(tenant);
    expect(events).toHaveLength(1);
    for (const e of events) await h.dispatcher.deliver(e, 1, async () => undefined);
    expect(await statusOf(id)).toBe('delivered');
  });
});

describe('R30 / OQ-381 the callback purge job (worker composition on ps_system, injected clock)', () => {
  it('OQ-381: the daily job deletes unmatched callbacks alerted more than 30 days ago and keeps younger ones', async () => {
    const h = harness();
    const at = (days: number) => new Date(now.getTime() - days * 86_400_000);
    const unmatched = async (alertedDaysAgo: number) => {
      const cid = ids.next();
      await db.superPool.query(
        `INSERT INTO communications.provider_callback (id, provider, event_key, provider_message_id, status, body_hash, received_at, alerted_at)
         VALUES ($1, 'ses', $2, $3, 'delivered', repeat('a', 64), $4, $4)`,
        [cid, `id:wpurge-${cid}`, `wpurge-${cid}`, at(alertedDaysAgo)],
      );
      return cid;
    };
    const old = await unmatched(31);
    const young = await unmatched(29);
    const job = communicationsScheduledJobs({
      backfill: h.ports.backfill,
      callbacks: { unmatched: h.ports.unmatchedCheck, purge: h.ports.callbackPurge },
    }).find((j) => j.name === CALLBACK_PURGE_JOB);
    if (!job || job.kind !== 'system') throw new Error('shape');
    await job.run({ now, slot: now });
    const left = await db.superPool.query<{ id: string }>(
      `SELECT id FROM communications.provider_callback WHERE id = ANY($1::uuid[])`,
      [[old, young]],
    );
    expect(left.rows.map((r) => r.id)).toEqual([young]);
  });
});
