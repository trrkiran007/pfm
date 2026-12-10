import { createHash } from 'node:crypto';
import { abort, appError, AppErrorCodes } from '@propsquare/application-kernel';
import {
  createAmenity,
  type Amenity,
  type Booking,
  type CancellationTier,
  type PriceTable,
  type WeeklyWindow,
} from '@propsquare/domain-bookings';
import { ok, type Actor, type Grant } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { BookingService } from './booking-service';
import { toBookingDto } from './dto';
import { BookingPaymentService, type BookingPaymentOrderDto } from './payment-order';
import type { BookingChargeQuote, BookingCheckout, BookingsDeps, BookingsTx } from './ports';
import { SlotService } from './slot-service';

/**
 * I6 slice 3 fix pass, application (BKG-04, PAY-01, PAY-09, BR-ACC-01, OQ-218, OQ-246, ADR-0007; owner rulings R15, R17).
 * F1: the order's final unit of work is abortable: a key reused concurrently on another booking answers 422
 * IDEMPOTENCY_KEY_REUSED (or 409 IDEMPOTENCY_IN_PROGRESS), never a thrown error; a malformed booking id is the audited 404 (the
 * API pipe answers it before the use case). F3: a replay re-derives the client timeout from the stored hold expiry and a fresh
 * clock reading (never below 0) and reads the payment state live; the first answer's timeout is read after Receivables answered.
 * F4 (R15): Receivables is told who opened the order (`consumer`). F6 (R17): with the I5 convenience fee in force the consumer
 * quote shows each online method's fee and amount payable, and the order passes the method and the fee the client was shown;
 * nothing changes when Receivables answers no fee. F8: holdExpiresAt is null unless held. F9: the clock is read after the
 * amenity lock, so a hold that lapsed while the request waited for the lock is free. Synthetic values only.
 */
const TENANT = '0195f3a0-0000-7000-8000-000000000001';
const P = '0195f3a0-0000-7000-8000-000000000002';
const AMENITY = '0195f3a0-0000-7000-8000-000000000003';
const HEAD = '0195f3a0-0000-7000-8000-0000000000c1';
const ENTITY = '0195f3a0-0000-7000-8000-0000000000e1';
const MEMBER = '0195f3a0-0000-7000-8000-0000000000b1';
const UNIT = '0195f3a0-0000-7000-8000-0000000000d1';
const BOOKING = '0195f3a0-0000-7000-8000-0000000000aa';
const PAYMENT = '0195f3a0-0000-7000-8000-0000000000f9';
const NOW = new Date('2026-12-01T20:00:00Z');
const MINUTE = 60_000;
const SLOT_9 = new Date('2026-12-07T03:30:00Z');
const SLOT_10 = new Date('2026-12-07T04:30:00Z');
const META = { requestId: 'r1', ip: null, userAgent: null } as never;

const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const actorWith = (role: Grant['role']): Actor => ({
  userId: '0195f3a0-0000-7000-8000-0000000000a1',
  sessionId: '0195f3a0-0000-7000-8000-0000000000a2',
  isPlatformAdmin: false,
  activeTenantId: TENANT,
  activePropertyId: P,
  grants: [{ role, tenantId: TENANT, propertyId: P } as Grant],
});
const staff = actorWith('PROPERTY_MANAGER');
const consumer = actorWith('CONSUMER');

const amenityOf = (): Amenity => {
  const r = createAmenity(
    { name: 'Party Hall', category: 'Hall', mode: 'exclusive', slotMinutes: 60 },
    { id: AMENITY, tenantId: TENANT, propertyId: P },
  );
  if (!r.ok) throw new Error('fixture');
  return r.value;
};
const WINDOWS: WeeklyWindow[] = [{ weekday: 1, openMinute: 9 * 60, closeMinute: 13 * 60 }];
const POLICY: CancellationTier[] = [
  { hoursBefore: 24, refundPercent: 100 },
  { hoursBefore: 0, refundPercent: 0 },
];
const PAID: PriceTable = {
  basis: 'per_slot',
  standardMinor: 50_000n,
  peak: null,
  weekendMinor: null,
  depositMinor: 100_000n,
  currency: 'INR',
  chargeHeadId: HEAD,
};
const FREE: PriceTable = { ...PAID, basis: 'free', standardMinor: 0n, depositMinor: 0n, chargeHeadId: null };
const PRICED: BookingChargeQuote = {
  chargeHeadId: HEAD,
  taxRateBp: 1800,
  collectingEntityId: ENTITY,
  fee: {
    amountMinor: 100_000n,
    taxMinor: 18_000n,
    cgstMinor: 9_000n,
    sgstMinor: 9_000n,
    hsnSac: '999652',
    description: 'Amenity booking',
  },
  depositMinor: 100_000n,
  subtotalMinor: 200_000n,
  taxMinor: 18_000n,
  roundOffEnabled: true,
  roundOffMinor: -40n,
  totalMinor: 217_960n,
  currency: 'INR',
};

type CheckoutInput = Parameters<BookingCheckout['openOrder']>[0];
type FeeQuote = Awaited<ReturnType<BookingCheckout['convenienceFees']>>;

interface Probe {
  open: boolean;
  now: Date;
  prices: PriceTable;
  stored: Booking[];
  inserted: Booking[];
  expiredAt: Date[];
  completed: { status: number; body: unknown }[];
  replay: { requestHash: string; statusCode: number; response: unknown } | null;
  claim: () => Promise<unknown>;
  checkoutCalls: CheckoutInput[];
  checkoutAnswer: Awaited<ReturnType<BookingCheckout['openOrder']>>;
  /** Milliseconds the clock moves while Receivables answers (F3) or while the amenity lock is awaited (F9). */
  orderTakesMs: number;
  lockWaitMs: number;
  stateCalls: string[];
  liveState: string | null;
  feeCalls: { amountMinor: bigint }[];
  fees: FeeQuote;
  denials: number;
}

const newProbe = (over: Partial<Probe> = {}): Probe => ({
  open: false,
  now: NOW,
  prices: PAID,
  stored: [],
  inserted: [],
  expiredAt: [],
  completed: [],
  replay: null,
  claim: async () => ({ kind: 'claimed' }),
  checkoutCalls: [],
  checkoutAnswer: ok({
    paymentId: PAYMENT,
    state: 'initiated',
    amountMinor: 217_960n,
    keyId: 'rzp_test_SYNTH0301',
    orderId: 'order_SYNTH000000301',
    convenienceFeeMinor: 0n,
    convenienceFeeMethod: null,
  }),
  orderTakesMs: 0,
  lockWaitMs: 0,
  stateCalls: [],
  liveState: 'initiated',
  feeCalls: [],
  fees: null,
  denials: 0,
  ...over,
});

function fakeDeps(probe: Probe): BookingsDeps {
  const amenity = amenityOf();
  const tx = {
    amenities: {
      get: async (id: string, opts?: { forUpdate?: boolean }) => {
        // F9: the row lock is awaited while other bookings of the amenity commit; the clock moves meanwhile.
        if (opts?.forUpdate) probe.now = new Date(probe.now.getTime() + probe.lockWaitMs);
        return id === AMENITY ? amenity : null;
      },
    },
    schedules: { list: async () => WINDOWS },
    blackouts: { list: async () => [] },
    prices: { get: async () => probe.prices },
    policies: { get: async () => POLICY },
    settings: { get: async () => null },
    bookings: {
      overlapping: async () => [],
      expireStaleHolds: async (_amenityId: string, now: Date) => {
        probe.expiredAt.push(now);
        return [];
      },
      lock: async () => undefined,
      limitUsage: async () => ({ unitActive: 0, memberActive: 0, memberMinutesByWeek: new Map() }),
      insert: async (b: Booking) => {
        probe.inserted.push(b);
      },
      addReminders: async () => undefined,
      get: async (id: string) => probe.stored.find((b) => b.id === id) ?? null,
    },
    idempotency: {
      claim: async () => probe.claim(),
      complete: async (_claim: unknown, result: { status: number; body: unknown }) => {
        probe.completed.push(result);
      },
    },
    audit: { record: async () => undefined },
    outbox: { append: async () => undefined },
  } as unknown as BookingsTx;
  const outside = (what: string) => {
    if (probe.open) throw new Error(`${what} called while a bookings transaction is open`);
  };
  const checkout: BookingCheckout = {
    // I6 slice 6 fix F9: the staff commands are required on the port; not reached here.
    offlinePlan: async () => {
      throw new Error('offlinePlan is not used by this test');
    },
    recordOffline: async () => {
      throw new Error('recordOffline is not used by this test');
    },
    chargeToInvoice: async () => {
      throw new Error('chargeToInvoice is not used by this test');
    },
    openOrder: async (input) => {
      outside('checkout.openOrder');
      probe.checkoutCalls.push(input);
      probe.now = new Date(probe.now.getTime() + probe.orderTakesMs);
      return probe.checkoutAnswer;
    },
    orderState: async (input) => {
      outside('checkout.orderState');
      probe.stateCalls.push(input.paymentId);
      return probe.liveState;
    },
    convenienceFees: async (input) => {
      outside('checkout.convenienceFees');
      probe.feeCalls.push({ amountMinor: input.amountMinor });
      return probe.fees;
    },
  };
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
    ids: { next: () => BOOKING },
    clock: { now: () => probe.now },
    properties: { find: async () => ({ timezone: 'Asia/Kolkata', hasUnits: true }) },
    modules: { isEnabled: async () => true },
    flags: { isEnabled: async () => true },
    digest: { sha256Hex: sha },
    members: {
      memberIdForUser: async () => MEMBER,
      bookingEligibility: async () => ({
        memberId: MEMBER,
        memberStatus: 'active' as const,
        occupancy: { type: 'owner' as const, isPrimary: true },
      }),
    },
    charges: {
      price: async () => ok(PRICED),
      usableChargeHeads: async (_t: string, _p: string, ids: readonly string[]) => new Set(ids),
    },
    credit: { usable: async () => [] },
    checkout,
  } as unknown as BookingsDeps;
}

const quoteBody = { amenityId: AMENITY, startsAt: [SLOT_9, SLOT_10], headCount: 1, unitId: UNIT };
const hashFor = async () => {
  const r = await new SlotService(fakeDeps(newProbe())).quote(staff, P, quoteBody as never, META);
  if (!r.ok) throw new Error(`quote fixture ${r.error.code}`);
  return r.value.termsHash;
};
const create = async (probe: Probe) =>
  new BookingService(fakeDeps(probe)).create(
    consumer,
    P,
    {
      ...quoteBody,
      memberId: null,
      acceptedTermsHash: await hashFor(),
      paymentOption: 'online',
      idempotency: { key: 'k1', requestHash: 'h1' },
    } as never,
    META,
  );
async function heldBooking(over: Partial<Booking> = {}): Promise<Booking> {
  const probe = newProbe();
  const r = await create(probe);
  if (!r.ok) throw new Error(`fixture ${r.error.code}`);
  return { ...probe.inserted[0]!, ...over };
}
const order = (
  probe: Probe,
  input: { method?: string | null; convenienceFeeMinor?: bigint | null } = {},
  bookingId = BOOKING,
  requestHash = 'h-order',
) =>
  new BookingPaymentService(fakeDeps(probe)).openOrder(
    consumer,
    P,
    bookingId,
    { method: input.method ?? null, convenienceFeeMinor: input.convenienceFeeMinor ?? null },
    { key: 'k-order', requestHash },
    META,
  );

describe('F1 / ADR-0007 the final unit of work of the order is abortable', () => {
  it.each([
    [AppErrorCodes.IDEMPOTENCY_KEY_REUSED, 'This Idempotency-Key was already used for a different request'],
    [AppErrorCodes.IDEMPOTENCY_IN_PROGRESS, 'A request with this key is still in progress'],
  ])(
    'ADR-0007: a key taken concurrently by another booking answers %s as a result, never a thrown error',
    async (code, message) => {
      const probe = newProbe({ stored: [await heldBooking()], claim: async () => abort(appError(code, message)) });
      const r = await order(probe);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe(code);
      expect(probe.checkoutCalls).toHaveLength(1);
      expect(probe.completed).toHaveLength(0);
    },
  );

  it('H-2: a malformed booking id is the audited 404 (the API pipe answers it before the use case); Receivables is never called', async () => {
    const probe = newProbe();
    const r = await order(probe, {}, 'not-a-booking');
    expect(!r.ok && r.error.code).toBe('NOT_FOUND');
    expect(probe.denials).toBe(1);
    expect(probe.checkoutCalls).toHaveLength(0);
  });
});

describe('F3 / OQ-218 the client timeout is the hold remaining when the answer is given', () => {
  it('OQ-218: the first answer reads the clock after Receivables answered (30 s spent there: 330 s left of 360)', async () => {
    const probe = newProbe({
      stored: [await heldBooking()],
      now: new Date(NOW.getTime() + 4 * MINUTE),
      orderTakesMs: 30_000,
    });
    const r = await order(probe);
    expect(r.ok && r.value.body.checkoutTimeoutSeconds).toBe(330);
  });

  it('OQ-218: a hold that lapsed while Receivables answered is answered with 0 (the client must not open checkout)', async () => {
    const probe = newProbe({
      stored: [await heldBooking()],
      now: new Date(NOW.getTime() + 9 * MINUTE + 50_000),
      orderTakesMs: 20_000,
    });
    const r = await order(probe);
    expect(r.ok && r.value.body.checkoutTimeoutSeconds).toBe(0);
  });

  it('ADR-0007 / OQ-218: a replay re-derives the timeout from the stored hold expiry and a fresh clock (floored at 0) and reads the state live', async () => {
    const holdExpiresAt = new Date(NOW.getTime() + 10 * MINUTE).toISOString();
    const first: BookingPaymentOrderDto = {
      bookingId: BOOKING,
      paymentId: PAYMENT,
      state: 'initiated',
      amountMinor: '217960',
      currency: 'INR',
      checkout: { provider: 'razorpay', keyId: 'rzp_test_SYNTH0301', orderId: 'order_SYNTH000000301' },
      holdExpiresAt,
      checkoutTimeoutSeconds: 360,
    };
    const replay = { requestHash: 'h-order', statusCode: 201, response: first };
    const later = newProbe({ replay, now: new Date(NOW.getTime() + 8 * MINUTE + 500), liveState: 'success' });
    const r = await order(later);
    expect(r.ok && r.value).toEqual({
      status: 201,
      body: { ...first, state: 'success', checkoutTimeoutSeconds: 119 },
      replayed: true,
    });
    expect(later.stateCalls).toEqual([PAYMENT]);
    expect(later.checkoutCalls).toHaveLength(0);
    const lapsed = newProbe({ replay, now: new Date(NOW.getTime() + 11 * MINUTE), liveState: null });
    const gone = await order(lapsed);
    expect(gone.ok && gone.value.body).toEqual({ ...first, checkoutTimeoutSeconds: 0 });
  });
});

describe('F4 / R15 Receivables is told who opened the order', () => {
  it('R15: the booker opens it as the consumer (openedBy consumer), with no method and no fee when none is named', async () => {
    const probe = newProbe({ stored: [await heldBooking()] });
    await order(probe);
    expect(probe.checkoutCalls[0]).toMatchObject({
      openedBy: 'consumer',
      method: null,
      expectedConvenienceFeeMinor: null,
      amountMinor: 217_960n,
    });
  });
});

describe('F6 / R17 / PAY-09 the convenience fee on a paid booking (the I5 mechanism, unchanged)', () => {
  const fees: FeeQuote = {
    methodRequired: true,
    methods: [
      { method: 'upi', bearer: 'property', convenienceFeeMinor: 0n, orderAmountMinor: 217_960n },
      { method: 'card', bearer: 'payer', convenienceFeeMinor: 4_359n, orderAmountMinor: 222_319n },
      { method: 'netbanking', bearer: 'property', convenienceFeeMinor: 0n, orderAmountMinor: 217_960n },
      { method: 'wallet', bearer: 'property', convenienceFeeMinor: 0n, orderAmountMinor: 217_960n },
    ],
  };

  it('PAY-09 / R17: a consumer paid quote shows what Receivables answers per method for the quoted total', async () => {
    const probe = newProbe({ fees });
    const r = await new SlotService(fakeDeps(probe)).quote(consumer, P, quoteBody as never, META);
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    if (!r.ok) return;
    expect(probe.feeCalls).toEqual([{ amountMinor: 217_960n }]);
    expect(r.value.convenienceFees).toEqual(fees);
  });

  it('PAY-09 / OQ-187: with no fee in force (flag off, or every method absorbed) the quote is as before (no fee field)', async () => {
    const probe = newProbe({ fees: null });
    const r = await new SlotService(fakeDeps(probe)).quote(consumer, P, quoteBody as never, META);
    expect(r.ok && 'convenienceFees' in r.value).toBe(false);
  });

  it('PAY-09: staff quotes and free quotes never ask for a fee', async () => {
    const forStaff = newProbe({ fees });
    const s = await new SlotService(fakeDeps(forStaff)).quote(staff, P, quoteBody as never, META);
    expect(s.ok && 'convenienceFees' in s.value).toBe(false);
    const free = newProbe({ fees, prices: FREE });
    const f = await new SlotService(fakeDeps(free)).quote(consumer, P, quoteBody as never, META);
    expect(f.ok && 'convenienceFees' in f.value).toBe(false);
    expect([forStaff.feeCalls, free.feeCalls]).toEqual([[], []]);
  });

  it('R17: the order passes the method and the fee the client was shown; the answer carries the fee, the order amount and the restriction, and a replay keeps them', async () => {
    const probe = newProbe({
      stored: [await heldBooking()],
      checkoutAnswer: ok({
        paymentId: PAYMENT,
        state: 'initiated',
        amountMinor: 217_960n,
        keyId: 'rzp_test_SYNTH0301',
        orderId: 'order_SYNTH000000301',
        convenienceFeeMinor: 4_359n,
        convenienceFeeMethod: 'card',
      }),
    });
    const r = await order(probe, { method: 'card', convenienceFeeMinor: 4_359n });
    expect(probe.checkoutCalls[0]).toMatchObject({ method: 'card', expectedConvenienceFeeMinor: 4_359n });
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    if (!r.ok) return;
    expect(r.value.body).toMatchObject({
      amountMinor: '217960',
      convenienceFee: { method: 'card', amountMinor: '4359' },
      orderAmountMinor: '222319',
      checkoutRestriction: { method: 'card' },
    });
    const again = newProbe({
      replay: { requestHash: 'h-order', statusCode: 201, response: r.value.body },
      now: new Date(NOW.getTime() + MINUTE),
    });
    const replayed = await order(again, { method: 'card', convenienceFeeMinor: 4_359n });
    expect(replayed.ok && replayed.value.body).toMatchObject({
      amountMinor: '217960',
      convenienceFee: { method: 'card', amountMinor: '4359' },
      orderAmountMinor: '222319',
      checkoutRestriction: { method: 'card' },
    });
    expect(again.checkoutCalls).toHaveLength(0);
  });

  it('PAY-09: without a payer-borne fee the order answer has no fee fields (as before)', async () => {
    const probe = newProbe({ stored: [await heldBooking()] });
    const r = await order(probe);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    for (const field of ['convenienceFee', 'orderAmountMinor', 'checkoutRestriction'])
      expect(field in r.value.body, field).toBe(false);
  });
});

describe('F8 holdExpiresAt is null unless the booking is held', () => {
  it.each(['expired', 'confirmed', 'cancelled'] as const)(
    'BKG-04: a %s booking reads holdExpiresAt null (its stored expiry stays in the row)',
    async (status) => {
      const b = await heldBooking({ status });
      expect(b.holdExpiresAt).not.toBeNull();
      expect(toBookingDto(b).holdExpiresAt).toBeNull();
    },
  );

  it('BKG-04: a held booking reads its expiry', async () => {
    const b = await heldBooking();
    expect(toBookingDto(b).holdExpiresAt).toBe(new Date(NOW.getTime() + 10 * MINUTE).toISOString());
  });
});

describe('F9 the clock is read after the amenity lock', () => {
  it('BKG-04: stale holds are expired, and the new hold timed, at the instant the lock was taken (2 minutes of waiting)', async () => {
    const probe = newProbe({ lockWaitMs: 2 * MINUTE });
    const r = await create(probe);
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    const locked = new Date(NOW.getTime() + 2 * MINUTE);
    expect(probe.expiredAt).toEqual([locked]);
    expect(probe.inserted[0]?.holdExpiresAt).toEqual(new Date(locked.getTime() + 10 * MINUTE));
  });
});
