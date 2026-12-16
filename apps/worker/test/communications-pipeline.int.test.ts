import { BookingEvents } from '@propsquare/application-bookings';
import { InAppCentreService, PREFERENCE_BACKFILL_CONSUMER } from '@propsquare/application-communications';
import type { EventEnvelope } from '@propsquare/contracts';
import {
  FakeEmailChannel,
  FakeWhatsAppChannel,
  PgCommunicationsDeliveryUnitOfWork,
} from '@propsquare/infrastructure-communications';
import { UuidV7Generator, type ScheduledJobPayload, type ScheduleQueue } from '@propsquare/platform';
import type { Clock } from '@propsquare/shared-kernel';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildDispatcher, communicationsWorkerPorts, type WorkerDeps } from '../src/composition/build';
import {
  backfillJobIdOf,
  communicationsScheduledJobs,
  DELIVERY_SWEEP_JOB,
  PREFERENCE_BACKFILL_JOB,
} from '../src/communications/jobs';
import type { ExhaustedDelivery } from '../src/dispatcher';
import { eventProcessor } from '../src/event-processor';
import { corePayload, seedBooking, seedTenant, writeOutbox } from './support/bookings';
import { startWorkerDb, type WorkerDb } from './support/db';
import { workerDeps } from './support/deps';

/**
 * I7 slice 3 (COM-01, BR-COM-02, BR-COM-04, BR-COM-06, ADR-0018, NFR-08): every I3 to I6 notice through the real worker pipeline:
 * the producing context's `notification.requested.v1` → the worker's intake consumer → `communications.message.queued.v1` → the
 * worker's dispatch consumer → the fake provider. The published queries of the other contexts are faked at their boundary (as
 * the worker suites fake tenancy); Communications and the producing contexts are real, on the migrated database.
 */
let db: WorkerDb;
const ids = new UuidV7Generator();
const kek = randomBytes(32);
let now = new Date('2026-12-11T04:30:00.000Z');
const clock: Clock = { now: () => now };
const START = new Date('2026-12-20T04:30:00.000Z');
/** The unit the records name (the receivables notices print its code). */
const UNIT = ids.next();
const SCHEMAS = ['bookings', 'receivables', 'communications'] as const;
/** Every notification type of the catalogue (the property template copied them all). */
const ALL_TYPES = [
  'invitation',
  'invoice_posted',
  'payment_received',
  'payment_failed',
  'dues_reminder',
  'booking_confirmed',
  'booking_reminder',
  'booking_cancelled',
  'booking_money',
  'approval_needed',
  'staff_operational',
  'announcement',
];

beforeAll(async () => {
  db = await startWorkerDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

/** Synthetic facts for any id asked (the other contexts' published reads, faked at their boundary). */
function boundary(memberEmail: (memberId: string) => string | null, memberNo: string | null = null) {
  return {
    properties: {
      facts: async (_t: string, list: readonly string[]) =>
        list.map((id) => ({
          id,
          name: 'Synthetic Meadows',
          status: 'active',
          timezone: 'Asia/Kolkata',
          notificationTypes: ALL_TYPES,
        })),
    },
    plans: {
      enabledChannels: async () => ['in_app', 'email', 'whatsapp'],
      monthlyNotificationLimit: async () => null,
    },
    members: {
      getMembers: async (_t: string, _p: string, list: readonly string[]) =>
        list.map((id) => ({
          id,
          name: 'Synthetic Resident',
          email: memberEmail(id),
          mobile: null,
          status: 'active',
          memberNo,
        })),
    },
    display: {
      invoices: async (_t: string, _p: string, list: readonly string[]) =>
        list.map((id) => ({
          id,
          number: 'SY/2026-27/000042',
          totalMinor: '1250000',
          balanceMinor: '1250000',
          dueDate: '2026-12-15',
          unitId: UNIT,
        })),
      receipts: async (_t: string, _p: string, list: readonly string[]) =>
        list.map((id) => ({
          id,
          number: 'RC/2026-27/000007',
          amountMinor: '1250000',
          date: '2026-12-11',
          unitId: UNIT,
        })),
      payments: async (_t: string, _p: string, list: readonly string[]) =>
        list.map((id) => ({ id, amountMinor: '1250000', date: '2026-12-11', unitId: UNIT })),
      bookings: async (_t: string, _p: string, list: readonly string[]) =>
        list.map((id) => ({
          id,
          amenityName: 'Synthetic Court',
          startsAt: START.toISOString(),
          endsAt: new Date(START.getTime() + 3_600_000).toISOString(),
          unitId: UNIT,
        })),
      unitCodes: async (_t: string, _p: string, list: readonly string[]) =>
        new Map(list.map((id) => [id, 'A-101'] as const)),
      tenantName: async () => 'Synthetic Estates',
    },
  };
}

function harness(
  memberEmail: (memberId: string) => string | null = () => 'resident@example.test',
  opts: {
    readonly display?: Partial<ReturnType<typeof boundary>['display']>;
    readonly memberNo?: string | null;
    readonly backfillQueue?: ScheduleQueue;
  } = {},
) {
  const email = new FakeEmailChannel();
  const whatsapp = new FakeWhatsAppChannel();
  const b = boundary(memberEmail, opts.memberNo ?? null);
  const deliveryQueries = { ...b, display: { ...b.display, ...opts.display } };
  const deps: WorkerDeps = {
    ...workerDeps(db, kek),
    clock,
    messaging: { email, whatsapp },
    deliveryQueries,
    jitter: () => 0,
    // R23 / OQ-370: the saga producers are registered as production registers them (main.ts).
    paidBookingSaga: true,
    ...(opts.backfillQueue ? { backfillQueue: opts.backfillQueue } : {}),
  };
  const dispatcher = buildDispatcher(deps);
  const seen = new Set<string>();
  /** The relay of this test: every unseen outbox row of the tenant, oldest first, until the outboxes are drained. */
  const pump = async (tenantId: string) => {
    for (let round = 0; round < 10; round += 1) {
      const fresh: EventEnvelope[] = [];
      for (const schema of SCHEMAS) {
        const { rows } = await db.superPool.query<{
          id: string;
          type: string;
          occurred_at: Date;
          property_id: string | null;
          aggregate_id: string;
          payload: Record<string, unknown>;
        }>(
          `SELECT id, type, occurred_at, property_id, aggregate_id, payload FROM ${schema}.outbox_event
            WHERE tenant_id = $1 ORDER BY id`,
          [tenantId],
        );
        for (const r of rows)
          if (!seen.has(r.id))
            fresh.push({
              id: r.id,
              type: r.type,
              occurredAt: new Date(r.occurred_at).toISOString(),
              tenantId,
              propertyId: r.property_id,
              aggregateId: r.aggregate_id,
              payload: r.payload,
              traceparent: null,
            });
      }
      if (fresh.length === 0) return;
      for (const e of fresh) {
        seen.add(e.id);
        // As the worker delivers (R23: the saga consumers are registered too): every consumer is attempted under its own budget.
        // A consumer of another context may ask for a retry in this world (no settlement data); a Communications consumer may not.
        await dispatcher
          .deliver(e, 1, async () => undefined)
          .catch((error: unknown) => {
            const message = error instanceof Error ? error.message : String(error);
            if (/communications\./.test(message)) throw error;
          });
      }
    }
    throw new Error('the outboxes did not drain');
  };
  /** The in-app items of a member as the centre renders them on read (title and body; R23: never null for these notices). */
  const centre = async (tenantId: string, propertyId: string, memberId: string) => {
    const service = new InAppCentreService({
      uow: new PgCommunicationsDeliveryUnitOfWork({ pool: db.appPool, kek, ids, clock }),
      denials: { recordDenied: async () => undefined },
      clock,
      modules: { isEnabled: async () => true },
      properties: deliveryQueries.properties,
      members: { ...deliveryQueries.members, memberIdForUser: async () => memberId },
      staffNames: { displayNames: async () => new Map() },
      display: deliveryQueries.display,
      webBaseUrl: 'http://localhost:3001',
    });
    const actor = {
      userId: ids.next(),
      sessionId: ids.next(),
      isPlatformAdmin: false,
      activeTenantId: tenantId,
      activePropertyId: propertyId,
      grants: [{ role: 'CONSUMER', tenantId, propertyId }],
    } as unknown as Parameters<InAppCentreService['list']>[0];
    const page = await service.list(actor, { limit: 50 }, { requestId: ids.next() } as never);
    if (!page.ok) throw new Error(page.error.code);
    return page.value.items;
  };
  return { deps, dispatcher, email, whatsapp, pump, centre };
}

/**
 * R25 M4: a tenant whose preference backfill is done (the R15 marker stored), as every tenant is once the backfill job ran; intake
 * decides at once for it. The deferral of a tenant without the marker is proven below.
 */
async function backfilledTenant(): Promise<string> {
  const tenant = await seedTenant(db);
  await db.superPool.query(
    `INSERT INTO communications.inbox_event (consumer, event_id, tenant_id) VALUES ($1, $2, $2)`,
    [PREFERENCE_BACKFILL_CONSUMER, tenant],
  );
  return tenant;
}

/** One delivery of an event to every consumer, as the worker does; only a Communications consumer's failure is the test's concern. */
async function deliverOnce(dispatcher: ReturnType<typeof buildDispatcher>, event: EventEnvelope): Promise<void> {
  await dispatcher
    .deliver(event, 1, async () => undefined)
    .catch((error: unknown) => {
      if (/communications\./.test(error instanceof Error ? error.message : String(error))) throw error;
    });
}

const messagesOf = async (tenantId: string) =>
  (
    await db.superPool.query<{
      id: string;
      template_key: string;
      channel: string;
      status: string;
      attempts: number;
      failure_code: string | null;
    }>(
      `SELECT id, template_key, channel, status, attempts, failure_code FROM communications.message WHERE tenant_id = $1 ORDER BY id`,
      [tenantId],
    )
  ).rows;
const inAppOf = async (tenantId: string) =>
  (
    await db.superPool.query<{ template_key: string; recipient_id: string }>(
      `SELECT template_key, recipient_id FROM communications.in_app_item WHERE tenant_id = $1 ORDER BY id`,
      [tenantId],
    )
  ).rows;

/** A request as the producing context writes it into its own outbox (ADR-0018 M4, OQ-342). */
async function writeRequest(
  schema: 'bookings' | 'receivables',
  tenantId: string,
  propertyId: string,
  templateKey: string,
  memberId: string,
  given?: Record<string, unknown>,
): Promise<string> {
  const id = ids.next();
  const data = given ?? {
    bookingId: ids.next(),
    invoiceId: ids.next(),
    receiptId: ids.next(),
    paymentId: ids.next(),
    startsAt: START.toISOString(),
    endsAt: new Date(START.getTime() + 3_600_000).toISOString(),
    totalMinor: '1250000',
    dueDate: '2026-12-15',
    amountMinor: '1250000',
    refundMinor: '250000',
    creditedMinor: '250000',
    heldMinor: '500000',
    deductedMinor: '250000',
    offsetHours: 24,
  };
  await db.superPool.query(
    `INSERT INTO ${schema}.outbox_event (id, tenant_id, property_id, type, aggregate_id, payload, occurred_at)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, now())`,
    [
      id,
      tenantId,
      propertyId,
      `${schema}.notification.requested.v1`,
      memberId,
      JSON.stringify({
        templateKey,
        idempotencyKey: id,
        recipient: { kind: 'member', memberId },
        channel: null,
        unitId: null,
        data,
      }),
    ],
  );
  return id;
}

/**
 * R23 / OQ-370: each notice with the data its real producer writes (BookingNotifier's booking data, the saga's money notices,
 * the receivables notifier's invoice, payment and receipt data), never one superset data object.
 */
const BOOKING_DATA = (extra: Record<string, unknown> = {}) => ({
  bookingId: ids.next(),
  amenityId: ids.next(),
  startsAt: START.toISOString(),
  endsAt: new Date(START.getTime() + 3_600_000).toISOString(),
  cancelInitiator: null,
  refundMinor: null,
  offsetHours: null,
  ...extra,
});
const RECEIPT_DATA = (state: string) => ({ receiptId: ids.next(), state, receiptVersion: 1 });
const NOTICES: ReadonlyArray<readonly ['bookings' | 'receivables', string, () => Record<string, unknown>]> = [
  ['bookings', 'booking.confirmed', () => BOOKING_DATA()],
  ['bookings', 'booking.pending_approval', () => BOOKING_DATA()],
  ['bookings', 'booking.approved', () => BOOKING_DATA()],
  ['bookings', 'booking.rejected', () => BOOKING_DATA()],
  ['bookings', 'booking.rejected.not_decided_before_start', () => BOOKING_DATA()],
  ['bookings', 'booking.cancelled', () => BOOKING_DATA({ cancelInitiator: 'member', refundMinor: '250000' })],
  ['bookings', 'booking.cancelled.property', () => BOOKING_DATA({ cancelInitiator: 'staff', refundMinor: '250000' })],
  ['bookings', 'booking.reminder', () => BOOKING_DATA({ offsetHours: 24 })],
  [
    'bookings',
    'booking.payment_unplaced',
    () => ({ bookingId: ids.next(), paymentId: ids.next(), amountMinor: '1250000' }),
  ],
  [
    'bookings',
    'booking.refund_credited',
    () => ({ bookingId: ids.next(), requestedMinor: '250000', creditedMinor: '250000', appliedMinor: '0' }),
  ],
  [
    'bookings',
    'booking.deposit_released',
    () => ({
      bookingId: ids.next(),
      requestedMinor: '350000',
      creditedMinor: '350000',
      appliedMinor: '0',
      heldMinor: '500000',
      deductedMinor: '150000',
    }),
  ],
  [
    'bookings',
    'booking.deposit_forfeited',
    () => ({ bookingId: ids.next(), heldMinor: '500000', deductedMinor: '500000', creditedMinor: '0' }),
  ],
  [
    'receivables',
    'receivables.invoice.issued',
    () => ({ invoiceId: ids.next(), dueDate: '2026-12-15', totalMinor: '1250000' }),
  ],
  ['receivables', 'receivables.payment.paid-meanwhile', () => ({ paymentId: ids.next(), advanceMinor: '1250000' })],
  ['receivables', 'receivables.receipt.issued', () => RECEIPT_DATA('issued')],
  ['receivables', 'receivables.receipt.provisional', () => RECEIPT_DATA('provisional')],
  ['receivables', 'receivables.receipt.cancelled', () => RECEIPT_DATA('cancelled')],
  ['receivables', 'receivables.receipt.duplicate', () => ({ receiptId: ids.next(), reprintId: ids.next() })],
];

describe('COM-01 / ADR-0018 every I3 to I6 notice through the worker pipeline', () => {
  it.each(NOTICES)(
    'COM-01 / R23: %s %s with its producer data arrives: one email sent with a subject, one in-app item with a title and body',
    async (schema, key, dataOf) => {
      const { pump, email, centre } = harness();
      const tenant = await backfilledTenant();
      const property = ids.next();
      const member = ids.next();
      await writeRequest(schema, tenant, property, key, member, dataOf());
      await pump(tenant);
      const messages = await messagesOf(tenant);
      expect(messages.map((m) => [m.template_key, m.channel, m.status, m.attempts, m.failure_code])).toEqual([
        [key, 'email', 'sent', 1, null],
      ]);
      expect(email.sent).toHaveLength(1);
      expect(email.sent[0]).toMatchObject({ to: 'resident@example.test', clientReference: messages[0]?.id });
      expect(email.sent[0]?.subject.length).toBeGreaterThan(0);
      expect(email.sent[0]?.text).not.toMatch(/\{\{/);
      expect(await inAppOf(tenant)).toEqual([{ template_key: key, recipient_id: member }]);
      const [item] = await centre(tenant, property, member);
      expect(item?.title, `${key} in-app title`).not.toBeNull();
      expect(item?.body, `${key} in-app body`).not.toBeNull();
      expect(`${item?.title} ${item?.body}`).not.toMatch(/\{\{/);
    },
  );

  it('BKG-10 / BR-COM-02: a confirmed booking event delivered twice reaches the member once, from the real producer to the provider', async () => {
    const { pump, dispatcher, email } = harness();
    const tenant = await backfilledTenant();
    const b = await seedBooking(db, tenant, { status: 'confirmed', startsAt: START });
    const event = await writeOutbox(
      db,
      tenant,
      b.scope.property,
      BookingEvents.confirmed,
      b.id,
      corePayload(b, 'confirmed', START),
    );
    // R23: the saga consumers of booking.confirmed are registered too; each consumer is delivered under its own budget.
    await deliverOnce(dispatcher, event);
    await pump(tenant);
    await deliverOnce(dispatcher, event);
    await pump(tenant);
    expect((await messagesOf(tenant)).map((m) => [m.template_key, m.status])).toEqual([['booking.confirmed', 'sent']]);
    expect(email.sent).toHaveLength(1);
    expect(await inAppOf(tenant)).toEqual([{ template_key: 'booking.confirmed', recipient_id: b.memberId }]);
  });

  it('BR-COM-02 @concurrency: five parallel deliveries of one queued message send it once', async () => {
    const { deps, pump, email } = harness();
    const tenant = await backfilledTenant();
    const property = ids.next();
    email.failNext('transient');
    await writeRequest('receivables', tenant, property, 'receivables.invoice.issued', ids.next());
    await pump(tenant);
    expect((await messagesOf(tenant))[0]?.status).toBe('queued');
    const [queued] = (
      await db.superPool.query<{
        id: string;
        type: string;
        property_id: string;
        aggregate_id: string;
        payload: Record<string, unknown>;
      }>(
        `SELECT id, type, property_id, aggregate_id, payload FROM communications.outbox_event
          WHERE tenant_id = $1 AND type = 'communications.message.queued.v1'`,
        [tenant],
      )
    ).rows;
    if (!queued) throw new Error('no queued event');
    now = new Date(now.getTime() + 10 * 60_000);
    const fresh = buildDispatcher(deps);
    const event: EventEnvelope = {
      id: queued.id,
      type: queued.type,
      occurredAt: now.toISOString(),
      tenantId: tenant,
      propertyId: queued.property_id,
      aggregateId: queued.aggregate_id,
      payload: queued.payload,
      traceparent: null,
    };
    await Promise.all(Array.from({ length: 5 }, () => fresh.dispatch(event)));
    expect(email.sent).toHaveLength(1);
    expect((await messagesOf(tenant))[0]).toMatchObject({ status: 'sent', attempts: 2 });
  });

  it('BR-COM-04: a transient failure is retried by the sweep job; after 3 retries the message is failed with its code', async () => {
    const { deps, pump, email } = harness();
    const tenant = await backfilledTenant();
    const property = ids.next();
    const always = {
      send: async () => ({ ok: false as const, failure: 'transient' as const, code: 'provider_timeout' }),
    };
    const failing: WorkerDeps = { ...deps, messaging: { email: always, whatsapp: new FakeWhatsAppChannel() } };
    const d2 = buildDispatcher(failing);
    await writeRequest('receivables', tenant, property, 'receivables.invoice.issued', ids.next());
    const { rows } = await db.superPool.query<{
      id: string;
      type: string;
      aggregate_id: string;
      payload: Record<string, unknown>;
    }>(`SELECT id, type, aggregate_id, payload FROM receivables.outbox_event WHERE tenant_id = $1`, [tenant]);
    const req = rows[0];
    if (!req) throw new Error('no request');
    await d2.dispatch({
      id: req.id,
      type: req.type,
      occurredAt: now.toISOString(),
      tenantId: tenant,
      propertyId: property,
      aggregateId: req.aggregate_id,
      payload: req.payload,
      traceparent: null,
    });
    void pump;
    const sweep = communicationsScheduledJobs({
      backfill: { run: async () => ({ alreadyDone: true, seeded: 0, pages: 0 }) },
      delivery: {
        sweepEveryMs: 60_000,
        sweep: communicationsWorkerPorts(failing).dispatch,
        usage: communicationsWorkerPorts(failing).usageCheck,
      },
    }).find((j) => j.name === DELIVERY_SWEEP_JOB);
    if (!sweep || sweep.kind !== 'tenant' || sweep.transaction !== 'none') throw new Error('shape');
    for (let i = 0; i < 6; i += 1) {
      now = new Date(now.getTime() + 60 * 60_000);
      await sweep.run({ tenantId: tenant, now, slot: now });
    }
    expect((await messagesOf(tenant))[0]).toMatchObject({
      status: 'failed',
      attempts: 4,
      failure_code: 'provider_timeout',
    });
    expect(email.sent).toHaveLength(0);
  });

  it('BR-COM-04: a permanent failure fails at once, with no retry', async () => {
    const { pump, email } = harness();
    const tenant = await backfilledTenant();
    email.failNext('permanent');
    await writeRequest('bookings', tenant, ids.next(), 'booking.confirmed', ids.next());
    await pump(tenant);
    expect((await messagesOf(tenant))[0]).toMatchObject({
      status: 'failed',
      attempts: 1,
      failure_code: 'fake_permanent',
    });
  });

  it('NFR-08 @isolation: a request of tenant A never creates a message or item for tenant B', async () => {
    const { pump } = harness();
    const a = await backfilledTenant();
    const b = await backfilledTenant();
    await writeRequest('bookings', a, ids.next(), 'booking.confirmed', ids.next());
    await pump(a);
    await pump(b);
    expect(await messagesOf(a)).toHaveLength(1);
    expect(await messagesOf(b)).toHaveLength(0);
    expect(await inAppOf(b)).toHaveLength(0);
  });
});

describe('COM-01 / OQ-341 producer data meets the template (contract-tester additions)', () => {
  it('BKG-12 / COM-01: a forfeited deposit, from the real bookings producer to the provider, renders and is sent (not merge_value_missing)', async () => {
    const { deps, pump, email } = harness();
    // Production (main.ts) registers the paid-booking saga consumers; the suite's harness does not, so its 18-notice table never
    // runs these producers. Register them here as production does.
    const saga = buildDispatcher({ ...deps, paidBookingSaga: true });
    const tenant = await backfilledTenant(); // R25 M4: a backfilled tenant decides at once
    const property = ids.next();
    const member = ids.next();
    const event: EventEnvelope = {
      id: ids.next(),
      type: 'bookings.deposit.released.v1',
      occurredAt: new Date().toISOString(),
      tenantId: tenant,
      propertyId: property,
      aggregateId: ids.next(),
      payload: {
        bookingId: ids.next(),
        depositId: ids.next(),
        amenityId: ids.next(),
        memberId: member,
        accountId: ids.next(),
        state: 'forfeited',
        heldMinor: '500000',
        releasedMinor: '0',
        deductedMinor: '500000',
        decidedBy: 'staff',
        version: 2,
      },
      traceparent: null,
    };
    // Every consumer of the event is attempted (Receivables' own consumer may ask for a retry: no settlement in this world).
    await saga.deliver(event, 1, async () => undefined).catch(() => undefined);
    await pump(tenant);
    const messages = await messagesOf(tenant);
    expect(messages.map((m) => [m.template_key, m.channel, m.status, m.failure_code])).toEqual([
      ['booking.deposit_forfeited', 'email', 'sent', null],
    ]);
    expect(email.sent).toHaveLength(1);
    expect(email.sent[0]?.text).not.toMatch(/\{\{/);
    expect(await inAppOf(tenant)).toEqual([{ template_key: 'booking.deposit_forfeited', recipient_id: member }]);
  });
});

describe('R25 M4 intake defers until the tenant preference backfill is done', () => {
  it('R25 M4 @concurrency: 20 concurrent intakes of a tenant without the marker enqueue the backfill once; none dead-letters; all decide after it ran', async () => {
    const jobs = new Map<string, { name: string; payload: ScheduledJobPayload }>();
    let adds = 0;
    // The schedule queue as BullMQ keeps it: a job id already present adds nothing.
    const add: ScheduleQueue['add'] = async (name, payload, jobId) => {
      adds += 1;
      if (!jobs.has(jobId)) jobs.set(jobId, { name, payload });
    };
    // R29 m4: replacing a failed job is required of every queue; this fake holds no failed job, so it adds.
    const queue: ScheduleQueue = { add, addReplacingFailed: add };
    const { deps } = harness(undefined, { backfillQueue: queue });
    const dispatcher = buildDispatcher(deps);
    const tenant = await seedTenant(db);
    const property = ids.next();
    for (let i = 0; i < 20; i += 1)
      await writeRequest('receivables', tenant, property, 'receivables.invoice.issued', ids.next(), {
        invoiceId: ids.next(),
        dueDate: '2026-12-15',
        totalMinor: '1250000',
      });
    const { rows } = await db.superPool.query<{
      id: string;
      type: string;
      aggregate_id: string;
      payload: Record<string, unknown>;
    }>(`SELECT id, type, aggregate_id, payload FROM receivables.outbox_event WHERE tenant_id = $1 ORDER BY id`, [
      tenant,
    ]);
    const events: EventEnvelope[] = rows.map((r) => ({
      id: r.id,
      type: r.type,
      occurredAt: now.toISOString(),
      tenantId: tenant,
      propertyId: property,
      aggregateId: r.aggregate_id,
      payload: r.payload,
      traceparent: null,
    }));
    const exhausted: ExhaustedDelivery[] = [];
    const process = eventProcessor({ dispatcher, onExhausted: async (x) => void exhausted.push(x) });
    const deferrals = new Map<string, number>();
    const attempt = (e: EventEnvelope) => {
      const n = deferrals.get(e.id) ?? 0;
      return process({
        data: e,
        attemptsStarted: n + 1,
        deferrals: n,
        defer: async () => void deferrals.set(e.id, n + 1),
      });
    };
    const first = await Promise.allSettled(events.map(attempt));
    expect(first.map((r) => r.status)).toEqual(Array(20).fill('rejected'));
    expect(first.every((r) => r.status === 'rejected' && (r.reason as { deferred?: boolean }).deferred === true)).toBe(
      true,
    );
    expect([...deferrals.values()]).toEqual(Array(20).fill(1));
    // One backfill job for the tenant, however many intakes asked.
    expect(adds).toBe(20);
    expect([...jobs.entries()].map(([id, j]) => [id, j.name, j.payload.tenantId])).toEqual([
      [backfillJobIdOf(tenant), PREFERENCE_BACKFILL_JOB, tenant],
    ]);
    expect(
      (await db.superPool.query(`SELECT 1 FROM communications.notification WHERE tenant_id = $1`, [tenant])).rows,
    ).toEqual([]);
    // The scheduler runs the backfill job once (the tenant child of the scheduled job).
    const backfill = communicationsScheduledJobs({ backfill: communicationsWorkerPorts(deps).backfill }).find(
      (j) => j.name === PREFERENCE_BACKFILL_JOB,
    );
    if (!backfill || backfill.kind !== 'tenant' || backfill.transaction !== 'none') throw new Error('shape');
    await backfill.run({ tenantId: tenant, now, slot: now });
    // The delayed jobs come back: every intake decides, none is dead-lettered.
    const second = await Promise.allSettled(events.map(attempt));
    expect(second.map((r) => r.status)).toEqual(Array(20).fill('fulfilled'));
    expect(exhausted).toEqual([]);
    const decided = await db.superPool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM communications.notification WHERE tenant_id = $1 AND template_key = 'receivables.invoice.issued'`,
      [tenant],
    );
    expect(decided.rows).toEqual([{ n: '20' }]);
    expect(jobs.size).toBe(1);
  });
});

describe('R22 / OQ-369 a membership account (no unit) is named by its member number', () => {
  const CLUB = (accountMemberId: string) => ({
    invoices: async (_t: string, _p: string, list: readonly string[]) =>
      list.map((id) => ({
        id,
        number: 'MC/2026-27/000007',
        totalMinor: '295000',
        balanceMinor: '295000',
        dueDate: '2026-12-15',
        unitId: null,
        accountMemberId,
      })),
    receipts: async (_t: string, _p: string, list: readonly string[]) =>
      list.map((id) => ({
        id,
        number: 'MR/2026-27/000003',
        amountMinor: '295000',
        date: '2026-12-11',
        unitId: null,
        accountMemberId,
      })),
    payments: async (_t: string, _p: string, list: readonly string[]) =>
      list.map((id) => ({ id, amountMinor: '295000', date: '2026-12-11', unitId: null, accountMemberId })),
  });

  it.each([
    ['receivables.invoice.issued', () => ({ invoiceId: ids.next(), dueDate: '2026-12-15', totalMinor: '295000' })],
    ['receivables.receipt.issued', () => RECEIPT_DATA('issued')],
    ['receivables.payment.paid-meanwhile', () => ({ paymentId: ids.next(), advanceMinor: '295000' })],
  ] as const)(
    'R22 / COM-05: %s for a club member renders with the member number and is sent (in-app titled too)',
    async (key, dataOf) => {
      const member = ids.next();
      const { pump, email, centre } = harness(undefined, { display: CLUB(member), memberNo: 'MC-0042' });
      const tenant = await backfilledTenant();
      const property = ids.next();
      await writeRequest('receivables', tenant, property, key, member, dataOf());
      await pump(tenant);
      expect((await messagesOf(tenant)).map((m) => [m.template_key, m.status, m.failure_code])).toEqual([
        [key, 'sent', null],
      ]);
      expect(email.sent).toHaveLength(1);
      expect(`${email.sent[0]?.subject} ${email.sent[0]?.text}`).toContain('MC-0042');
      expect(email.sent[0]?.text).not.toMatch(/\{\{|undefined|null/);
      const [item] = await centre(tenant, property, member);
      expect(item?.title).not.toBeNull();
      expect(`${item?.title} ${item?.body}`).toContain('MC-0042');
    },
  );
});
