import { parseLocalDate } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { rekeyPlan, type RekeySeries } from './series-years';

const d = parseLocalDate;
const MONTHS = Array.from({ length: 12 }, (_, i) => i + 1);
const row = (id: string, entityId: string, financialYear: number): RekeySeries => ({ id, entityId, financialYear });

describe('ADM-04 / OQ-68 the years of unused series after a start-month change', () => {
  it('ADM-04: 15 February 2027 is in 2026 with an April start and in 2027 with a January one; open years keep their order', () => {
    const plan = rekeyPlan({
      today: d('2027-02-15'),
      fromMonth: 4,
      toMonth: 1,
      entities: [{ id: 'a', effectiveFrom: d('2024-04-01') }],
      series: [row('current', 'a', 2026), row('next', 'a', 2027)],
    });
    expect(plan).toEqual([
      { id: 'next', entityId: 'a', from: 2027, to: 2028 },
      { id: 'current', entityId: 'a', from: 2026, to: 2027 },
    ]);
  });

  it('OQ-66: an entity that starts later moves by its own date', () => {
    const plan = rekeyPlan({
      today: d('2027-03-31'),
      fromMonth: 4,
      toMonth: 1,
      entities: [
        { id: 'a', effectiveFrom: d('2024-04-01') },
        { id: 'b', effectiveFrom: d('2027-04-01') },
      ],
      series: [row('a1', 'a', 2026), row('b1', 'b', 2027)],
    });
    expect(plan).toEqual([{ id: 'a1', entityId: 'a', from: 2026, to: 2027 }]);
  });

  it.each(MONTHS)(
    'BR-MNY-05: from start month %i to every other, no step lands on a year of the same entity that is still taken',
    (fromMonth) => {
      for (const toMonth of MONTHS)
        for (const month of MONTHS) {
          const years = new Map([2025, 2026, 2027, 2028].map((y) => [String(y), y]));
          const plan = rekeyPlan({
            today: d(`2027-${String(month).padStart(2, '0')}-15`),
            fromMonth,
            toMonth,
            entities: [{ id: 'a', effectiveFrom: d('2024-01-01') }],
            series: [...years].map(([id, y]) => row(id, 'a', y)),
          });
          for (const step of plan) {
            expect([...years.values()]).not.toContain(step.to);
            years.set(step.id, step.to);
          }
          const result = [...years.values()];
          expect(result).toEqual([...result].sort((a, b) => a - b));
        }
    },
  );
});
