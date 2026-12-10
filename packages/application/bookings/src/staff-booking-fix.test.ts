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
import { BookingPaymentDecider } from './payment-saga';
import type { BookingChargeQuote, BookingCheckout, BookingPaymentRow, BookingsDeps, BookingsTx } from './ports';
import { SlotService } from './slot-service';

/**
 * I6 slice 6 fix pass application (BKG-06, OQ-283 / R28, OQ-125, ADR-0007, architect m1 m2 m4 M1, contract-tester m2 m3 m5 m6).
 * The fixtures are those of the slice 6 suite (staff-booking.test.ts). What this pass adds:
 *
 * - F1 (R28): any refusal of Receivables after the hold (or the add-to-invoice decision's refusal) cancels the hold at once in a
 *   bookings transaction (system, refund 0, `cancelled.v1` systemReason settlement_refused, previousStatus held) and answers the
 *   refusal with the booking id; the key stores the refusal, so a replay answers it again and never reaches Receivables.
 * - F6 (ADR-0007): the decision transaction writes the final 201 body (with its payment references) into the key's row; a replay
 *   answers it; a concurrent same-key request that replays the stored hold resumes the settlement.
 * - F7: the confirmation's audit row names the staff member and the request, not the system.
 * - F8: a reversal that arrives before its payment's decision records the placeholder with the payment's true source.
 * - F11 (OQ-125): Receivables' duplicate-reference warning reaches the creation answer.
 * - F12: a hold cancelled by staff before the decision answers 409 INVALID_STATE booking_closed with an accurate message.
 *
 * Original slice 6 description:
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
  charged: Awaited<ReturnType<NonNullable<BookingCheckout['chargeToInvoice']>>>;
  audits: Record<string, unknown>[];
  claim: { kind: 'proceed' } | { kind: 'replay'; status: number; body: unknown };
  /** Runs inside recordOffline / chargeToInvoice (after the hold, before the decision). */
  during?: () => void;
  /** OQ-346: runs after a booking read has taken its result (another transaction committing before the reader's next read). */
  afterRead?: () => void;
  now: Date;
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
  charged: ok({ accountId: ACCOUNT }),
  audits: [],
  claim: { kind: 'proceed' },
  now: NOW,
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
      get: async (id: string) => {
        const b = probe.bookings.find((x) => x.id === id) ?? null;
        probe.afterRead?.();
        return b;
      },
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
      claim: async () => probe.claim,
      complete: async (_claim: unknown, result: { status: number; body: unknown }) => {
        probe.completed.push(result);
      },
    },
    audit: {
      record: async (entry: Record<string, unknown>) => {
        probe.audits.push(entry);
      },
    },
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
      probe.during?.();
      return probe.recorded;
    },
    chargeToInvoice: async (input) => {
      outside('chargeToInvoice', input as never);
      probe.during?.();
      return probe.charged;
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

const MINUTE = 60_000;
const refusal = (code: string, details: Record<string, unknown>[]) => err(domainError(code, code, details)) as never;

describe('OQ-283 / R28 a refusal of Receivables after the hold releases the hold at once', () => {
  it.each([
    ['offline', 'recorded', 'COLLECTING_ENTITY_CHANGED', { reason: 'entity_changed' }],
    ['offline', 'recorded', 'MODULE_DISABLED', { module: 'billing' }],
    ['offline', 'recorded', 'BOOKING_PAYMENT_NEEDS_APPROVAL', { approvals: ['cash_limit'] }],
    ['add_to_invoice', 'charged', 'COLLECTING_ENTITY_CHANGED', { reason: 'entity_changed' }],
    ['add_to_invoice', 'charged', 'BOOKING_CHARGE_NOT_POSTABLE', { reason: 'tax_registration_required' }],
  ] as const)(
    'OQ-283: %s refused by Receivables (%s, %s): the hold is cancelled by the system (refund 0, settlement_refused) and the refusal names the booking',
    async (option, which, code, detail) => {
      const probe = newProbe({ [which]: refusal(code, [detail]) });
      const r = await create(probe, staff, option === 'offline' ? {} : { paymentOption: option, offline: null });
      expect(!r.ok && r.error).toMatchObject({ code, details: [{ ...detail, bookingId: BOOKING }] });
      expect(probe.bookings[0]).toMatchObject({ status: 'cancelled', refundMinor: 0n, cancelInitiator: null });
      expect(probe.rows).toHaveLength(0);
      expect(probe.outbox.map((e) => e.type)).toEqual(['bookings.booking.created.v1', 'bookings.booking.cancelled.v1']);
      expect(probe.outbox[1]!.payload).toMatchObject({
        bookingId: BOOKING,
        status: 'cancelled',
        cancelInitiator: null,
        refundMinor: '0',
        systemReason: 'settlement_refused',
        previousStatus: 'held',
      });
      // ADR-0007: the key's row now holds the refusal (the hold body first, then the refusal).
      expect(probe.completed).toHaveLength(2);
      expect(probe.completed[1]!.body).toMatchObject({
        refusal: { code, details: [{ ...detail, bookingId: BOOKING }] },
      });
    },
  );

  it('OQ-215 / OQ-283: an add-to-invoice charge whose hold lapsed before the decision is 409 HOLD_EXPIRED and the hold is released', async () => {
    const probe = newProbe();
    probe.during = () => {
      probe.now = new Date(NOW.getTime() + 11 * MINUTE);
    };
    const r = await create(probe, staff, { paymentOption: 'add_to_invoice', offline: null });
    expect(!r.ok && r.error).toMatchObject({
      code: 'HOLD_EXPIRED',
      details: [{ reason: 'hold_expired', bookingId: BOOKING }],
    });
    expect(probe.bookings[0]!.status).toBe('cancelled');
    expect(probe.outbox.map((e) => e.type)).toEqual(['bookings.booking.created.v1', 'bookings.booking.cancelled.v1']);
  });

  it('A2: storage contention is not a refusal: the hold stays for a retry and nothing is stored as the answer', async () => {
    const probe = newProbe({ recorded: refusal('CONFLICT', [{ reason: 'contention' }]) });
    const r = await create(probe, staff);
    expect(!r.ok && r.error.code).toBe('CONFLICT');
    expect(probe.bookings[0]!.status).toBe('held');
    expect(probe.completed).toHaveLength(1);
  });

  it('OQ-283 / ADR-0007: a replay of the key answers the stored refusal again; Receivables is not asked and nothing confirms', async () => {
    const probe = newProbe({ recorded: refusal('COLLECTING_ENTITY_CHANGED', [{ reason: 'entity_changed' }]) });
    await create(probe, staff);
    const stored = probe.completed[1]!;
    const again = newProbe({
      bookings: probe.bookings,
      replay: { requestHash: 'h1', statusCode: stored.status, response: stored.body },
    });
    const r = await create(again, staff);
    expect(!r.ok && r.error).toMatchObject({
      code: 'COLLECTING_ENTITY_CHANGED',
      details: [{ reason: 'entity_changed', bookingId: BOOKING }],
    });
    expect(again.calls).toEqual([]);
    expect(again.bookings[0]!.status).toBe('cancelled');
    expect(again.outbox).toEqual([]);
  });
});

describe('ADR-0007 / F6 the key answers the first result', () => {
  it('ADR-0007: the decision writes the final 201 body with its payment references into the key row', async () => {
    const probe = newProbe();
    const r = await create(probe, staff);
    expect(probe.completed).toHaveLength(2);
    expect(probe.completed[0]!.body).toMatchObject({ status: 'held' });
    expect(probe.completed[1]).toMatchObject({
      status: 201,
      body: {
        id: BOOKING,
        status: 'confirmed',
        paymentRefs: { offlinePaymentId: PAYMENT, receiptId: RECEIPT, invoiceId: null },
      },
    });
    expect(r.ok && r.value.body).toEqual(probe.completed[1]!.body);
  });

  it('ADR-0007: a replay of a decided key answers the stored body (paymentRefs included) without reaching Receivables', async () => {
    const probe = newProbe();
    await create(probe, staff);
    const final = probe.completed[1]!;
    const again = newProbe({
      bookings: probe.bookings,
      rows: probe.rows,
      replay: { requestHash: 'h1', statusCode: final.status, response: final.body },
    });
    const r = await create(again, staff);
    expect(r.ok && r.value).toMatchObject({ replayed: true, status: 201 });
    expect(r.ok && r.value.body).toEqual(final.body);
    expect(again.calls).toEqual([]);
  });

  it('architect m1: a concurrent request with the same key that replays the stored hold resumes the settlement (never answers held)', async () => {
    const first = newProbe();
    await create(first, staff, { paymentOption: 'add_to_invoice', offline: null });
    const heldBody = first.completed[0]!.body;
    const racing = newProbe({
      bookings: [{ ...first.bookings[0]!, status: 'held', version: 1 } as Booking],
      claim: { kind: 'replay', status: 201, body: heldBody },
    });
    const r = await create(racing, staff, { paymentOption: 'add_to_invoice', offline: null });
    expect(r.ok && r.value).toMatchObject({ replayed: true, body: { id: BOOKING, status: 'confirmed' } });
    expect(racing.calls.map((c) => c.name)).toEqual(['chargeToInvoice']);
  });

  it.each(['offline', 'add_to_invoice'] as const)(
    'OQ-346 / BKG-06: a %s replay whose booking read lands just before another replay decides answers the decision (never held) and stores it',
    async (option) => {
      const over = option === 'offline' ? {} : { paymentOption: option, offline: null };
      const first = newProbe();
      await create(first, staff, over);
      const heldBody = first.completed[0]!.body;
      const decided = first.bookings[0]!;
      expect(decided.status).toBe('confirmed');
      const replay = newProbe({
        bookings: [{ ...decided, status: 'held', version: 1 } as Booking],
        replay: { requestHash: 'h1', statusCode: 201, response: heldBody },
      });
      // The racing replay commits its decision (the confirmed booking with its row) right after this replay's first booking read.
      let raced = false;
      replay.afterRead = () => {
        if (raced) return;
        raced = true;
        replay.bookings = [decided];
        replay.rows = [...first.rows];
      };
      const r = await create(replay, staff, over);
      expect(raced).toBe(true);
      expect(r.ok && r.value).toMatchObject({
        replayed: true,
        status: 201,
        body: { id: BOOKING, status: 'confirmed' },
      });
      expect(replay.completed.map((c) => (c.body as { status?: string }).status)).toEqual(['confirmed']);
      expect(replay.rows).toHaveLength(1);
    },
  );
});

describe('F7 / F11 / F12 the staff decision', () => {
  it('ct H3: the confirmation audit row names the staff member and the request, not the system', async () => {
    const probe = newProbe();
    await create(probe, staff);
    const confirmed = probe.audits.find((a) => a.action === 'bookings.booking.confirmed')!;
    expect(confirmed).toMatchObject({
      actorKind: 'user',
      actorUserId: staff.userId,
      meta: expect.objectContaining({ requestId: 'r1' }),
    });
  });

  it("OQ-125: Receivables' duplicate-reference warning is answered with the booking (ids only)", async () => {
    const OTHER = '0195f3a0-0000-7000-8000-0000000006fb';
    const probe = newProbe({
      recorded: ok({
        paymentId: PAYMENT,
        receiptId: RECEIPT,
        accountId: ACCOUNT,
        amountMinor: 217_960n,
        duplicateReference: [OTHER],
      }) as never,
    });
    const r = await create(probe, staff, { offline: { ...OFFLINE, mode: 'upi', reference: 'UTR-SYNTH-1' } });
    expect(r.ok && r.value.body).toMatchObject({ status: 'confirmed', duplicateReference: { paymentIds: [OTHER] } });
  });

  it('ct m6: a hold cancelled by staff before the decision answers 409 INVALID_STATE booking_closed with the payment id and an accurate message', async () => {
    const probe = newProbe();
    probe.during = () => {
      probe.bookings[0] = { ...probe.bookings[0]!, status: 'cancelled', version: probe.bookings[0]!.version + 1 };
    };
    const r = await create(probe, staff);
    expect(!r.ok && r.error).toMatchObject({
      code: 'INVALID_STATE',
      details: [{ reason: 'booking_closed', paymentId: PAYMENT, bookingId: BOOKING }],
    });
    expect(!r.ok && r.error.message).toMatch(/cancelled/);
    expect(!r.ok && r.error.message).not.toMatch(/expired/);
  });
});

describe("architect m4 a reversal before the decision keeps the payment's true source", () => {
  it.each(['offline', 'online'] as const)(
    'F8: a %s payment reversed before its decision is recorded unplaced with that source',
    async (channel) => {
      const rows: BookingPaymentRow[] = [];
      const tx = {
        inbox: { seen: async () => false, record: async () => undefined },
        bookings: { get: async () => null },
        payments: {
          forPayment: async () => null,
          insert: async (r: BookingPaymentRow) => {
            rows.push(r);
          },
        },
      } as unknown as BookingsTx;
      const decider = new BookingPaymentDecider({
        uow: { run: async <T>(_s: unknown, fn: (t: BookingsTx) => Promise<T>) => fn(tx) } as never,
        ids: { next: () => BOOKING as never },
        clock: { now: () => NOW },
        notifications: { send: async () => ({ status: 'sent' as const, deliveryId: BOOKING }) },
      });
      const outcome = await decider.paymentReversed({
        eventId: RECEIPT,
        tenantId: TENANT,
        propertyId: P,
        payload: { paymentId: PAYMENT, accountId: ACCOUNT, purpose: 'booking', bookingId: BOOKING, channel } as never,
      });
      expect(outcome).toBe('recorded');
      expect(rows).toEqual([
        expect.objectContaining({ source: channel, outcome: 'unplaced', reason: 'payment_reversed' }),
      ]);
    },
  );
});
