import { createAmenity, type Amenity, type Booking, type BookingChargeSnapshot } from '@propsquare/domain-bookings';
import { domainError, err, ok, type Actor, type Grant } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { BookingLifecycleService } from './lifecycle-service';
import { BookingPaymentService } from './payment-order';
import type { BookingCheckout, BookingPaymentRow, BookingsDeps, BookingsTx } from './ports';

/**
 * I6 slice 4 application (OQ-213, OQ-236, R11, BKG-04, BKG-07, BR-ACC-01, AMN-04, ADR-0006, ADR-0007). Pay from credit: only the
 * booker, for a live account-credit hold; Receivables' published `reserveCredit` is called once, outside every bookings
 * transaction, with the snapshot total; then one bookings transaction (the amenity lock, the clock, the booking lock) decides as
 * for a payment and confirms (charge facts on confirmed.v1, a booking_payment row naming the reservation) under the
 * Idempotency-Key. A booking it can no longer confirm answers 409 and has its credit released. The online order passes the snapshot
 * to Receivables beside its request (so the invoice posts from it). A staff approval of a paid pending booking carries the charge
 * facts. Synthetic values.
 */
const TENANT = '0195f3a0-0000-7000-8000-000000000001';
const P = '0195f3a0-0000-7000-8000-000000000002';
const AMENITY = '0195f3a0-0000-7000-8000-000000000003';
const MEMBER = '0195f3a0-0000-7000-8000-0000000000b1';
const UNIT = '0195f3a0-0000-7000-8000-0000000000d1';
const BOOKING = '0195f3a0-0000-7000-8000-0000000000aa';
const ACCOUNT = '0195f3a0-0000-7000-8000-0000000000ac';
const RESERVATION = '0195f3a0-0000-7000-8000-0000000000ad';
const HEAD = '0195f3a0-0000-7000-8000-0000000000c1';
const ENTITY = '0195f3a0-0000-7000-8000-0000000000e1';
const NOW = new Date('2026-12-01T04:30:00Z');
const START = new Date('2026-12-07T04:30:00Z');
const MINUTE = 60_000;
const META = { requestId: 'r1', ip: null, userAgent: null } as never;

const actorWith = (role: Grant['role']): Actor => ({
  userId: '0195f3a0-0000-7000-8000-0000000000a1',
  sessionId: '0195f3a0-0000-7000-8000-0000000000a2',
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
  feeMinor: 100_000n,
  taxMinor: 18_000n,
  depositMinor: 100_000n,
  roundOffMinor: -40n,
  totalMinor: 217_960n,
};

const amenityOf = (): Amenity => {
  const r = createAmenity(
    { name: 'Party Hall', category: 'Hall', mode: 'exclusive', slotMinutes: 60 },
    { id: AMENITY, tenantId: TENANT, propertyId: P },
  );
  if (!r.ok) throw new Error('fixture');
  return { ...r.value, status: 'active' };
};

const held = (over: Partial<Booking> = {}): Booking => ({
  id: BOOKING,
  tenantId: TENANT,
  propertyId: P,
  amenityId: AMENITY,
  unitId: UNIT,
  memberId: MEMBER,
  startsAt: START,
  endsAt: new Date(START.getTime() + 60 * MINUTE),
  blockedUntil: new Date(START.getTime() + 60 * MINUTE),
  headCount: 1,
  exclusive: true,
  status: 'held',
  holdExpiresAt: new Date(NOW.getTime() + 10 * MINUTE),
  feeMinor: 100_000n,
  taxMinor: 18_000n,
  depositMinor: 100_000n,
  refundMinor: 0n,
  currency: 'INR',
  termsHash: 'b'.repeat(64),
  canonicalTerms: '{"v":2}',
  amenitySnapshot: { mode: 'exclusive', slotMinutes: 60, bufferMinutes: 0, approvalMode: 'auto_confirm' },
  cancellationTiers: [{ hoursBefore: 0, refundPercent: 0 }],
  createdByKind: 'consumer',
  decisionReason: null,
  cancelInitiator: null,
  cancelReason: null,
  version: 1,
  paymentOption: 'account_credit',
  charge: CHARGE,
  pricedOn: '2026-12-01',
  ...over,
});

type ReserveInput = Parameters<NonNullable<BookingCheckout['reserveCredit']>>[0];

interface Probe {
  booking: Booking;
  /** Swapped in when the booking transaction reads the booking under its lock (a change that raced the reservation). */
  lockedAs: Booking | null;
  now: Date;
  open: boolean;
  rows: BookingPaymentRow[];
  outbox: { type: string; payload: Record<string, unknown> }[];
  audits: string[];
  completed: { status: number; body: unknown }[];
  replay: { requestHash: string; statusCode: number; response: unknown } | null;
  reserveCalls: ReserveInput[];
  reserveAnswer: Awaited<ReturnType<NonNullable<BookingCheckout['reserveCredit']>>>;
  releases: string[];
  orderExtras: unknown[];
  denials: number;
  locks: string[];
}

const newProbe = (over: Partial<Probe> = {}): Probe => ({
  booking: held(),
  lockedAs: null,
  now: NOW,
  open: false,
  rows: [],
  outbox: [],
  audits: [],
  completed: [],
  replay: null,
  reserveCalls: [],
  reserveAnswer: ok({ reservationId: RESERVATION, accountId: ACCOUNT, reservedMinor: 217_960n }),
  releases: [],
  orderExtras: [],
  denials: 0,
  locks: [],
  ...over,
});

function fakeDeps(probe: Probe): BookingsDeps {
  const tx = {
    amenities: {
      get: async (id: string, opts: { forUpdate?: boolean } = {}) => {
        if (opts.forUpdate) probe.locks.push('amenity');
        return id === AMENITY ? amenityOf() : null;
      },
    },
    blackouts: { list: async () => [] },
    settings: { get: async () => null },
    bookings: {
      get: async (id: string, opts: { forUpdate?: boolean } = {}) => {
        if (opts.forUpdate) {
          probe.locks.push('booking');
          if (probe.lockedAs) probe.booking = probe.lockedAs;
        }
        return probe.booking.id === id ? probe.booking : null;
      },
      overlapping: async () => [],
      update: async (b: Booking, expected: number) => {
        if (probe.booking.version !== expected) return false;
        probe.booking = b;
        return true;
      },
      addReminders: async () => undefined,
      voidReminders: async () => undefined,
    },
    payments: {
      forPayment: async () => null,
      ofBooking: async (id: string) => probe.rows.filter((r) => r.bookingId === id),
      insert: async (r: BookingPaymentRow) => {
        probe.rows.push(r);
      },
    },
    idempotency: {
      claim: async () => ({ kind: 'claimed' }),
      complete: async (_c: unknown, result: { status: number; body: unknown }) => {
        probe.completed.push(result);
      },
    },
    audit: {
      record: async (e: { action: string }) => {
        probe.audits.push(e.action);
      },
    },
    outbox: {
      append: async (e: { type: string; payload: Record<string, unknown> }) => {
        probe.outbox.push({ type: e.type, payload: e.payload });
      },
    },
  } as unknown as BookingsTx;
  const outside = (what: string) => {
    if (probe.open) throw new Error(`${what} called while a bookings transaction is open`);
  };
  const checkout: BookingCheckout = {
    openOrder: async (_input, extra) => {
      probe.orderExtras.push(extra);
      return ok({
        paymentId: '0195f3a0-0000-7000-8000-0000000000f9',
        state: 'initiated',
        amountMinor: 217_960n,
        keyId: 'rzp_test_SYNTH0401',
        orderId: 'order_SYNTH000000401',
        convenienceFeeMinor: 0n,
        convenienceFeeMethod: null,
      });
    },
    orderState: async () => 'initiated',
    convenienceFees: async () => null,
    reserveCredit: async (input) => {
      outside('checkout.reserveCredit');
      probe.reserveCalls.push(input);
      return probe.reserveAnswer;
    },
    releaseCredit: async (input) => {
      outside('checkout.releaseCredit');
      probe.releases.push(input.bookingId);
      return 1;
    },
  };
  let n = 0;
  return {
    uow: {
      run: async <T>(_scope: unknown, fn: (t: BookingsTx) => Promise<T>): Promise<T> => {
        probe.open = true;
        try {
          return await fn(tx);
        } finally {
          probe.open = false;
        }
      },
      storedIdempotency: async () => probe.replay,
    },
    denials: {
      recordDenied: async () => {
        probe.denials += 1;
      },
    },
    ids: { next: () => `0195f3a0-0000-7000-8000-0000000008${String(n++).padStart(2, '0')}` },
    clock: { now: () => probe.now },
    properties: { find: async () => ({ timezone: 'Asia/Kolkata', hasUnits: true }) },
    modules: { isEnabled: async () => true },
    flags: { isEnabled: async () => true },
    members: { memberIdForUser: async () => MEMBER },
    checkout,
  } as unknown as BookingsDeps;
}

const pay = (probe: Probe, actor: Actor = consumer, requestHash = 'h-credit') =>
  new BookingPaymentService(fakeDeps(probe)).payFromCredit(actor, P, BOOKING, { key: 'k-credit', requestHash }, META);

describe('OQ-213 / OQ-236 pay a held booking from account credit', () => {
  it('OQ-213: Receivables reserves the snapshot total once, outside the transaction; the booking is confirmed with the charge facts and the reservation recorded', async () => {
    const probe = newProbe();
    const r = await pay(probe);
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    if (!r.ok) return;
    expect(probe.reserveCalls).toHaveLength(1);
    expect(probe.reserveCalls[0]).toMatchObject({
      tenantId: TENANT,
      propertyId: P,
      bookingId: BOOKING,
      party: { kind: 'unit', id: UNIT },
      amountMinor: 217_960n,
      charge: CHARGE,
    });
    expect(probe.locks).toEqual(['amenity', 'booking']);
    expect(r.value.status).toBe(200);
    expect(r.value.body).toMatchObject({ id: BOOKING, status: 'confirmed', paymentOption: 'account_credit' });
    expect(probe.outbox.map((e) => e.type)).toEqual(['bookings.booking.confirmed.v1']);
    expect(probe.outbox[0]?.payload).toMatchObject({ accountId: ACCOUNT, paymentOption: 'account_credit' });
    expect(probe.rows).toEqual([
      expect.objectContaining({
        paymentId: null,
        reservationId: RESERVATION,
        source: 'account_credit',
        outcome: 'confirmed',
        amountMinor: 217_960n,
      }),
    ]);
    expect(probe.completed).toHaveLength(1);
    expect(probe.releases).toEqual([]);
  });

  it('OQ-213: INSUFFICIENT_CREDIT (and any refusal of Receivables) passes on; nothing is written', async () => {
    const probe = newProbe({
      reserveAnswer: err(domainError('INSUFFICIENT_CREDIT', 'The account credit does not cover the booking total')),
    });
    const r = await pay(probe);
    expect(!r.ok && r.error.code).toBe('INSUFFICIENT_CREDIT');
    expect(probe.rows).toHaveLength(0);
    expect(probe.outbox).toHaveLength(0);
  });

  it('BKG-04: a lapsed account-credit hold is 409 HOLD_EXPIRED and an online hold 409 INVALID_STATE before Receivables is asked', async () => {
    const lapsed = newProbe({ booking: held({ holdExpiresAt: NOW }) });
    expect((await pay(lapsed)).ok).toBe(false);
    expect(!(await pay(lapsed)).ok && lapsed.reserveCalls).toHaveLength(0);
    const r = await pay(newProbe({ booking: held({ holdExpiresAt: NOW }) }));
    expect(!r.ok && r.error.code).toBe('HOLD_EXPIRED');
    const online = await pay(newProbe({ booking: held({ paymentOption: 'online' }) }));
    expect(!online.ok && online.error.code).toBe('INVALID_STATE');
  });

  it('BR-ACC-01: staff have no pay-from-credit of a consumer booking (403); another member’s booking is a 404 with a denial row', async () => {
    const s = await pay(newProbe(), staff);
    expect(!s.ok && s.error.code).toBe('FORBIDDEN');
    const other = newProbe({ booking: held({ memberId: '0195f3a0-0000-7000-8000-0000000000b2' }) });
    const r = await pay(other);
    expect(!r.ok && r.error.code).toBe('NOT_FOUND');
    expect(other.denials).toBe(1);
    expect(other.reserveCalls).toHaveLength(0);
  });

  it('BR-BKG-03: a booking cancelled while the credit was reserved answers 409 INVALID_STATE and its credit is released', async () => {
    const probe = newProbe({ lockedAs: held({ status: 'cancelled', version: 2 }) });
    const r = await pay(probe);
    expect(!r.ok && r.error.code).toBe('INVALID_STATE');
    expect(probe.rows).toHaveLength(0);
    expect(probe.releases).toEqual([BOOKING]);
  });

  it('ADR-0007: the same key answers the first answer without asking Receivables; another request with it is 422', async () => {
    const first = { id: BOOKING, status: 'confirmed' };
    const probe = newProbe({ replay: { requestHash: 'h-credit', statusCode: 200, response: first } });
    const r = await pay(probe);
    expect(r.ok && r.value).toEqual({ status: 200, body: first, replayed: true });
    expect(probe.reserveCalls).toHaveLength(0);
    const other = await pay(
      newProbe({ replay: { requestHash: 'h-credit', statusCode: 200, response: first } }),
      consumer,
      'h-x',
    );
    expect(!other.ok && other.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });
});

describe('AMN-04 / OQ-229 the snapshot travels to Receivables with the order and the approval', () => {
  it('OQ-229: the online order passes the booking snapshot to Receivables beside its request', async () => {
    const probe = newProbe({ booking: held({ paymentOption: 'online' }) });
    const r = await new BookingPaymentService(fakeDeps(probe)).openOrder(
      consumer,
      P,
      BOOKING,
      { method: null, convenienceFeeMinor: null },
      { key: 'k-order', requestHash: 'h-order' },
      META,
    );
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    expect(probe.orderExtras).toEqual([{ charge: CHARGE }]);
  });

  it('AMN-04 / BKG-07: approving a paid pending booking announces approved.v1 with the charge facts of its payment', async () => {
    const probe = newProbe({
      booking: held({ status: 'pending_approval', paymentOption: 'online' }),
      rows: [
        {
          id: '0195f3a0-0000-7000-8000-0000000007a1',
          bookingId: BOOKING,
          paymentId: '0195f3a0-0000-7000-8000-0000000000f9',
          reservationId: null,
          accountId: ACCOUNT,
          amountMinor: 217_960n,
          source: 'online',
          outcome: 'pending_approval',
          reason: null,
        },
      ],
    });
    const deps = fakeDeps(probe);
    const r = await new BookingLifecycleService({
      ...deps,
      uow: {
        ...deps.uow,
        run: async <T>(_s: unknown, fn: (t: BookingsTx) => Promise<T>) =>
          deps.uow.run(_s as never, async (t) =>
            fn({
              ...t,
              bookings: { ...t.bookings, voidReminders: async () => undefined },
            } as BookingsTx),
          ),
      },
    } as BookingsDeps).approve(staff, P, BOOKING, 1, META);
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    expect(probe.outbox[0]).toMatchObject({
      type: 'bookings.booking.approved.v1',
      payload: {
        status: 'confirmed',
        accountId: ACCOUNT,
        paymentOption: 'online',
        chargeHeadId: HEAD,
        taxRateBp: 1800,
        feeMinor: '100000',
        taxMinor: '18000',
        roundOffMinor: '-40',
        depositMinor: '100000',
      },
    });
  });
});
