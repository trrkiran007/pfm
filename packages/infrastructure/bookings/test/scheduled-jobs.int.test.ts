import { BookingScheduledJobs, type BookingJobsDeps } from '@propsquare/application-bookings';
import { UuidV7Generator } from '@propsquare/platform';
import { FixedClock } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgBookingJobsUnitOfWork } from '../src/unit-of-work';
import { startDb, type TestDb } from './support/db';

/**
 * BKG-10 reminders and BKG-04 stale holds through the real repositories and the migrated database. Runs as ps_app
 * (RLS enforced); seeding is done as the owner.
 */
let db: TestDb;
const ids = new UuidV7Generator();
const HOUR = 3_600_000;
const START = new Date('2026-11-23T04:30:00Z');
const END = new Date('2026-11-23T05:30:00Z');

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

interface Seed {
  readonly tenant: string;
  readonly property: string;
  readonly amenity: string;
}

async function seedProperty(tenant?: string): Promise<Seed> {
  const s: Seed = { tenant: tenant ?? ids.next(), property: ids.next(), amenity: ids.next() };
  await db.superPool.query(
    `INSERT INTO bookings.amenity (id, tenant_id, property_id, name, category, capacity, status, mode, approval_mode,
                                   slot_minutes, buffer_minutes, eligibility, limits, version)
     VALUES ($1,$2,$3,$4,'Court',1,'active','exclusive','auto_confirm',60,0,'{}'::jsonb,'{}'::jsonb,1)`,
    [s.amenity, s.tenant, s.property, `Court ${s.amenity}`],
  );
  return s;
}

async function seedBooking(s: Seed, status: string, holdExpiresAt: Date | null = null): Promise<string> {
  const id = ids.next();
  const terms = JSON.stringify({
    termsHash: 'a'.repeat(64),
    canonicalTerms: 'terms',
    amenity: { mode: 'exclusive', slotMinutes: 60, bufferMinutes: 0, approvalMode: 'auto_confirm' },
    cancellationTiers: [{ hoursBefore: 0, refundPercent: 0 }],
  });
  await db.superPool.query(
    `INSERT INTO bookings.booking (id, tenant_id, property_id, amenity_id, member_id, starts_at, ends_at, blocked_during,
                                   head_count, exclusive, status, hold_expires_at, created_by_kind, terms_snapshot, version)
     VALUES ($1,$2,$3,$4,$5,$6,$7, tstzrange($6, $7, '[)'), 1, true, $8, $9, 'consumer', $10::jsonb, 1)`,
    [id, s.tenant, s.property, s.amenity, ids.next(), START, END, status, holdExpiresAt, terms],
  );
  return id;
}

async function seedReminder(s: Seed, bookingId: string, offsetHours: number): Promise<string> {
  const id = ids.next();
  await db.superPool.query(
    `INSERT INTO bookings.booking_reminder (id, tenant_id, property_id, booking_id, offset_hours, due_at)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [id, s.tenant, s.property, bookingId, offsetHours, new Date(START.getTime() - offsetHours * HOUR)],
  );
  return id;
}

function jobsFor(at: Date) {
  const deps: BookingJobsDeps = {
    uow: new PgBookingJobsUnitOfWork({ pool: db.appPool, kek: Buffer.alloc(32, 3), ids, clock: new FixedClock(at) }),
    clock: new FixedClock(at),
    ids,
    batchSize: 100,
  };
  return new BookingScheduledJobs(deps);
}

async function reminderState(id: string) {
  const { rows } = await db.superPool.query<{ sent_at: Date | null; cancelled_at: Date | null }>(
    'SELECT sent_at, cancelled_at FROM bookings.booking_reminder WHERE id = $1',
    [id],
  );
  return rows[0]!;
}

async function outboxOf(tenant: string, type: string): Promise<number> {
  const { rows } = await db.superPool.query<{ n: string }>(
    'SELECT count(*)::text AS n FROM bookings.outbox_event WHERE tenant_id = $1 AND type = $2',
    [tenant, type],
  );
  return Number(rows[0]!.n);
}

describe('BKG-10 reminder dispatch through the database', () => {
  it('BKG-10: Given a due reminder of a confirmed booking, When the dispatcher runs, Then it is marked sent and one reminder-due event is written in the same transaction', async () => {
    const s = await seedProperty();
    const b = await seedBooking(s, 'confirmed');
    const r = await seedReminder(s, b, 24);
    const at = new Date(START.getTime() - 24 * HOUR);

    expect(await jobsFor(at).dispatchReminders(s.tenant)).toEqual({ sent: 1, voided: 0 });
    expect((await reminderState(r)).sent_at).not.toBeNull();
    expect(await outboxOf(s.tenant, 'bookings.booking.reminder-due.v1')).toBe(1);
  });

  it('BKG-10: Given a due reminder whose booking was cancelled, When the dispatcher runs, Then the reminder is voided and no event is written', async () => {
    const s = await seedProperty();
    const b = await seedBooking(s, 'cancelled');
    const r = await seedReminder(s, b, 2);
    expect(await jobsFor(new Date(START.getTime() - 2 * HOUR)).dispatchReminders(s.tenant)).toEqual({
      sent: 0,
      voided: 1,
    });
    expect((await reminderState(r)).cancelled_at).not.toBeNull();
    expect(await outboxOf(s.tenant, 'bookings.booking.reminder-due.v1')).toBe(0);
  });

  it('@concurrency BKG-10: Given one due reminder, When two replicas dispatch it at the same instant, Then exactly one reminder-due event is written', async () => {
    const s = await seedProperty();
    const b = await seedBooking(s, 'confirmed');
    await seedReminder(s, b, 2);
    const at = new Date(START.getTime() - 2 * HOUR);
    const [first, second] = await Promise.all([
      jobsFor(at).dispatchReminders(s.tenant),
      jobsFor(at).dispatchReminders(s.tenant),
    ]);
    expect(first.sent + second.sent).toBe(1);
    expect(await outboxOf(s.tenant, 'bookings.booking.reminder-due.v1')).toBe(1);
  });

  it('@concurrency BKG-10: Given many due reminders, When two replicas race, Then every reminder is sent exactly once', async () => {
    const s = await seedProperty();
    for (let i = 0; i < 12; i += 1) {
      // One amenity per booking: exclusive bookings of one amenity cannot overlap (BR-BKG-01).
      const own = await seedProperty(s.tenant);
      const b = await seedBooking(own, 'confirmed');
      await seedReminder(own, b, 2);
    }
    const at = new Date(START.getTime() - 2 * HOUR);
    await Promise.all([jobsFor(at).dispatchReminders(s.tenant), jobsFor(at).dispatchReminders(s.tenant)]);
    expect(await outboxOf(s.tenant, 'bookings.booking.reminder-due.v1')).toBe(12);
  });

  it('@isolation NFR-08 BKG-10: Given a due reminder of tenant B, When tenant A dispatches, Then tenant B reminder is neither sent nor voided', async () => {
    const a = await seedProperty();
    const bTenant = await seedProperty();
    const bBooking = await seedBooking(bTenant, 'confirmed');
    const bReminder = await seedReminder(bTenant, bBooking, 2);
    await jobsFor(new Date(START.getTime() - 2 * HOUR)).dispatchReminders(a.tenant);
    expect(await reminderState(bReminder)).toEqual({ sent_at: null, cancelled_at: null });
    expect(await outboxOf(bTenant.tenant, 'bookings.booking.reminder-due.v1')).toBe(0);
  });
});

describe('BKG-04 stale-hold sweep through the database', () => {
  it('BKG-04: Given a lapsed hold, When the sweep runs twice, Then it is expired once with audit and an outbox event', async () => {
    const s = await seedProperty();
    const hold = await seedBooking(s, 'held', new Date(START.getTime() - HOUR));
    const jobs = jobsFor(START);
    expect(await jobs.sweepStaleHolds(s.tenant)).toEqual({ expired: 1 });
    expect(await jobs.sweepStaleHolds(s.tenant)).toEqual({ expired: 0 });
    const { rows } = await db.superPool.query<{ status: string; version: number }>(
      'SELECT status, version FROM bookings.booking WHERE id = $1',
      [hold],
    );
    expect(rows[0]).toEqual({ status: 'expired', version: 2 });
    const audit = await db.superPool.query('SELECT action FROM audit.audit_log WHERE entity_id = $1', [hold]);
    expect(audit.rows.map((r: { action: string }) => r.action)).toEqual(['bookings.booking.expired']);
    expect(await outboxOf(s.tenant, 'bookings.booking.expired.v1')).toBe(1);
  });

  it('@isolation NFR-08 BKG-04: Given a lapsed hold of tenant B, When tenant A sweeps, Then tenant B hold stays held', async () => {
    const a = await seedProperty();
    const bTenant = await seedProperty();
    const hold = await seedBooking(bTenant, 'held', new Date(START.getTime() - HOUR));
    expect(await jobsFor(START).sweepStaleHolds(a.tenant)).toEqual({ expired: 0 });
    const { rows } = await db.superPool.query<{ status: string }>('SELECT status FROM bookings.booking WHERE id = $1', [
      hold,
    ]);
    expect(rows[0]!.status).toBe('held');
  });

  it('@concurrency BKG-04: Given a lapsed hold, When two replicas sweep at once, Then it is expired exactly once', async () => {
    const s = await seedProperty();
    await seedBooking(s, 'held', new Date(START.getTime() - HOUR));
    const [x, y] = await Promise.all([
      jobsFor(START).sweepStaleHolds(s.tenant),
      jobsFor(START).sweepStaleHolds(s.tenant),
    ]);
    expect(x.expired + y.expired).toBe(1);
    expect(await outboxOf(s.tenant, 'bookings.booking.expired.v1')).toBe(1);
  });
});
