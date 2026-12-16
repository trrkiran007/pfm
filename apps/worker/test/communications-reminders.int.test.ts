import { PREFERENCE_BACKFILL_CONSUMER } from '@propsquare/application-communications';
import { postInvoices, type PostingContext, type PostingDraft } from '@propsquare/application-receivables';
import type { EventEnvelope } from '@propsquare/contracts';
import { FakeEmailChannel, FakeWhatsAppChannel } from '@propsquare/infrastructure-communications';
import { PgReceivablesUnitOfWork } from '@propsquare/infrastructure-receivables';
import { UuidV7Generator } from '@propsquare/platform';
import type { Actor, Clock, LocalDate } from '@propsquare/shared-kernel';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildDispatcher, communicationsWorkerPorts, type WorkerDeps } from '../src/composition/build';
import { communicationsScheduledJobs, DUES_REMINDER_JOB } from '../src/communications/jobs';
import { seedProductionProperty, seedTenantRow } from './support/composition';
import { startWorkerDb, type WorkerDb } from './support/db';
import { workerDeps } from './support/deps';
import { TEST_RECEIVABLES_KEK } from './support/receivables';

/**
 * I7 slice 6 (COM-03, BR-COM-02, BR-COM-03, OQ-323, NFR-08; I7.md "Dues reminders"): the dues reminders through the real worker
 * composition on a simulated clock. Receivables and Tenancy are real (published queries on the migrated database); the member,
 * property-facts and display reads of the delivery are faked at their boundary as in the pipeline suite. The scheduler runs the
 * tenant job, its `communications.dues-reminder.due.v1` events go through intake, and each queued message through dispatch to
 * the fake providers. Synthetic data only.
 */
let db: WorkerDb;
const ids = new UuidV7Generator();
const kek = randomBytes(32);
let now = new Date('2027-01-10T04:30:00.000Z');
const clock: Clock = { now: () => now };
const ALL_TYPES = ['invoice_posted', 'payment_received', 'payment_failed', 'dues_reminder', 'announcement'];

beforeAll(async () => {
  db = await startWorkerDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

function harness() {
  const email = new FakeEmailChannel();
  const whatsapp = new FakeWhatsAppChannel();
  const deps: WorkerDeps = {
    ...workerDeps(db, kek),
    clock,
    messaging: { email, whatsapp },
    jitter: () => 0,
    deliveryQueries: {
      properties: {
        facts: async (_t, list) =>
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
        getMembers: async (_t, _p, list) =>
          list.map((id) => ({
            id,
            name: 'Synthetic Resident',
            email: 'resident@example.test',
            mobile: null,
            status: 'active',
            memberNo: null,
          })),
      },
      display: {
        invoices: async (_t, _p, list) =>
          list.map((id) => ({
            id,
            number: 'SY/2026-27/000042',
            totalMinor: '1250000',
            balanceMinor: '1250000',
            dueDate: '2027-01-31',
            unitId: null,
          })),
        receipts: async () => [],
        payments: async () => [],
        bookings: async () => [],
        unitCodes: async (_t, _p, list) => new Map(list.map((id) => [id, 'F-101'] as const)),
        tenantName: async () => 'Synthetic Estates',
      },
    },
  };
  const dispatcher = buildDispatcher(deps);
  const ports = communicationsWorkerPorts(deps);
  const seen = new Set<string>();
  /** Delivers every unseen communications event of the tenant (of these types), as the relay and worker do, until drained. */
  const pump = async (tenantId: string, types: readonly string[]) => {
    for (let round = 0; round < 10; round += 1) {
      const { rows } = await db.superPool.query<{
        id: string;
        type: string;
        occurred_at: Date;
        property_id: string | null;
        aggregate_id: string;
        payload: Record<string, unknown>;
      }>(
        `SELECT id, type, occurred_at, property_id, aggregate_id, payload FROM communications.outbox_event
          WHERE tenant_id = $1 AND type = ANY($2::text[]) ORDER BY id`,
        [tenantId, [...types]],
      );
      const fresh = rows.filter((r) => !seen.has(r.id));
      if (fresh.length === 0) return;
      for (const r of fresh) {
        seen.add(r.id);
        const e: EventEnvelope = {
          id: r.id,
          type: r.type,
          occurredAt: new Date(r.occurred_at).toISOString(),
          tenantId,
          propertyId: r.property_id,
          aggregateId: r.aggregate_id,
          payload: r.payload,
          traceparent: null,
        };
        await dispatcher.deliver(e, 1, async () => undefined);
      }
    }
    throw new Error('the outbox did not drain');
  };
  return { deps, ports, email, whatsapp, pump };
}

const DUE = 'communications.dues-reminder.due.v1';
const QUEUED = 'communications.message.queued.v1';

/** ORG-04: the property's communications module row (Tenancy's own table), on or off. */
const setCommunicationsModule = (tenantId: string, propertyId: string, enabled: boolean) =>
  db.superPool.query(
    `INSERT INTO tenancy.property_module (tenant_id, property_id, module_code, enabled) VALUES ($1, $2, 'communications', $3)
     ON CONFLICT (property_id, module_code) DO UPDATE SET enabled = EXCLUDED.enabled`,
    [tenantId, propertyId, enabled],
  );

/** A tenant (backfilled preferences) with a property in Asia/Kolkata and its billing, as the API leaves them. */
async function seedWorld(): Promise<{ tenantId: string; propertyId: string; units: string[] }> {
  const tenantId = ids.next();
  const propertyId = ids.next();
  await seedTenantRow(db, tenantId);
  const { units } = await seedProductionProperty(db, {
    tenantId,
    propertyId,
    timezone: 'Asia/Kolkata',
    invoiceDay: 1,
    unitCount: 3,
  });
  await db.superPool.query(
    `INSERT INTO communications.inbox_event (consumer, event_id, tenant_id) VALUES ($1, $2, $2)`,
    [PREFERENCE_BACKFILL_CONSUMER, tenantId],
  );
  // R43 / OQ-403: the scheduler runs a property whose communications module is on (the template default the API stores).
  await setCommunicationsModule(tenantId, propertyId, true);
  return { tenantId, propertyId, units };
}

/** Posts one invoice per due date, each to a unit billed to a member (the real posting, on the receivables schema). */
async function postDue(
  w: { tenantId: string; propertyId: string; units: string[] },
  dues: readonly string[],
): Promise<{ id: string; memberId: string; dueDate: string }[]> {
  const uow = new PgReceivablesUnitOfWork({ pool: db.appPool, kek: TEST_RECEIVABLES_KEK, ids, clock });
  const admin = {
    userId: ids.next(),
    sessionId: ids.next(),
    isPlatformAdmin: false,
    activeTenantId: w.tenantId,
    activePropertyId: null,
    grants: [{ role: 'TENANT_ADMIN', tenantId: w.tenantId, propertyId: null }],
  } as Actor;
  const ctx: PostingContext = {
    tenantId: w.tenantId,
    propertyId: w.propertyId,
    timezone: 'Asia/Kolkata',
    actor: admin,
    meta: { requestId: ids.next(), ip: null, userAgent: null },
    ids,
    clock,
  };
  const drafts: PostingDraft[] = dues.map((dueDate, i) => ({
    party: { kind: 'unit' as const, id: w.units[i % w.units.length]! },
    lines: [{ description: 'Maintenance', hsnSac: null, taxRateBp: 0n, amountMinor: 1_250_000n }],
    billTo: { memberId: ids.next(), name: 'Synthetic Resident' },
    dueDate: dueDate as LocalDate,
  }));
  for (const d of drafts)
    await uow.run({ tenantId: w.tenantId, propertyId: w.propertyId, userId: admin.userId }, (tx) =>
      postInvoices(tx, ctx, [d]),
    );
  const { rows } = await db.superPool.query<{ id: string; member: string; due: string }>(
    `SELECT id::text, bill_to_member_id::text AS member, to_char(due_date, 'YYYY-MM-DD') AS due FROM receivables.invoice
      WHERE tenant_id = $1 AND property_id = $2 ORDER BY created_at, id`,
    [w.tenantId, w.propertyId],
  );
  return rows.slice(-dues.length).map((r) => ({ id: r.id, memberId: r.member, dueDate: r.due }));
}

/** A settlement the fixture applies directly (paid in full), as a recorded payment would leave the invoice. */
const markPaid = (invoiceId: string) =>
  db.superPool.query(`UPDATE receivables.invoice SET status = 'paid', amount_paid_minor = total_minor WHERE id = $1`, [
    invoiceId,
  ]);

const inAppOf = async (tenantId: string, sourceKey: string) =>
  (
    await db.superPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM communications.in_app_item
        WHERE tenant_id = $1 AND template_key = 'receivables.dues.reminder' AND source_event_id = $2`,
      [tenantId, sourceKey],
    )
  ).rows[0]!.n;

const messagesOf = async (tenantId: string) =>
  (
    await db.superPool.query<{ channel: string; status: string; failure_code: string | null; source_event_id: string }>(
      `SELECT channel, status, failure_code, source_event_id FROM communications.message
        WHERE tenant_id = $1 AND template_key = 'receivables.dues.reminder' ORDER BY id`,
      [tenantId],
    )
  ).rows;

describe('COM-03 the dues reminders on the simulated clock (IST)', () => {
  it('COM-03: an invoice due 31-01-2027 is reminded on 28-01, 31-01, 03-02, 07-02 and 15-02 at 10:00 IST, once each (month end included), by email, through the tenant job', async () => {
    const h = harness();
    const w = await seedWorld();
    now = new Date('2027-01-10T04:30:00.000Z');
    const [inv] = await postDue(w, ['2027-01-31']);
    const job = communicationsScheduledJobs({
      backfill: h.ports.backfill,
      reminders: h.ports.reminders,
    }).find((j) => j.name === DUES_REMINDER_JOB);
    if (!job || job.kind !== 'tenant' || job.transaction !== 'none') throw new Error('no dues reminder job');
    const fired: string[] = [];
    // Every 30 minutes from 26-01 00:00 IST to 17-02 00:00 IST.
    for (let t = Date.parse('2027-01-25T18:30:00.000Z'); t < Date.parse('2027-02-16T18:30:00.000Z'); t += 30 * 60_000) {
      now = new Date(t);
      const before = (await messagesOf(w.tenantId)).length;
      await job.run({ tenantId: w.tenantId, now, slot: now });
      await h.pump(w.tenantId, [DUE, QUEUED]);
      if ((await messagesOf(w.tenantId)).length > before) fired.push(now.toISOString());
    }
    expect(fired).toEqual([
      '2027-01-28T04:30:00.000Z',
      '2027-01-31T04:30:00.000Z',
      '2027-02-03T04:30:00.000Z',
      '2027-02-07T04:30:00.000Z',
      '2027-02-15T04:30:00.000Z',
    ]);
    const messages = await messagesOf(w.tenantId);
    expect(messages.filter((m) => m.channel === 'email').map((m) => [m.status, m.source_event_id])).toEqual(
      [-3, 0, 3, 7, 15].map((o) => ['sent', `dues-reminder:${inv!.id}:${o}`]),
    );
    expect(h.email.sent).toHaveLength(5);
    expect(h.email.sent.every((s) => s.to === 'resident@example.test')).toBe(true);
    const { rows } = await db.superPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM communications.reminder_run WHERE tenant_id = $1`,
      [w.tenantId],
    );
    expect(rows[0]!.n).toBe(22);
  });

  it('BR-COM-03 (BRD criterion): an invoice paid one day before its reminder is not reminded: no occurrence, no message, nothing sent', async () => {
    const h = harness();
    const w = await seedWorld();
    now = new Date('2027-01-10T04:30:00.000Z');
    const [paid, open] = await postDue(w, ['2027-01-31', '2027-01-31']);
    now = new Date('2027-02-02T04:30:00.000Z'); // one day before the +3 reminder of 03-02
    await markPaid(paid!.id);
    now = new Date('2027-02-03T04:30:00.000Z');
    await h.ports.reminders.runTenant(w.tenantId);
    await h.pump(w.tenantId, [DUE, QUEUED]);
    const messages = await messagesOf(w.tenantId);
    expect(messages.some((m) => m.source_event_id.includes(paid!.id))).toBe(false);
    expect(messages.filter((m) => m.channel === 'email').map((m) => m.source_event_id)).toEqual([
      `dues-reminder:${open!.id}:3`,
    ]);
    expect(h.email.sent).toHaveLength(1);
  });

  it('BR-COM-03: a reminder already queued when the invoice is paid is cancelled at send time (invoice_settled); no provider call', async () => {
    const h = harness();
    const w = await seedWorld();
    now = new Date('2027-01-10T04:30:00.000Z');
    const [inv] = await postDue(w, ['2027-01-31']);
    now = new Date('2027-01-31T04:30:00.000Z');
    await h.ports.reminders.runTenant(w.tenantId);
    await h.pump(w.tenantId, [DUE]); // intake queues the message; dispatch has not run yet
    expect((await messagesOf(w.tenantId)).filter((m) => m.channel === 'email').map((m) => m.status)).toEqual([
      'queued',
    ]);
    await markPaid(inv!.id);
    await h.pump(w.tenantId, [QUEUED]);
    const email = (await messagesOf(w.tenantId)).filter((m) => m.channel === 'email');
    expect(email.map((m) => [m.status, m.failure_code])).toEqual([['cancelled', 'invoice_settled']]);
    expect(h.email.sent).toHaveLength(0);
    // R41 / OQ-406 (architect M2): intake ran while the invoice was open, so its in-app item was written then and stays (an
    // item already written is never withdrawn, OQ-407); an invoice settled before intake gets none (probe F2 below).
    expect(await inAppOf(w.tenantId, `dues-reminder:${inv!.id}:0`)).toBe(1);
    // OQ-323: no escalation (no further notice of any kind for the invoice).
    const { rows } = await db.superPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM communications.notification WHERE tenant_id = $1`,
      [w.tenantId],
    );
    expect(rows[0]!.n).toBe(1);
  });

  it('BR-COM-03: a partially paid invoice past its due date is still reminded', async () => {
    const h = harness();
    const w = await seedWorld();
    now = new Date('2027-01-10T04:30:00.000Z');
    const [inv] = await postDue(w, ['2027-01-31']);
    await db.superPool.query(
      `UPDATE receivables.invoice SET status = 'partially_paid', amount_paid_minor = 250000 WHERE id = $1`,
      [inv!.id],
    );
    now = new Date('2027-02-07T04:30:00.000Z');
    await h.ports.reminders.runTenant(w.tenantId);
    await h.pump(w.tenantId, [DUE, QUEUED]);
    expect((await messagesOf(w.tenantId)).filter((m) => m.channel === 'email').map((m) => m.status)).toEqual(['sent']);
  });
});

describe('COM-03 replicas and isolation', () => {
  it('COM-03 @concurrency: two schedulers on the same tick: one run, one message per (invoice, offset, channel)', async () => {
    const h = harness();
    const other = harness();
    const w = await seedWorld();
    now = new Date('2027-01-10T04:30:00.000Z');
    const invoices = await postDue(w, ['2027-01-31', '2027-01-31', '2027-01-31']);
    now = new Date('2027-01-31T04:35:00.000Z');
    await Promise.all([h.ports.reminders.runTenant(w.tenantId), other.ports.reminders.runTenant(w.tenantId)]);
    await Promise.all([h.pump(w.tenantId, [DUE, QUEUED]), other.pump(w.tenantId, [DUE, QUEUED])]);
    const { rows: runs } = await db.superPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM communications.reminder_run WHERE tenant_id = $1`,
      [w.tenantId],
    );
    expect(runs[0]!.n).toBe(1);
    const messages = await messagesOf(w.tenantId);
    const keys = messages.map((m) => `${m.source_event_id}|${m.channel}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(messages.filter((m) => m.channel === 'email')).toHaveLength(invoices.length);
    expect(h.email.sent.length + other.email.sent.length).toBe(invoices.length);
  });

  it('NFR-08 @isolation: the reminder job of one tenant reads and writes that tenant only; another tenant’s invoices due the same day are untouched', async () => {
    const h = harness();
    const a = await seedWorld();
    const b = await seedWorld();
    now = new Date('2027-01-10T04:30:00.000Z');
    await postDue(a, ['2027-01-31']);
    await postDue(b, ['2027-01-31']);
    now = new Date('2027-01-31T04:30:00.000Z');
    const job = communicationsScheduledJobs({ backfill: h.ports.backfill, reminders: h.ports.reminders }).find(
      (j) => j.name === DUES_REMINDER_JOB,
    );
    if (!job || job.kind !== 'tenant') throw new Error('no dues reminder job');
    await job.run({ tenantId: a.tenantId, now, slot: now });
    const count = async (table: string, tenantId: string) =>
      (
        await db.superPool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM communications.${table} WHERE tenant_id = $1`,
          [tenantId],
        )
      ).rows[0]!.n;
    expect(await count('reminder_run', a.tenantId)).toBe(1);
    expect(await count('reminder_occurrence', a.tenantId)).toBe(1);
    expect(await count('reminder_run', b.tenantId)).toBe(0);
    expect(await count('reminder_occurrence', b.tenantId)).toBe(0);
    const { rows } = await db.superPool.query<{ tenant_id: string }>(
      `SELECT DISTINCT tenant_id::text FROM communications.outbox_event WHERE type = $1 AND tenant_id = ANY($2::uuid[])`,
      [DUE, [a.tenantId, b.tenantId]],
    );
    expect(rows.map((r) => r.tenant_id)).toEqual([a.tenantId]);
  });
});

// ---------------------------------------------------------------- contract tester additions (I7 slice 6) ---------------------
describe('COM-03 / BR-COM-02 / BR-COM-03 contract tester additions', () => {
  it('BR-COM-02: a communications.dues-reminder.due.v1 delivered twice (a second worker redelivers it) gives one notification and one message per channel', async () => {
    const h = harness();
    const again = harness();
    const w = await seedWorld();
    now = new Date('2027-01-10T04:30:00.000Z');
    const [inv] = await postDue(w, ['2027-01-31']);
    now = new Date('2027-01-31T04:30:00.000Z');
    await h.ports.reminders.runTenant(w.tenantId);
    await h.pump(w.tenantId, [DUE]);
    await again.pump(w.tenantId, [DUE]); // the same event ids, delivered again
    await h.pump(w.tenantId, [QUEUED]);
    const key = `dues-reminder:${inv!.id}:0`;
    expect((await messagesOf(w.tenantId)).map((m) => [m.channel, m.source_event_id])).toEqual([['email', key]]);
    const { rows } = await db.superPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM communications.notification WHERE tenant_id = $1 AND source_event_id = $2`,
      [w.tenantId, key],
    );
    expect(rows[0]!.n).toBe(1);
    expect(h.email.sent.length + again.email.sent.length).toBe(1);
  });

  it('BR-COM-03: a reminder queued before its invoice is cancelled is cancelled at send time (invoice_settled); no provider call', async () => {
    const h = harness();
    const w = await seedWorld();
    now = new Date('2027-01-10T04:30:00.000Z');
    const [inv] = await postDue(w, ['2027-01-31']);
    now = new Date('2027-01-31T04:30:00.000Z');
    await h.ports.reminders.runTenant(w.tenantId);
    await h.pump(w.tenantId, [DUE]);
    await db.superPool.query(
      `UPDATE receivables.invoice SET status = 'cancelled', cancelled_at = now(), cancel_reason = 'Synthetic cancellation' WHERE id = $1`,
      [inv!.id],
    );
    await h.pump(w.tenantId, [QUEUED]);
    expect((await messagesOf(w.tenantId)).map((m) => [m.status, m.failure_code])).toEqual([
      ['cancelled', 'invoice_settled'],
    ]);
    expect(h.email.sent).toHaveLength(0);
  });

  it('COM-03: a cancelled invoice due on the day is never selected (no occurrence, no event)', async () => {
    const h = harness();
    const w = await seedWorld();
    now = new Date('2027-01-10T04:30:00.000Z');
    const [inv] = await postDue(w, ['2027-01-31']);
    await db.superPool.query(
      `UPDATE receivables.invoice SET status = 'cancelled', cancelled_at = now(), cancel_reason = 'Synthetic cancellation' WHERE id = $1`,
      [inv!.id],
    );
    now = new Date('2027-01-31T04:30:00.000Z');
    await h.ports.reminders.runTenant(w.tenantId);
    const { rows } = await db.superPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM communications.reminder_occurrence WHERE tenant_id = $1`,
      [w.tenantId],
    );
    expect(rows[0]!.n).toBe(0);
  });
});

// ---------------------------------------------------------------- contract tester probe F2 (I7 slice 6) ----------------------
describe('BR-COM-03 / OQ-406 probe F2 (adapted to R41): the in-app reminder of an invoice paid concurrently with the tick', () => {
  it('BR-COM-03 probe F2 (control): an open invoice gets its in-app reminder', async () => {
    const h = harness();
    const w = await seedWorld();
    now = new Date('2027-01-10T04:30:00.000Z');
    const [inv] = await postDue(w, ['2027-01-31']);
    now = new Date('2027-01-31T04:30:00.000Z');
    await h.ports.reminders.runTenant(w.tenantId);
    await h.pump(w.tenantId, [DUE, QUEUED]);
    expect(await inAppOf(w.tenantId, `dues-reminder:${inv!.id}:0`)).toBe(1);
  });

  it('BR-COM-03 @concurrency probe F2: an invoice paid after the scheduler read it but before intake is not reminded in-app either', async () => {
    const h = harness();
    const w = await seedWorld();
    now = new Date('2027-01-10T04:30:00.000Z');
    const [inv] = await postDue(w, ['2027-01-31']);
    now = new Date('2027-01-31T04:30:00.000Z');
    await h.ports.reminders.runTenant(w.tenantId); // the occurrence and its due event are written
    await markPaid(inv!.id); // paid concurrently with the tick: before the due event reaches intake
    await h.pump(w.tenantId, [DUE, QUEUED]);
    // R41 / OQ-406: intake re-checks BR-COM-03 before writing: no channel is reminded, in-app included; no message at all.
    expect(await messagesOf(w.tenantId)).toEqual([]);
    expect(h.email.sent).toHaveLength(0);
    expect(await inAppOf(w.tenantId, `dues-reminder:${inv!.id}:0`)).toBe(0);
    const { rows } = await db.superPool.query<{ decisions: unknown }>(
      `SELECT decisions FROM communications.notification WHERE tenant_id = $1 AND source_event_id = $2`,
      [w.tenantId, `dues-reminder:${inv!.id}:0`],
    );
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows[0]!.decisions)).toContain('invoice_settled');
  });
});

describe('R40 / R43 through the worker composition', () => {
  it('R43 / OQ-403: a property whose communications module is disabled is skipped by the tenant job (recorded module_disabled, nothing requested); enabled again the same day, it runs', async () => {
    const h = harness();
    const w = await seedWorld();
    now = new Date('2027-01-10T04:30:00.000Z');
    await postDue(w, ['2027-01-31']);
    await setCommunicationsModule(w.tenantId, w.propertyId, false);
    now = new Date('2027-01-31T04:30:00.000Z');
    expect(await h.ports.reminders.runTenant(w.tenantId)).toEqual({ properties: 1, runs: 0, occurrences: 0 });
    const runs = async () =>
      (
        await db.superPool.query<{ outcome: string; occurrences: number | null }>(
          `SELECT outcome, occurrences FROM communications.reminder_run WHERE tenant_id = $1`,
          [w.tenantId],
        )
      ).rows;
    expect(await runs()).toEqual([{ outcome: 'module_disabled', occurrences: 0 }]);
    const { rows } = await db.superPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM communications.outbox_event WHERE tenant_id = $1 AND type = $2`,
      [w.tenantId, DUE],
    );
    expect(rows[0]!.n).toBe(0);
    await setCommunicationsModule(w.tenantId, w.propertyId, true);
    now = new Date('2027-01-31T05:00:00.000Z');
    expect(await h.ports.reminders.runTenant(w.tenantId)).toEqual({ properties: 1, runs: 1, occurrences: 1 });
    expect(await runs()).toEqual([{ outcome: 'run', occurrences: 1 }]);
  });

  it('R40 / OQ-405: the tick at 00:03 IST runs the date whose 10:00 run was missed (yesterday), once', async () => {
    const h = harness();
    const w = await seedWorld();
    now = new Date('2027-01-10T04:30:00.000Z');
    const [inv] = await postDue(w, ['2027-01-31']);
    now = new Date('2027-01-30T04:30:00.000Z');
    await h.ports.reminders.runTenant(w.tenantId); // 30 January ran
    now = new Date('2027-01-31T18:33:00.000Z'); // 00:03 IST on 1 February: 31 January never ran
    expect(await h.ports.reminders.runTenant(w.tenantId)).toEqual({ properties: 1, runs: 1, occurrences: 1 });
    expect(await h.ports.reminders.runTenant(w.tenantId)).toEqual({ properties: 1, runs: 0, occurrences: 0 });
    await h.pump(w.tenantId, [DUE, QUEUED]);
    expect((await messagesOf(w.tenantId)).map((m) => [m.channel, m.source_event_id])).toEqual([
      ['email', `dues-reminder:${inv!.id}:0`],
    ]);
  });
});
