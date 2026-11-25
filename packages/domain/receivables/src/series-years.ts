import type { LocalDate } from '@propsquare/shared-kernel';
import { initialSeriesYear } from './number-series';

/** An unused series as the start-month change needs it. */
export interface RekeySeries {
  readonly id: string;
  readonly entityId: string;
  readonly financialYear: number;
}

export interface RekeyStep {
  readonly id: string;
  readonly entityId: string;
  readonly from: number;
  readonly to: number;
}

/**
 * M3 / OQ-68 / OQ-66: the years of the unused series under a new start month. Each entity moves by the difference
 * between its current year (the year of the later of its start date and today) under the new and under the old start,
 * so several open years keep their order and their distance and never land on one another.
 *
 * All moves of one change have the same direction (an earlier start month can only raise a year, a later one only
 * lower it), so the steps are ordered from the far end: applied one at a time, each lands on a year already vacated,
 * as the non-deferrable series key and prefix index require.
 */
export function rekeyPlan(input: {
  today: LocalDate;
  fromMonth: number;
  toMonth: number;
  entities: readonly { readonly id: string; readonly effectiveFrom: LocalDate }[];
  series: readonly RekeySeries[];
}): RekeyStep[] {
  const { today, fromMonth, toMonth } = input;
  const shift = new Map<string, number>();
  for (const { id, effectiveFrom } of input.entities) {
    const yearUnder = (financialYearStartMonth: number) =>
      initialSeriesYear({ effectiveFrom, today, financialYearStartMonth });
    shift.set(id, yearUnder(toMonth) - yearUnder(fromMonth));
  }
  const raises = toMonth < fromMonth;
  return input.series
    .map((s) => ({
      id: s.id,
      entityId: s.entityId,
      from: s.financialYear,
      to: s.financialYear + (shift.get(s.entityId) ?? 0),
    }))
    .filter((step) => step.to !== step.from)
    .sort((a, b) => (raises ? b.from - a.from : a.from - b.from));
}
