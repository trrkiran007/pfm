import { abort, appError, AppErrorCodes } from '@propsquare/application-kernel';
import {
  firstFreeDefaultPrefix,
  firstPrefixClash,
  prefixesTaken,
  SERIES_KINDS,
  type EntityPeriod,
  type PrefixHolder,
  type SeriesKind,
} from '@propsquare/domain-receivables';
import { addDays, localDateInZone, type DomainError, type LocalDate } from '@propsquare/shared-kernel';
import type { NumberSeriesRow, ReceivablesTx, StoredPrefixHolder } from './ports';

/** The field a prefix conflict names (API error details, OQ-69, OQ-83). */
export const PREFIX_FIELD = 'prefix';

export const prefixConflict = (message: string): DomainError =>
  appError(AppErrorCodes.CONFLICT, message, [{ field: PREFIX_FIELD }]);

const TAKEN = 'This prefix is already used, or will be carried forward, under this tax registration';

/**
 * Other properties can be in other timezones, whose names this context does not store. No zone is more than one day
 * behind UTC, and an earlier today only reserves more (a past year still open, a change still cancellable).
 */
const earliestLocalDate = (now: Date): LocalDate => addDays(localDateInZone(now, 'UTC'), -1);

/** The holder view of an entity of this property, from its own rows. */
export function holderOf(
  entity: EntityPeriod & { readonly id: string; readonly propertyId: string },
  series: readonly NumberSeriesRow[],
  financialYearStartMonth: number,
  today: LocalDate,
): PrefixHolder {
  return {
    entityId: entity.id,
    propertyId: entity.propertyId,
    effectiveFrom: entity.effectiveFrom,
    effectiveTo: entity.effectiveTo,
    financialYearStartMonth,
    today,
    series: series
      .filter((r) => r.retiredAt === null && r.collectingEntityId === entity.id)
      .map((r) => ({ series: r.series, financialYear: r.financialYear, prefix: r.prefix })),
  };
}

/** The stored holders as of now: this property by its own today, the others by the earliest possible one. */
export function datedHolders(
  stored: readonly StoredPrefixHolder[],
  self: { readonly propertyId: string; readonly today: LocalDate },
  now: Date,
): PrefixHolder[] {
  const elsewhere = earliestLocalDate(now);
  return stored.map((h) => ({ ...h, today: h.propertyId === self.propertyId ? self.today : elsewhere }));
}

/** Locks the registration's prefixes until commit and returns everyone who holds one, `self` left out. */
export async function lockOtherHolders(
  tx: ReceivablesTx,
  taxRegistration: string | null,
  self: { readonly entityId: string; readonly propertyId: string; readonly today: LocalDate },
  now: Date,
): Promise<PrefixHolder[]> {
  const stored = await tx.prefixes.lockHolders(taxRegistration);
  return datedHolders(
    stored.filter((h) => h.entityId !== self.entityId),
    self,
    now,
  );
}

/** OQ-69 / OQ-84: aborts with 409 when a prefix of `self` is held, or will be carried, by another in the same year. */
export function refusePrefixClash(self: PrefixHolder, others: readonly PrefixHolder[], only?: ReadonlySet<string>) {
  if (firstPrefixClash(self, others, only) !== null) abort(prefixConflict(TAKEN));
}

/**
 * OQ-83 / OQ-84: the prefixes of a new entity. A typed one that is taken is 409 at once; an omitted one is the first
 * default that is not taken. `self` carries the years of the new series.
 */
export function choosePrefixes(
  self: PrefixHolder,
  others: readonly PrefixHolder[],
  typed: Readonly<Record<SeriesKind, string | undefined>>,
): Record<SeriesKind, string> {
  const taken = prefixesTaken(self, others);
  for (const kind of SERIES_KINDS) {
    const prefix = typed[kind];
    if (prefix !== undefined && taken.has(prefix)) abort(prefixConflict(TAKEN));
  }
  for (const kind of SERIES_KINDS) {
    const prefix = typed[kind];
    if (prefix !== undefined) taken.add(prefix);
  }
  const choose = (kind: SeriesKind): string =>
    typed[kind] ??
    firstFreeDefaultPrefix(kind, taken) ??
    // OQ-82 keeps NUMBER_SERIES_EXHAUSTED for the sequence: no free default is a conflict on the prefix (OQ-83).
    abort(prefixConflict('No default prefix is free for this registration and year; enter one'));
  return { invoice: choose('invoice'), opening: choose('opening') };
}
