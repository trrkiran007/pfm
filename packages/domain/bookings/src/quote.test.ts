import { parseLocalDate } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { DEFAULT_CANCELLATION_TIERS } from './policy';
import { quoteBooking, selectSlots, type QuoteAmenity } from './quote';
import { slotGrid } from './slots';
import type { PriceTable } from './pricing';

const KOLKATA = 'Asia/Kolkata';
const DAY = parseLocalDate('2026-11-23');
const GRID = slotGrid([DAY], [{ weekday: 1, openMinute: 9 * 60, closeMinute: 13 * 60 }], 60, 0, KOLKATA);
const at = (i: number) => GRID[i]!.startsAt;

const court: QuoteAmenity = {
  id: '0193a1c2-7b4e-7c1d-9f00-0000000000a2',
  mode: 'exclusive',
  capacity: 1,
  slotMinutes: 60,
  rulesText: 'Non-marking shoes only',
};

const paid: PriceTable = {
  basis: 'per_slot',
  standardMinor: 50_000n,
  peak: null,
  weekendMinor: null,
  depositMinor: 100_000n,
  currency: 'INR',
};

function quote(over: Partial<Parameters<typeof quoteBooking>[0]> = {}) {
  const r = quoteBooking({
    amenity: court,
    prices: paid,
    policy: DEFAULT_CANCELLATION_TIERS,
    slots: [GRID[0]!, GRID[1]!],
    headCount: 1,
    zone: KOLKATA,
    ...over,
  });
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  return r.value;
}

describe('BKG-01 selecting one or more consecutive slots', () => {
  it('BKG-01: consecutive grid starts are selected and returned in time order', () => {
    const r = selectSlots(GRID, [at(1), at(0)]);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.map((s) => s.startsAt.getTime())).toEqual([at(0).getTime(), at(1).getTime()]);
  });

  it('BKG-01: a start that is not on the grid is refused as SLOT_UNAVAILABLE', () => {
    const r = selectSlots(GRID, [new Date(at(0).getTime() + 15 * 60_000)]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('SLOT_UNAVAILABLE');
  });

  it('BKG-01: non-consecutive slots are refused (a gap is not one booking)', () => {
    const r = selectSlots(GRID, [at(0), at(2)]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('SLOT_UNAVAILABLE');
  });

  it('BKG-01: duplicates and an empty selection are refused', () => {
    expect(selectSlots(GRID, [at(0), at(0)]).ok).toBe(false);
    const empty = selectSlots(GRID, []);
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.error.code).toBe('VALIDATION_FAILED');
  });
});

describe('BKG-02 quote before booking', () => {
  it('BKG-02: the quote shows fee, zero tax and refundable deposit, and the total is their sum', () => {
    const q = quote();
    expect(q.feeMinor).toBe(100_000n); // two per-slot charges
    expect(q.taxMinor).toBe(0n); // charge heads and tax rates arrive with I4
    expect(q.depositMinor).toBe(100_000n); // once per booking, not per slot
    expect(q.totalMinor).toBe(200_000n);
    expect(q.lines.map((l) => [l.code, l.amountMinor])).toEqual([
      ['fee', 100_000n],
      ['tax', 0n],
      ['deposit', 100_000n],
    ]);
    expect(q.currency).toBe('INR');
  });

  it('BKG-02: the quote carries the rules text and the cancellation tiers it was priced with', () => {
    const q = quote();
    expect(q.rulesText).toBe('Non-marking shoes only');
    expect(q.cancellationPolicy).toEqual(DEFAULT_CANCELLATION_TIERS);
  });

  it('AMN-04: a non-zero quote reports that payment is required; a free quote does not', () => {
    expect(quote().requiresPayment).toBe(true);
    const free = quote({ prices: { ...paid, basis: 'free', standardMinor: 0n, depositMinor: 0n } });
    expect(free.requiresPayment).toBe(false);
    expect(free.totalMinor).toBe(0n);
  });

  it('AMN-04: a per-head rate multiplies by the head count of a shared amenity', () => {
    const pool: QuoteAmenity = { ...court, id: '0193a1c2-7b4e-7c1d-9f00-0000000000a3', mode: 'shared', capacity: 20 };
    const q = quote({
      amenity: pool,
      prices: { ...paid, basis: 'per_head', standardMinor: 10_000n, depositMinor: 0n },
      slots: [GRID[0]!],
      headCount: 4,
    });
    expect(q.feeMinor).toBe(40_000n);
  });

  it('BR-BKG-02: a shared head count must be between 1 and the capacity; an exclusive head count must be 1', () => {
    const pool: QuoteAmenity = { ...court, mode: 'shared', capacity: 20 };
    expect(quote({ amenity: pool, headCount: 20 }).totalMinor).toBeGreaterThan(0n);
    const over = quoteBooking({
      amenity: pool,
      prices: paid,
      policy: DEFAULT_CANCELLATION_TIERS,
      slots: [GRID[0]!],
      headCount: 21,
      zone: KOLKATA,
    });
    expect(over.ok).toBe(false);
    const zero = quoteBooking({
      amenity: pool,
      prices: paid,
      policy: DEFAULT_CANCELLATION_TIERS,
      slots: [GRID[0]!],
      headCount: 0,
      zone: KOLKATA,
    });
    expect(zero.ok).toBe(false);
    const exclusive = quoteBooking({
      amenity: court,
      prices: paid,
      policy: DEFAULT_CANCELLATION_TIERS,
      slots: [GRID[0]!],
      headCount: 2,
      zone: KOLKATA,
    });
    expect(exclusive.ok).toBe(false);
  });

  it('AMN-04: peak and weekend rates apply per slot in the property timezone', () => {
    const t: PriceTable = {
      ...paid,
      depositMinor: 0n,
      peak: { weekdays: [1], fromMinute: 9 * 60, toMinute: 10 * 60, amountMinor: 80_000n },
      weekendMinor: 70_000n,
    };
    const q = quote({ prices: t, slots: [GRID[0]!, GRID[1]!] });
    expect(q.slotCharges.map((c) => [c.rateKind, c.amountMinor])).toEqual([
      ['peak', 80_000n],
      ['standard', 50_000n],
    ]);
  });

  it('AMN-04: a per-hour charge for a one-hour slot is the rate itself (no rounding)', () => {
    const q = quote({
      prices: { ...paid, basis: 'per_hour', standardMinor: 1_001n, depositMinor: 0n },
      slots: [GRID[0]!],
    });
    expect(q.feeMinor).toBe(1_001n);
  });

  it('BKG-02: the terms hash input is deterministic and changes with price, rules text or policy', () => {
    const a = quote().canonicalTerms;
    expect(quote().canonicalTerms).toBe(a);
    expect(quote({ prices: { ...paid, standardMinor: 50_001n } }).canonicalTerms).not.toBe(a);
    expect(quote({ amenity: { ...court, rulesText: 'Changed' } }).canonicalTerms).not.toBe(a);
    expect(quote({ policy: [{ hoursBefore: 0, refundPercent: 0 }] }).canonicalTerms).not.toBe(a);
  });

  it('BKG-02: a quote over unknown inputs is refused: an empty slot list', () => {
    const r = quoteBooking({
      amenity: court,
      prices: paid,
      policy: DEFAULT_CANCELLATION_TIERS,
      slots: [],
      headCount: 1,
      zone: KOLKATA,
    });
    expect(r.ok).toBe(false);
  });
});
