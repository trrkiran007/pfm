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
import { BookingLifecycleService } from './lifecycle-service';
import type { BookingJobTx, BookingPaymentRow, BookingsDeps, BookingsTx } from './ports';
import { BookingScheduledJobs, type BookingJobsDeps } from './scheduled-jobs';

/**
 * I6 slice 5 fix pass, application bookings (BR-BKG-05, OQ-210, OQ-212, OQ-222, OQ-268 / R21, ADR-0006, NFR-13). F7: a refund
 * above 0 always writes `bookings.booking.refund-due.v1` in the cancelling or rejecting transaction; the account of the latest
 * decision that placed the booking is named when there is one, and otherwise the event carries no account (Receivables places
 * it from the invoice or the reservation) and an alert names the booking (ids only); a refund of 0 writes nothing and alerts
 * nothing. F5: refund-due carries `previousStatus` (the status the booking left) so Receivables can release money that was never
 * confirmed whichever event comes first. F4: a full-basis refund's round-off travels in refund-due (`roundOffMinor`), cancelled.v1
 * (`refundRoundOffMinor`) and the booking DTO. The OQ-222 sweep alerts through the monitor too and writes nothing for a booking
 * its optimistic update did not move. Synthetic values.
 */
const TENANT = '0195f3a0-0000-7000-8000-000000000501';
const P = '0195f3a0-0000-7000-8000-000000000502';
const AMENITY = '0195f3a0-0000-7000-8000-000000000503';
const MEMBER = '0195f3a0-0000-7000-8000-0000000005b1';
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

const UP: BookingChargeSnapshot = {
  ...CHARGE,
  feeMinor: 150_060n,
  taxMinor: 27_011n,
  roundOffMinor: 29n,
  totalMinor: 677_100n,
};

describe('OQ-210 (F7) a refund above 0 always writes refund-due', () => {
  it('OQ-210: no payment decision names an account: refund-due is written without an account and the booking is alerted (ids only)', async () => {
    const probe = newProbe({ rows: [] });
    const r = await svc(probe).cancel(consumer, P, BOOKING, { version: 2, reason: null, idempotency: idem() }, META);
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    expect(types(probe)).toEqual(['bookings.booking.cancelled.v1', 'bookings.booking.refund-due.v1']);
    expect(refundDue(probe)).not.toHaveProperty('accountId');
    expect(refundDue(probe)).toMatchObject({ bookingId: BOOKING, refundMinor: '588500', previousStatus: 'confirmed' });
    expect(probe.alerts).toEqual([
      { name: 'booking_refund_without_account', attrs: { tenantId: TENANT, propertyId: P, bookingId: BOOKING } },
    ]);
  });

  it('OQ-212 (B6): the account of the latest decision that placed the booking is named, not the first', async () => {
    const OLD_ACCOUNT = '0195f3a0-0000-7000-8000-0000000015ad';
    const rows: BookingPaymentRow[] = [
      { ...decided('pending_approval'), id: '0195f3a0-0000-7000-8000-0000000015e1', accountId: OLD_ACCOUNT },
      { ...decided('confirmed'), id: '0195f3a0-0000-7000-8000-0000000015e2', reason: null },
      {
        ...decided('confirmed'),
        id: '0195f3a0-0000-7000-8000-0000000015e3',
        outcome: 'unplaced' as never,
        accountId: OLD_ACCOUNT,
      },
    ];
    const probe = newProbe({ rows });
    const r = await svc(probe).cancel(consumer, P, BOOKING, { version: 2, reason: null, idempotency: idem() }, META);
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    expect(refundDue(probe)).toMatchObject({ accountId: ACCOUNT });
    expect(probe.alerts).toEqual([]);
  });

  it('BR-BKG-05 (B10): a 0% tier cancellation of a charge without a deposit refunds 0: no refund-due and no alert', async () => {
    const noDeposit: BookingChargeSnapshot = { ...CHARGE, depositMinor: 0n, totalMinor: 177_000n };
    const probe = newProbe({
      bookings: [
        booking('confirmed', {
          depositMinor: 0n,
          charge: noDeposit,
          startsAt: new Date(NOW.getTime() + 2 * HOUR),
          endsAt: new Date(NOW.getTime() + 3 * HOUR),
          blockedUntil: new Date(NOW.getTime() + 3 * HOUR),
        }),
      ],
      rows: [],
    });
    const r = await svc(probe).cancel(consumer, P, BOOKING, { version: 2, reason: null, idempotency: idem() }, META);
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    expect(probe.updates[0]).toMatchObject({ refundMinor: 0n });
    expect(types(probe)).toEqual(['bookings.booking.cancelled.v1']);
    expect(probe.alerts).toEqual([]);
  });
});

describe('ADR-0006 (F5) refund-due names the status the booking left', () => {
  it('OQ-212: a cancellation while pending approval says previousStatus pending_approval', async () => {
    const probe = newProbe({ bookings: [booking('pending_approval')], rows: [decided('pending_approval')] });
    const r = await svc(probe).cancel(consumer, P, BOOKING, { version: 2, reason: null, idempotency: idem() }, META);
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    expect(refundDue(probe)).toMatchObject({ status: 'cancelled', previousStatus: 'pending_approval' });
  });

  it('BKG-07: a staff rejection says previousStatus pending_approval', async () => {
    const probe = newProbe({ bookings: [booking('pending_approval')], rows: [decided('pending_approval')] });
    const r = await svc(probe).reject(staff, P, BOOKING, { version: 2, reason: 'Society event' }, META);
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    expect(refundDue(probe)).toMatchObject({ status: 'rejected', previousStatus: 'pending_approval' });
  });

  it('AMN-09: a closure over a confirmed booking says previousStatus confirmed', async () => {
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
    expect(refundDue(probe)).toMatchObject({ initiator: 'property', previousStatus: 'confirmed' });
  });
});

describe('OQ-268 (R21, F4) the round-off of a full-basis refund travels with it', () => {
  it('OQ-268 / OQ-54: a property-initiated cancellation refunds 677,100: refund-due, cancelled.v1 and the DTO carry the round-off', async () => {
    const probe = newProbe({ bookings: [booking('confirmed', { feeMinor: 150_060n, taxMinor: 27_011n, charge: UP })] });
    const r = await svc(probe).cancel(
      staff,
      P,
      BOOKING,
      { version: 2, reason: 'Hall flooded', propertyInitiated: true, idempotency: idem() },
      META,
    );
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    expect(refundDue(probe)).toMatchObject({
      feeMinor: '150060',
      taxMinor: '27011',
      depositMinor: '500000',
      roundOffMinor: '29',
      refundMinor: '677100',
    });
    expect(probe.outbox[0]?.payload).toMatchObject({ refundMinor: '677100', refundRoundOffMinor: '29' });
    if (r.ok)
      expect(r.value.body).toMatchObject({
        refundMinor: '677100',
        refundSplit: { feeMinor: '150060', taxMinor: '27011', depositMinor: '500000', roundOffMinor: '29' },
      });
  });

  it('OQ-268: a tier cancellation carries no round-off (absent from refund-due and cancelled.v1; 0 in the DTO)', async () => {
    const probe = newProbe({ bookings: [booking('confirmed', { feeMinor: 150_060n, taxMinor: 27_011n, charge: UP })] });
    const r = await svc(probe).cancel(consumer, P, BOOKING, { version: 2, reason: null, idempotency: idem() }, META);
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    expect(refundDue(probe)).not.toHaveProperty('roundOffMinor');
    expect(probe.outbox[0]?.payload).not.toHaveProperty('refundRoundOffMinor');
    if (r.ok) expect(r.value.body).toMatchObject({ refundSplit: { roundOffMinor: '0' } });
  });
});

describe('OQ-222 the sweep (F7 monitor, B9 optimistic update)', () => {
  function jobs(
    store: { bookings: Booking[]; rows: BookingPaymentRow[] },
    now: Date,
    opts: { stale?: boolean; alerts?: { name: string; attrs: Record<string, string> }[] } = {},
  ) {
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
          if (opts.stale || !stored || stored.version !== expected) return false;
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
      monitor: {
        count: () => undefined,
        alert: (name: string, attrs: Record<string, string>) => void opts.alerts?.push({ name, attrs }),
      },
    } as unknown as BookingJobsDeps;
    return { run: () => new BookingScheduledJobs(deps).rejectUndecidedAtStartBatch(TENANT), outbox, audit };
  }

  it('OQ-210 / NFR-13: the sweep alerts through the monitor when no decision names an account, and still writes refund-due', async () => {
    const alerts: { name: string; attrs: Record<string, string> }[] = [];
    const store = { bookings: [booking('pending_approval')], rows: [] as BookingPaymentRow[] };
    const j = jobs(store, START, { alerts });
    expect(await j.run()).toEqual({ outcome: { rejected: 1 }, more: false });
    expect(j.outbox.map((e) => e.type)).toEqual(['bookings.booking.rejected.v1', 'bookings.booking.refund-due.v1']);
    expect(j.outbox[1]?.payload).not.toHaveProperty('accountId');
    expect(j.outbox[1]?.payload).toMatchObject({ previousStatus: 'pending_approval', initiator: 'system' });
    expect(alerts).toEqual([
      { name: 'booking_refund_without_account', attrs: { tenantId: TENANT, propertyId: P, bookingId: BOOKING } },
    ]);
  });

  it('OQ-222 (B9): a booking its optimistic update did not move (changed meanwhile) gets no audit row and no event', async () => {
    const store = { bookings: [booking('pending_approval')], rows: [decided('pending_approval')] };
    const j = jobs(store, START, { stale: true });
    expect(await j.run()).toEqual({ outcome: { rejected: 0 }, more: false });
    expect(j.outbox).toEqual([]);
    expect(j.audit).toEqual([]);
  });
});

describe('R41 / OQ-314 (I6 slice 10 fix) a staff cancel stores the deposit release mode with its first answer', () => {
  const withFlag = (
    probe: Probe,
    flagOn: boolean,
    stored: { statusCode: number; requestHash: string; response: unknown } | null = null,
  ) => {
    const base = fakeDeps(probe);
    return new BookingLifecycleService({
      ...base,
      flags: { isEnabled: async (_t: string, key: string) => (key === 'bkg.deposit_release' ? flagOn : true) },
      uow: { ...base.uow, storedIdempotency: async () => stored },
    } as unknown as BookingsDeps);
  };
  const cancelBy = (s: BookingLifecycleService, actor: Actor) =>
    s.cancel(actor, P, BOOKING, { version: 2, reason: 'Synthetic', idempotency: idem('k-r41') }, META);
  const modeOf = (body: unknown) => (body as { deposit?: { mode?: string } | null }).deposit?.mode;

  it('R41: the answer stored for the key carries deposit.mode (manual, the flag on), written inside the cancel transaction', async () => {
    const probe = newProbe();
    const r = await cancelBy(withFlag(probe, true), staff);
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    expect(probe.completed).toHaveLength(1);
    expect(modeOf(probe.completed[0]!.body)).toBe('manual');
    expect(r.ok && modeOf(r.value.body)).toBe('manual');
  });

  it('R41 / ADR-0007: a staff cancel replayed after the flag was turned off answers the stored mode unchanged', async () => {
    const first = newProbe();
    const r = await cancelBy(withFlag(first, true), staff);
    expect(r.ok).toBe(true);
    const storedBody = first.completed[0]!.body;
    const replay = await cancelBy(
      withFlag(newProbe(), false, { statusCode: 200, requestHash: 'h-k-r41', response: storedBody }),
      staff,
    );
    expect(replay.ok && replay.value.replayed).toBe(true);
    expect(replay.ok && modeOf(replay.value.body)).toBe('manual');
  });

  it('R41: a member cancel never stores or answers the mode', async () => {
    const probe = newProbe();
    const r = await cancelBy(withFlag(probe, true), consumer);
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    expect(modeOf(probe.completed[0]!.body)).toBeUndefined();
    expect(r.ok && modeOf(r.value.body)).toBeUndefined();
  });
});
