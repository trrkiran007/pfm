import { PREFERENCE_BACKFILL_CONSUMER } from '@propsquare/application-communications';
import type { EventEnvelope } from '@propsquare/contracts';
import { FakeEmailChannel, FakeWhatsAppChannel } from '@propsquare/infrastructure-communications';
import { UuidV7Generator } from '@propsquare/platform';
import type { Clock } from '@propsquare/shared-kernel';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildDispatcher, communicationsWorkerPorts, type WorkerDeps } from '../src/composition/build';
import { ANNOUNCEMENT_JOB, communicationsScheduledJobs } from '../src/communications/jobs';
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
const ALL_TYPES = ['invoice_posted', 'payment_received', 'payment_failed', 'dues_reminder', 'announcement'];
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
