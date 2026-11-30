import { createHash } from 'node:crypto';
import {
  createAmenity,
  quoteBooking,
  slotGrid,
  type Amenity,
  type Booking,
  type CancellationTier,
  type PriceTable,
  type WeeklyWindow,
} from '@propsquare/domain-bookings';
import { domainError, err, ok, parseLocalDate, type Actor, type Grant } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { BookingService } from './booking-service';
import { CatalogueService } from './catalogue-service';
import type { BookingChargeQuote, BookingCharges, BookingCredit, BookingsDeps, BookingsTx } from './ports';
import { SlotService } from './slot-service';

/**
 * I6 slice 2 application (BKG-02, AMN-04, OQ-208, OQ-213, OQ-228, OQ-230, OQ-232, BR-ACC-01, ADR-0005). The quote of a paid
 * amenity carries the tax, round-off and total Receivables priced (BookingCharges port, bound to BookingChargeQuery) on the
 * property-local day of the request, called outside every bookings transaction; a refusal is 422
 * BOOKING_CHARGE_NOT_POSTABLE with its stable reason. A consumer's quote shows the usable credit of the account the booking
 * would be made against (BookingCredit port, bound to AdvanceCreditQuery); staff quotes have no credit. The terms hash of a
 * paid quote is terms v2; a hold presented with a v1 or stale hash for a paid quote is TERMS_CHANGED, and a current one is
 * still PAID_BOOKING_NOT_AVAILABLE until slice 3. The amenity detail flags a paid rule whose head is unusable.
 */
const TENANT = '0195f3a0-0000-7000-8000-000000000001';
const P = '0195f3a0-0000-7000-8000-000000000002';
const AMENITY = '0195f3a0-0000-7000-8000-000000000003';
const HEAD = '0195f3a0-0000-7000-8000-0000000000c1';
const ENTITY = '0195f3a0-0000-7000-8000-0000000000e1';
const MEMBER = '0195f3a0-0000-7000-8000-0000000000b1';
const UNIT = '0195f3a0-0000-7000-8000-0000000000d1';
const OTHER_UNIT = '0195f3a0-0000-7000-8000-0000000000d2';
const ACCOUNT = '0195f3a0-0000-7000-8000-0000000000f1';
/** 20:00 UTC on 1 December is 01:30 on 2 December in Kolkata: the property-local day of the request is 2 December. */
const NOW = new Date('2026-12-01T20:00:00Z');
const LOCAL_TODAY = '2026-12-02';
/** Monday 7 December 2026, 09:00 and 10:00 in Kolkata. */
const SLOT_9 = new Date('2026-12-07T03:30:00Z');
const SLOT_10 = new Date('2026-12-07T04:30:00Z');
const META = { requestId: 'r1', ip: null, userAgent: null } as never;

const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

const grant = (role: Grant['role']): Grant => ({ role, tenantId: TENANT, propertyId: P }) as Grant;
const actorWith = (role: Grant['role']): Actor => ({
  userId: '0195f3a0-0000-7000-8000-0000000000a1',
  sessionId: '0195f3a0-0000-7000-8000-0000000000a2',
  isPlatformAdmin: false,
  activeTenantId: TENANT,
  activePropertyId: P,
  grants: [grant(role)],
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

/** Receivables' answer for fee 1000.00 + deposit 1000.00 under the 18 per cent head (tax 180.00, round-off off). */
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
  roundOffEnabled: false,
  roundOffMinor: 0n,
  totalMinor: 218_000n,
  currency: 'INR',
};

const refusal = (reason: string) =>
  err(
    domainError('BOOKING_CHARGE_NOT_POSTABLE', 'The property cannot post this booking charge (OQ-208)', [
      { field: 'reason', code: reason, message: 'synthetic' },
    ]),
  );

interface Probe {
  /** True while a bookings transaction is open: a Receivables call then fails the test (charge snapshot section). */
  open: boolean;
  txRuns: number;
  prices: PriceTable[];
  priceCalls: Parameters<BookingCharges['price']>[0][];
  priceAnswer: Awaited<ReturnType<BookingCharges['price']>>;
  usableHeads: Set<string>;
  headCalls: string[][];
  creditCalls: Parameters<BookingCredit['usable']>[0][];
  credit: bigint;
  hasUnits: boolean;
  /** The units the consumer's member actively occupies. */
  occupied: Set<string>;
  memberOfUser: string | null;
  inserted: Booking[];
  audits: string[];
  outbox: string[];
  claims: number;
  denials: number;
}

const newProbe = (over: Partial<Probe> = {}): Probe => ({
  open: false,
  txRuns: 0,
  prices: [PAID],
  priceCalls: [],
  priceAnswer: ok(PRICED),
  usableHeads: new Set([HEAD]),
  headCalls: [],
  creditCalls: [],
  credit: 250_000n,
  hasUnits: true,
  occupied: new Set([UNIT]),
  memberOfUser: MEMBER,
  inserted: [],
  audits: [],
  outbox: [],
  claims: 0,
  denials: 0,
  ...over,
});

const outsideTx = (probe: Probe, what: string) => {
  if (probe.open) throw new Error(`${what} called while a bookings transaction is open`);
};

function fakeDeps(probe: Probe): BookingsDeps {
  const amenity = amenityOf();
  let priceRead = 0;
  const tx = {
    amenities: { get: async (id: string) => (id === AMENITY ? amenity : null) },
    schedules: { list: async () => WINDOWS },
    blackouts: { list: async () => [] },
    // Each read answers the next table of the list (the last one repeats): a rule edited between reads is modelled.
    prices: { get: async () => probe.prices[Math.min(priceRead++, probe.prices.length - 1)] ?? null },
    policies: { get: async () => POLICY },
    settings: { get: async () => null },
    bookings: {
      overlapping: async () => [],
      expireStaleHolds: async () => [],
      lock: async () => undefined,
      limitUsage: async () => ({ unitActive: 0, memberActive: 0, memberMinutesByWeek: new Map() }),
      insert: async (b: Booking) => {
        probe.inserted.push(b);
      },
      addReminders: async () => undefined,
    },
    idempotency: {
      claim: async () => {
        probe.claims += 1;
        return { kind: 'claimed' };
      },
      complete: async () => undefined,
    },
    audit: {
      record: async (e: { action: string }) => {
        probe.audits.push(e.action);
      },
    },
    outbox: {
      append: async (e: { type: string }) => {
        probe.outbox.push(e.type);
      },
    },
  } as unknown as BookingsTx;
  const charges: BookingCharges = {
    price: async (input) => {
      outsideTx(probe, 'charges.price');
      probe.priceCalls.push(input);
      return probe.priceAnswer;
    },
    usableChargeHeads: async (_t, _p, ids) => {
      outsideTx(probe, 'charges.usableChargeHeads');
      probe.headCalls.push([...ids]);
      return new Set(ids.filter((id) => probe.usableHeads.has(id)));
    },
  };
  const credit: BookingCredit = {
    usable: async (input) => {
      outsideTx(probe, 'credit.usable');
      probe.creditCalls.push(input);
      return input.parties.map((party) => ({ party, accountId: ACCOUNT, usableMinor: probe.credit }));
    },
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
      storedIdempotency: async () => null,
    },
    denials: {
      recordDenied: async () => {
        probe.denials += 1;
      },
    },
    ids: { next: () => '0195f3a0-0000-7000-8000-0000000000aa' },
    clock: { now: () => NOW },
    properties: { find: async () => ({ timezone: 'Asia/Kolkata', hasUnits: probe.hasUnits }) },
    modules: { isEnabled: async () => true },
    flags: { isEnabled: async () => true },
    digest: { sha256Hex: sha },
    members: {
      memberIdForUser: async () => probe.memberOfUser,
      bookingEligibility: async (input: { memberId: string; unitId: string | null }) =>
        input.memberId === MEMBER
          ? {
              memberId: MEMBER,
              memberStatus: 'active' as const,
              occupancy:
                input.unitId !== null && probe.occupied.has(input.unitId)
                  ? { type: 'owner' as const, isPrimary: true }
                  : null,
            }
          : null,
    },
    charges,
    credit,
  } as unknown as BookingsDeps;
}

const quoteReq = (over: Record<string, unknown> = {}) => ({
  amenityId: AMENITY,
  startsAt: [SLOT_9, SLOT_10],
  headCount: 1,
  unitId: null,
  ...over,
});

async function quoteAs(actor: Actor, probe: Probe, over: Record<string, unknown> = {}) {
  return new SlotService(fakeDeps(probe)).quote(actor, P, quoteReq(over) as never, META);
}

describe('BKG-02 / OQ-208 the quote of a paid amenity is priced by Receivables', () => {
  it('BKG-02: tax, round-off and total come from BookingChargeQuery, called once outside the bookings transaction with the rule head, fee, deposit and the property-local day (OQ-230)', async () => {
    const probe = newProbe();
    const r = await quoteAs(staff, probe);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(probe.priceCalls).toEqual([
      {
        tenantId: TENANT,
        propertyId: P,
        chargeHeadId: HEAD,
        feeMinor: 100_000n,
        depositMinor: 100_000n,
        onDate: LOCAL_TODAY,
      },
    ]);
    expect(r.value.quote).toMatchObject({
      feeMinor: 100_000n,
      taxMinor: 18_000n,
      depositMinor: 100_000n,
      roundOffMinor: 0n,
      totalMinor: 218_000n,
      requiresPayment: true,
      termsVersion: 2,
    });
    expect(r.value.quote.charge).toMatchObject({
      chargeHeadId: HEAD,
      taxRateBp: 1800,
      hsnSac: '999652',
      lineDescription: 'Amenity booking',
      collectingEntityId: ENTITY,
      roundOffEnabled: false,
    });
    expect(r.value.termsHash).toBe(sha(r.value.quote.canonicalTerms));
    expect(r.value.quote.canonicalTerms.startsWith('{"v":2,')).toBe(true);
  });

  it('BR-MNY-02: a round-off priced by Receivables is in the quote and its total', async () => {
    const probe = newProbe({
      priceAnswer: ok({ ...PRICED, roundOffEnabled: true, roundOffMinor: -40n, totalMinor: 217_960n }),
    });
    const r = await quoteAs(staff, probe);
    expect(r.ok && r.value.quote.roundOffMinor).toBe(-40n);
    expect(r.ok && r.value.quote.totalMinor).toBe(217_960n);
  });

  it('BKG-02: a free amenity is quoted as in I3: no Receivables call, terms v1, no charge', async () => {
    const probe = newProbe({ prices: [FREE] });
    const r = await quoteAs(staff, probe);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(probe.priceCalls).toHaveLength(0);
    expect(r.value.quote).toMatchObject({ totalMinor: 0n, charge: null, termsVersion: 1, requiresPayment: false });
    expect(r.value.quote.canonicalTerms.startsWith('{"v":1,')).toBe(true);
    expect(r.value.termsHash).toBe(sha(r.value.quote.canonicalTerms));
  });

  it.each(['charge_head_unusable', 'no_collecting_entity', 'tax_registration_required', 'amount_not_postable'])(
    'OQ-232: a refusal %s is 422 BOOKING_CHARGE_NOT_POSTABLE with its stable reason code, after one read transaction',
    async (reason) => {
      const probe = newProbe({ priceAnswer: refusal(reason) });
      const r = await quoteAs(consumer, probe, { unitId: UNIT });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.error.code).toBe('BOOKING_CHARGE_NOT_POSTABLE');
      expect(r.error.details).toEqual([expect.objectContaining({ field: 'reason', code: reason })]);
      expect(probe.creditCalls).toHaveLength(0);
      expect(probe.txRuns).toBe(1);
    },
  );

  it('OQ-228: a paid rule left without a head (written before I6) is priced with a null head and refused as Receivables answers', async () => {
    const probe = newProbe({ prices: [{ ...PAID, chargeHeadId: null }], priceAnswer: refusal('charge_head_unusable') });
    const r = await quoteAs(staff, probe);
    expect(probe.priceCalls[0]?.chargeHeadId).toBeNull();
    expect(!r.ok && r.error.code).toBe('BOOKING_CHARGE_NOT_POSTABLE');
  });

  it('OQ-208: a price that does not belong to the quote (another fee) is never shown', async () => {
    const probe = newProbe({
      priceAnswer: ok({ ...PRICED, fee: { ...PRICED.fee!, amountMinor: 99_999n } }),
    });
    const r = await quoteAs(staff, probe);
    expect(!r.ok && r.error.code).toBe('INVALID_STATE');
  });
});

describe('OQ-213 / BKG-02 the consumer quote shows the usable credit of the account', () => {
  it('OQ-213: a consumer quoting for a unit they occupy sees that unit account’s usable credit, read outside the transaction', async () => {
    const probe = newProbe({ credit: 250_000n });
    const r = await quoteAs(consumer, probe, { unitId: UNIT });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.credit).toEqual({ accountId: ACCOUNT, usableMinor: 250_000n, coversTotal: true });
    expect(probe.creditCalls).toEqual([{ tenantId: TENANT, propertyId: P, parties: [{ kind: 'unit', id: UNIT }] }]);
  });

  it('OQ-213: credit smaller than the total does not cover it', async () => {
    const probe = newProbe({ credit: 217_999n });
    const r = await quoteAs(consumer, probe, { unitId: UNIT });
    expect(r.ok && r.value.credit).toEqual({ accountId: ACCOUNT, usableMinor: 217_999n, coversTotal: false });
  });

  it('OQ-20: in a property without units the account is the consumer’s member account', async () => {
    const probe = newProbe({ hasUnits: false, occupied: new Set() });
    const r = await quoteAs(consumer, probe);
    expect(r.ok && r.value.credit?.usableMinor).toBe(250_000n);
    expect(probe.creditCalls[0]?.parties).toEqual([{ kind: 'member', id: MEMBER }]);
  });

  it('ADR-0012 addendum B: a unit the consumer does not occupy is 400 on unitId, no denial row, no credit read', async () => {
    const probe = newProbe();
    const r = await quoteAs(consumer, probe, { unitId: OTHER_UNIT });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.code).toBe('VALIDATION_FAILED');
    expect(r.error.details).toEqual([{ field: 'unitId', message: 'must name a unit you occupy in this property' }]);
    expect(probe.denials).toBe(0);
    expect(probe.creditCalls).toHaveLength(0);
  });

  it('ADR-0012 addendum B: a consumer with no member in the property naming a unit gets the same 400', async () => {
    const probe = newProbe({ memberOfUser: null });
    const r = await quoteAs(consumer, probe, { unitId: UNIT });
    expect(!r.ok && r.error.details).toEqual([
      { field: 'unitId', message: 'must name a unit you occupy in this property' },
    ]);
  });

  it('OQ-213: without a unit in a property with units, or without a member, the consumer quote has credit null and reads none', async () => {
    const noUnit = newProbe();
    const a = await quoteAs(consumer, noUnit);
    expect(a.ok && a.value.credit).toBeNull();
    const noMember = newProbe({ memberOfUser: null, hasUnits: false });
    const b = await quoteAs(consumer, noMember);
    expect(b.ok && b.value.credit).toBeNull();
    expect(noUnit.creditCalls.length + noMember.creditCalls.length).toBe(0);
  });

  it('OQ-213: a free quote has credit null (nothing to pay) and reads none', async () => {
    const probe = newProbe({ prices: [FREE] });
    const r = await quoteAs(consumer, probe, { unitId: UNIT });
    expect(r.ok && r.value.credit).toBeNull();
    expect(probe.creditCalls).toHaveLength(0);
  });

  it.each(['PROPERTY_MANAGER', 'FRONT_DESK', 'ACCOUNTANT', 'AUDITOR', 'TENANT_ADMIN'] as const)(
    'BR-ACC-01: a %s quote has no credit field and reads no credit (the unit is not used)',
    async (role) => {
      const probe = newProbe();
      const r = await quoteAs(actorWith(role), probe, { unitId: OTHER_UNIT });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect('credit' in r.value).toBe(false);
      expect(probe.creditCalls).toHaveLength(0);
    },
  );
});

describe('BKG-02 terms hash v2 at creation (no paid hold until slice 3)', () => {
  const createAs = async (probe: Probe, acceptedTermsHash: string | null) =>
    new BookingService(fakeDeps(probe)).create(
      staff,
      P,
      {
        amenityId: AMENITY,
        startsAt: [SLOT_9, SLOT_10],
        headCount: 1,
        unitId: UNIT,
        memberId: MEMBER,
        acceptedTermsHash,
        idempotency: { key: 'k1', requestHash: 'h1' },
      },
      META,
    );

  const currentHash = async () => {
    const r = await quoteAs(staff, newProbe());
    if (!r.ok) throw new Error('quote fixture');
    return r.value;
  };

  it('BKG-02 / OQ-40: the current v2 hash of a paid quote is still 422 PAID_BOOKING_NOT_AVAILABLE; priced before the transaction, nothing written', async () => {
    const { termsHash } = await currentHash();
    const probe = newProbe();
    const r = await createAs(probe, termsHash);
    expect(!r.ok && r.error.code).toBe('PAID_BOOKING_NOT_AVAILABLE');
    expect(probe.priceCalls).toHaveLength(1);
    expect(probe.priceCalls[0]?.onDate).toBe(LOCAL_TODAY);
    expect(probe.inserted).toHaveLength(0);
    expect(probe.audits).toHaveLength(0);
    expect(probe.outbox).toHaveLength(0);
  });

  it('BKG-02: the I3 v1 hash of a paid selection is 409 TERMS_CHANGED (v1 is never re-read as v2)', async () => {
    // The hash I3 gave this selection: terms v1 of the same amenity, prices, policy and slots.
    const a = amenityOf();
    const slots = slotGrid([parseLocalDate('2026-12-07')], WINDOWS, 60, a.bufferMinutes, 'Asia/Kolkata').slice(0, 2);
    const v1 = quoteBooking({
      amenity: { id: a.id, mode: a.mode, capacity: a.capacity, slotMinutes: a.slotMinutes, rulesText: a.rulesText },
      prices: PAID,
      policy: POLICY,
      slots,
      headCount: 1,
      zone: 'Asia/Kolkata',
    });
    if (!v1.ok) throw new Error('v1 fixture');
    expect(v1.value.canonicalTerms.startsWith('{"v":1,')).toBe(true);
    const probe = newProbe();
    const r = await createAs(probe, sha(v1.value.canonicalTerms));
    expect(!r.ok && r.error.code).toBe('TERMS_CHANGED');
  });

  it('BKG-02: a stale v2 hash (the tax rate changed since the quote) is 409 TERMS_CHANGED', async () => {
    const { termsHash } = await currentHash();
    const probe = newProbe({
      priceAnswer: ok({
        ...PRICED,
        taxRateBp: 500,
        fee: { ...PRICED.fee!, taxMinor: 5_000n },
        taxMinor: 5_000n,
        totalMinor: 205_000n,
      }),
    });
    const r = await createAs(probe, termsHash);
    expect(!r.ok && r.error.code).toBe('TERMS_CHANGED');
  });

  it('BKG-02: a price rule edited between the pricing read and the booking transaction is 409 TERMS_CHANGED', async () => {
    const { termsHash } = await currentHash();
    const probe = newProbe({ prices: [PAID, { ...PAID, standardMinor: 60_000n }] });
    const r = await createAs(probe, termsHash);
    expect(!r.ok && r.error.code).toBe('TERMS_CHANGED');
  });

  it('BKG-02 / OQ-232: a refusal at creation is 422 BOOKING_CHARGE_NOT_POSTABLE before any write transaction', async () => {
    const { termsHash } = await currentHash();
    const probe = newProbe({ priceAnswer: refusal('no_collecting_entity') });
    const r = await createAs(probe, termsHash);
    expect(!r.ok && r.error.code).toBe('BOOKING_CHARGE_NOT_POSTABLE');
    expect(!r.ok && r.error.details).toEqual([expect.objectContaining({ code: 'no_collecting_entity' })]);
    expect(probe.claims).toBe(0);
    expect(probe.inserted.length + probe.audits.length + probe.outbox.length).toBe(0);
  });

  it('BKG-02: a free booking accepts its v1 hash as in I3 and makes no Receivables call', async () => {
    const free = newProbe({ prices: [FREE] });
    const q = await quoteAs(staff, free);
    if (!q.ok) throw new Error('quote');
    const probe = newProbe({ prices: [FREE] });
    const r = await createAs(probe, q.value.termsHash);
    expect(r.ok).toBe(true);
    expect(probe.priceCalls).toHaveLength(0);
    expect(probe.inserted).toHaveLength(1);
  });
});

describe('OQ-228 the amenity detail flags a paid rule whose charge head is unusable', () => {
  const detail = async (probe: Probe, actor: Actor = staff) =>
    new CatalogueService(fakeDeps(probe)).getAmenity(actor, P, AMENITY, META);

  it('OQ-228: a live head is usable (checked once, outside the read transaction)', async () => {
    const probe = newProbe();
    const r = await detail(probe);
    expect(r.ok && r.value.chargeHeadUsable).toBe(true);
    expect(probe.headCalls).toEqual([[HEAD]]);
  });

  it('OQ-228: an edited-away or deleted head is flagged unusable, for staff and consumers alike', async () => {
    const probe = newProbe({ usableHeads: new Set() });
    expect((await detail(probe)).ok && (await detail(probe)).ok).toBe(true);
    const r = await detail(probe, consumer);
    expect(r.ok && r.value.chargeHeadUsable).toBe(false);
  });

  it('OQ-228: a paid rule without a head is unusable without a call; a free rule has no head to flag (null)', async () => {
    const noHead = newProbe({ prices: [{ ...PAID, chargeHeadId: null }] });
    const a = await detail(noHead);
    expect(a.ok && a.value.chargeHeadUsable).toBe(false);
    expect(noHead.headCalls).toHaveLength(0);
    const free = newProbe({ prices: [FREE] });
    const b = await detail(free);
    expect(b.ok && b.value.chargeHeadUsable).toBeNull();
    expect(free.headCalls).toHaveLength(0);
  });
});
