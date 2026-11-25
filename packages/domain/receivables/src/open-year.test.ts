import { parseLocalDate } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { planOpenYear } from './open-year';

const plan = (over: Partial<Parameters<typeof planOpenYear>[0]> = {}) =>
  planOpenYear({
    requested: 2027,
    today: parseLocalDate('2027-02-15'),
    startMonth: 4,
    period: { effectiveFrom: parseLocalDate('2024-04-01'), effectiveTo: null },
    cancelled: false,
    series: [
      { financialYear: 2024, prefix: 'OLD' },
      { financialYear: 2025, prefix: 'INV' },
    ],
    ...over,
  });

describe('OQ-84 which financial year can be opened, and with which prefix', () => {
  it.each([2026, 2027])('OQ-84: the current and the next year (%i) open with the latest prefix', (requested) => {
    expect(plan({ requested })).toEqual({ ok: true, value: { prefix: 'INV' } });
  });
  it.each([2024, 2025, 2028, 2999])('OQ-84: %i is neither current nor next: VALIDATION_FAILED', (requested) => {
    const r = plan({ requested });
    expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
  });
  it('OQ-84: a year that exists is CONFLICT on financialYear', () => {
    const r = plan({ series: [{ financialYear: 2027, prefix: 'INV' }] });
    expect(!r.ok && r.error).toMatchObject({ code: 'CONFLICT', details: [{ field: 'financialYear' }] });
  });
  it('OQ-84: an entity that ends as the year begins, or is cancelled, is INVALID_STATE', () => {
    const period = { effectiveFrom: parseLocalDate('2024-04-01'), effectiveTo: parseLocalDate('2027-04-01') };
    const ended = plan({ period });
    expect(!ended.ok && ended.error.code).toBe('INVALID_STATE');
    const cancelled = plan({ cancelled: true });
    expect(!cancelled.ok && cancelled.error.code).toBe('INVALID_STATE');
  });
  it('OQ-84: without a series of the kind there is no prefix to carry: INVALID_STATE', () => {
    const r = plan({ series: [] });
    expect(!r.ok && r.error.code).toBe('INVALID_STATE');
  });
});
