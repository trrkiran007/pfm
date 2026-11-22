import {
  createBooking,
  DEFAULT_CANCELLATION_TIERS,
  type Booking,
  type BookingState,
  type NewBookingInput,
} from '@propsquare/domain-bookings';
import { describe, expect, it } from 'vitest';
import { BookingScheduledJobs, type BookingJobsDeps } from './scheduled-jobs';
import type { BookingJobTx, BookingJobsUnitOfWork, DueReminder } from './ports';
import type { AuditEntry } from '@propsquare/application-kernel';

const HOUR = 3_600_000;
const T_OTHER = '0195f3a0-0000-7000-8000-0000000000ab';
const P = '0195f3a0-0000-7000-8000-0000000000bb';
const AMENITY = '0195f3a0-0000-7000-8000-0000000000cc';
const MEMBER = '0195f3a0-0000-7000-8000-0000000000ee';
const START = new Date('2026-11-23T04:30:00Z');
const END = new Date('2026-11-23T05:30:00Z');

let seq = 0;
const nextId = () => `0195f3a0-0000-7000-8000-${(0x100 + ++seq).toString(16).padStart(12, '0')}`;

function bookingFixture(over: Partial<Booking> & { id: string; tenantId: string }): Booking {
  const input: NewBookingInput = {
    id: over.id,
    tenantId: over.tenantId,
    propertyId: P,
    amenityId: AMENITY,
    unitId: null,
    memberId: MEMBER,
    startsAt: START,
    endsAt: END,
    blockedUntil: END,
    headCount: 1,
    exclusive: true,
    approvalMode: 'auto_confirm',
    feeMinor: 0n,
    taxMinor: 0n,
    depositMinor: 0n,
    currency: 'INR',
    termsHash: 'a'.repeat(64),
    canonicalTerms: 'terms',
    cancellationTiers: DEFAULT_CANCELLATION_TIERS,
    amenitySnapshot: { mode: 'exclusive', slotMinutes: 60, bufferMinutes: 0, approvalMode: 'auto_confirm' },
    createdByKind: 'consumer',
  };
  const r = createBooking(input);
  if (!r.ok) throw new Error('fixture');
  return { ...r.value, ...over };
}

/** In-memory adapters of the job ports, tenant-filtered like RLS (ADR-0004). Shared state across transactions. */
class FakeStore {
  bookings = new Map<string, Booking>();
  reminders = new Map<string, DueReminder & { sentAt: Date | null; cancelledAt: Date | null }>();
  audit: AuditEntry[] = [];
  outbox: { type: string; tenantId: string; aggregateId: string; payload: Record<string, unknown> }[] = [];

  uow(): BookingJobsUnitOfWork {
    return {
      run: async (tenantId, fn) => {
        const { bookings, reminders, audit, outbox } = this;
        const tx: BookingJobTx = {
          reminders: {
            async claimDue(now, limit) {
              return [...reminders.values()]
                .filter((r) => r.tenantId === tenantId && r.sentAt === null && r.cancelledAt === null && r.dueAt <= now)
                .slice(0, limit)
                .map((r) => ({
                  ...r,
                  bookingStatus: bookings.get(r.bookingId)?.status ?? ('cancelled' as BookingState),
                }));
            },
            async markSent(id, at) {
              const r = reminders.get(id)!;
              reminders.set(id, { ...r, sentAt: at });
            },
            async void(id, at) {
              const r = reminders.get(id)!;
              reminders.set(id, { ...r, cancelledAt: at });
            },
          },
          holds: {
            async claimLapsed(now, limit) {
              return [...bookings.values()]
                .filter(
                  (b) =>
                    b.tenantId === tenantId &&
                    b.status === 'held' &&
                    b.holdExpiresAt !== null &&
                    b.holdExpiresAt <= now,
                )
                .slice(0, limit);
            },
            async update(b, expectedVersion) {
              const stored = bookings.get(b.id);
              if (!stored || stored.version !== expectedVersion || stored.tenantId !== tenantId) return false;
              bookings.set(b.id, b);
              return true;
            },
          },
          audit: { record: async (e) => void audit.push(e) },
          outbox: {
            append: async (e) =>
              void outbox.push({ type: e.type, tenantId: e.tenantId, aggregateId: e.aggregateId, payload: e.payload }),
          },
        };
        return fn(tx);
      },
    };
  }
}

function deps(store: FakeStore, now: Date): BookingJobsDeps {
  let i = 0;
  return {
    uow: store.uow(),
    clock: { now: () => now },
    ids: { next: () => `0195f3a0-0000-7000-8000-${(0x900 + ++i).toString(16).padStart(12, '0')}` },
    batchSize: 100,
  } as unknown as BookingJobsDeps;
}

function reminderFor(store: FakeStore, booking: Booking, offsetHours: number, tenantId = booking.tenantId) {
  const id = nextId();
  store.reminders.set(id, {
    id,
    tenantId,
    propertyId: P,
    bookingId: booking.id,
    offsetHours,
    dueAt: new Date(START.getTime() - offsetHours * HOUR),
    bookingStatus: booking.status,
    amenityId: AMENITY,
    memberId: MEMBER,
    startsAt: START,
    endsAt: END,
    sentAt: null,
    cancelledAt: null,
  });
  return id;
}

describe('BKG-10 reminder dispatch (simulated clock)', () => {
  it('BKG-10: Given a confirmed booking with 24 h and 2 h reminders, When the clock is before T-24h, Then nothing is emitted', async () => {
    const store = new FakeStore();
    const t = nextId();
    const b = bookingFixture({ id: nextId(), tenantId: t });
    store.bookings.set(b.id, b);
    reminderFor(store, b, 24);
    reminderFor(store, b, 2);
    const jobs = new BookingScheduledJobs(deps(store, new Date(START.getTime() - 24 * HOUR - 1)));
    expect(await jobs.dispatchReminders(t)).toEqual({ sent: 0, voided: 0 });
    expect(store.outbox).toHaveLength(0);
  });

  it('BKG-10: Given the same booking, When the clock reaches T-24h then T-2h, Then each reminder is emitted exactly once', async () => {
    const store = new FakeStore();
    const t = nextId();
    const b = bookingFixture({ id: nextId(), tenantId: t });
    store.bookings.set(b.id, b);
    reminderFor(store, b, 24);
    reminderFor(store, b, 2);
    const at24 = new Date(START.getTime() - 24 * HOUR);
    expect(await new BookingScheduledJobs(deps(store, at24)).dispatchReminders(t)).toEqual({ sent: 1, voided: 0 });
    expect(store.outbox.map((e) => e.payload.offsetHours)).toEqual([24]);
    expect(store.outbox[0]!.type).toBe('bookings.booking.reminder-due.v1');
    const at2 = new Date(START.getTime() - 2 * HOUR);
    expect(await new BookingScheduledJobs(deps(store, at2)).dispatchReminders(t)).toEqual({ sent: 1, voided: 0 });
    expect(store.outbox.map((e) => e.payload.offsetHours)).toEqual([24, 2]);
  });

  it('BKG-10: Given a reminder already emitted, When the job ticks again in the same slot, Then it is not emitted twice', async () => {
    const store = new FakeStore();
    const t = nextId();
    const b = bookingFixture({ id: nextId(), tenantId: t });
    store.bookings.set(b.id, b);
    reminderFor(store, b, 2);
    const now = new Date(START.getTime() - 2 * HOUR);
    const jobs = new BookingScheduledJobs(deps(store, now));
    await jobs.dispatchReminders(t);
    expect(await jobs.dispatchReminders(t)).toEqual({ sent: 0, voided: 0 });
    expect(store.outbox).toHaveLength(1);
  });

  it('BKG-10: Given a booking cancelled before T-2h, When the 2 h reminder is due, Then no reminder is emitted and the row is voided', async () => {
    const store = new FakeStore();
    const t = nextId();
    const b = bookingFixture({ id: nextId(), tenantId: t, status: 'cancelled' });
    store.bookings.set(b.id, b);
    reminderFor(store, b, 2);
    const now = new Date(START.getTime() - 2 * HOUR);
    expect(await new BookingScheduledJobs(deps(store, now)).dispatchReminders(t)).toEqual({ sent: 0, voided: 1 });
    expect(store.outbox).toHaveLength(0);
  });

  it('NFR-08: Given reminders of two tenants, When tenant A is dispatched, Then tenant B reminders are neither emitted nor changed', async () => {
    const store = new FakeStore();
    const a = nextId();
    const bTenant = T_OTHER;
    const bookingA = bookingFixture({ id: nextId(), tenantId: a });
    const bookingB = bookingFixture({ id: nextId(), tenantId: bTenant });
    store.bookings.set(bookingA.id, bookingA);
    store.bookings.set(bookingB.id, bookingB);
    reminderFor(store, bookingA, 2);
    const bReminder = reminderFor(store, bookingB, 2);
    const now = new Date(START.getTime() - 2 * HOUR);
    await new BookingScheduledJobs(deps(store, now)).dispatchReminders(a);
    expect(store.outbox.every((e) => e.tenantId === a)).toBe(true);
    expect(store.reminders.get(bReminder)!.sentAt).toBeNull();
  });
});

describe('BKG-04 stale-hold sweep (simulated clock)', () => {
  it('BKG-04: Given a held booking whose hold lapsed, When the sweep runs twice, Then it is expired once with an audit and an outbox event', async () => {
    const store = new FakeStore();
    const t = nextId();
    const hold = bookingFixture({
      id: nextId(),
      tenantId: t,
      status: 'held',
      holdExpiresAt: new Date(START.getTime() - HOUR),
    });
    store.bookings.set(hold.id, hold);
    const jobs = new BookingScheduledJobs(deps(store, START));
    expect(await jobs.sweepStaleHolds(t)).toEqual({ expired: 1 });
    expect(await jobs.sweepStaleHolds(t)).toEqual({ expired: 0 });
    expect(store.bookings.get(hold.id)!.status).toBe('expired');
    expect(store.audit.map((a) => a.action)).toEqual(['bookings.booking.expired']);
    expect(store.outbox.map((e) => e.type)).toEqual(['bookings.booking.expired.v1']);
  });

  it('BKG-04: Given a hold that was confirmed meanwhile, When the sweep runs, Then the booking is untouched', async () => {
    const store = new FakeStore();
    const t = nextId();
    const confirmed = bookingFixture({
      id: nextId(),
      tenantId: t,
      status: 'confirmed',
      holdExpiresAt: new Date(START.getTime() - HOUR),
    });
    store.bookings.set(confirmed.id, confirmed);
    expect(await new BookingScheduledJobs(deps(store, START)).sweepStaleHolds(t)).toEqual({ expired: 0 });
    expect(store.bookings.get(confirmed.id)!.status).toBe('confirmed');
    expect(store.outbox).toHaveLength(0);
  });

  it('BKG-04: Given a hold that has not lapsed, When the sweep runs, Then it stays held', async () => {
    const store = new FakeStore();
    const t = nextId();
    const hold = bookingFixture({
      id: nextId(),
      tenantId: t,
      status: 'held',
      holdExpiresAt: new Date(START.getTime() + HOUR),
    });
    store.bookings.set(hold.id, hold);
    expect(await new BookingScheduledJobs(deps(store, START)).sweepStaleHolds(t)).toEqual({ expired: 0 });
    expect(store.bookings.get(hold.id)!.status).toBe('held');
  });
});

describe('m17 a backlog larger than one batch is drained batch by batch', () => {
  const batched = (store: FakeStore, now: Date, batchSize: number) =>
    new BookingScheduledJobs({ ...deps(store, now), batchSize } as BookingJobsDeps);

  it('m17: Given five due reminders and a batch of two, When dispatched batch by batch, Then each batch reports whether more may remain', async () => {
    const store = new FakeStore();
    const t = nextId();
    const b = bookingFixture({ id: nextId(), tenantId: t });
    store.bookings.set(b.id, b);
    for (let offset = 1; offset <= 5; offset++) reminderFor(store, b, offset);
    const jobs = batched(store, START, 2);
    expect(await jobs.dispatchReminderBatch(t)).toEqual({ outcome: { sent: 2, voided: 0 }, more: true });
    expect(await jobs.dispatchReminderBatch(t)).toEqual({ outcome: { sent: 2, voided: 0 }, more: true });
    expect(await jobs.dispatchReminderBatch(t)).toEqual({ outcome: { sent: 1, voided: 0 }, more: false });
    expect(store.outbox.filter((e) => e.type === 'bookings.booking.reminder-due.v1')).toHaveLength(5);
  });

  it('m17: Given five lapsed holds and a batch of two, When swept batch by batch, Then every hold is expired and the last batch says no more', async () => {
    const store = new FakeStore();
    const t = nextId();
    for (let i = 0; i < 5; i++) {
      const b = bookingFixture({
        id: nextId(),
        tenantId: t,
        status: 'held',
        holdExpiresAt: new Date(START.getTime() - HOUR),
      });
      store.bookings.set(b.id, b);
    }
    const jobs = batched(store, START, 2);
    expect(await jobs.sweepStaleHoldBatch(t)).toEqual({ outcome: { expired: 2 }, more: true });
    expect(await jobs.sweepStaleHoldBatch(t)).toEqual({ outcome: { expired: 2 }, more: true });
    expect(await jobs.sweepStaleHoldBatch(t)).toEqual({ outcome: { expired: 1 }, more: false });
    expect([...store.bookings.values()].filter((b) => b.status === 'expired')).toHaveLength(5);
  });
});
