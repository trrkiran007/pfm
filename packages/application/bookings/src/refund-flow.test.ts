import {
  createAmenity,
  type Amenity,
  type Booking,
  type BookingChargeSnapshot,
  type BookingState,
} from '@propsquare/domain-bookings';
import type { AuditEntry } from '@propsquare/application-kernel';
import { type Actor, type Grant } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { BookingNotifier } from './booking-notifier';
import { BookingLifecycleService } from './lifecycle-service';
import { BOOKING_REFUND_NOTICE_CONSUMER, BookingPaymentDecider } from './payment-saga';
import type { BookingJobTx, BookingPaymentRow, BookingsDeps, BookingsTx } from './ports';
import { BookingScheduledJobs, type BookingJobsDeps } from './scheduled-jobs';

/**
 * I6 slice 5 application (BR-BKG-05, BKG-07, BKG-08, BKG-10, AMN-08, AMN-09, OQ-54, OQ-56, OQ-209, OQ-210, OQ-222, OQ-224,
 * OQ-244, BR-ACC-01, ADR-0006). The Bookings transaction that cancels or rejects a paid booking records the refund split on it and
 * writes `bookings.booking.refund-due.v1` (fee, tax and deposit parts, initiator, the account of the money it received) beside the
 * cancelled or rejected event, in the same transaction; a held or free booking writes no refund-due. Staff may mark a cancellation
 * property-initiated (100%, OQ-54); a consumer may not. A closure refunds paid bookings 100% (AMN-09). The cancellation preview
 * (OQ-56) answers the parts the cancellation would record at the injected clock and writes nothing; another member's booking is an
 * audited 404. The OQ-222 sweep rejects a paid booking still pending at its start (system, `not_decided_before_start`, no
 * initiator) with a full refund. Notices: the system rejection has its own template; "refund credited" is sent from Receivables'
 * `booking-refund.credited.v1` once (BKG-10). Synthetic values.
 */
const TENANT = '0195f3a0-0000-7000-8000-000000000501';
const P = '0195f3a0-0000-7000-8000-000000000502';
const AMENITY = '0195f3a0-0000-7000-8000-000000000503';
const MEMBER = '0195f3a0-0000-7000-8000-0000000005b1';
const OTHER_MEMBER = '0195f3a0-0000-7000-8000-0000000005b2';
const UNIT = '0195f3a0-0000-7000-8000-0000000005d1';
const BOOKING = '0195f3a0-0000-7000-8000-0000000005aa';
const ACCOUNT = '0195f3a0-0000-7000-8000-0000000005ac';
const PAYMENT = '0195f3a0-0000-7000-8000-0000000005f9';
const HEAD = '0195f3a0-0000-7000-8000-0000000005c1';
const ENTITY = '0195f3a0-0000-7000-8000-0000000005e1';
const NOW = new Date('2026-12-01T04:30:00Z');
const HOUR = 3_600_000;
/** 30 hours after NOW: the 50% tier of the stored policy. */
const START = new Date(NOW.getTime() + 30 * HOUR);
const META = { requestId: 'r1', ip: null, userAgent: null } as never;

const actorWith = (role: Grant['role']): Actor => ({
  userId: '0195f3a0-0000-7000-8000-0000000005a1',
  sessionId: '0195f3a0-0000-7000-8000-0000000005a2',
  isPlatformAdmin: false,
  activeTenantId: TENANT,
  activePropertyId: P,
  grants: [{ role, tenantId: TENANT, propertyId: P } as Grant],
});
const consumer = actorWith('CONSUMER');
const staff = actorWith('PROPERTY_MANAGER');

const CHARGE: BookingChargeSnapshot = {
  chargeHeadId: HEAD,
  taxRateBp: 1800,
  hsnSac: '999652',
  lineDescription: 'Amenity booking',
  roundOffEnabled: true,
  collectingEntityId: ENTITY,
  feeMinor: 150_000n,
  taxMinor: 27_000n,
  depositMinor: 500_000n,
  roundOffMinor: 0n,
  totalMinor: 677_000n,
};

const amenityOf = (): Amenity => {
  const r = createAmenity(
    { name: 'Party Hall', category: 'Hall', mode: 'exclusive', slotMinutes: 60 },
    { id: AMENITY, tenantId: TENANT, propertyId: P },
  );
  if (!r.ok) throw new Error('fixture');
  return { ...r.value, status: 'active' };
};

const booking = (status: BookingState, over: Partial<Booking> = {}): Booking => ({
  id: BOOKING,
  tenantId: TENANT,
  propertyId: P,
  amenityId: AMENITY,
  unitId: UNIT,
  memberId: MEMBER,
  startsAt: START,
  endsAt: new Date(START.getTime() + HOUR),
  blockedUntil: new Date(START.getTime() + HOUR),
  headCount: 1,
  exclusive: true,
  status,
  holdExpiresAt: status === 'held' ? new Date(NOW.getTime() + 600_000) : null,
  feeMinor: 150_000n,
  taxMinor: 27_000n,
  depositMinor: 500_000n,
  refundMinor: 0n,
  currency: 'INR',
  termsHash: 'b'.repeat(64),
  canonicalTerms: '{"v":2}',
  amenitySnapshot: { mode: 'exclusive', slotMinutes: 60, bufferMinutes: 0, approvalMode: 'auto_confirm' },
  cancellationTiers: [
    { hoursBefore: 48, refundPercent: 100 },
    { hoursBefore: 24, refundPercent: 50 },
    { hoursBefore: 0, refundPercent: 0 },
  ],
  createdByKind: 'consumer',
  decisionReason: null,
  cancelInitiator: null,
  cancelReason: null,
  version: 2,
  paymentOption: 'online',
  charge: CHARGE,
  pricedOn: '2026-12-01',
  ...over,
});
const free = (status: BookingState): Booking =>
  booking(status, {
    feeMinor: 0n,
    taxMinor: 0n,
    depositMinor: 0n,
    paymentOption: null,
    charge: null,
    pricedOn: null,
  });

const decided = (outcome: 'confirmed' | 'pending_approval'): BookingPaymentRow => ({
  id: '0195f3a0-0000-7000-8000-0000000005e9',
  bookingId: BOOKING,
  paymentId: PAYMENT,
  reservationId: null,
  accountId: ACCOUNT,
  amountMinor: 677_000n,
  source: 'online',
  outcome,
  reason: null,
});

interface Probe {
  bookings: Booking[];
  rows: BookingPaymentRow[];
  outbox: { type: string; payload: Record<string, unknown> }[];
  audits: string[];
  updates: Booking[];
  denials: number;
  alerts: { name: string; attrs: Record<string, string> }[];
  completed: { status: number; body: unknown }[];
}

const newProbe = (over: Partial<Probe> = {}): Probe => ({
  bookings: [booking('confirmed')],
  rows: [decided('confirmed')],
  outbox: [],
  audits: [],
  updates: [],
  denials: 0,
  alerts: [],
  completed: [],
  ...over,
});

function fakeDeps(probe: Probe, memberOfUser: string = MEMBER): BookingsDeps {
  const find = (id: string) => probe.bookings.find((b) => b.id === id) ?? null;
  const tx = {
    amenities: { get: async (id: string) => (id === AMENITY ? amenityOf() : null) },
    blackouts: { list: async () => [], insert: async () => undefined },
    settings: { get: async () => null },
    bookings: {
      get: async (id: string) => find(id),
      update: async (b: Booking, expected: number) => {
        const stored = find(b.id);
        if (!stored || stored.version !== expected) return false;
        probe.bookings = probe.bookings.map((x) => (x.id === b.id ? b : x));
        probe.updates.push(b);
        return true;
      },
      lockClosableOverlapping: async () =>
        probe.bookings.filter((b) => ['held', 'pending_approval', 'confirmed'].includes(b.status)),
      addReminders: async () => undefined,
      voidReminders: async () => undefined,
    },
    payments: {
      forPayment: async () => null,
      ofBooking: async (id: string) => probe.rows.filter((r) => r.bookingId === id),
      insert: async () => undefined,
    },
    idempotency: {
      claim: async () => ({ kind: 'claimed' }),
      complete: async (_c: unknown, result: { status: number; body: unknown }) => {
        probe.completed.push(result);
      },
    },
    audit: { record: async (e: { action: string }) => void probe.audits.push(e.action) },
    outbox: {
      append: async (e: { type: string; payload: Record<string, unknown> }) =>
        void probe.outbox.push({ type: e.type, payload: e.payload }),
    },
  } as unknown as BookingsTx;
  let n = 0;
  return {
    uow: {
      run: async <T>(_s: unknown, fn: (t: BookingsTx) => Promise<T>) => fn(tx),
      storedIdempotency: async () => null,
    },
    denials: { recordDenied: async () => void (probe.denials += 1) },
    ids: { next: () => `0195f3a0-0000-7000-8000-0000000009${String(n++).padStart(2, '0')}` },
    clock: { now: () => NOW },
    properties: { find: async () => ({ timezone: 'Asia/Kolkata', hasUnits: true }) },
    modules: { isEnabled: async () => true },
    flags: { isEnabled: async () => true },
    members: { memberIdForUser: async () => memberOfUser },
    monitor: {
      count: () => undefined,
      alert: (name: string, attrs: Record<string, string>) => void probe.alerts.push({ name, attrs }),
    },
  } as unknown as BookingsDeps;
}

const svc = (probe: Probe, member?: string) => new BookingLifecycleService(fakeDeps(probe, member));
const idem = (key = 'k-cancel') => ({ key, requestHash: `h-${key}` });
const types = (probe: Probe) => probe.outbox.map((e) => e.type);
const refundDue = (probe: Probe) => probe.outbox.find((e) => e.type === 'bookings.booking.refund-due.v1')?.payload;

describe('BKG-08 / BR-BKG-05 a cancellation of a paid booking writes its refund-due event', () => {
  it('BR-BKG-05: a consumer cancelling 30 hours ahead records the split and writes cancelled.v1 (with the split) then refund-due.v1 (50% of fee and tax, deposit in full)', async () => {
    const probe = newProbe();
    const r = await svc(probe).cancel(consumer, P, BOOKING, { version: 2, reason: null, idempotency: idem() }, META);
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    expect(probe.updates[0]).toMatchObject({
      status: 'cancelled',
      refundMinor: 588_500n,
      refundSplit: { feeMinor: 75_000n, taxMinor: 13_500n, depositMinor: 500_000n },
    });
    expect(types(probe)).toEqual(['bookings.booking.cancelled.v1', 'bookings.booking.refund-due.v1']);
    expect(probe.outbox[0]?.payload).toMatchObject({
      refundMinor: '588500',
      refundFeeMinor: '75000',
      refundTaxMinor: '13500',
      refundDepositMinor: '500000',
      cancelInitiator: 'consumer',
      previousStatus: 'confirmed',
    });
    expect(refundDue(probe)).toEqual({
      bookingId: BOOKING,
      amenityId: AMENITY,
      memberId: MEMBER,
      unitId: UNIT,
      accountId: ACCOUNT,
      status: 'cancelled',
      initiator: 'consumer',
      feeMinor: '75000',
      taxMinor: '13500',
      depositMinor: '500000',
      refundMinor: '588500',
      previousStatus: 'confirmed',
    });
    if (r.ok) expect(r.value.body).toMatchObject({ refundMinor: '588500', refundSplit: { feeMinor: '75000' } });
  });

  it('OQ-54: staff marking the cancellation property-initiated (reason required) refund 100% with initiator property', async () => {
    const probe = newProbe();
    const r = await svc(probe).cancel(
      staff,
      P,
      BOOKING,
      { version: 2, reason: 'Hall flooded', propertyInitiated: true, idempotency: idem() },
      META,
    );
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    expect(probe.outbox[0]?.payload).toMatchObject({ cancelInitiator: 'property', refundMinor: '677000' });
    expect(refundDue(probe)).toMatchObject({ initiator: 'property', refundMinor: '677000', feeMinor: '150000' });
  });

  it('OQ-54: a property-initiated cancellation without a reason is VALIDATION_FAILED and writes nothing', async () => {
    const probe = newProbe();
    const r = await svc(probe).cancel(
      staff,
      P,
      BOOKING,
      { version: 2, reason: null, propertyInitiated: true, idempotency: idem() },
      META,
    );
    expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
    expect(probe.outbox).toEqual([]);
  });

  it('OQ-54: a consumer cannot mark a cancellation property-initiated (FORBIDDEN, nothing written)', async () => {
    const probe = newProbe();
    const r = await svc(probe).cancel(
      consumer,
      P,
      BOOKING,
      { version: 2, reason: 'x', propertyInitiated: true, idempotency: idem() },
      META,
    );
    expect(!r.ok && r.error.code).toBe('FORBIDDEN');
    expect(probe.updates).toEqual([]);
    expect(probe.outbox).toEqual([]);
  });

  it('OQ-244: a held paid booking cancels with refund 0 and no refund-due', async () => {
    const probe = newProbe({ bookings: [booking('held')], rows: [] });
    const r = await svc(probe).cancel(consumer, P, BOOKING, { version: 2, reason: null, idempotency: idem() }, META);
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    expect(types(probe)).toEqual(['bookings.booking.cancelled.v1']);
    expect(probe.outbox[0]?.payload).toMatchObject({ refundMinor: '0', refundFeeMinor: '0', previousStatus: 'held' });
  });

  it('BR-BKG-05: a free booking cancels as in I3 (no split, no refund-due)', async () => {
    const probe = newProbe({ bookings: [free('confirmed')], rows: [] });
    const r = await svc(probe).cancel(consumer, P, BOOKING, { version: 2, reason: null, idempotency: idem() }, META);
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    expect(types(probe)).toEqual(['bookings.booking.cancelled.v1']);
    expect(probe.outbox[0]?.payload).not.toHaveProperty('refundFeeMinor');
  });

  it('OQ-210: a refund with no account to credit (no payment decision recorded) writes refund-due without an account and alerts (ids only)', async () => {
    const probe = newProbe({ rows: [] });
    const r = await svc(probe).cancel(consumer, P, BOOKING, { version: 2, reason: null, idempotency: idem() }, META);
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    expect(types(probe)).toEqual(['bookings.booking.cancelled.v1', 'bookings.booking.refund-due.v1']);
    expect(probe.alerts).toEqual([
      { name: 'booking_refund_without_account', attrs: { tenantId: TENANT, propertyId: P, bookingId: BOOKING } },
    ]);
  });

  it('OQ-212: cancelling a paid booking still pending approval refunds 100% to the account of its payment', async () => {
    const probe = newProbe({ bookings: [booking('pending_approval')], rows: [decided('pending_approval')] });
    const r = await svc(probe).cancel(consumer, P, BOOKING, { version: 2, reason: null, idempotency: idem() }, META);
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    expect(refundDue(probe)).toMatchObject({ accountId: ACCOUNT, refundMinor: '677000', initiator: 'consumer' });
  });
});

describe('BKG-07 rejecting a paid pending booking', () => {
  it('BKG-07: staff rejection records a full refund and writes rejected.v1 then refund-due.v1 (initiator staff)', async () => {
    const probe = newProbe({ bookings: [booking('pending_approval')], rows: [decided('pending_approval')] });
    const r = await svc(probe).reject(staff, P, BOOKING, { version: 2, reason: 'Society event' }, META);
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    expect(types(probe)).toEqual(['bookings.booking.rejected.v1', 'bookings.booking.refund-due.v1']);
    expect(refundDue(probe)).toMatchObject({
      status: 'rejected',
      initiator: 'staff',
      feeMinor: '150000',
      taxMinor: '27000',
      depositMinor: '500000',
      refundMinor: '677000',
    });
    expect(refundDue(probe)).not.toHaveProperty('systemReason');
  });
});

describe('AMN-09 a maintenance closure over a paid booking', () => {
  it('AMN-09: the closure cancels it with a 100% refund and writes its refund-due (initiator property)', async () => {
    const probe = newProbe();
    const r = await svc(probe).close(
      staff,
      P,
      AMENITY,
      {
        startsAt: new Date(START.getTime() - HOUR),
        endsAt: new Date(START.getTime() + 2 * HOUR),
        reason: 'Repairs',
        idempotency: idem('k-close'),
      },
      META,
    );
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    expect(types(probe)).toEqual([
      'bookings.booking.cancelled.v1',
      'bookings.booking.refund-due.v1',
      'bookings.amenity.closed.v1',
    ]);
    expect(probe.outbox[0]?.payload).toMatchObject({ refundFeeMinor: '150000', refundMinor: '677000' });
    expect(refundDue(probe)).toMatchObject({ initiator: 'property', refundMinor: '677000', accountId: ACCOUNT });
  });
});

describe('OQ-56 the cancellation preview', () => {
  it('OQ-56: the booker sees the parts the cancellation would record now, and nothing is written', async () => {
    const probe = newProbe();
    const r = await svc(probe).cancellationPreview(consumer, P, BOOKING, { propertyInitiated: false }, META);
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    if (!r.ok) return;
    expect(r.value).toEqual({
      bookingId: BOOKING,
      initiator: 'consumer',
      basis: 'tier',
      percent: 50,
      feeMinor: '75000',
      taxMinor: '13500',
      depositMinor: '500000',
      roundOffMinor: '0',
      totalMinor: '588500',
      currency: 'INR',
      asOf: NOW.toISOString(),
    });
    expect(probe.updates).toEqual([]);
    expect(probe.outbox).toEqual([]);
    expect(probe.audits).toEqual([]);
  });

  it('OQ-56 / OQ-54: staff preview a property-initiated cancellation at 100%', async () => {
    const probe = newProbe();
    const r = await svc(probe).cancellationPreview(staff, P, BOOKING, { propertyInitiated: true }, META);
    expect(r.ok && r.value).toMatchObject({ initiator: 'property', basis: 'full', totalMinor: '677000' });
    const s = await svc(probe).cancellationPreview(staff, P, BOOKING, { propertyInitiated: false }, META);
    expect(s.ok && s.value).toMatchObject({ initiator: 'staff', totalMinor: '588500' });
  });

  it('BR-ACC-01: another member’s booking is a 404 with one denial row', async () => {
    const probe = newProbe();
    const r = await svc(probe, OTHER_MEMBER).cancellationPreview(
      consumer,
      P,
      BOOKING,
      { propertyInitiated: false },
      META,
    );
    expect(!r.ok && r.error.code).toBe('NOT_FOUND');
    expect(probe.denials).toBe(1);
  });

  it('OQ-54: a consumer may not preview a property-initiated cancellation (FORBIDDEN)', async () => {
    const r = await svc(newProbe()).cancellationPreview(consumer, P, BOOKING, { propertyInitiated: true }, META);
    expect(!r.ok && r.error.code).toBe('FORBIDDEN');
  });

  it('OQ-56: a booking that cannot be cancelled has no preview (409 INVALID_STATE)', async () => {
    const probe = newProbe({ bookings: [booking('cancelled')] });
    const r = await svc(probe).cancellationPreview(consumer, P, BOOKING, { propertyInitiated: false }, META);
    expect(!r.ok && r.error.code).toBe('INVALID_STATE');
  });
});

describe('OQ-222 the pending-at-start sweep', () => {
  function jobs(store: { bookings: Booking[]; rows: BookingPaymentRow[] }, now: Date) {
    const outbox: { type: string; payload: Record<string, unknown> }[] = [];
    const audit: AuditEntry[] = [];
    const tx = {
      pendingStarts: {
        claimStarted: async (at: Date, limit: number) =>
          store.bookings
            .filter((b) => b.status === 'pending_approval' && b.charge && b.startsAt.getTime() <= at.getTime())
            .slice(0, limit),
        update: async (b: Booking, expected: number) => {
          const stored = store.bookings.find((x) => x.id === b.id);
          if (!stored || stored.version !== expected) return false;
          store.bookings = store.bookings.map((x) => (x.id === b.id ? b : x));
          return true;
        },
      },
      payments: { ofBooking: async (id: string) => store.rows.filter((r) => r.bookingId === id) },
      audit: { record: async (e: AuditEntry) => void audit.push(e) },
      outbox: {
        append: async (e: { type: string; payload: Record<string, unknown> }) =>
          void outbox.push({ type: e.type, payload: e.payload }),
      },
    } as unknown as BookingJobTx;
    let i = 0;
    const deps = {
      uow: { run: async <T>(_t: string, fn: (t: BookingJobTx) => Promise<T>) => fn(tx) },
      clock: { now: () => now },
      ids: { next: () => `0195f3a0-0000-7000-8000-0000000007${String(i++).padStart(2, '0')}` },
      batchSize: 50,
    } as unknown as BookingJobsDeps;
    return { run: () => new BookingScheduledJobs(deps).rejectUndecidedAtStartBatch(TENANT), outbox, audit };
  }

  it('OQ-222: at its start a paid pending booking is rejected by the system with a full refund (rejected.v1 with systemReason and no initiator, then refund-due.v1 initiator system)', async () => {
    const store = { bookings: [booking('pending_approval')], rows: [decided('pending_approval')] };
    const j = jobs(store, START);
    const r = await j.run();
    expect(r).toEqual({ outcome: { rejected: 1 }, more: false });
    expect(store.bookings[0]).toMatchObject({
      status: 'rejected',
      decisionReason: 'not_decided_before_start',
      refundMinor: 677_000n,
    });
    expect(j.outbox.map((e) => e.type)).toEqual(['bookings.booking.rejected.v1', 'bookings.booking.refund-due.v1']);
    expect(j.outbox[0]?.payload).toMatchObject({
      status: 'rejected',
      cancelInitiator: null,
      systemReason: 'not_decided_before_start',
      refundMinor: '677000',
    });
    expect(j.outbox[1]?.payload).toMatchObject({
      initiator: 'system',
      systemReason: 'not_decided_before_start',
      refundMinor: '677000',
      accountId: ACCOUNT,
    });
    expect(j.audit).toEqual([
      expect.objectContaining({ action: 'bookings.booking.rejected', actorKind: 'system', entityId: BOOKING }),
    ]);
    // Idempotent: a second run finds nothing.
    expect(await j.run()).toEqual({ outcome: { rejected: 0 }, more: false });
    expect(j.outbox).toHaveLength(2);
  });

  it('OQ-222: before its start (simulated clock) nothing is rejected', async () => {
    const store = { bookings: [booking('pending_approval')], rows: [decided('pending_approval')] };
    const j = jobs(store, new Date(START.getTime() - 1));
    expect(await j.run()).toEqual({ outcome: { rejected: 0 }, more: false });
    expect(store.bookings[0]?.status).toBe('pending_approval');
  });
});

describe('BKG-10 notices', () => {
  it('OQ-222: the system rejection has its own template; a staff rejection keeps booking.rejected', async () => {
    const sent: string[] = [];
    const probe = newProbe({ bookings: [booking('rejected')] });
    const deps = fakeDeps(probe);
    const tx = { inbox: { seen: async () => false, record: async () => undefined } };
    const notifier = new BookingNotifier({
      uow: {
        ...deps.uow,
        run: async <T>(s: unknown, fn: (t: BookingsTx) => Promise<T>) =>
          deps.uow.run(s as never, (t) => fn({ ...t, ...tx } as unknown as BookingsTx)),
      },
      notifications: { send: async (m) => (sent.push(m.templateKey), { status: 'sent', deliveryId: 'd' }) },
    });
    const payload = {
      bookingId: BOOKING,
      amenityId: AMENITY,
      memberId: MEMBER,
      startsAt: START.toISOString(),
      endsAt: START.toISOString(),
      status: 'rejected' as const,
    };
    await notifier.handle({
      eventId: 'e1',
      eventType: 'bookings.booking.rejected.v1',
      tenantId: TENANT,
      propertyId: P,
      payload: { ...payload, systemReason: 'not_decided_before_start' },
    });
    await notifier.handle({
      eventId: 'e2',
      eventType: 'bookings.booking.rejected.v1',
      tenantId: TENANT,
      propertyId: P,
      payload,
    });
    expect(sent).toEqual(['booking.rejected.not_decided_before_start', 'booking.rejected']);
  });

  it('BKG-10: "refund credited" is sent once to the booking member from booking-refund.credited.v1 (ids and paise only)', async () => {
    const probe = newProbe({ bookings: [booking('cancelled')] });
    const deps = fakeDeps(probe);
    const inbox = new Set<string>();
    const sent: { templateKey: string; recipient: unknown; data: unknown; idempotencyKey: string }[] = [];
    const decider = new BookingPaymentDecider({
      uow: {
        ...deps.uow,
        run: async <T>(s: unknown, fn: (t: BookingsTx) => Promise<T>) =>
          deps.uow.run(s as never, (t) =>
            fn({
              ...t,
              inbox: {
                seen: async (c: string, id: string) => inbox.has(`${c}:${id}`),
                record: async (c: string, id: string) => void inbox.add(`${c}:${id}`),
              },
            } as unknown as BookingsTx),
          ),
      },
      ids: deps.ids,
      clock: deps.clock,
      notifications: {
        send: async (m: unknown) => {
          sent.push(m as never);
          return { status: 'sent', deliveryId: 'd' };
        },
      },
    } as never);
    const e = {
      eventId: '0195f3a0-0000-7000-8000-0000000005ee',
      tenantId: TENANT,
      propertyId: P,
      payload: {
        bookingId: BOOKING,
        accountId: ACCOUNT,
        invoiceId: '0195f3a0-0000-7000-8000-0000000005c9',
        creditId: '0195f3a0-0000-7000-8000-0000000005cd',
        origin: 'booking_refund' as const,
        requestedMinor: '588500',
        creditedMinor: '588500',
        appliedMinor: '0',
        creditedOn: '2026-12-01',
      },
    };
    expect(await decider.notifyRefundCredited(e)).toBe('sent');
    expect(await decider.notifyRefundCredited(e)).toBe('duplicate');
    expect(sent).toEqual([
      {
        tenantId: TENANT,
        propertyId: P,
        recipient: { memberId: MEMBER },
        templateKey: 'booking.refund_credited',
        data: { bookingId: BOOKING, creditedMinor: '588500', appliedMinor: '0', requestedMinor: '588500' },
        idempotencyKey: e.eventId,
      },
    ]);
    expect([...inbox]).toEqual([`${BOOKING_REFUND_NOTICE_CONSUMER}:${e.eventId}`]);
    const deposit = await decider.notifyRefundCredited({
      ...e,
      eventId: '0195f3a0-0000-7000-8000-0000000005ef',
      payload: { ...e.payload, origin: 'deposit_release' },
    });
    expect(deposit).toBe('skipped');
  });
});
