import { postInvoices, type PostingContext } from '@propsquare/application-receivables';
import { PREFERENCE_BACKFILL_CONSUMER } from '@propsquare/application-communications';
import type { EventEnvelope } from '@propsquare/contracts';
import { FakeEmailChannel, FakeWhatsAppChannel } from '@propsquare/infrastructure-communications';
import { PgReceivablesUnitOfWork } from '@propsquare/infrastructure-receivables';
import { UuidV7Generator } from '@propsquare/platform';
import type { Actor, Clock, LocalDate } from '@propsquare/shared-kernel';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildDispatcher, communicationsWorkerPorts, type WorkerDeps } from '../src/composition/build';
import { ANNOUNCEMENT_JOB, communicationsScheduledJobs, DELIVERY_SWEEP_JOB } from '../src/communications/jobs';
import { timedDispatchJobOf } from '../src/communications/delivery-handlers';
import { seedProductionProperty, seedTenantRow } from './support/composition';
import { startWorkerDb, type WorkerDb } from './support/db';
import { workerDeps } from './support/deps';
import { TEST_RECEIVABLES_KEK } from './support/receivables';

/**
 * I7 slice 8 (COM-09, BR-COM-05, BR-COM-04, OQ-325, OQ-451, OQ-452, NFR-08; ADR-0018 Addendum G): quiet hours through the real
 * worker composition on a simulated clock in Asia/Kolkata. Tenancy (the flag com.quiet_hours, the properties), Receivables (the
 * dues reads) and Residency (the announcement audience) are real; member contacts and the notice display are faked at their
 * boundary as in the reminder suite. A notice raised inside 22:00 to 07:00 IST is held on email (in-app at once) and sent once by
 * the first sweep at or after 07:00; a payment confirmation is sent at once; announcements and dues reminders are held like the
 * rest; switching the flag off releases the holds; a retry falling inside the window is held again. No new scheduled job: the
 * one-minute delivery sweep releases and dispatches. Synthetic data only.
 */
let db: WorkerDb;
const ids = new UuidV7Generator();
const kek = randomBytes(32);
let now = new Date('2027-01-10T04:30:00.000Z');
const clock: Clock = { now: () => now };
const ALL_TYPES = ['invoice_posted', 'payment_received', 'payment_failed', 'dues_reminder', 'announcement'];
const DUE = 'communications.dues-reminder.due.v1';
const QUEUED = 'communications.message.queued.v1';
const SEND = 'communications.announcement.send-requested.v1';
const REQUESTED = 'receivables.notification.requested.v1';
/** 07:00 IST on 1 February 2027: the end of the night of 31 January. */
const MORNING = new Date('2027-02-01T01:30:00.000Z');
/** The unit a receipt notice names (its code is the faked display read). */
const UNIT = ids.next();
/** R57: the property zone Tenancy's facts answer (Asia/Kolkata unless a test moves the property). */
let zone = 'Asia/Kolkata';

beforeAll(async () => {
  db = await startWorkerDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

function harness() {
  const email = new FakeEmailChannel();
  const deps: WorkerDeps = {
    ...workerDeps(db, kek),
    clock,
    messaging: { email, whatsapp: new FakeWhatsAppChannel() },
    jitter: () => 0,
    deliveryQueries: {
      properties: {
        facts: async (_t, list) =>
          list.map((id) => ({
            id,
            name: 'Synthetic Meadows',
            status: 'active',
            timezone: zone,
            notificationTypes: ALL_TYPES,
          })),
      },
      plans: { enabledChannels: async () => ['in_app', 'email'], monthlyNotificationLimit: async () => null },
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
        receipts: async (_t, _p, list) =>
          list.map((id) => ({
            id,
            number: 'RC/2026-27/000007',
            amountMinor: '1250000',
            date: '2027-01-31',
            unitId: UNIT,
          })),
        payments: async () => [],
        bookings: async () => [],
        unitCodes: async (_t, _p, list) => new Map(list.map((id) => [id, 'F-101'] as const)),
        tenantName: async () => 'Synthetic Estates',
      },
    },
  };
  const dispatcher = buildDispatcher(deps);
  const ports = communicationsWorkerPorts(deps);
  const jobs = communicationsScheduledJobs({
    backfill: ports.backfill,
    delivery: { sweepEveryMs: 60_000, sweep: ports.dispatch, usage: ports.usageCheck },
    announcements: ports.announcements,
  });
  const job = (name: string) => {
    const j = jobs.find((x) => x.name === name);
    if (!j || j.kind !== 'tenant' || j.transaction !== 'none') throw new Error(`no ${name} job`);
    return j;
  };
  const sweep = (tenantId: string) => job(DELIVERY_SWEEP_JOB).run({ tenantId, now, slot: now });
  const tickAnnouncements = (tenantId: string) => job(ANNOUNCEMENT_JOB).run({ tenantId, now, slot: now });
  const seen = new Set<string>();
  /**
   * R54: the delayed jobs of the queue, keyed by job id as BullMQ keys them (a job id already queued or completed adds nothing):
   * a held message.queued.v1 or a message.rescheduled.v1 waits until its notBefore; `fireDue` runs those that are due.
   */
  const timed = new Map<string, { due: number; e: EventEnvelope }>();
  const firedJobs = new Set<string>();
  let timedRuns = 0;
  const fireDue = async () => {
    for (const [jobId, j] of [...timed].sort((x, y) => x[1].due - y[1].due)) {
      if (j.due > now.getTime()) continue;
      timed.delete(jobId);
      firedJobs.add(jobId);
      timedRuns += 1;
      await dispatcher.deliver(j.e, 1, async () => undefined);
    }
  };
  /** Delivers every unseen event of the tenant (communications and receivables outboxes), as the relay and worker do. */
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
          WHERE tenant_id = $1 AND type = ANY($2::text[])
         UNION ALL
         SELECT id, type, occurred_at, property_id, aggregate_id, payload FROM receivables.outbox_event
          WHERE tenant_id = $1 AND type = ANY($2::text[])
         ORDER BY id`,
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
        const job = timedDispatchJobOf(e, now.getTime());
        if (job) {
          if (!timed.has(job.jobId) && !firedJobs.has(job.jobId))
            timed.set(job.jobId, { due: now.getTime() + job.delayMs, e });
          if (job.delayMs > 0) continue;
          await fireDue();
          continue;
        }
        await dispatcher.deliver(e, 1, async () => undefined);
      }
    }
    throw new Error('the outbox did not drain');
  };
  /** One event delivered as the worker does (a Tenancy event, outside the outboxes pumped here). */
  const deliver = (e: EventEnvelope) => dispatcher.deliver(e, 1, async () => undefined);
  return {
    deps,
    ports,
    email,
    sweep,
    tickAnnouncements,
    pump,
    fireDue,
    deliver,
    timed,
    timedRuns: () => timedRuns,
  };
}

/** The flag com.quiet_hours for a tenant (a tenant row over the platform default, off). */
const setFlag = (tenantId: string, enabled: boolean) =>
  db.superPool.query(
    `INSERT INTO tenancy.feature_flag (id, tenant_id, key, enabled) VALUES ($1, $2, 'com.quiet_hours', $3)
     ON CONFLICT (tenant_id, key) DO UPDATE SET enabled = EXCLUDED.enabled`,
    [ids.next(), tenantId, enabled],
  );

/**
 * A tenant (backfilled preferences, communications module on) with a property in Asia/Kolkata, quiet hours 22:00 to 07:00 on
 * (email and in-app), the dues reminder of the property sent on the due date at `reminderAt` (minutes after local midnight), and
 * two active residents.
 */
async function seedWorld(o: { flag: boolean; reminderAt: number }) {
  const tenantId = ids.next();
  const propertyId = ids.next();
  await seedTenantRow(db, tenantId);
  const { units } = await seedProductionProperty(db, {
    tenantId,
    propertyId,
    timezone: 'Asia/Kolkata',
    invoiceDay: 1,
    unitCount: 2,
  });
  await db.superPool.query(
    `INSERT INTO communications.inbox_event (consumer, event_id, tenant_id) VALUES ($1, $2, $2)`,
    [PREFERENCE_BACKFILL_CONSUMER, tenantId],
  );
  await db.superPool.query(
    `INSERT INTO tenancy.property_module (tenant_id, property_id, module_code, enabled) VALUES ($1, $2, 'communications', true)
     ON CONFLICT (property_id, module_code) DO UPDATE SET enabled = true`,
    [tenantId, propertyId],
  );
  await db.superPool.query(
    `INSERT INTO communications.property_channel_setting
       (id, tenant_id, property_id, enabled_channels, quiet_hours_enabled, quiet_hours_start, quiet_hours_end)
     VALUES ($1, $2, $3, ARRAY['in_app', 'email'], true, '22:00', '07:00')`,
    [ids.next(), tenantId, propertyId],
  );
  await db.superPool.query(
    `INSERT INTO communications.notification_rule (id, tenant_id, property_id, kind, offsets_days, send_time_minutes, channels)
     VALUES ($1, $2, $3, 'dues_reminder', ARRAY[0], $4, ARRAY['in_app', 'email'])`,
    [ids.next(), tenantId, propertyId, o.reminderAt],
  );
  for (let i = 0; i < 2; i += 1)
    await db.superPool.query(
      `INSERT INTO residency.member (id, tenant_id, property_id, name, email, status)
       VALUES ($1, $2, $3, 'Synthetic Resident', $4, 'active')`,
      [ids.next(), tenantId, propertyId, `resident.${i}@example.test`],
    );
  await setFlag(tenantId, o.flag);
  return { tenantId, propertyId, units };
}

/** One posted invoice due 31-01-2027 billed to a member of the first unit (the real posting, on the receivables schema). */
async function postDue(w: { tenantId: string; propertyId: string; units: string[] }): Promise<string> {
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
  await uow.run({ tenantId: w.tenantId, propertyId: w.propertyId, userId: admin.userId }, (tx) =>
    postInvoices(tx, ctx, [
      {
        party: { kind: 'unit' as const, id: w.units[0]! },
        lines: [{ description: 'Maintenance', hsnSac: null, taxRateBp: 0n, amountMinor: 1_250_000n }],
        billTo: { memberId: ids.next(), name: 'Synthetic Resident' },
        dueDate: '2027-01-31' as LocalDate,
      },
    ]),
  );
  const { rows } = await db.superPool.query<{ id: string }>(
    `SELECT id::text FROM receivables.invoice WHERE tenant_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1`,
    [w.tenantId],
  );
  return rows[0]!.id;
}

/** A receipt notice as Receivables writes it into its own outbox (payment_received: never held, OQ-325). */
async function writeReceiptNotice(w: { tenantId: string; propertyId: string }): Promise<void> {
  const memberId = ids.next();
  const id = ids.next();
  await db.superPool.query(
    `INSERT INTO receivables.outbox_event (id, tenant_id, property_id, type, aggregate_id, payload, occurred_at)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, now())`,
    [
      id,
      w.tenantId,
      w.propertyId,
      REQUESTED,
      memberId,
      JSON.stringify({
        templateKey: 'receivables.receipt.issued',
        idempotencyKey: id,
        recipient: { kind: 'member', memberId },
        channel: null,
        unitId: null,
        data: { receiptId: ids.next(), state: 'issued', receiptVersion: 1 },
      }),
    ],
  );
}

const messagesOf = async (tenantId: string, templateKey: string) =>
  (
    await db.superPool.query<{
      id: string;
      channel: string;
      status: string;
      attempts: number;
      not_before: Date | null;
      held_for: string | null;
    }>(
      `SELECT id::text, channel, status, attempts, not_before, held_for FROM communications.message
        WHERE tenant_id = $1 AND template_key = $2 ORDER BY id`,
      [tenantId, templateKey],
    )
  ).rows;
const inAppCount = async (tenantId: string, templateKey: string) =>
  (
    await db.superPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM communications.in_app_item WHERE tenant_id = $1 AND template_key = $2`,
      [tenantId, templateKey],
    )
  ).rows[0]!.n;
const REMINDER = 'receivables.dues.reminder';
const ANNOUNCEMENT = 'communications.announcement';

describe('COM-09 / BR-COM-05 quiet hours through the worker on the simulated clock (IST)', () => {
  it('COM-09: a dues reminder raised at 22:30 IST is held on email across midnight (in-app at once) and sent once by the first sweep at 07:00 IST', async () => {
    const h = harness();
    const w = await seedWorld({ flag: true, reminderAt: 22 * 60 + 30 });
    now = new Date('2027-01-10T04:30:00.000Z');
    await postDue(w);
    now = new Date('2027-01-31T17:00:00.000Z'); // 22:30 IST on the due date
    await h.ports.reminders.runTenant(w.tenantId);
    await h.pump(w.tenantId, [DUE, QUEUED]);
    expect(await inAppCount(w.tenantId, REMINDER)).toBe(1);
    expect(
      (await messagesOf(w.tenantId, REMINDER)).map((m) => [m.channel, m.status, m.not_before, m.held_for]),
    ).toEqual([['email', 'queued', MORNING, 'quiet_hours']]);
    const sentAt: string[] = [];
    // The one-minute sweep, sampled every 15 minutes from 22:45 IST to 08:30 IST.
    for (
      let t = Date.parse('2027-01-31T17:15:00.000Z');
      t <= Date.parse('2027-02-01T03:00:00.000Z');
      t += 15 * 60_000
    ) {
      now = new Date(t);
      const before = h.email.sent.length;
      await h.sweep(w.tenantId);
      await h.pump(w.tenantId, [QUEUED]);
      if (h.email.sent.length > before) sentAt.push(now.toISOString());
    }
    expect(sentAt).toEqual([MORNING.toISOString()]);
    expect(h.email.sent).toHaveLength(1);
    expect((await messagesOf(w.tenantId, REMINDER))[0]).toMatchObject({ status: 'sent', attempts: 1 });
  });

  it('BR-COM-05 / OQ-325: a payment confirmation (receipt) at 23:30 IST is sent at once', async () => {
    const h = harness();
    const w = await seedWorld({ flag: true, reminderAt: 600 });
    now = new Date('2027-01-31T18:00:00.000Z');
    await writeReceiptNotice(w);
    await h.pump(w.tenantId, [REQUESTED, QUEUED]);
    const [m] = await messagesOf(w.tenantId, 'receivables.receipt.issued');
    expect(m).toMatchObject({ channel: 'email', status: 'sent', not_before: null, held_for: null });
    expect(h.email.sent).toHaveLength(1);
  });

  it('COM-09 / BR-COM-05: an announcement fired at 23:00 IST is held on email for every recipient until 07:00 IST; in-app at once; each sent once after', async () => {
    const h = harness();
    const w = await seedWorld({ flag: true, reminderAt: 600 });
    now = new Date('2027-01-31T17:30:00.000Z'); // 23:00 IST
    const a = ids.next();
    await db.superPool.query(
      `INSERT INTO communications.announcement (id, tenant_id, property_id, title, body, audience, channels, status,
         scheduled_at, updated_at)
       VALUES ($1, $2, $3, 'Water supply interruption', 'Synthetic notice body.', '{"kind":"property"}',
         ARRAY['in_app', 'email'], 'scheduled', $4, $4)`,
      [a, w.tenantId, w.propertyId, new Date(now.getTime() - 60_000)],
    );
    await h.tickAnnouncements(w.tenantId);
    await h.pump(w.tenantId, [SEND, QUEUED]);
    // Every active member of the property (the seeded property's own resident and the two added here).
    const { rows } = await db.superPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM residency.member WHERE property_id = $1 AND status = 'active'`,
      [w.propertyId],
    );
    const recipients = rows[0]!.n;
    expect(recipients).toBeGreaterThanOrEqual(2);
    expect(await inAppCount(w.tenantId, ANNOUNCEMENT)).toBe(recipients);
    const held = await messagesOf(w.tenantId, ANNOUNCEMENT);
    expect(held.map((m) => [m.status, m.not_before, m.held_for])).toEqual(
      Array.from({ length: recipients }, () => ['queued', MORNING, 'quiet_hours']),
    );
    expect(h.email.sent).toHaveLength(0);
    now = MORNING;
    await h.sweep(w.tenantId);
    await h.sweep(w.tenantId);
    expect((await messagesOf(w.tenantId, ANNOUNCEMENT)).map((m) => m.status)).toEqual(
      Array.from({ length: recipients }, () => 'sent'),
    );
    expect(h.email.sent).toHaveLength(recipients);
  });

  it('COM-09 / OQ-452: switching the flag off releases the held messages at the next sweep, inside the window; each is sent once (none lost)', async () => {
    const h = harness();
    const w = await seedWorld({ flag: true, reminderAt: 23 * 60 });
    now = new Date('2027-01-10T04:30:00.000Z');
    await postDue(w);
    now = new Date('2027-01-31T17:30:00.000Z'); // 23:00 IST
    await h.ports.reminders.runTenant(w.tenantId);
    await h.pump(w.tenantId, [DUE, QUEUED]);
    expect((await messagesOf(w.tenantId, REMINDER))[0]).toMatchObject({ held_for: 'quiet_hours' });
    await setFlag(w.tenantId, false);
    now = new Date('2027-01-31T17:35:00.000Z'); // 23:05 IST, still inside the window
    await h.sweep(w.tenantId);
    await h.sweep(w.tenantId);
    expect((await messagesOf(w.tenantId, REMINDER))[0]).toMatchObject({ status: 'sent', held_for: null });
    expect(h.email.sent).toHaveLength(1);
  });

  it('BR-COM-04 / OQ-451: a retry that falls due inside the window is held again (no attempt spent, never dropped) and sent at 07:00 IST', async () => {
    const h = harness();
    const w = await seedWorld({ flag: true, reminderAt: 21 * 60 + 55 });
    now = new Date('2027-01-10T04:30:00.000Z');
    await postDue(w);
    now = new Date('2027-01-31T16:29:45.000Z'); // 21:59:45 IST: outside the window, the first attempt fails transiently
    h.email.failNext('transient');
    await h.ports.reminders.runTenant(w.tenantId);
    await h.pump(w.tenantId, [DUE, QUEUED]);
    expect((await messagesOf(w.tenantId, REMINDER))[0]).toMatchObject({
      status: 'queued',
      attempts: 1,
      held_for: null,
    });
    now = new Date('2027-01-31T16:35:00.000Z'); // 22:05 IST: the retry is due, inside the window
    await h.sweep(w.tenantId);
    expect((await messagesOf(w.tenantId, REMINDER))[0]).toMatchObject({
      status: 'queued',
      attempts: 1,
      not_before: MORNING,
      held_for: 'quiet_hours',
    });
    expect(h.email.sent).toHaveLength(0);
    now = MORNING;
    await h.sweep(w.tenantId);
    expect((await messagesOf(w.tenantId, REMINDER))[0]).toMatchObject({ status: 'sent', attempts: 2 });
    expect(h.email.sent).toHaveLength(1);
  });
});

describe('@isolation NFR-08 quiet hours are per tenant through the worker', () => {
  it("NFR-08: tenant A (flag on) holds while tenant B (flag off) sends at once; B's sweep never releases A's holds; A's sweep never touches B", async () => {
    const h = harness();
    const a = await seedWorld({ flag: true, reminderAt: 23 * 60 });
    const b = await seedWorld({ flag: false, reminderAt: 23 * 60 });
    now = new Date('2027-01-10T04:30:00.000Z');
    await postDue(a);
    await postDue(b);
    now = new Date('2027-01-31T17:30:00.000Z'); // 23:00 IST
    for (const t of [a, b]) {
      await h.ports.reminders.runTenant(t.tenantId);
      await h.pump(t.tenantId, [DUE, QUEUED]);
    }
    expect((await messagesOf(b.tenantId, REMINDER))[0]).toMatchObject({ status: 'sent', held_for: null });
    now = new Date('2027-01-31T17:35:00.000Z');
    await h.sweep(b.tenantId);
    await h.sweep(a.tenantId);
    expect((await messagesOf(a.tenantId, REMINDER))[0]).toMatchObject({
      status: 'queued',
      not_before: MORNING,
      held_for: 'quiet_hours',
    });
    expect(h.email.sent).toHaveLength(1);
  });
});

// ---- I7 slice 8 fix pass (R56.3): the contract-tester proposals ----

describe('CT COM-09 / BR-COM-05 the announcement fan-out itself holds (not only the send-time re-check)', () => {
  it('COM-09 / BR-COM-05: right after the fan-out at 23:00 IST, before any dispatch job runs, each email row is held and its decision says held', async () => {
    const h = harness();
    const w = await seedWorld({ flag: true, reminderAt: 600 });
    now = new Date('2027-01-31T17:30:00.000Z'); // 23:00 IST
    const a = ids.next();
    await db.superPool.query(
      `INSERT INTO communications.announcement (id, tenant_id, property_id, title, body, audience, channels, status,
         scheduled_at, updated_at)
       VALUES ($1, $2, $3, 'Lift maintenance', 'Synthetic notice body.', '{"kind":"property"}',
         ARRAY['in_app', 'email'], 'scheduled', $4, $4)`,
      [a, w.tenantId, w.propertyId, new Date(now.getTime() - 60_000)],
    );
    await h.tickAnnouncements(w.tenantId);
    await h.pump(w.tenantId, [SEND]); // the fan-out only: no communications.message.queued.v1 job is run
    const rows = (await messagesOf(w.tenantId, ANNOUNCEMENT)).filter((m) => m.status === 'queued');
    expect(rows.length).toBeGreaterThanOrEqual(2);
    for (const m of rows) expect([m.not_before, m.held_for]).toEqual([MORNING, 'quiet_hours']);
    const { rows: decisions } = await db.superPool.query<{
      d: { channel: string; outcome: string; heldUntil: string | null };
    }>(
      `SELECT jsonb_array_elements(n.decisions) AS d FROM communications.notification n
        WHERE n.tenant_id = $1 AND n.template_key = $2 AND n.source_event_id LIKE $3`,
      [w.tenantId, ANNOUNCEMENT, `%${a}%`],
    );
    const email = decisions.map((r) => r.d).filter((d) => d.channel === 'email');
    expect(email.length).toBe(rows.length);
    for (const d of email) expect([d.outcome, d.heldUntil]).toEqual(['held', MORNING.toISOString()]);
    expect(h.email.sent).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// I7 slice 8 fix pass (R54, R57; ADR-0018 Amendment G1): the timed release and the property zone through the worker.
// ---------------------------------------------------------------------------------------------------------------------------

const RESCHEDULED = 'communications.message.rescheduled.v1';
const INVOICE_NOTICE = 'receivables.invoice.issued';

/** `n` invoice notices to `n` members, as Receivables writes them into its own outbox. */
async function writeInvoiceNotices(w: { tenantId: string; propertyId: string }, n: number): Promise<void> {
  for (let i = 0; i < n; i += 1) {
    const memberId = ids.next();
    const id = ids.next();
    await db.superPool.query(
      `INSERT INTO receivables.outbox_event (id, tenant_id, property_id, type, aggregate_id, payload, occurred_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, now())`,
      [
        id,
        w.tenantId,
        w.propertyId,
        REQUESTED,
        memberId,
        JSON.stringify({
          templateKey: INVOICE_NOTICE,
          idempotencyKey: id,
          recipient: { kind: 'member', memberId },
          channel: null,
          unitId: UNIT,
          data: { invoiceId: ids.next(), dueDate: '2027-01-31', totalMinor: '1250000' },
        }),
      ],
    );
  }
}

describe('R54 / M1 the timed release: each hold has its own dispatch at the window end', () => {
  it('R54: 130 notices held at 23:30 IST (more than SWEEP_BATCH) all go out at 07:00 IST through their own timed jobs, with no sweep', async () => {
    zone = 'Asia/Kolkata';
    const h = harness();
    const w = await seedWorld({ flag: true, reminderAt: 600 });
    now = new Date('2027-01-31T18:00:00.000Z'); // 23:30 IST
    await writeInvoiceNotices(w, 130);
    await h.pump(w.tenantId, [REQUESTED, QUEUED]);
    const held = await messagesOf(w.tenantId, INVOICE_NOTICE);
    expect(held).toHaveLength(130);
    expect(held.every((m) => m.status === 'queued' && m.held_for === 'quiet_hours')).toBe(true);
    expect(h.timed.size).toBe(130);
    expect([...h.timed.keys()].every((k) => /^[0-9a-f-]{36}@\d+$/.test(k))).toBe(true);
    now = new Date(MORNING.getTime() - 1);
    await h.fireDue();
    expect(h.email.sent).toHaveLength(0);
    now = MORNING;
    await h.fireDue();
    expect(h.timedRuns()).toBe(130);
    expect(h.email.sent).toHaveLength(130);
    expect((await messagesOf(w.tenantId, INVOICE_NOTICE)).every((m) => m.status === 'sent' && m.attempts === 1)).toBe(
      true,
    );
  });

  it('R54: a duplicate delayed job (the same job run twice, or a re-relayed event) sends the message once', async () => {
    zone = 'Asia/Kolkata';
    const h = harness();
    const w = await seedWorld({ flag: true, reminderAt: 600 });
    now = new Date('2027-01-31T18:00:00.000Z');
    await writeInvoiceNotices(w, 1);
    await h.pump(w.tenantId, [REQUESTED, QUEUED]);
    const [job] = [...h.timed.values()];
    now = MORNING;
    await h.fireDue();
    await h.deliver(job!.e);
    await h.deliver(job!.e);
    expect(h.email.sent).toHaveLength(1);
  });

  it('R54 / OQ-451: a retry re-held inside the window is rescheduled (message.rescheduled.v1) and sent by its timed job at 07:00 IST', async () => {
    zone = 'Asia/Kolkata';
    const h = harness();
    const w = await seedWorld({ flag: true, reminderAt: 21 * 60 + 55 });
    now = new Date('2027-01-10T04:30:00.000Z');
    await postDue(w);
    now = new Date('2027-01-31T16:29:45.000Z'); // 21:59:45 IST: the first attempt fails transiently
    h.email.failNext('transient');
    await h.ports.reminders.runTenant(w.tenantId);
    await h.pump(w.tenantId, [DUE, QUEUED]);
    now = new Date('2027-01-31T16:35:00.000Z'); // 22:05 IST: the sweep claims the retry and dispatch holds it again
    await h.sweep(w.tenantId);
    await h.pump(w.tenantId, [RESCHEDULED]);
    expect(h.timed.size).toBe(1);
    now = MORNING;
    await h.fireDue();
    expect((await messagesOf(w.tenantId, REMINDER))[0]).toMatchObject({ status: 'sent', attempts: 2, held_for: null });
    expect(h.email.sent).toHaveLength(1);
  });
});

describe('R57 / COM-09 the holds follow the property timezone through the worker (tenancy.property.updated.v1)', () => {
  const propertyUpdated = (w: { tenantId: string; propertyId: string }): EventEnvelope => ({
    id: ids.next(),
    type: 'tenancy.property.updated.v1',
    occurredAt: now.toISOString(),
    tenantId: w.tenantId,
    propertyId: w.propertyId,
    aggregateId: w.propertyId,
    payload: { version: 2, status: 'active' },
    traceparent: null,
  });

  it('R57: moved east (Asia/Tokyo) at 23:30 IST, the hold comes forward to 07:00 JST and its new timed job sends it then', async () => {
    zone = 'Asia/Kolkata';
    const h = harness();
    const w = await seedWorld({ flag: true, reminderAt: 600 });
    now = new Date('2027-01-31T18:00:00.000Z'); // 23:30 IST = 03:00 JST
    await writeInvoiceNotices(w, 1);
    await h.pump(w.tenantId, [REQUESTED, QUEUED]);
    zone = 'Asia/Tokyo';
    await h.deliver(propertyUpdated(w));
    const jst = new Date('2027-01-31T22:00:00.000Z'); // 07:00 JST on 1 February
    expect((await messagesOf(w.tenantId, INVOICE_NOTICE))[0]).toMatchObject({
      not_before: jst,
      held_for: 'quiet_hours',
    });
    await h.pump(w.tenantId, [RESCHEDULED]);
    now = jst;
    await h.fireDue();
    expect(h.email.sent).toHaveLength(1);
    zone = 'Asia/Kolkata';
  });

  it('R57: moved west (Asia/Dubai) at 23:30 IST, the hold goes back to 07:00 GST and nothing is sent at 07:00 IST', async () => {
    zone = 'Asia/Kolkata';
    const h = harness();
    const w = await seedWorld({ flag: true, reminderAt: 600 });
    now = new Date('2027-01-31T18:00:00.000Z'); // 23:30 IST = 22:00 GST
    await writeInvoiceNotices(w, 1);
    await h.pump(w.tenantId, [REQUESTED, QUEUED]);
    zone = 'Asia/Dubai';
    await h.deliver(propertyUpdated(w));
    const gst = new Date('2027-02-01T03:00:00.000Z'); // 07:00 GST
    expect((await messagesOf(w.tenantId, INVOICE_NOTICE))[0]).toMatchObject({
      not_before: gst,
      held_for: 'quiet_hours',
    });
    await h.pump(w.tenantId, [RESCHEDULED]);
    now = MORNING; // 07:00 IST: the old job runs and finds the message not yet due
    await h.fireDue();
    await h.sweep(w.tenantId);
    expect(h.email.sent).toHaveLength(0);
    now = gst;
    await h.fireDue();
    expect(h.email.sent).toHaveLength(1);
    zone = 'Asia/Kolkata';
  });
});
