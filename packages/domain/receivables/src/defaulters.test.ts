import { parseLocalDate } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { defaulterDueDateCutoff, isOverdueByAtLeast } from './index';

/**
 * I7 slice 7 (COM-04, OQ-327, BR-BIL-06): the defaulters audience of an announcement. An invoice is overdue from the day after its
 * due date (isOverdue), so on the property's day `today` it is `today - dueDate` days overdue; a defaulter "at least N days
 * overdue" holds an open invoice due on or before `today - N`. N is a whole number of days, at least 1 (1 is exactly isOverdue).
 */
describe('OQ-327 / BR-BIL-06 defaulters by the minimum days overdue', () => {
  const today = parseLocalDate('2026-12-14');

  it('OQ-327: the cutoff is today minus the minimum days (month and year ends)', () => {
    expect(defaulterDueDateCutoff(today, 1)).toBe('2026-12-13');
    expect(defaulterDueDateCutoff(today, 14)).toBe('2026-11-30');
    expect(defaulterDueDateCutoff(parseLocalDate('2027-01-01'), 1)).toBe('2026-12-31');
  });

  it('OQ-327: the minimum is a whole number of days, at least 1', () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) expect(() => defaulterDueDateCutoff(today, bad)).toThrow(RangeError);
  });

  it('OQ-327: at the boundary: due exactly N days ago is included, one day later is not', () => {
    expect(isOverdueByAtLeast(parseLocalDate('2026-12-04'), today, 'posted', 10)).toBe(true);
    expect(isOverdueByAtLeast(parseLocalDate('2026-12-05'), today, 'posted', 10)).toBe(false);
  });

  it('BR-BIL-06: with 1 day it is exactly isOverdue: not on the due date, from the day after', () => {
    expect(isOverdueByAtLeast(today, today, 'posted', 1)).toBe(false);
    expect(isOverdueByAtLeast(parseLocalDate('2026-12-13'), today, 'partially_paid', 1)).toBe(true);
  });

  it('BR-BIL-06: a paid, cancelled or draft invoice is never a defaulter', () => {
    for (const state of ['paid', 'cancelled', 'draft'] as const)
      expect(isOverdueByAtLeast(parseLocalDate('2026-01-01'), today, state, 1)).toBe(false);
  });
});
