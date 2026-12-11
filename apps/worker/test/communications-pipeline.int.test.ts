import { BookingEvents } from '@propsquare/application-bookings';
import type { EventEnvelope } from '@propsquare/contracts';
import { FakeEmailChannel, FakeWhatsAppChannel } from '@propsquare/infrastructure-communications';
import { UuidV7Generator } from '@propsquare/platform';
import type { Clock } from '@propsquare/shared-kernel';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildDispatcher, communicationsWorkerPorts, type WorkerDeps } from '../src/composition/build';
import { communicationsScheduledJobs, DELIVERY_SWEEP_JOB } from '../src/communications/jobs';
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
function boundary(memberEmail: (memberId: string) => string | null) {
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
        list.map((id) => ({ id, name: 'Synthetic Resident', email: memberEmail(id), mobile: null, status: 'active' })),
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

function harness(memberEmail: (memberId: string) => string | null = () => 'resident@example.test') {
  const email = new FakeEmailChannel();
  const whatsapp = new FakeWhatsAppChannel();
  const deps: WorkerDeps = {
    ...workerDeps(db, kek),
    clock,
    messaging: { email, whatsapp },
    deliveryQueries: boundary(memberEmail),
    jitter: () => 0,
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
        await dispatcher.dispatch(e);
      }
    }
    throw new Error('the outboxes did not drain');
  };
  return { deps, dispatcher, email, whatsapp, pump };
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
): Promise<string> {
  const id = ids.next();
  const data = {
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

const NOTICES: ReadonlyArray<readonly ['bookings' | 'receivables', string]> = [
  ['bookings', 'booking.confirmed'],
  ['bookings', 'booking.pending_approval'],
  ['bookings', 'booking.approved'],
  ['bookings', 'booking.rejected'],
  ['bookings', 'booking.rejected.not_decided_before_start'],
  ['bookings', 'booking.cancelled'],
  ['bookings', 'booking.cancelled.property'],
  ['bookings', 'booking.reminder'],
  ['bookings', 'booking.payment_unplaced'],
  ['bookings', 'booking.refund_credited'],
  ['bookings', 'booking.deposit_released'],
  ['bookings', 'booking.deposit_forfeited'],
  ['receivables', 'receivables.invoice.issued'],
  ['receivables', 'receivables.payment.paid-meanwhile'],
  ['receivables', 'receivables.receipt.issued'],
  ['receivables', 'receivables.receipt.provisional'],
  ['receivables', 'receivables.receipt.cancelled'],
  ['receivables', 'receivables.receipt.duplicate'],
];

describe('COM-01 / ADR-0018 every I3 to I6 notice through the worker pipeline', () => {
  it.each(NOTICES)(
    'COM-01: %s %s arrives: one email sent through the fake provider and one in-app item',
    async (schema, key) => {
      const { pump, email } = harness();
      const tenant = await seedTenant(db);
      const property = ids.next();
      const member = ids.next();
      await writeRequest(schema, tenant, property, key, member);
      await pump(tenant);
      const messages = await messagesOf(tenant);
      expect(messages.map((m) => [m.template_key, m.channel, m.status, m.attempts])).toEqual([
        [key, 'email', 'sent', 1],
      ]);
      expect(email.sent).toHaveLength(1);
      expect(email.sent[0]).toMatchObject({ to: 'resident@example.test', clientReference: messages[0]?.id });
      expect(email.sent[0]?.subject.length).toBeGreaterThan(0);
      expect(await inAppOf(tenant)).toEqual([{ template_key: key, recipient_id: member }]);
    },
  );

  it('BKG-10 / BR-COM-02: a confirmed booking event delivered twice reaches the member once, from the real producer to the provider', async () => {
    const { pump, dispatcher, email } = harness();
    const tenant = await seedTenant(db);
    const b = await seedBooking(db, tenant, { status: 'confirmed', startsAt: START });
    const event = await writeOutbox(
      db,
      tenant,
      b.scope.property,
      BookingEvents.confirmed,
      b.id,
      corePayload(b, 'confirmed', START),
    );
    await dispatcher.dispatch(event);
    await pump(tenant);
    await dispatcher.dispatch(event);
    await pump(tenant);
    expect((await messagesOf(tenant)).map((m) => [m.template_key, m.status])).toEqual([['booking.confirmed', 'sent']]);
    expect(email.sent).toHaveLength(1);
    expect(await inAppOf(tenant)).toEqual([{ template_key: 'booking.confirmed', recipient_id: b.memberId }]);
  });

  it('BR-COM-02 @concurrency: five parallel deliveries of one queued message send it once', async () => {
    const { deps, pump, email } = harness();
    const tenant = await seedTenant(db);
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
    const tenant = await seedTenant(db);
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
    const tenant = await seedTenant(db);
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
    const a = await seedTenant(db);
    const b = await seedTenant(db);
    await writeRequest('bookings', a, ids.next(), 'booking.confirmed', ids.next());
    await pump(a);
    await pump(b);
    expect(await messagesOf(a)).toHaveLength(1);
    expect(await messagesOf(b)).toHaveLength(0);
    expect(await inAppOf(b)).toHaveLength(0);
  });
});
