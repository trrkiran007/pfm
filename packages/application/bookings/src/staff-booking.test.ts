import { createHash } from 'node:crypto';
import {
  createAmenity,
  type Amenity,
  type Booking,
  type CancellationTier,
  type PriceTable,
  type WeeklyWindow,
} from '@propsquare/domain-bookings';
import { domainError, err, ok, type Actor, type Grant } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { BookingService } from './booking-service';
import type { BookingChargeQuote, BookingCheckout, BookingPaymentRow, BookingsDeps, BookingsTx } from './ports';
import { SlotService } from './slot-service';

/**
 * I6 slice 6 application (BKG-06, OQ-214, OQ-215, OQ-216, OQ-259, ADR-0005, ADR-0006, ADR-0007). Staff book on behalf of a member:
 *
 * - `offline`: Receivables' offline plan is asked once, outside every bookings transaction, before the hold (a payment needing
 *   approval is 422 BOOKING_PAYMENT_NEEDS_APPROVAL and nothing is written); the hold is inserted; Receivables records the payment
 *   (its own transaction); then one bookings transaction (the amenity lock, the clock, the booking lock) decides it as a payment
 *   and confirms with a `booking_payment` row naming the payment and `confirmed.v1` carrying the charge facts.
 * - `add_to_invoice`: the hold, then Receivables keeps the charge and names the account, then the same decision confirms with a
 *   row naming no payment.
 * - A replay of the key resumes the same booking (Receivables is idempotent per booking): never a second hold or payment.
 * - Consumers keep the interim refusal for both options. Synthetic values.
 */
const TENANT = '0195f3a0-0000-7000-8000-000000000001';
const P = '0195f3a0-0000-7000-8000-000000000002';
const AMENITY = '0195f3a0-0000-7000-8000-000000000003';
const HEAD = '0195f3a0-0000-7000-8000-0000000006c1';
const ENTITY = '0195f3a0-0000-7000-8000-0000000006e1';
const MEMBER = '0195f3a0-0000-7000-8000-0000000006b1';
const UNIT = '0195f3a0-0000-7000-8000-0000000006d1';
const BOOKING = '0195f3a0-0000-7000-8000-0000000006aa';
const PAYMENT = '0195f3a0-0000-7000-8000-0000000006f9';
const RECEIPT = '0195f3a0-0000-7000-8000-0000000006fa';
const ACCOUNT = '0195f3a0-0000-7000-8000-0000000006ac';
const NOW = new Date('2026-12-01T20:00:00Z');
const SLOT_9 = new Date('2026-12-07T03:30:00Z');
const SLOT_10 = new Date('2026-12-07T04:30:00Z');
const META = { requestId: 'r1', ip: null, userAgent: null } as never;

const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const actorWith = (role: Grant['role']): Actor => ({
  userId: '0195f3a0-0000-7000-8000-0000000006a1',
  sessionId: '0195f3a0-0000-7000-8000-0000000006a2',
  isPlatformAdmin: false,
  activeTenantId: TENANT,
  activePropertyId: P,
  grants: [{ role, tenantId: TENANT, propertyId: P } as Grant],
});
const staff = actorWith('FRONT_DESK');
const consumer = actorWith('CONSUMER');

const amenityOf = (): Amenity => {
  const r = createAmenity(
    { name: 'Party Hall', category: 'Hall', mode: 'exclusive', slotMinutes: 60 },
    { id: AMENITY, tenantId: TENANT, propertyId: P },
  );
  if (!r.ok) throw new Error('fixture');
  return { ...r.value, status: 'active' };
};
const WINDOWS: WeeklyWindow[] = [{ weekday: 1, openMinute: 9 * 60, closeMinute: 13 * 60 }];
const POLICY: CancellationTier[] = [
  { hoursBefore: 48, refundPercent: 100 },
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
const OFFLINE = { mode: 'cash', amountMinor: 217_960n, receivedOn: '2026-12-02', reference: null, bankName: null };

interface Probe {
  open: boolean;
  bookings: Booking[];
  rows: BookingPaymentRow[];
  outbox: { type: string; payload: Record<string, unknown> }[];
  completed: { status: number; body: unknown }[];
  replay: { requestHash: string; statusCode: number; response: unknown } | null;
  calls: { name: string; input: Record<string, unknown> }[];
  plan: Awaited<ReturnType<NonNullable<BookingCheckout['offlinePlan']>>>;
  recorded: Awaited<ReturnType<NonNullable<BookingCheckout['recordOffline']>>>;
}

const newProbe = (over: Partial<Probe> = {}): Probe => ({
  open: false,
  bookings: [],
  rows: [],
  outbox: [],
  completed: [],
  replay: null,
  calls: [],
  plan: ok(true),
  recorded: ok({ paymentId: PAYMENT, receiptId: RECEIPT, accountId: ACCOUNT, amountMinor: 217_960n }),
  ...over,
});

function fakeDeps(probe: Probe): BookingsDeps {
  const amenity = amenityOf();
  const tx = {
    amenities: { get: async (id: string) => (id === AMENITY ? amenity : null) },
    schedules: { list: async () => WINDOWS },
    blackouts: { list: async () => [] },
    prices: { get: async () => PAID },
    policies: { get: async () => POLICY },
    settings: { get: async () => null },
    bookings: {
      overlapping: async () => [],
      expireStaleHolds: async () => [],
      lock: async () => undefined,
      limitUsage: async () => ({ unitActive: 0, memberActive: 0, memberMinutesByWeek: new Map() }),
      insert: async (b: Booking) => {
        probe.bookings.push(b);
      },
      addReminders: async () => undefined,
      voidReminders: async () => undefined,
      get: async (id: string) => probe.bookings.find((b) => b.id === id) ?? null,
      update: async (b: Booking, version: number) => {
        const i = probe.bookings.findIndex((x) => x.id === b.id && x.version === version);
        if (i < 0) return false;
        probe.bookings[i] = b;
        return true;
      },
    },
    payments: {
      forPayment: async (id: string) => probe.rows.find((r) => r.paymentId === id) ?? null,
      ofBooking: async (id: string) => probe.rows.filter((r) => r.bookingId === id),
      insert: async (r: BookingPaymentRow) => {
        probe.rows.push(r);
      },
    },
    idempotency: {
      claim: async () => ({ kind: 'proceed' }),
      complete: async (_claim: unknown, result: { status: number; body: unknown }) => {
        probe.completed.push(result);
      },
    },
    audit: { record: async () => undefined },
    outbox: {
      append: async (e: { type: string; payload: Record<string, unknown> }) => {
        probe.outbox.push({ type: e.type, payload: e.payload });
      },
    },
  } as unknown as BookingsTx;
  const outside = (name: string, input: Record<string, unknown>) => {
    if (probe.open) throw new Error(`${name} called while a bookings transaction is open`);
    probe.calls.push({ name, input });
  };
  const checkout: BookingCheckout = {
    openOrder: async () => {
      throw new Error('no online order in these tests');
    },
    orderState: async () => null,
    convenienceFees: async () => null,
    offlinePlan: async (input) => {
      outside('offlinePlan', input as never);
      return probe.plan;
    },
    recordOffline: async (input) => {
      outside('recordOffline', input as never);
      return probe.recorded;
    },
    chargeToInvoice: async (input) => {
      outside('chargeToInvoice', input as never);
      return ok({ accountId: ACCOUNT });
    },
    paymentRefs: async () => new Map(),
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
    denials: { recordDenied: async () => undefined },
    ids: { next: () => BOOKING },
    clock: { now: () => NOW },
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

const hash = async () => {
  const r = await new SlotService(fakeDeps(newProbe())).quote(
    actorWith('PROPERTY_MANAGER'),
    P,
    { amenityId: AMENITY, startsAt: [SLOT_9, SLOT_10], headCount: 1, unitId: UNIT } as never,
    META,
  );
  if (!r.ok) throw new Error(`quote fixture ${r.error.code}`);
  return r.value.termsHash;
};

const create = async (probe: Probe, actor: Actor, over: Record<string, unknown> = {}) =>
  new BookingService(fakeDeps(probe)).create(
    actor,
    P,
    {
      amenityId: AMENITY,
      startsAt: [SLOT_9, SLOT_10],
      headCount: 1,
      unitId: UNIT,
      memberId: actor === consumer ? null : MEMBER,
      acceptedTermsHash: await hash(),
      paymentOption: 'offline',
      offline: OFFLINE,
      idempotency: { key: 'k1', requestHash: 'h1' },
      ...over,
    } as never,
    META,
  );

describe('BKG-06 / OQ-214 a staff booking paid offline', () => {
  it('BKG-06: plan before the hold, the hold, the payment recorded by Receivables, then one decision confirms with charge facts', async () => {
    const probe = newProbe();
    const r = await create(probe, staff);
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    expect(r.ok && r.value).toMatchObject({ status: 201, replayed: false });
    expect(r.ok && r.value.body).toMatchObject({ id: BOOKING, status: 'confirmed', paymentOption: 'offline' });
    expect(probe.calls.map((c) => c.name)).toEqual(['offlinePlan', 'recordOffline']);
    expect(probe.calls[0]!.input).toMatchObject({ amountMinor: 217_960n, offline: { mode: 'cash' } });
    expect(probe.calls[1]!.input).toMatchObject({
      bookingId: BOOKING,
      party: { kind: 'unit', id: UNIT },
      amountMinor: 217_960n,
      charge: { totalMinor: 217_960n, collectingEntityId: ENTITY },
      offline: { mode: 'cash', receivedOn: '2026-12-02', reference: null, bankName: null },
    });
    expect(probe.rows).toEqual([
      expect.objectContaining({
        bookingId: BOOKING,
        paymentId: PAYMENT,
        reservationId: null,
        accountId: ACCOUNT,
        source: 'offline',
        outcome: 'confirmed',
        amountMinor: 217_960n,
      }),
    ]);
    expect(probe.outbox.map((e) => e.type)).toEqual(['bookings.booking.created.v1', 'bookings.booking.confirmed.v1']);
    expect(probe.outbox[1]!.payload).toMatchObject({
      accountId: ACCOUNT,
      paymentOption: 'offline',
      feeMinor: '100000',
    });
  });

  it('OQ-214: a payment needing approval is 422 BOOKING_PAYMENT_NEEDS_APPROVAL before any hold; nothing written', async () => {
    const probe = newProbe({
      plan: err(
        domainError('BOOKING_PAYMENT_NEEDS_APPROVAL', 'needs approval', [{ approvals: ['cash_limit'] }]),
      ) as never,
    });
    const r = await create(probe, staff);
    expect(!r.ok && r.error).toMatchObject({ code: 'BOOKING_PAYMENT_NEEDS_APPROVAL' });
    expect(probe.bookings).toHaveLength(0);
    expect(probe.outbox).toHaveLength(0);
    expect(probe.calls.map((c) => c.name)).toEqual(['offlinePlan']);
  });

  it('BKG-06: an amount other than the booking total (a part payment) is 400 on offline.amount before any hold', async () => {
    const probe = newProbe();
    const r = await create(probe, staff, { offline: { ...OFFLINE, amountMinor: 200_000n } });
    expect(!r.ok && r.error).toMatchObject({ code: 'VALIDATION_FAILED', details: [{ field: 'offline.amount' }] });
    expect(probe.bookings).toHaveLength(0);
    expect(probe.calls).toHaveLength(0);
  });

  it('BKG-06: staff naming offline without its details, or details with another option, is 400 on offline', async () => {
    for (const over of [{ offline: null }, { paymentOption: 'add_to_invoice' }]) {
      const probe = newProbe();
      const r = await create(probe, staff, over);
      expect(!r.ok && r.error, JSON.stringify(over)).toMatchObject({
        code: 'VALIDATION_FAILED',
        details: [{ field: 'offline' }],
      });
      expect(probe.bookings).toHaveLength(0);
    }
  });

  it('ADR-0006 / OQ-283: a refusal of Receivables after the hold passes on; no decision is written and the hold is released at once (R28)', async () => {
    const probe = newProbe({
      recorded: err(domainError('COLLECTING_ENTITY_CHANGED', 'changed', [{ reason: 'entity_changed' }])) as never,
    });
    const r = await create(probe, staff);
    expect(!r.ok && r.error.code).toBe('COLLECTING_ENTITY_CHANGED');
    expect(probe.bookings[0]).toMatchObject({ status: 'cancelled', paymentOption: 'offline' });
    expect(probe.rows).toHaveLength(0);
    expect(probe.outbox.map((e) => e.type)).toEqual(['bookings.booking.created.v1', 'bookings.booking.cancelled.v1']);
  });

  it('ADR-0007: a replay of the key resumes the same booking (Receivables idempotent per booking); no second hold', async () => {
    const probe = newProbe();
    const first = await create(probe, staff);
    expect(first.ok).toBe(true);
    const held = probe.completed[0]!;
    const again = newProbe({
      bookings: probe.bookings,
      rows: probe.rows,
      replay: { requestHash: 'h1', statusCode: held.status, response: held.body },
    });
    const r = await create(again, staff);
    expect(r.ok && r.value).toMatchObject({ replayed: true, body: { id: BOOKING, status: 'confirmed' } });
    expect(again.bookings).toHaveLength(1);
    expect(again.rows).toHaveLength(1);
    expect(again.outbox).toHaveLength(0);
  });

  it('BR-BKG-03 / OQ-216: a payment the decision cannot place is recorded unplaced (the money is released as credit) and answered 409 with the payment id', async () => {
    const probe = newProbe({
      recorded: ok({ paymentId: PAYMENT, receiptId: RECEIPT, accountId: ACCOUNT, amountMinor: 200_000n }),
    });
    const r = await create(probe, staff);
    expect(!r.ok && r.error).toMatchObject({
      code: 'INVALID_STATE',
      details: [{ reason: 'amount_mismatch', paymentId: PAYMENT }],
    });
    expect(probe.rows).toEqual([expect.objectContaining({ outcome: 'unplaced', reason: 'amount_mismatch' })]);
    expect(probe.outbox.map((e) => e.type)).toEqual([
      'bookings.booking.created.v1',
      'bookings.booking.payment-unplaced.v1',
    ]);
  });
});

describe('BKG-06 / OQ-215 a staff booking added to the next invoice', () => {
  it('OQ-215: the hold, the charge kept by Receivables, then a decision confirms at once with a row naming no payment', async () => {
    const probe = newProbe();
    const r = await create(probe, actorWith('PROPERTY_MANAGER'), { paymentOption: 'add_to_invoice', offline: null });
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    expect(r.ok && r.value.body).toMatchObject({ status: 'confirmed', paymentOption: 'add_to_invoice' });
    expect(probe.calls.map((c) => c.name)).toEqual(['chargeToInvoice']);
    expect(probe.calls[0]!.input).toMatchObject({ bookingId: BOOKING, charge: { totalMinor: 217_960n } });
    expect(probe.rows).toEqual([
      expect.objectContaining({ paymentId: null, reservationId: null, source: 'add_to_invoice', outcome: 'confirmed' }),
    ]);
    expect(probe.outbox[1]).toMatchObject({
      type: 'bookings.booking.confirmed.v1',
      payload: { accountId: ACCOUNT, paymentOption: 'add_to_invoice' },
    });
  });
});

describe('BKG-06 consumers keep the interim refusal for staff options', () => {
  it.each(['offline', 'add_to_invoice'])(
    'OQ-40: a consumer naming %s is 422 PAID_BOOKING_NOT_AVAILABLE',
    async (option) => {
      const probe = newProbe();
      const r = await create(probe, consumer, { paymentOption: option, offline: null });
      expect(!r.ok && r.error.code).toBe('PAID_BOOKING_NOT_AVAILABLE');
      expect(probe.bookings).toHaveLength(0);
      expect(probe.calls).toHaveLength(0);
    },
  );
});
