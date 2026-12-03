import { createHash } from 'node:crypto';
import {
  createAmenity,
  type Amenity,
  type Booking,
  type BookingSettings,
  type CancellationTier,
  type PriceTable,
  type WeeklyWindow,
} from '@propsquare/domain-bookings';
import { domainError, err, ok, type Actor, type Grant } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { BookingService } from './booking-service';
import { BookingPaymentService } from './payment-order';
import type { BookingChargeQuote, BookingCheckout, BookingsDeps, BookingsTx } from './ports';
import { SlotService } from './slot-service';

/**
 * I6 slice 3 application (BKG-04, PAY-01 reuse, BR-BKG-08, BR-ACC-01, OQ-40, OQ-218, OQ-229, OQ-230, OQ-235, ADR-0005,
 * ADR-0006 steps 1 and 2, ADR-0007). Saga step 1: a consumer's paid selection with a current v2 hash and paymentOption
 * `online` is held inside the I3 insert transaction until the injected clock plus the stored hold minutes, with the charge
 * snapshot priced before the transaction stored as it is and the day it was priced on; only `bookings.booking.created.v1`
 * is announced (no confirmation, invoice or credit in this slice); every other option keeps the interim 422. Saga step 2:
 * the consumer of the booking opens its payment order; Receivables' published command is called once, outside every
 * bookings transaction, with the snapshot total, entity and the booking's account party; the answer carries the hosted
 * checkout data and the remaining hold as the client timeout (OQ-218) and is kept under the Idempotency-Key. Synthetic.
 */
const TENANT = '0195f3a0-0000-7000-8000-000000000001';
const P = '0195f3a0-0000-7000-8000-000000000002';
const AMENITY = '0195f3a0-0000-7000-8000-000000000003';
const HEAD = '0195f3a0-0000-7000-8000-0000000000c1';
const ENTITY = '0195f3a0-0000-7000-8000-0000000000e1';
const MEMBER = '0195f3a0-0000-7000-8000-0000000000b1';
const OTHER_MEMBER = '0195f3a0-0000-7000-8000-0000000000b2';
const UNIT = '0195f3a0-0000-7000-8000-0000000000d1';
const BOOKING = '0195f3a0-0000-7000-8000-0000000000aa';
const PAYMENT = '0195f3a0-0000-7000-8000-0000000000f9';
/** 20:00 UTC on 1 December is 01:30 on 2 December in Kolkata: the property-local day of the request is 2 December. */
const NOW = new Date('2026-12-01T20:00:00Z');
const LOCAL_TODAY = '2026-12-02';
const MINUTE = 60_000;
/** Monday 7 December 2026, 09:00 and 10:00 in Kolkata. */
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
/** Fee 1000.00 at 18 per cent plus a deposit of 1000.00, round-off on (-40 paise): total 2179.60. */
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
const SNAPSHOT = {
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

type CheckoutInput = Parameters<BookingCheckout['openOrder']>[0];

interface Probe {
  open: boolean;
  txRuns: number;
  now: Date;
  prices: PriceTable;
  settings: BookingSettings | null;
  hasUnits: boolean;
  priceCalls: number;
  /** The bookings the transaction reads by id (the order use case). */
  stored: Booking[];
  inserted: Booking[];
  audits: string[];
  outbox: { type: string; payload: Record<string, unknown> }[];
  reminders: number;
  completed: { status: number; body: unknown }[];
  replay: { requestHash: string; statusCode: number; response: unknown } | null;
  checkoutCalls: CheckoutInput[];
  checkoutAnswer: Awaited<ReturnType<BookingCheckout['openOrder']>>;
  denials: number;
}

const newProbe = (over: Partial<Probe> = {}): Probe => ({
  open: false,
  txRuns: 0,
  now: NOW,
  prices: PAID,
  settings: null,
  hasUnits: true,
  priceCalls: 0,
  stored: [],
  inserted: [],
  audits: [],
  outbox: [],
  reminders: 0,
  completed: [],
  replay: null,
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
  denials: 0,
  ...over,
});

function fakeDeps(probe: Probe): BookingsDeps {
  const amenity = amenityOf();
  const tx = {
    amenities: { get: async (id: string) => (id === AMENITY ? amenity : null) },
    schedules: { list: async () => WINDOWS },
    blackouts: { list: async () => [] },
    prices: { get: async () => probe.prices },
    policies: { get: async () => POLICY },
    settings: { get: async () => probe.settings },
    bookings: {
      overlapping: async () => [],
      expireStaleHolds: async () => [],
      lock: async () => undefined,
      limitUsage: async () => ({ unitActive: 0, memberActive: 0, memberMinutesByWeek: new Map() }),
      insert: async (b: Booking) => {
        probe.inserted.push(b);
      },
      addReminders: async () => {
        probe.reminders += 1;
      },
      get: async (id: string) => probe.stored.find((b) => b.id === id) ?? null,
    },
    idempotency: {
      claim: async () => ({ kind: 'claimed' }),
      complete: async (_claim: unknown, result: { status: number; body: unknown }) => {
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
      return probe.checkoutAnswer;
    },
    // I6 slice 3 fix F3 / F6: a replay reads the payment state live; no convenience fee applies in these tests.
    orderState: async () => 'initiated',
    convenienceFees: async () => null,
  };
  return {
    uow: {
      run: async <T>(_scope: unknown, fn: (t: BookingsTx) => Promise<T>): Promise<T> => {
        probe.txRuns += 1;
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
    properties: { find: async () => ({ timezone: 'Asia/Kolkata', hasUnits: probe.hasUnits }) },
    modules: { isEnabled: async () => true },
    flags: { isEnabled: async () => true },
    digest: { sha256Hex: sha },
    members: {
      memberIdForUser: async () => MEMBER,
      bookingEligibility: async (input: { memberId: string }) =>
        input.memberId === MEMBER
          ? {
              memberId: MEMBER,
              memberStatus: 'active' as const,
              occupancy: { type: 'owner' as const, isPrimary: true },
            }
          : null,
    },
    charges: {
      price: async () => {
        outside('charges.price');
        probe.priceCalls += 1;
        return ok(PRICED);
      },
      usableChargeHeads: async (_t: string, _p: string, ids: readonly string[]) => new Set(ids),
    },
    credit: { usable: async () => [] },
    checkout,
  } as unknown as BookingsDeps;
}

const hashFor = async (prices: PriceTable = PAID) => {
  const r = await new SlotService(fakeDeps(newProbe({ prices }))).quote(
    staff,
    P,
    { amenityId: AMENITY, startsAt: [SLOT_9, SLOT_10], headCount: 1, unitId: null } as never,
    META,
  );
  if (!r.ok) throw new Error(`quote fixture ${r.error.code}`);
  return r.value.termsHash;
};

const create = (probe: Probe, actor: Actor, acceptedTermsHash: string, over: Record<string, unknown> = {}) =>
  new BookingService(fakeDeps(probe)).create(
    actor,
    P,
    {
      amenityId: AMENITY,
      startsAt: [SLOT_9, SLOT_10],
      headCount: 1,
      unitId: UNIT,
      memberId: actor === staff ? MEMBER : null,
      acceptedTermsHash,
      paymentOption: 'online',
      idempotency: { key: 'k1', requestHash: 'h1' },
      ...over,
    } as never,
    META,
  );

describe('BKG-04 saga step 1: a consumer online paid selection is held (I6 slice 3)', () => {
  it('BKG-04 / BR-BKG-08 / OQ-229: held until the injected clock plus the default 10 hold minutes, the priced snapshot and its day stored as they are, priced once outside the transaction', async () => {
    const probe = newProbe();
    const r = await create(probe, consumer, await hashFor());
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    if (!r.ok) return;
    expect(probe.priceCalls).toBe(1);
    expect(probe.inserted).toHaveLength(1);
    const b = probe.inserted[0]!;
    expect(b.status).toBe('held');
    expect(b.holdExpiresAt).toEqual(new Date(NOW.getTime() + 10 * MINUTE));
    expect(b.paymentOption).toBe('online');
    expect(b.charge).toEqual(SNAPSHOT);
    expect(b.pricedOn).toBe(LOCAL_TODAY);
    expect(r.value.status).toBe(201);
    expect(r.value.body).toMatchObject({
      status: 'held',
      holdExpiresAt: new Date(NOW.getTime() + 10 * MINUTE).toISOString(),
      paymentOption: 'online',
      feeMinor: '100000',
      taxMinor: '18000',
      depositMinor: '100000',
      roundOffMinor: '-40',
      totalMinor: '217960',
      charge: {
        chargeHeadId: HEAD,
        taxRateBp: 1800,
        hsnSac: '999652',
        lineDescription: 'Amenity booking',
        collectingEntityId: ENTITY,
        roundOffEnabled: true,
        pricedOn: LOCAL_TODAY,
      },
    });
  });

  it('BKG-04: the hold minutes are the stored property setting', async () => {
    const probe = newProbe({ settings: { reminderOffsetsHours: [24, 2], graceMinutes: 30, holdMinutes: 15 } });
    const r = await create(probe, consumer, await hashFor());
    expect(r.ok).toBe(true);
    expect(probe.inserted[0]?.holdExpiresAt).toEqual(new Date(NOW.getTime() + 15 * MINUTE));
  });

  it('ADR-0006 step 1: a hold announces only bookings.booking.created.v1 (status held); no confirmation, no reminders, no money', async () => {
    const probe = newProbe();
    await create(probe, consumer, await hashFor());
    expect(probe.outbox.map((e) => e.type)).toEqual(['bookings.booking.created.v1']);
    expect(probe.outbox[0]?.payload).toMatchObject({ bookingId: BOOKING, status: 'held' });
    expect(probe.reminders).toBe(0);
    expect(probe.audits).toEqual(['bookings.booking.created']);
    expect(probe.checkoutCalls).toHaveLength(0);
  });

  // A6 (I6 slice 4, OQ-213): account_credit opens a hold now (the test after this one); offline and add to invoice stay.
  it.each(['offline', 'add_to_invoice'])(
    'OQ-40: option %s is still 422 PAID_BOOKING_NOT_AVAILABLE; nothing written',
    async (paymentOption) => {
      const probe = newProbe();
      const r = await create(probe, consumer, await hashFor(), { paymentOption });
      expect(!r.ok && r.error.code).toBe('PAID_BOOKING_NOT_AVAILABLE');
      expect(probe.inserted).toHaveLength(0);
      expect(probe.outbox).toHaveLength(0);
    },
  );

  it('OQ-213 (I6 slice 4): a consumer account_credit selection is held like an online one, announced as created only', async () => {
    const probe = newProbe();
    const r = await create(probe, consumer, await hashFor(), { paymentOption: 'account_credit' });
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    expect(probe.inserted[0]).toMatchObject({ status: 'held', paymentOption: 'account_credit' });
    expect(probe.outbox.map((e) => e.type)).toEqual(['bookings.booking.created.v1']);
    expect(probe.checkoutCalls).toHaveLength(0);
  });

  it('OQ-40: staff naming online for a member is still 422 PAID_BOOKING_NOT_AVAILABLE (staff options arrive with slice 6)', async () => {
    const probe = newProbe();
    const r = await create(probe, staff, await hashFor());
    expect(!r.ok && r.error.code).toBe('PAID_BOOKING_NOT_AVAILABLE');
    expect(probe.inserted).toHaveLength(0);
  });

  it('BKG-02: a stale hash with the online option is 409 TERMS_CHANGED; nothing written', async () => {
    const probe = newProbe();
    const r = await create(probe, consumer, 'a'.repeat(64));
    expect(!r.ok && r.error.code).toBe('TERMS_CHANGED');
    expect(probe.inserted).toHaveLength(0);
  });

  it('BKG-03: a free selection naming a payment option is 400 on paymentOption; without one it is confirmed as in I3', async () => {
    const hash = await hashFor(FREE);
    const named = newProbe({ prices: FREE });
    const r = await create(named, consumer, hash);
    expect(!r.ok && r.error).toMatchObject({ code: 'VALIDATION_FAILED', details: [{ field: 'paymentOption' }] });
    expect(named.inserted).toHaveLength(0);
    const plain = newProbe({ prices: FREE });
    const free = await create(plain, consumer, hash, { paymentOption: null });
    expect(free.ok && free.value.body.status).toBe('confirmed');
    expect(free.ok && free.value.body).toMatchObject({ paymentOption: null, charge: null, holdExpiresAt: null });
  });

  it('BKG-04: an unknown payment option is 400 on paymentOption before any transaction', async () => {
    const probe = newProbe();
    const r = await create(probe, consumer, await hashFor(), { paymentOption: 'cheque' });
    expect(!r.ok && r.error).toMatchObject({ code: 'VALIDATION_FAILED', details: [{ field: 'paymentOption' }] });
    expect(probe.txRuns).toBe(0);
  });
});

/** A held online booking of the consumer's member, as the insert transaction stored it. */
async function heldBooking(over: Partial<Booking> = {}): Promise<Booking> {
  const probe = newProbe();
  const r = await create(probe, consumer, await hashFor());
  if (!r.ok) throw new Error(`fixture ${r.error.code}`);
  return { ...probe.inserted[0]!, ...over };
}

const order = (probe: Probe, actor: Actor = consumer, bookingId = BOOKING, requestHash = 'h-order') =>
  new BookingPaymentService(fakeDeps(probe)).openOrder(
    actor,
    P,
    bookingId,
    { method: null, convenienceFeeMinor: null },
    { key: 'k-order', requestHash },
    META,
  );

describe('BKG-04 / PAY-01 saga step 2: the consumer opens the payment order of their live hold', () => {
  it('OQ-218 / OQ-235: Receivables opens the order once, outside every transaction, for the snapshot total and entity and the unit account; the answer carries the checkout data and the remaining hold', async () => {
    const probe = newProbe({ stored: [await heldBooking()], now: new Date(NOW.getTime() + 4 * MINUTE) });
    const r = await order(probe);
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    if (!r.ok) return;
    expect(probe.checkoutCalls).toEqual([
      {
        tenantId: TENANT,
        propertyId: P,
        timezone: 'Asia/Kolkata',
        bookingId: BOOKING,
        party: { kind: 'unit', id: UNIT },
        amountMinor: 217_960n,
        collectingEntityId: ENTITY,
        openedBy: 'consumer',
        method: null,
        expectedConvenienceFeeMinor: null,
        actor: consumer,
        meta: META,
      },
    ]);
    const body = {
      bookingId: BOOKING,
      paymentId: PAYMENT,
      state: 'initiated',
      amountMinor: '217960',
      currency: 'INR',
      checkout: { provider: 'razorpay', keyId: 'rzp_test_SYNTH0301', orderId: 'order_SYNTH000000301' },
      holdExpiresAt: new Date(NOW.getTime() + 10 * MINUTE).toISOString(),
      checkoutTimeoutSeconds: 360,
    };
    expect(r.value).toEqual({ status: 201, body, replayed: false });
    // ADR-0007: the answer is kept under the key in a bookings transaction opened after Receivables answered.
    expect(probe.completed).toEqual([{ status: 201, body }]);
  });

  it('OQ-20: a booking without a unit (a property without units) is paid into the member account', async () => {
    const probe = newProbe({ stored: [await heldBooking({ unitId: null })] });
    const r = await order(probe);
    expect(r.ok).toBe(true);
    expect(probe.checkoutCalls[0]?.party).toEqual({ kind: 'member', id: MEMBER });
  });

  it('ADR-0007: the same key answers the first answer without calling Receivables; another request with it is 422 IDEMPOTENCY_KEY_REUSED', async () => {
    const first = {
      bookingId: BOOKING,
      paymentId: PAYMENT,
      state: 'initiated',
      amountMinor: '217960',
      currency: 'INR',
      checkout: { provider: 'razorpay', keyId: 'rzp_test_SYNTH0301', orderId: 'order_SYNTH000000301' },
      holdExpiresAt: new Date(NOW.getTime() + 10 * MINUTE).toISOString(),
      checkoutTimeoutSeconds: 600,
    };
    const probe = newProbe({ replay: { requestHash: 'h-order', statusCode: 201, response: first } });
    const r = await order(probe);
    expect(r.ok && r.value).toEqual({ status: 201, body: first, replayed: true });
    const reused = await order(newProbe({ replay: { requestHash: 'h-other', statusCode: 201, response: first } }));
    expect(!reused.ok && reused.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(probe.checkoutCalls).toHaveLength(0);
    expect(probe.txRuns).toBe(0);
  });

  it('BKG-04: a hold past its expiry on the injected clock, even before the sweep, is 409 HOLD_EXPIRED; Receivables is never called', async () => {
    for (const probe of [
      newProbe({ stored: [await heldBooking()], now: new Date(NOW.getTime() + 10 * MINUTE) }),
      newProbe({ stored: [await heldBooking({ status: 'expired' })] }),
    ]) {
      const r = await order(probe);
      expect(!r.ok && r.error.code).toBe('HOLD_EXPIRED');
      expect(probe.checkoutCalls).toHaveLength(0);
      expect(probe.completed).toHaveLength(0);
    }
  });

  it('BKG-04: a confirmed or cancelled booking has no order to open (409 INVALID_STATE)', async () => {
    for (const status of ['confirmed', 'cancelled'] as const) {
      const probe = newProbe({ stored: [await heldBooking({ status })] });
      const r = await order(probe);
      expect(!r.ok && r.error.code).toBe('INVALID_STATE');
      expect(probe.checkoutCalls).toHaveLength(0);
    }
  });

  it("BR-ACC-01: another member's booking and an unknown booking are 404 with one denial row each; Receivables is never called", async () => {
    for (const probe of [newProbe({ stored: [await heldBooking({ memberId: OTHER_MEMBER })] }), newProbe()]) {
      const r = await order(probe);
      expect(!r.ok && r.error.code).toBe('NOT_FOUND');
      expect(probe.denials).toBe(1);
      expect(probe.checkoutCalls).toHaveLength(0);
    }
  });

  it('BR-ACC-01: staff cannot open a consumer’s checkout (403 FORBIDDEN), before any transaction', async () => {
    const probe = newProbe({ stored: [await heldBooking()] });
    const r = await order(probe, staff);
    expect(!r.ok && r.error.code).toBe('FORBIDDEN');
    expect(probe.txRuns).toBe(0);
    expect(probe.checkoutCalls).toHaveLength(0);
  });

  it('PAY-01 / H-2: a booking id that is not a UUID finds nothing (404 with one denial row); Receivables is never called', async () => {
    const probe = newProbe();
    const r = await order(probe, consumer, 'not-a-booking');
    expect(!r.ok && r.error.code).toBe('NOT_FOUND');
    expect(probe.denials).toBe(1);
    expect(probe.checkoutCalls).toHaveLength(0);
  });

  it('OQ-235 / R10: a refusal of Receivables (the entity in force changed) passes on as it is; nothing is kept under the key', async () => {
    const probe = newProbe({
      stored: [await heldBooking()],
      checkoutAnswer: err(
        domainError('COLLECTING_ENTITY_CHANGED', 'The collecting entity changed since the quote; quote again'),
      ),
    });
    const r = await order(probe);
    expect(!r.ok && r.error.code).toBe('COLLECTING_ENTITY_CHANGED');
    expect(probe.completed).toHaveLength(0);
  });
});
