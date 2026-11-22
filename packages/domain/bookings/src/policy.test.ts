import { describe, expect, it } from 'vitest';
import { DEFAULT_CANCELLATION_TIERS, refundPercentFor, validateCancellationTiers } from './policy';

describe('AMN-08 cancellation policy tiers', () => {
  it('AMN-08: the default policy refunds in full 24 hours or more before start and nothing after', () => {
    expect(DEFAULT_CANCELLATION_TIERS).toEqual([
      { hoursBefore: 24, refundPercent: 100 },
      { hoursBefore: 0, refundPercent: 0 },
    ]);
  });

  it('AMN-08: tiers are validated and returned ordered from the most hours before start', () => {
    const r = validateCancellationTiers([
      { hoursBefore: 0, refundPercent: 0 },
      { hoursBefore: 48, refundPercent: 100 },
      { hoursBefore: 12, refundPercent: 50 },
    ]);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.map((t) => t.hoursBefore)).toEqual([48, 12, 0]);
  });

  it('AMN-08: a policy needs at least one tier and at most ten', () => {
    expect(validateCancellationTiers([]).ok).toBe(false);
    expect(
      validateCancellationTiers(Array.from({ length: 11 }, (_, i) => ({ hoursBefore: i, refundPercent: 0 }))).ok,
    ).toBe(false);
  });

  it('AMN-08: hours and percentages have valid ranges and hours are unique', () => {
    expect(validateCancellationTiers([{ hoursBefore: -1, refundPercent: 100 }]).ok).toBe(false);
    expect(validateCancellationTiers([{ hoursBefore: 8761, refundPercent: 100 }]).ok).toBe(false);
    expect(validateCancellationTiers([{ hoursBefore: 24, refundPercent: 101 }]).ok).toBe(false);
    expect(validateCancellationTiers([{ hoursBefore: 24, refundPercent: 1.5 }]).ok).toBe(false);
    expect(
      validateCancellationTiers([
        { hoursBefore: 24, refundPercent: 100 },
        { hoursBefore: 24, refundPercent: 50 },
      ]).ok,
    ).toBe(false);
  });

  it('AMN-08: a refund percentage cannot rise as the cancellation gets later', () => {
    const r = validateCancellationTiers([
      { hoursBefore: 48, refundPercent: 50 },
      { hoursBefore: 12, refundPercent: 100 },
    ]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('VALIDATION_FAILED');
  });

  it('AMN-08: the refund percentage is the tier reached by the notice given; no tier reached means 0', () => {
    const tiers = validateCancellationTiers([
      { hoursBefore: 48, refundPercent: 100 },
      { hoursBefore: 12, refundPercent: 50 },
    ]);
    if (!tiers.ok) throw new Error('fixture');
    expect(refundPercentFor(tiers.value, 60)).toBe(100);
    expect(refundPercentFor(tiers.value, 48)).toBe(100);
    expect(refundPercentFor(tiers.value, 30)).toBe(50);
    expect(refundPercentFor(tiers.value, 11)).toBe(0);
  });
});
