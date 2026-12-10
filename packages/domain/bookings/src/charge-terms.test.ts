import { parseLocalDate } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import {
  bookingChargeSnapshot,
  canonicalTermsV2,
  chargeQuote,
  type BookingChargeFacts,
  type BookingChargeSnapshot,
} from './charge-terms';
import { createBooking } from './booking';
import { DEFAULT_CANCELLATION_TIERS } from './policy';
import type { PriceTable } from './pricing';
import { MAX_QUOTE_MINOR, quoteBooking, type QuoteAmenity } from './quote';
import { slotGrid } from './slots';

/**
 * I6 slice 2 domain (BKG-02, AMN-04, OQ-208, OQ-229, BR-BKG-08): the quote carries the charge Receivables priced (Bookings
 * never computes tax), the charge snapshot the hold will store is built from that price, and the terms hash the consumer
 * accepts covers the charge facts (terms v2). Free quotes keep the I3 terms v1, byte for byte. Fixed vectors throughout.
 */
const KOLKATA = 'Asia/Kolkata';
const GRID = slotGrid(
  [parseLocalDate('2026-11-23')],
  [{ weekday: 1, openMinute: 9 * 60, closeMinute: 13 * 60 }],
  60,
  0,
  KOLKATA,
);
const HEAD = '0193a1c2-7b4e-7c1d-9f00-0000000000c1';
const ENTITY = '0193a1c2-7b4e-7c1d-9f00-0000000000e1';

const court: QuoteAmenity = {
  id: '0193a1c2-7b4e-7c1d-9f00-0000000000a2',
  mode: 'exclusive',
  capacity: 1,
  slotMinutes: 60,
  rulesText: 'Non-marking shoes only',
};
const paidPrices: PriceTable = {
  basis: 'per_slot',
  standardMinor: 50_000n,
  peak: null,
  weekendMinor: null,
  depositMinor: 100_000n,
  currency: 'INR',
};
const freePrices: PriceTable = { ...paidPrices, basis: 'free', standardMinor: 0n, depositMinor: 0n };

function quoteOf(prices: PriceTable) {
  const r = quoteBooking({
    amenity: court,
    prices,
    policy: DEFAULT_CANCELLATION_TIERS,
    slots: [GRID[0]!, GRID[1]!],
    headCount: 1,
    zone: KOLKATA,
  });
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  return r.value;
}

/** What Receivables' BookingChargeQuery answers for fee 1000.00, deposit 1000.00 at 18 per cent (tax 180.00). */
const charge = (over: Partial<BookingChargeFacts> = {}): BookingChargeFacts => ({
  chargeHeadId: HEAD,
  taxRateBp: 1800,
  collectingEntityId: ENTITY,
  fee: { amountMinor: 100_000n, taxMinor: 18_000n, hsnSac: '999652', description: 'Amenity booking' },
  depositMinor: 100_000n,
  taxMinor: 18_000n,
  roundOffEnabled: true,
  roundOffMinor: 0n,
  totalMinor: 218_000n,
  currency: 'INR',
  ...over,
});

const snapshotOf = (
  c: BookingChargeFacts,
  feeMinor = 100_000n,
  depositMinor = 100_000n,
  head: string | null = HEAD,
) => {
  const r = bookingChargeSnapshot({ feeMinor, depositMinor, chargeHeadId: head, charge: c });
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  if (r.value === null) throw new Error('a paid fixture has a snapshot');
  return r.value;
};

/** The I3 canonical terms and SHA-256 of the paid and free fixtures (computed by the I3 code, pinned here). */
const V1_PAID =
  '{"v":1,"amenityId":"0193a1c2-7b4e-7c1d-9f00-0000000000a2","mode":"exclusive","headCount":1,"currency":"INR","basis":"per_slot","standardMinor":"50000","weekendMinor":null,"peak":null,"depositMinor":"100000","rulesText":"Non-marking shoes only","cancellation":[{"hoursBefore":24,"refundPercent":100},{"hoursBefore":0,"refundPercent":0}],"slots":[["2026-11-23T03:30:00.000Z","2026-11-23T04:30:00.000Z","50000"],["2026-11-23T04:30:00.000Z","2026-11-23T05:30:00.000Z","50000"]],"feeMinor":"100000","taxMinor":"0","totalMinor":"200000"}';
const V1_FREE =
  '{"v":1,"amenityId":"0193a1c2-7b4e-7c1d-9f00-0000000000a2","mode":"exclusive","headCount":1,"currency":"INR","basis":"free","standardMinor":"0","weekendMinor":null,"peak":null,"depositMinor":"0","rulesText":"Non-marking shoes only","cancellation":[{"hoursBefore":24,"refundPercent":100},{"hoursBefore":0,"refundPercent":0}],"slots":[["2026-11-23T03:30:00.000Z","2026-11-23T04:30:00.000Z","0"],["2026-11-23T04:30:00.000Z","2026-11-23T05:30:00.000Z","0"]],"feeMinor":"0","taxMinor":"0","totalMinor":"0"}';
/** Terms v2 of the paid fixture with the 18 per cent charge above (F3: with the line description and round-off setting). */
const V2_PAID =
  '{"v":2,"amenityId":"0193a1c2-7b4e-7c1d-9f00-0000000000a2","mode":"exclusive","headCount":1,"currency":"INR","basis":"per_slot","standardMinor":"50000","weekendMinor":null,"peak":null,"depositMinor":"100000","rulesText":"Non-marking shoes only","cancellation":[{"hoursBefore":24,"refundPercent":100},{"hoursBefore":0,"refundPercent":0}],"slots":[["2026-11-23T03:30:00.000Z","2026-11-23T04:30:00.000Z","50000"],["2026-11-23T04:30:00.000Z","2026-11-23T05:30:00.000Z","50000"]],"charge":{"feeMinor":"100000","taxRateBp":1800,"taxMinor":"18000","roundOffEnabled":true,"roundOffMinor":"0","depositMinor":"100000","totalMinor":"218000","chargeHeadId":"0193a1c2-7b4e-7c1d-9f00-0000000000c1","hsnSac":"999652","lineDescription":"Amenity booking","collectingEntityId":"0193a1c2-7b4e-7c1d-9f00-0000000000e1"}}';

describe('OQ-229 / BR-BKG-08 the charge snapshot a hold stores', () => {
  it('OQ-229: a priced paid charge gives every snapshot field named in the I6 plan', () => {
    expect(snapshotOf(charge())).toEqual({
      chargeHeadId: HEAD,
      taxRateBp: 1800,
      hsnSac: '999652',
      lineDescription: 'Amenity booking',
      roundOffEnabled: true,
      collectingEntityId: ENTITY,
      feeMinor: 100_000n,
      taxMinor: 18_000n,
      depositMinor: 100_000n,
      roundOffMinor: 0n,
      totalMinor: 218_000n,
    } satisfies BookingChargeSnapshot);
  });

  it('OQ-11: a deposit-only charge has no head, no rate, no HSN/SAC and no line description, and keeps the entity', () => {
    const s = snapshotOf(
      charge({
        chargeHeadId: null,
        taxRateBp: 0,
        fee: null,
        taxMinor: 0n,
        roundOffMinor: 0n,
        totalMinor: 100_000n,
      }),
      0n,
      100_000n,
      null,
    );
    expect(s).toMatchObject({
      chargeHeadId: null,
      taxRateBp: 0,
      hsnSac: null,
      lineDescription: null,
      feeMinor: 0n,
      taxMinor: 0n,
      totalMinor: 100_000n,
      collectingEntityId: ENTITY,
    });
  });

  it('BR-MNY-02: a negative round-off is kept as priced (its own line) and the total includes it', () => {
    const s = snapshotOf(
      charge({
        fee: { amountMinor: 50_010n, taxMinor: 9_002n, hsnSac: null, description: 'Hall' },
        depositMinor: 0n,
        taxMinor: 9_002n,
        roundOffMinor: -12n,
        totalMinor: 59_000n,
      }),
      50_010n,
      0n,
    );
    expect(s).toMatchObject({ roundOffMinor: -12n, totalMinor: 59_000n, hsnSac: null, lineDescription: 'Hall' });
  });

  it('BKG-02: a free selection has no snapshot (nothing to post)', () => {
    const r = bookingChargeSnapshot({
      feeMinor: 0n,
      depositMinor: 0n,
      chargeHeadId: null,
      charge: charge({
        chargeHeadId: null,
        taxRateBp: 0,
        collectingEntityId: null,
        fee: null,
        depositMinor: 0n,
        taxMinor: 0n,
        roundOffEnabled: false,
        totalMinor: 0n,
      }),
    });
    expect(r).toEqual({ ok: true, value: null });
  });

  it.each<[string, Partial<BookingChargeFacts>, { fee?: bigint; deposit?: bigint; head?: string | null }]>([
    ['the fee priced differs from the quote', {}, { fee: 100_001n }],
    ['the deposit priced differs from the quote', { depositMinor: 99_999n, totalMinor: 217_999n }, {}],
    ['the head priced is not the rule head', { chargeHeadId: ENTITY }, {}],
    ['a paid charge without a collecting entity', { collectingEntityId: null }, {}],
    ['the total is not fee + tax + deposit + round-off', { totalMinor: 218_001n }, {}],
    ['the tax is not the fee line tax', { taxMinor: 18_001n, totalMinor: 218_001n }, {}],
    ['a round-off while round-off is off', { roundOffEnabled: false, roundOffMinor: 1n, totalMinor: 218_001n }, {}],
    ['a rate outside 0 to 10000 basis points', { taxRateBp: 10_001 }, {}],
    ['a fractional rate', { taxRateBp: 18.5 }, {}],
    ['a currency other than INR', { currency: 'USD' }, {}],
    ['a fee without its priced line', { fee: null }, {}],
    ['a priced fee line for a zero fee', {}, { fee: 0n }],
  ])('OQ-208 / F6: the snapshot is refused (BOOKING_CHARGE_INVARIANT) when %s', (_name, over, input) => {
    const r = bookingChargeSnapshot({
      feeMinor: input.fee ?? 100_000n,
      depositMinor: input.deposit ?? 100_000n,
      chargeHeadId: input.head === undefined ? HEAD : input.head,
      charge: charge(over),
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('BOOKING_CHARGE_INVARIANT');
  });

  it('OQ-208: a free selection that Receivables priced with money is refused', () => {
    const r = bookingChargeSnapshot({ feeMinor: 0n, depositMinor: 0n, chargeHeadId: null, charge: charge() });
    expect(r.ok).toBe(false);
  });
});

describe('BKG-02 the quote shows the charge Receivables priced', () => {
  it('BKG-02: tax, round-off and total come from the charge; the tax line carries the tax; the deposit stays untaxed', () => {
    const r = chargeQuote(quoteOf(paidPrices), snapshotOf(charge({ roundOffMinor: 0n })));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toMatchObject({
      feeMinor: 100_000n,
      taxMinor: 18_000n,
      depositMinor: 100_000n,
      roundOffMinor: 0n,
      totalMinor: 218_000n,
      requiresPayment: true,
      termsVersion: 2,
    });
    expect(r.value.lines).toEqual([
      { code: 'fee', amountMinor: 100_000n, description: 'Booking fee' },
      { code: 'tax', amountMinor: 18_000n, description: 'Tax' },
      { code: 'deposit', amountMinor: 100_000n, description: 'Refundable deposit' },
    ]);
    expect(r.value.charge?.taxRateBp).toBe(1800);
  });

  it('BKG-02 / BR-MNY-02: a round-off is reported on its own and included in the total', () => {
    const r = chargeQuote(
      quoteOf(paidPrices),
      snapshotOf(charge({ fee: { ...charge().fee!, taxMinor: 18_009n }, taxMinor: 18_009n, roundOffMinor: -9n })),
    );
    expect(r.ok && r.value.roundOffMinor).toBe(-9n);
    expect(r.ok && r.value.totalMinor).toBe(218_000n);
  });

  it('BKG-02: a free quote is unchanged: no charge, no round-off, the I3 terms v1 byte for byte', () => {
    const q = quoteOf(freePrices);
    const r = chargeQuote(q, null);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toMatchObject({ taxMinor: 0n, totalMinor: 0n, roundOffMinor: 0n, charge: null, termsVersion: 1 });
    expect(r.value.canonicalTerms).toBe(q.canonicalTerms);
    expect(r.value.canonicalTerms).toBe(V1_FREE);
  });

  it('OQ-208 / F6: a paid quote without a priced charge, or a free quote with one, is refused (BOOKING_CHARGE_INVARIANT)', () => {
    const missing = chargeQuote(quoteOf(paidPrices), null);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('BOOKING_CHARGE_INVARIANT');
    const extra = chargeQuote(quoteOf(freePrices), snapshotOf(charge()));
    expect(extra.ok).toBe(false);
  });

  it('OQ-208 / F6: a snapshot priced for another fee or deposit than the quote is refused (BOOKING_CHARGE_INVARIANT)', () => {
    const r = chargeQuote(
      quoteOf(paidPrices),
      snapshotOf(
        charge({
          fee: { ...charge().fee!, amountMinor: 50_000n, taxMinor: 9_000n },
          taxMinor: 9_000n,
          totalMinor: 159_000n,
        }),
        50_000n,
      ),
    );
    expect(r.ok).toBe(false);
  });
});

describe('BKG-02 terms hash v2: the accepted terms cover the charge facts', () => {
  it('BKG-02: the I3 terms v1 of the fixtures are unchanged (fixed vectors)', () => {
    expect(quoteOf(paidPrices).canonicalTerms).toBe(V1_PAID);
    expect(quoteOf(freePrices).canonicalTerms).toBe(V1_FREE);
  });

  it('BKG-02: terms v2 of a paid quote is the fixed vector (v1 terms less the I3 money, plus the charge facts)', () => {
    const r = chargeQuote(quoteOf(paidPrices), snapshotOf(charge()));
    expect(r.ok && r.value.canonicalTerms).toBe(V2_PAID);
    const direct = canonicalTermsV2(V1_PAID, snapshotOf(charge()));
    expect(direct).toEqual({ ok: true, value: V2_PAID });
  });

  it('BKG-02: terms v2 is deterministic: the same quote and charge give the same text', () => {
    const a = chargeQuote(quoteOf(paidPrices), snapshotOf(charge()));
    const b = chargeQuote(quoteOf(paidPrices), snapshotOf(charge()));
    expect(a.ok && b.ok && a.value.canonicalTerms === b.value.canonicalTerms).toBe(true);
  });

  it.each<[string, Partial<BookingChargeFacts>]>([
    [
      'the tax rate',
      { taxRateBp: 500, fee: { ...charge().fee!, taxMinor: 5_000n }, taxMinor: 5_000n, totalMinor: 205_000n },
    ],
    ['the round-off', { roundOffMinor: 30n, totalMinor: 218_030n }],
    ['the head', { chargeHeadId: '0193a1c2-7b4e-7c1d-9f00-0000000000c2' }],
    ['the HSN/SAC', { fee: { ...charge().fee!, hsnSac: '999653' } }],
    ['the collecting entity', { collectingEntityId: '0193a1c2-7b4e-7c1d-9f00-0000000000e2' }],
    // F3 (contract-tester m3, architect m6): the line description the invoice carries and the round-off setting.
    ['the line description (a renamed head)', { fee: { ...charge().fee!, description: 'Banquet booking' } }],
    ['the round-off setting (round-off 0 either way)', { roundOffEnabled: false }],
  ])('BKG-02 / F3: a change of %s changes terms v2', (_name, over) => {
    const head = over.chargeHeadId ?? HEAD;
    const changed = chargeQuote(quoteOf(paidPrices), snapshotOf(charge(over), 100_000n, 100_000n, head));
    const base = chargeQuote(quoteOf(paidPrices), snapshotOf(charge()));
    expect(changed.ok && base.ok).toBe(true);
    // F3: compared with the text the same code gives the unchanged charge (not only the pinned vector).
    if (changed.ok && base.ok) expect(changed.value.canonicalTerms).not.toBe(base.value.canonicalTerms);
  });

  it('BKG-02: v2 never equals v1 for the same selection, so a v1 hash cannot be accepted for a paid quote', () => {
    const r = chargeQuote(quoteOf(paidPrices), snapshotOf(charge()));
    expect(r.ok && r.value.canonicalTerms).not.toBe(V1_PAID);
  });

  it('BKG-02: terms v2 is built only on terms v1 text', () => {
    expect(canonicalTermsV2('{"v":2}', snapshotOf(charge())).ok).toBe(false);
    expect(canonicalTermsV2('not json', snapshotOf(charge())).ok).toBe(false);
  });
});

describe('F7 / BR-MNY-02 the snapshot builder takes whole-rupee round-off only', () => {
  it.each([50n, -49n])(
    'BR-MNY-02 / F7 / OQ-257: a round-off of %s paise is kept (bound -49..+50, as migration 0095)',
    (roundOffMinor) => {
      const r = bookingChargeSnapshot({
        feeMinor: 100_000n,
        depositMinor: 100_000n,
        chargeHeadId: HEAD,
        charge: charge({ roundOffMinor, totalMinor: 218_000n + roundOffMinor }),
      });
      expect(r.ok && r.value?.roundOffMinor).toBe(roundOffMinor);
    },
  );

  it.each([51n, -50n, -51n, 100n])(
    'BR-MNY-02 / F7: a round-off of %s paise (more than half a rupee) is refused (BOOKING_CHARGE_INVARIANT)',
    (roundOffMinor) => {
      const r = bookingChargeSnapshot({
        feeMinor: 100_000n,
        depositMinor: 100_000n,
        chargeHeadId: HEAD,
        charge: charge({ roundOffMinor, totalMinor: 218_000n + roundOffMinor }),
      });
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error.code).toBe('BOOKING_CHARGE_INVARIANT');
        expect(r.error.details).toEqual([expect.objectContaining({ field: 'roundOff' })]);
      }
    },
  );
});

describe('F9 the quote never states an amount its schema refuses', () => {
  const pricesOf = (standardMinor: bigint, depositMinor: bigint): PriceTable => ({
    ...paidPrices,
    standardMinor,
    depositMinor,
  });
  const quoteFor = (prices: PriceTable) =>
    quoteBooking({
      amenity: court,
      prices,
      policy: DEFAULT_CANCELLATION_TIERS,
      slots: [GRID[0]!, GRID[1]!],
      headCount: 1,
      zone: KOLKATA,
    });

  it('F9: the largest amount a quote states is 9,999,999,999 paise (the documented 10-digit pattern)', () => {
    expect(MAX_QUOTE_MINOR).toBe(9_999_999_999n);
  });

  it('F9: a fee plus deposit at the limit is quoted; one paisa more is 422 BOOKING_AMOUNT_TOO_LARGE', () => {
    // Two slots of 4,999,999,999 paise and a deposit of 1 paisa: fee + deposit = 9,999,999,999.
    expect(quoteFor(pricesOf(4_999_999_999n, 1n)).ok).toBe(true);
    const over = quoteFor(pricesOf(4_999_999_999n, 2n));
    expect(over.ok).toBe(false);
    if (!over.ok) {
      expect(over.error.code).toBe('BOOKING_AMOUNT_TOO_LARGE');
      expect(over.error.details).toEqual([expect.objectContaining({ field: 'total' })]);
    }
  });

  it('F9: a priced total above the limit (tax included) is 422 BOOKING_AMOUNT_TOO_LARGE; at the limit it is quoted', () => {
    const q = quoteFor(pricesOf(2_500_000_000n, 0n));
    if (!q.ok) throw new Error('fixture');
    const snap = (taxMinor: bigint) =>
      snapshotOf(
        charge({
          fee: { ...charge().fee!, amountMinor: 5_000_000_000n, taxMinor },
          depositMinor: 0n,
          taxMinor,
          totalMinor: 5_000_000_000n + taxMinor,
        }),
        5_000_000_000n,
        0n,
      );
    expect(chargeQuote(q.value, snap(4_999_999_999n)).ok).toBe(true);
    const over = chargeQuote(q.value, snap(5_000_000_000n));
    expect(over.ok).toBe(false);
    if (!over.ok) expect(over.error.code).toBe('BOOKING_AMOUNT_TOO_LARGE');
  });
});

describe('F8 the interim paid refusal states the snapshot total', () => {
  it('OQ-40 / F8: PAID_BOOKING_NOT_AVAILABLE carries the total given (round-off included), never a recomputed one', () => {
    const r = createBooking({
      id: '0193a1c2-7b4e-7c1d-9f00-0000000000f1',
      tenantId: '0193a1c2-7b4e-7c1d-9f00-0000000000f2',
      propertyId: '0193a1c2-7b4e-7c1d-9f00-0000000000f3',
      amenityId: court.id,
      unitId: null,
      memberId: '0193a1c2-7b4e-7c1d-9f00-0000000000f4',
      startsAt: GRID[0]!.startsAt,
      endsAt: GRID[0]!.endsAt,
      blockedUntil: GRID[0]!.blockedUntil,
      headCount: 1,
      exclusive: true,
      approvalMode: 'auto_confirm',
      feeMinor: 100_050n,
      taxMinor: 18_009n,
      depositMinor: 0n,
      totalMinor: 118_100n,
      currency: 'INR',
      termsHash: 'a'.repeat(64),
      canonicalTerms: '{}',
      cancellationTiers: DEFAULT_CANCELLATION_TIERS,
      amenitySnapshot: { mode: 'exclusive', slotMinutes: 60, bufferMinutes: 0, approvalMode: 'auto_confirm' },
      createdByKind: 'consumer',
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('PAID_BOOKING_NOT_AVAILABLE');
      expect(r.error.details).toEqual([{ totalMinor: '118100' }]);
    }
  });
});
