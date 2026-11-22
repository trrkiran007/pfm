import { describe, expect, it } from 'vitest';
import { defaultPriceTable, slotCharge, selectRate, validatePriceTable, type PriceTable } from './pricing';

const paid: PriceTable = {
  basis: 'per_slot',
  standardMinor: 50_000n,
  peak: null,
  weekendMinor: null,
  depositMinor: 0n,
  currency: 'INR',
};

describe('AMN-04 price rules are stored and validated', () => {
  it('AMN-04: a free amenity has no rates and no peak or weekend rates', () => {
    expect(defaultPriceTable()).toMatchObject({ basis: 'free', standardMinor: 0n, peak: null, weekendMinor: null });
    expect(validatePriceTable({ ...defaultPriceTable(), standardMinor: 100n }).ok).toBe(false);
  });

  it('AMN-04: a paid amenity needs a positive standard rate in integer paise', () => {
    expect(validatePriceTable(paid).ok).toBe(true);
    expect(validatePriceTable({ ...paid, standardMinor: 0n }).ok).toBe(false);
    expect(validatePriceTable({ ...paid, standardMinor: -1n }).ok).toBe(false);
  });

  it('AMN-04: the basis is free, per_slot, per_hour or per_head', () => {
    expect(validatePriceTable({ ...paid, basis: 'per_hour' }).ok).toBe(true);
    expect(validatePriceTable({ ...paid, basis: 'per_head' }).ok).toBe(true);
    expect(validatePriceTable({ ...paid, basis: 'per_day' as never }).ok).toBe(false);
  });

  it('AMN-04: a peak window has weekdays, a start before its end and an amount', () => {
    const ok = validatePriceTable({
      ...paid,
      peak: { weekdays: [5, 6, 7], fromMinute: 18 * 60, toMinute: 22 * 60, amountMinor: 80_000n },
    });
    expect(ok.ok).toBe(true);
    expect(
      validatePriceTable({
        ...paid,
        peak: { weekdays: [], fromMinute: 18 * 60, toMinute: 22 * 60, amountMinor: 1n },
      }).ok,
    ).toBe(false);
    expect(
      validatePriceTable({
        ...paid,
        peak: { weekdays: [1], fromMinute: 22 * 60, toMinute: 18 * 60, amountMinor: 1n },
      }).ok,
    ).toBe(false);
  });

  it('AMN-04: the optional deposit is refundable and stored as paise; it cannot be negative', () => {
    expect(validatePriceTable({ ...paid, depositMinor: 500_000n }).ok).toBe(true);
    expect(validatePriceTable({ ...paid, depositMinor: -1n }).ok).toBe(false);
  });

  it('AMN-04: the rate applied to a slot is peak in the peak window, weekend on Sat and Sun, otherwise standard', () => {
    const t: PriceTable = {
      ...paid,
      weekendMinor: 70_000n,
      peak: { weekdays: [1, 2, 3, 4, 5], fromMinute: 18 * 60, toMinute: 22 * 60, amountMinor: 80_000n },
    };
    expect(selectRate(t, { weekday: 2, minuteOfDay: 19 * 60 })).toEqual({ kind: 'peak', amountMinor: 80_000n });
    expect(selectRate(t, { weekday: 2, minuteOfDay: 10 * 60 })).toEqual({ kind: 'standard', amountMinor: 50_000n });
    expect(selectRate(t, { weekday: 6, minuteOfDay: 10 * 60 })).toEqual({ kind: 'weekend', amountMinor: 70_000n });
    // A weekend slot inside the peak window takes the peak rate.
    expect(selectRate({ ...t, peak: { ...t.peak!, weekdays: [6] } }, { weekday: 6, minuteOfDay: 19 * 60 })).toEqual({
      kind: 'peak',
      amountMinor: 80_000n,
    });
    expect(selectRate(t, { weekday: 2, minuteOfDay: 22 * 60 })).toEqual({ kind: 'standard', amountMinor: 50_000n });
  });
});

describe('AMN-04 slot charge in integer paise', () => {
  it('AMN-04: per slot charges the rate once; per head multiplies by the head count', () => {
    expect(slotCharge({ ...paid, basis: 'per_slot' }, 60, 3, 50_000n)).toBe(50_000n);
    expect(slotCharge({ ...paid, basis: 'per_head' }, 60, 3, 50_000n)).toBe(150_000n);
  });

  it('AMN-04: per hour prorates the rate to the slot length, rounded half-up to the paisa', () => {
    expect(slotCharge({ ...paid, basis: 'per_hour' }, 60, 1, 50_000n)).toBe(50_000n);
    expect(slotCharge({ ...paid, basis: 'per_hour' }, 30, 1, 50_000n)).toBe(25_000n);
    // 1000 paise for 20 minutes = 333.33 paise, rounded to 333.
    expect(slotCharge({ ...paid, basis: 'per_hour' }, 20, 1, 1_000n)).toBe(333n);
    // 1001 paise for 45 minutes = 750.75 paise, rounded half-up to 751.
    expect(slotCharge({ ...paid, basis: 'per_hour' }, 45, 1, 1_001n)).toBe(751n);
  });

  it('AMN-04: a free slot is never charged', () => {
    expect(slotCharge(defaultPriceTable(), 60, 2, 0n)).toBe(0n);
  });
});
