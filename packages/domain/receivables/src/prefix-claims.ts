import { compareLocalDate, financialYearOf, type LocalDate } from '@propsquare/shared-kernel';
import { SERIES_KINDS, seriesStartYear, type SeriesKind } from './number-series';

/** The dates of an entity's period: from its start (inclusive) to its end (exclusive). */
export interface EntityPeriod {
  readonly effectiveFrom: LocalDate;
  readonly effectiveTo: LocalDate | null;
}

export interface SeriesPrefix {
  /** I5 slice 2: a receipt series is listed with its registration's holders but takes no part in the claims below. */
  readonly series: SeriesKind | 'receipt';
  readonly financialYear: number;
  readonly prefix: string;
}

/** One collecting entity as the prefix rule sees it (OQ-69, OQ-83, OQ-84). */
export interface PrefixHolder extends EntityPeriod {
  readonly entityId: string;
  readonly propertyId: string;
  /** The start month of its property: its financial years are cut by it. */
  readonly financialYearStartMonth: number;
  /** Its property-local today, or an earlier day when that is not known (the rule then reserves more, never less). */
  readonly today: LocalDate;
  /** Its live (not retired) series. */
  readonly series: readonly SeriesPrefix[];
}

/** OQ-84: the entity is in force on at least one day of the financial year that starts in `year`. */
export function liveInYear(period: EntityPeriod, year: number, startMonth: number): boolean {
  const { start, end } = financialYearOf(`${year}-${String(startMonth).padStart(2, '0')}-01` as LocalDate, startMonth);
  return (
    compareLocalDate(period.effectiveFrom, end) <= 0 &&
    (period.effectiveTo === null || compareLocalDate(period.effectiveTo, start) > 0)
  );
}

const yearOf = (date: LocalDate, startMonth: number): number => seriesStartYear(financialYearOf(date, startMonth));

/**
 * What an entity holds in one year: the prefix of its series of that year or, without one, the prefix of its latest
 * series when that year can still be opened (its current year or a later one) and the entity is live in it. That is
 * the prefix an open or a first posting will write (OQ-84).
 *
 * An end still to come is a scheduled change, which can be cancelled (OQ-67): to another property the entity is then
 * still open-ended. To its own successor the end is real, because cancelling the change retires the successor's series.
 */
function claimsIn(holder: PrefixHolder, year: number, toOtherProperty: boolean): string[] {
  const month = holder.financialYearStartMonth;
  const cancellable = holder.effectiveTo !== null && compareLocalDate(holder.effectiveTo, holder.today) > 0;
  const period = toOtherProperty && cancellable ? { ...holder, effectiveTo: null } : holder;
  const carries = year >= yearOf(holder.today, month) && liveInYear(period, year, month);
  const held: string[] = [];
  for (const kind of SERIES_KINDS) {
    const ofKind = holder.series.filter((s) => s.series === kind);
    const opened = ofKind.find((s) => s.financialYear === year);
    if (opened) held.push(opened.prefix);
    else if (carries && ofKind.length > 0)
      held.push(ofKind.reduce((latest, s) => (s.financialYear > latest.financialYear ? s : latest)).prefix);
  }
  return held;
}

/**
 * The years in which a claim of `self` can meet another: from its first year to one past the last year in which any
 * series or period changes. After that every claim repeats unchanged for ever.
 */
function yearsToCheck(self: PrefixHolder, others: readonly PrefixHolder[]): number[] {
  const first = Math.min(yearOf(self.today, self.financialYearStartMonth), ...self.series.map((s) => s.financialYear));
  let last = first;
  for (const h of [self, ...others]) {
    const month = h.financialYearStartMonth;
    last = Math.max(last, yearOf(h.today, month), yearOf(h.effectiveFrom, month));
    if (h.effectiveTo) last = Math.max(last, yearOf(h.effectiveTo, month));
    for (const s of h.series) last = Math.max(last, s.financialYear);
  }
  return Array.from({ length: last + 2 - first }, (_, i) => first + i);
}

/** OQ-83: the prefixes that others hold, or will carry, in any year in which `self` holds or will carry one. */
export function prefixesTaken(self: PrefixHolder, others: readonly PrefixHolder[]): Set<string> {
  const taken = new Set<string>();
  for (const year of yearsToCheck(self, others))
    for (const other of others) {
      const across = other.propertyId !== self.propertyId;
      if (claimsIn(self, year, across).length === 0) continue;
      for (const prefix of claimsIn(other, year, across)) taken.add(prefix);
    }
  return taken;
}

/**
 * OQ-69: the first prefix of `self` that another holder, or its own other kind, holds in the same year, carried
 * prefixes included. With `only`, just those prefixes of `self` are judged.
 */
export function firstPrefixClash(
  self: PrefixHolder,
  others: readonly PrefixHolder[],
  only?: ReadonlySet<string>,
): string | null {
  const judged = (prefix: string) => only === undefined || only.has(prefix);
  for (const year of yearsToCheck(self, others)) {
    const own = claimsIn(self, year, true);
    const repeated = own.find((prefix, i) => own.indexOf(prefix) !== i && judged(prefix));
    if (repeated !== undefined) return repeated;
    for (const other of others) {
      const across = other.propertyId !== self.propertyId;
      const theirs = claimsIn(other, year, across);
      const clash = claimsIn(self, year, across).find((prefix) => judged(prefix) && theirs.includes(prefix));
      if (clash !== undefined) return clash;
    }
  }
  return null;
}
