import { PREFERENCE_BACKFILL_CONSUMER } from '@propsquare/application-communications';
import type { EventEnvelope } from '@propsquare/contracts';
import { FakeEmailChannel, FakeWhatsAppChannel } from '@propsquare/infrastructure-communications';
import { FakeUploadSigner, UuidV7Generator } from '@propsquare/platform';
import type { Clock } from '@propsquare/shared-kernel';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildDispatcher, communicationsWorkerPorts, type WorkerDeps } from '../src/composition/build';
import {
  ANNOUNCEMENT_JOB,
  ANNOUNCEMENT_UPLOAD_PURGE_JOB,
  communicationsScheduledJobs,
} from '../src/communications/jobs';
import { seedProductionProperty, seedTenantRow } from './support/composition';
import { startWorkerDb, type WorkerDb } from './support/db';
import { workerDeps } from './support/deps';

/**
 * I7 slice 7 (COM-04, BR-COM-02, BR-COM-05, OQ-335, NFR-08; I7.md "Announcements"): the announcements through the real worker
 * composition on a simulated clock. Tenancy and Residency are real (published queries on the migrated database); the property
 * facts and the plan are faked at their boundary as in the reminder suite. The tenant job fires due announcements (catch-up
 * included) and resumes a stopped fan-out; `communications.announcement.send-requested.v1` runs the fan-out; each queued message
 * goes through dispatch to the fake providers. Synthetic data only.
 */
let db: WorkerDb;
const ids = new UuidV7Generator();
const kek = randomBytes(32);
let now = new Date('2027-01-10T04:30:00.000Z');
const clock: Clock = { now: () => now };
// R47: the property also offers the staff notices (its template's notificationTypes), so the author's auto-cancelled notice is sent.
const ALL_TYPES = [
  'invoice_posted',
  'payment_received',
  'payment_failed',
  'dues_reminder',
  'announcement',
  'staff_operational',
];
const SEND = 'communications.announcement.send-requested.v1';
const QUEUED = 'communications.message.queued.v1';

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
    },
  };
  const dispatcher = buildDispatcher(deps);
  const ports = communicationsWorkerPorts(deps);
  const job = communicationsScheduledJobs({ backfill: ports.backfill, announcements: ports.announcements }).find(
    (j) => j.name === ANNOUNCEMENT_JOB,
  );
  if (!job || job.kind !== 'tenant' || job.transaction !== 'none') throw new Error('no announcement job');
  const tick = (tenantId: string) => job.run({ tenantId, now, slot: now });
  const seen = new Set<string>();
  /** Delivers every unseen communications event of the tenant (of these types), as the relay and worker do, until drained. */
  const pump = async (tenantId: string, types: readonly string[] = [SEND, QUEUED]) => {
    for (let round = 0; round < 10; round += 1) {
      const fresh = (await outboxOf(tenantId, types)).filter((e) => !seen.has(e.id));
      if (fresh.length === 0) return;
      for (const e of fresh) {
        seen.add(e.id);
        await dispatcher.deliver(e, 1, async () => undefined);
      }
    }
    throw new Error('the outbox did not drain');
  };
  return { deps, ports, dispatcher, email, tick, pump };
}

async function outboxOf(tenantId: string, types: readonly string[]): Promise<EventEnvelope[]> {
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
  return rows.map((r) => ({
    id: r.id,
    type: r.type,
    occurredAt: new Date(r.occurred_at).toISOString(),
    tenantId,
    propertyId: r.property_id,
    aggregateId: r.aggregate_id,
    payload: r.payload,
    traceparent: null,
  }));
}

const setCommunicationsModule = (tenantId: string, propertyId: string, enabled: boolean) =>
  db.superPool.query(
    `INSERT INTO tenancy.property_module (tenant_id, property_id, module_code, enabled) VALUES ($1, $2, 'communications', $3)
     ON CONFLICT (property_id, module_code) DO UPDATE SET enabled = EXCLUDED.enabled`,
    [tenantId, propertyId, enabled],
  );

/** A tenant (backfilled preferences) with a property in Asia/Kolkata: four active members and one archived. */
async function seedWorld(): Promise<{ tenantId: string; propertyId: string; active: string[]; archived: string }> {
  const tenantId = ids.next();
  const propertyId = ids.next();
  await seedTenantRow(db, tenantId);
  await seedProductionProperty(db, { tenantId, propertyId, timezone: 'Asia/Kolkata', invoiceDay: 1, unitCount: 2 });
  await db.superPool.query(
    `INSERT INTO communications.inbox_event (consumer, event_id, tenant_id) VALUES ($1, $2, $2)`,
    [PREFERENCE_BACKFILL_CONSUMER, tenantId],
  );
  await setCommunicationsModule(tenantId, propertyId, true);
  const member = async (status: string) => {
    const id = ids.next();
    await db.superPool.query(
      `INSERT INTO residency.member (id, tenant_id, property_id, name, email, status)
       VALUES ($1, $2, $3, 'Synthetic Resident', $4, $5)`,
      [id, tenantId, propertyId, `resident.${id}@example.test`, status],
    );
    return id;
  };
  for (let i = 0; i < 3; i += 1) await member('active');
  const archived = await member('archived');
  const { rows } = await db.superPool.query<{ id: string }>(
    `SELECT id::text FROM residency.member WHERE property_id = $1 AND status = 'active' ORDER BY id`,
    [propertyId],
  );
  return { tenantId, propertyId, active: rows.map((r) => r.id), archived };
}

/** An announcement row as the API leaves it (scheduled, sending or cancelled), to the whole property by in-app and email. */
async function announcement(
  w: { tenantId: string; propertyId: string },
  o: { status: 'scheduled' | 'sending' | 'cancelled'; scheduledAt?: Date; startedAt?: Date },
): Promise<string> {
  const id = ids.next();
  await db.superPool.query(
    `INSERT INTO communications.announcement (id, tenant_id, property_id, title, body, audience, channels, status, scheduled_at,
       send_started_at, cancelled_at, updated_at)
     VALUES ($1, $2, $3, 'Water supply interruption', 'Synthetic notice body.', '{"kind":"property"}', ARRAY['in_app', 'email'],
       $4, $5, $6, $7, $8)`,
    [
      id,
      w.tenantId,
      w.propertyId,
      o.status,
      o.scheduledAt ?? null,
      o.startedAt ?? null,
      o.status === 'cancelled' ? now : null,
      o.startedAt ?? now,
    ],
  );
  return id;
}

const stateOf = async (id: string) =>
  (
    await db.superPool.query<{ status: string; recipient_count: number | null; sent_at: Date | null }>(
      `SELECT status, recipient_count, sent_at FROM communications.announcement WHERE id = $1`,
      [id],
    )
  ).rows[0]!;

/** Messages and in-app items of the announcement, per channel and member. */
async function deliveriesOf(tenantId: string, announcementId: string) {
  const messages = (
    await db.superPool.query<{ channel: string; recipient_id: string; status: string }>(
      `SELECT channel, recipient_id::text, status FROM communications.message
        WHERE tenant_id = $1 AND template_key = 'communications.announcement' AND source_event_id LIKE '%' || $2 || '%'
        ORDER BY recipient_id, channel`,
      [tenantId, announcementId],
    )
  ).rows;
  const inApp = (
    await db.superPool.query<{ recipient_id: string }>(
      `SELECT recipient_id::text FROM communications.in_app_item
        WHERE tenant_id = $1 AND template_key = 'communications.announcement' AND source_event_id LIKE '%' || $2 || '%'
        ORDER BY recipient_id`,
      [tenantId, announcementId],
    )
  ).rows.map((r) => r.recipient_id);
  return { messages, inApp };
}

describe('COM-04 the announcement fan-out through the worker', () => {
  it('COM-04 / BR-COM-05: a due announcement fans out once per active member and channel; archived never; an opted-out member gets the in-app notice but no email; a duplicate trigger adds nothing', async () => {
    const h = harness();
    const w = await seedWorld();
    now = new Date('2027-01-10T04:30:00.000Z');
    const [optedOut] = w.active;
    await db.superPool.query(
      `INSERT INTO communications.notification_preference (id, tenant_id, property_id, recipient_kind, recipient_id,
         notification_type, channel, enabled)
       VALUES ($1, $2, $3, 'member', $4, 'announcement', 'email', false)`,
      [ids.next(), w.tenantId, w.propertyId, optedOut],
    );
    const a = await announcement(w, { status: 'scheduled', scheduledAt: new Date(now.getTime() - 60_000) });
    await h.tick(w.tenantId);
    await h.pump(w.tenantId);
    expect(await stateOf(a)).toMatchObject({ status: 'sent', recipient_count: 4, sent_at: expect.any(Date) });
    const d = await deliveriesOf(w.tenantId, a);
    expect(d.inApp).toEqual([...w.active].sort());
    const emails = d.messages.filter((m) => m.channel === 'email');
    expect(emails.map((m) => m.recipient_id).sort()).toEqual(w.active.filter((m) => m !== optedOut).sort());
    expect(emails.every((m) => m.status === 'sent')).toBe(true);
    expect(h.email.sent).toHaveLength(3);
    expect(h.email.sent.some((s) => s.to === `resident.${w.archived}@example.test`)).toBe(false);
    expect(h.email.sent.some((s) => s.to === `resident.${optedOut}@example.test`)).toBe(false);
    const [trigger] = await outboxOf(w.tenantId, [SEND]);
    await h.dispatcher.deliver(trigger!, 2, async () => undefined);
    await h.pump(w.tenantId);
    expect((await deliveriesOf(w.tenantId, a)).messages).toHaveLength(emails.length);
    expect(h.email.sent).toHaveLength(3);
    const audits = await db.superPool.query(
      `SELECT action FROM audit.audit_log WHERE entity_id = $1 AND action LIKE 'communications.announcement.%' ORDER BY occurred_at`,
      [a],
    );
    expect(audits.rows.map((r) => r.action)).toEqual([
      'communications.announcement.send_started',
      'communications.announcement.sent',
    ]);
  });
});

describe('COM-04 / OQ-335 the scheduled announcements on the simulated clock (IST)', () => {
  it('COM-04: a scheduled send fires at its time, a cancelled one never does, a past-due one is caught up at the first tick', async () => {
    const h = harness();
    const w = await seedWorld();
    now = new Date('2027-01-10T04:30:00.000Z');
    const due = await announcement(w, { status: 'scheduled', scheduledAt: new Date('2027-01-10T05:00:00.000Z') });
    const cancelled = await announcement(w, { status: 'cancelled', scheduledAt: new Date('2027-01-10T05:00:00.000Z') });
    const late = await announcement(w, { status: 'scheduled', scheduledAt: new Date('2027-01-10T02:30:00.000Z') });
    const fired: Record<string, string> = {};
    for (let t = now.getTime(); t <= Date.parse('2027-01-10T06:00:00.000Z'); t += 5 * 60_000) {
      now = new Date(t);
      await h.tick(w.tenantId);
      await h.pump(w.tenantId);
      for (const id of [due, cancelled, late])
        if (!fired[id] && (await stateOf(id)).status === 'sent') fired[id] = now.toISOString();
    }
    expect(fired).toEqual({ [late]: '2027-01-10T04:30:00.000Z', [due]: '2027-01-10T05:00:00.000Z' });
    expect((await stateOf(cancelled)).status).toBe('cancelled');
    expect((await deliveriesOf(w.tenantId, cancelled)).inApp).toEqual([]);
    expect(h.email.sent).toHaveLength(8);
  });

  it('R43 / ORG-04: a property whose communications module is off is skipped; once on, the due announcement fires', async () => {
    const h = harness();
    const w = await seedWorld();
    now = new Date('2027-01-10T04:30:00.000Z');
    const a = await announcement(w, { status: 'scheduled', scheduledAt: new Date(now.getTime() - 60_000) });
    await setCommunicationsModule(w.tenantId, w.propertyId, false);
    await h.tick(w.tenantId);
    await h.pump(w.tenantId);
    expect((await stateOf(a)).status).toBe('scheduled');
    await setCommunicationsModule(w.tenantId, w.propertyId, true);
    now = new Date(now.getTime() + 5 * 60_000);
    await h.tick(w.tenantId);
    await h.pump(w.tenantId);
    expect((await stateOf(a)).status).toBe('sent');
  });

  it('BR-COM-02: a fan-out stopped mid-way (its trigger lost, some recipients written) is resumed by the tenant job and completes once per member and channel', async () => {
    const h = harness();
    const w = await seedWorld();
    now = new Date('2027-01-10T04:30:00.000Z');
    const a = await announcement(w, { status: 'sending', startedAt: new Date(now.getTime() - 10 * 60_000) });
    for (const m of w.active.slice(0, 2))
      await db.superPool.query(
        `INSERT INTO communications.announcement_recipient (id, tenant_id, property_id, announcement_id, member_id)
         VALUES ($1, $2, $3, $4, $5)`,
        [ids.next(), w.tenantId, w.propertyId, a, m],
      );
    await h.tick(w.tenantId);
    await h.pump(w.tenantId);
    expect(await stateOf(a)).toMatchObject({ status: 'sent', recipient_count: 4 });
    const d = await deliveriesOf(w.tenantId, a);
    expect(d.inApp).toEqual([...w.active].sort());
    expect(d.messages.filter((m) => m.channel === 'email').map((m) => m.recipient_id)).toEqual([...w.active].sort());
    expect(h.email.sent).toHaveLength(4);
  });
});

describe('@isolation NFR-08 the announcement job and fan-out across tenants', () => {
  it('NFR-08 @isolation: tenant B’s job never fires tenant A’s announcement; a trigger under tenant B naming A’s announcement finds nothing', async () => {
    const h = harness();
    const a = await seedWorld();
    const b = await seedWorld();
    now = new Date('2027-01-10T04:30:00.000Z');
    const ofA = await announcement(a, { status: 'scheduled', scheduledAt: new Date(now.getTime() - 60_000) });
    const sendingOfA = await announcement(a, { status: 'sending', startedAt: now });
    await h.tick(b.tenantId);
    await h.pump(b.tenantId);
    expect((await stateOf(ofA)).status).toBe('scheduled');
    const forged: EventEnvelope = {
      id: ids.next(),
      type: SEND,
      occurredAt: now.toISOString(),
      tenantId: b.tenantId,
      propertyId: b.propertyId,
      aggregateId: sendingOfA,
      payload: { announcementId: sendingOfA },
      traceparent: null,
    };
    await h.dispatcher.deliver(forged, 1, async () => undefined);
    const forgedPath: EventEnvelope = { ...forged, id: ids.next(), propertyId: a.propertyId };
    await h.dispatcher.deliver(forgedPath, 1, async () => undefined);
    expect(await stateOf(sendingOfA)).toMatchObject({ status: 'sending', recipient_count: null });
    const recipients = await db.superPool.query(
      `SELECT 1 FROM communications.announcement_recipient WHERE announcement_id = $1`,
      [sendingOfA],
    );
    expect(recipients.rows).toHaveLength(0);
    expect(h.email.sent).toHaveLength(0);
    await h.tick(a.tenantId);
    await h.pump(a.tenantId);
    expect((await stateOf(ofA)).status).toBe('sent');
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// Contract-test proposals (I7 slice 7, CT). Target: apps/worker/test/communications-announcements.int.test.ts (append at end).
// The worker composition's audience wiring (property-registry units, Residency occupancies, Receivables defaulters) and the
// scheduler's archived-property skip, through the real composition (mutants W06, W07, W09 and the rest in mutants.md).
// ---------------------------------------------------------------------------------------------------------------------------
async function ctAnnouncement(
  w: { tenantId: string; propertyId: string },
  audience: Record<string, unknown>,
  scheduledAt: Date,
): Promise<string> {
  const id = ids.next();
  await db.superPool.query(
    `INSERT INTO communications.announcement (id, tenant_id, property_id, title, body, audience, channels, status, scheduled_at,
       updated_at)
     VALUES ($1, $2, $3, 'Lift maintenance', 'Synthetic notice body.', $4::jsonb, ARRAY['in_app'], 'scheduled', $5, $5)`,
    [id, w.tenantId, w.propertyId, JSON.stringify(audience), scheduledAt],
  );
  return id;
}

describe('CT COM-04 the worker resolves each audience kind through the real published queries', () => {
  it('COM-04: a unit-type and an occupancy-type audience reach exactly the owner of the seeded flat (not the three members without an occupancy)', async () => {
    const h = harness();
    const w = await seedWorld();
    now = new Date('2027-01-10T04:30:00.000Z');
    const owner = (
      await db.superPool.query<{ member_id: string; unit_type_id: string }>(
        `SELECT o.member_id::text, u.unit_type_id::text FROM residency.occupancy o
           JOIN property_registry.unit u ON u.id = o.unit_id
          WHERE o.property_id = $1 AND o.type = 'owner'`,
        [w.propertyId],
      )
    ).rows;
    expect(owner).toHaveLength(1);
    const byType = await ctAnnouncement(w, { kind: 'unit_types', unitTypeIds: [owner[0]!.unit_type_id] }, now);
    const byOccupancy = await ctAnnouncement(w, { kind: 'occupancy_types', occupancyTypes: ['owner'] }, now);
    const tenants = await ctAnnouncement(w, { kind: 'occupancy_types', occupancyTypes: ['tenant_occupant'] }, now);
    await h.tick(w.tenantId);
    await h.pump(w.tenantId);
    for (const a of [byType, byOccupancy]) {
      expect(await stateOf(a)).toMatchObject({ status: 'sent', recipient_count: 1 });
      expect((await deliveriesOf(w.tenantId, a)).inApp).toEqual([owner[0]!.member_id]);
    }
    // Adapted (owner ruling R47, OQ-434): an audience empty when it falls due is cancelled by the system, never sent to nobody.
    expect(
      (
        await db.superPool.query(`SELECT status, cancel_reason FROM communications.announcement WHERE id = $1`, [
          tenants,
        ])
      ).rows,
    ).toEqual([{ status: 'cancelled', cancel_reason: 'audience_empty' }]);
  });

  it("OQ-327: the fan-out's defaulters read is Receivables' published query (it validates its input; no stand-in)", async () => {
    const h = harness();
    const w = await seedWorld();
    // Adapted (owner ruling R48): Receivables publishes the overdue accounts (`defaulterAccounts`), no longer bill-to members.
    const d = (
      h.ports.announcementFanOut as unknown as {
        d: { audience: { defaulters: { defaulterAccounts: (i: unknown) => Promise<unknown> } } };
      }
    ).d;
    await expect(
      d.audience.defaulters.defaulterAccounts({
        tenantId: w.tenantId,
        propertyId: w.propertyId,
        today: 'not-a-date',
        minDaysOverdue: 1,
        after: null,
        limit: 10,
      }),
    ).rejects.toThrow(TypeError);
    await expect(
      d.audience.defaulters.defaulterAccounts({
        tenantId: w.tenantId,
        propertyId: w.propertyId,
        today: '2027-01-10',
        minDaysOverdue: 1,
        after: null,
        limit: 10,
      }),
    ).resolves.toEqual({ items: [], next: null });
  });

  it('ORG-07: the tenant job fires nothing on an archived property (read through Tenancy), and fires once it is active again', async () => {
    const h = harness();
    const w = await seedWorld();
    now = new Date('2027-01-10T04:30:00.000Z');
    const a = await ctAnnouncement(w, { kind: 'property' }, new Date(now.getTime() - 60_000));
    await db.superPool.query(`UPDATE tenancy.property SET status = 'archived', archived_at = $2 WHERE id = $1`, [
      w.propertyId,
      now,
    ]);
    await h.tick(w.tenantId);
    await h.pump(w.tenantId);
    expect((await stateOf(a)).status).toBe('scheduled');
    await db.superPool.query(`UPDATE tenancy.property SET status = 'active', archived_at = NULL WHERE id = $1`, [
      w.propertyId,
    ]);
    now = new Date(now.getTime() + 5 * 60_000);
    await h.tick(w.tenantId);
    await h.pump(w.tenantId);
    expect((await stateOf(a)).status).toBe('sent');
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// I7 slice 7 fix pass (owner rulings R47, R48, R50; 2026-12-14) through the real worker composition.
// ---------------------------------------------------------------------------------------------------------------------------
const AUTO = 'communications.announcement.auto-cancelled.v1';

describe('R47 / OQ-434 / OQ-435 the system cancels a due scheduled announcement and tells its author in-app', () => {
  it('R47: an audience empty at fire time, and one reached more than 24 hours late, are cancelled with their reason; the author gets the in-app notice once', async () => {
    const h = harness();
    const w = await seedWorld();
    now = new Date('2027-01-10T04:30:00.000Z');
    const author = ids.next();
    const empty = await ctAnnouncement(
      w,
      { kind: 'members', memberIds: [w.archived] },
      new Date(now.getTime() - 60_000),
    );
    const late = await ctAnnouncement(w, { kind: 'property' }, new Date(now.getTime() - 25 * 3_600_000));
    const exactly = await ctAnnouncement(w, { kind: 'property' }, new Date(now.getTime() - 24 * 3_600_000));
    await db.superPool.query(`UPDATE communications.announcement SET created_by = $2 WHERE id = ANY($1::uuid[])`, [
      [empty, late],
      author,
    ]);
    await h.tick(w.tenantId);
    await h.pump(w.tenantId, [SEND, QUEUED, AUTO]);
    await h.pump(w.tenantId, [SEND, QUEUED, AUTO]);
    const rows = (
      await db.superPool.query<{ id: string; status: string; cancel_reason: string | null }>(
        `SELECT id::text, status, cancel_reason FROM communications.announcement WHERE id = ANY($1::uuid[])`,
        [[empty, late, exactly]],
      )
    ).rows;
    const byId = new Map(rows.map((r) => [r.id, [r.status, r.cancel_reason]]));
    expect([byId.get(empty), byId.get(late), byId.get(exactly)]).toEqual([
      ['cancelled', 'audience_empty'],
      ['cancelled', 'too_late'],
      ['sent', null],
    ]);
    const notices = (
      await db.superPool.query<{ recipient_kind: string; recipient_id: string; data: Record<string, unknown> }>(
        `SELECT recipient_kind, recipient_id::text, data FROM communications.in_app_item
          WHERE tenant_id = $1 AND template_key = 'communications.announcement.auto_cancelled' ORDER BY created_at, id`,
        [w.tenantId],
      )
    ).rows;
    expect(
      notices.map((n) => [n.recipient_kind, n.recipient_id, n.data.announcementId, n.data.cancelReason]).sort(),
    ).toEqual(
      [
        ['user', author, empty, 'audience_empty'],
        ['user', author, late, 'too_late'],
      ].sort(),
    );
    // A second delivery of the same events adds nothing (the inbox).
    for (const e of await outboxOf(w.tenantId, [AUTO])) await h.dispatcher.deliver(e, 2, async () => undefined);
    expect(
      (
        await db.superPool.query(
          `SELECT 1 FROM communications.in_app_item WHERE tenant_id = $1 AND template_key = 'communications.announcement.auto_cancelled'`,
          [w.tenantId],
        )
      ).rowCount,
    ).toBe(2);
  });
});

describe('R50 M1 / OQ-422 the upload purge job', () => {
  it('OQ-422: an upload not confirmed within 24 hours is expired and its pending and final objects removed; a confirmed one and a young one are kept', async () => {
    const objects = new FakeUploadSigner();
    const base = harness();
    const ports = communicationsWorkerPorts({ ...base.deps, announcementObjects: objects });
    const job = communicationsScheduledJobs({
      backfill: ports.backfill,
      announcements: ports.announcements,
      announcementUploads: ports.announcementUploadPurge,
    }).at(-1);
    expect([job?.name, job?.kind, job && 'transaction' in job ? job.transaction : undefined]).toEqual([
      ANNOUNCEMENT_UPLOAD_PURGE_JOB,
      'tenant',
      'none',
    ]);
    if (!job || job.kind !== 'tenant' || job.transaction !== 'none') throw new Error('no purge job');
    const w = await seedWorld();
    now = new Date('2027-01-10T04:30:00.000Z');
    const a = await ctAnnouncement(w, { kind: 'property' }, new Date(now.getTime() + 3_600_000));
    const file = async (ageHours: number, confirmed: boolean) => {
      const id = ids.next();
      const finalKey = `announcements/${w.tenantId}/${w.propertyId}/${a}/${id}`;
      const pendingKey = `announcements-pending/${w.tenantId}/${w.propertyId}/${a}/${id}`;
      const at = new Date(now.getTime() - ageHours * 3_600_000);
      await db.superPool.query(
        `INSERT INTO communications.announcement_attachment
           (id, tenant_id, property_id, announcement_id, storage_key, file_name, content_type, size_bytes, confirmed_at,
            created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 'a.png', 'image/png', 8, $6, $7, $7)`,
        [id, w.tenantId, w.propertyId, a, finalKey, confirmed ? at : null, at],
      );
      for (const k of [pendingKey, finalKey]) objects.stored(k, { contentType: 'image/png', sizeBytes: 8 });
      return { id, finalKey, pendingKey };
    };
    const old = await file(25, false);
    const young = await file(1, false);
    const kept = await file(48, true);
    await job.run({ tenantId: w.tenantId, now, slot: now });
    const expired = (
      await db.superPool.query<{ id: string; expired: boolean }>(
        `SELECT id::text, expired_at IS NOT NULL AS expired FROM communications.announcement_attachment
          WHERE announcement_id = $1 ORDER BY id`,
        [a],
      )
    ).rows;
    expect(new Map(expired.map((r) => [r.id, r.expired]))).toEqual(
      new Map([
        [old.id, true],
        [young.id, false],
        [kept.id, false],
      ]),
    );
    expect(await objects.inspectObject(old.pendingKey)).toBeNull();
    expect(await objects.inspectObject(old.finalKey)).toBeNull();
    for (const k of [young.pendingKey, young.finalKey, kept.finalKey])
      expect(await objects.inspectObject(k), k).not.toBeNull();
    // Idempotent: a second run changes nothing.
    await job.run({ tenantId: w.tenantId, now, slot: now });
    expect(await objects.inspectObject(kept.finalKey)).not.toBeNull();
  });

  it('OQ-422: a composition without an object store binds no purge port (the job is not scheduled)', () => {
    const ports = communicationsWorkerPorts(harness().deps);
    expect(ports.announcementUploadPurge).toBeUndefined();
    expect(
      communicationsScheduledJobs({
        backfill: ports.backfill,
        announcements: ports.announcements,
        announcementUploads: ports.announcementUploadPurge,
      }).some((j) => j.name === ANNOUNCEMENT_UPLOAD_PURGE_JOB),
    ).toBe(false);
  });
});

describe('R67 / T-m2 @isolation the upload purge of one tenant never touches another (I7 exit fix pass)', () => {
  it('T-m2 @isolation: B’s purge run expires only B’s stale uploads; A’s expired-age rows and objects stay until A’s own run', async () => {
    const objects = new FakeUploadSigner();
    const ports = communicationsWorkerPorts({ ...harness().deps, announcementObjects: objects });
    const job = communicationsScheduledJobs({
      backfill: ports.backfill,
      announcements: ports.announcements,
      announcementUploads: ports.announcementUploadPurge,
    }).find((j) => j.name === ANNOUNCEMENT_UPLOAD_PURGE_JOB);
    if (!job || job.kind !== 'tenant' || job.transaction !== 'none') throw new Error('no purge job');
    now = new Date('2027-01-10T04:30:00.000Z');
    const stale = async (w: { tenantId: string; propertyId: string }) => {
      const a = await ctAnnouncement(w, { kind: 'property' }, new Date(now.getTime() + 3_600_000));
      const id = ids.next();
      const finalKey = `announcements/${w.tenantId}/${w.propertyId}/${a}/${id}`;
      const pendingKey = `announcements-pending/${w.tenantId}/${w.propertyId}/${a}/${id}`;
      const at = new Date(now.getTime() - 25 * 3_600_000);
      await db.superPool.query(
        `INSERT INTO communications.announcement_attachment
           (id, tenant_id, property_id, announcement_id, storage_key, file_name, content_type, size_bytes, confirmed_at,
            created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 'a.png', 'image/png', 8, NULL, $6, $6)`,
        [id, w.tenantId, w.propertyId, a, finalKey, at],
      );
      for (const k of [pendingKey, finalKey]) objects.stored(k, { contentType: 'image/png', sizeBytes: 8 });
      return { id, keys: [pendingKey, finalKey] };
    };
    const wa = await seedWorld();
    const wb = await seedWorld();
    const fa = await stale(wa);
    const fb = await stale(wb);
    const expired = async (id: string) =>
      (
        await db.superPool.query<{ e: boolean }>(
          `SELECT expired_at IS NOT NULL AS e FROM communications.announcement_attachment WHERE id = $1`,
          [id],
        )
      ).rows[0]?.e;
    await job.run({ tenantId: wb.tenantId, now, slot: now });
    expect([await expired(fb.id), await expired(fa.id)]).toEqual([true, false]);
    for (const k of fb.keys) expect(await objects.inspectObject(k), k).toBeNull();
    for (const k of fa.keys) expect(await objects.inspectObject(k), k).not.toBeNull();
    await job.run({ tenantId: wa.tenantId, now, slot: now });
    expect(await expired(fa.id)).toBe(true);
    for (const k of fa.keys) expect(await objects.inspectObject(k), k).toBeNull();
  });
});
