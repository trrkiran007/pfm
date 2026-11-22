import { domainError, err, ErrorCodes, ok, type DomainError, type Result } from '@propsquare/shared-kernel';
import { Issues } from './issues';

/** MEM-02: how a member relates to a unit. */
export const OCCUPANCY_TYPES = ['owner', 'tenant_occupant', 'family', 'lessee'] as const;
export type OccupancyType = (typeof OCCUPANCY_TYPES)[number];

export interface OccupancyScope {
  readonly tenantId: string;
  readonly propertyId: string;
  readonly unitId: string;
}

/** Dates are ISO `YYYY-MM-DD` calendar dates; ranges are half-open `[start, end)` (MEM-03). */
export interface Occupancy extends OccupancyScope {
  readonly id: string;
  readonly memberId: string;
  readonly type: OccupancyType;
  readonly startDate: string;
  readonly endDate: string | null;
  readonly isPrimary: boolean;
  readonly version: number;
}

export interface OccupancyInput {
  readonly memberId: string;
  readonly type: OccupancyType;
  readonly startDate: string;
  readonly endDate?: string | null;
  readonly isPrimary: boolean;
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** True for a real calendar date in YYYY-MM-DD form (rejects 2026-02-30). */
export function isIsoDate(v: unknown): v is string {
  if (typeof v !== 'string') return false;
  const m = ISO_DATE.exec(v);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

const invalid = (field: string, message: string) =>
  err(domainError(ErrorCodes.VALIDATION_FAILED, 'Validation failed', [{ field, message }]));

export function createOccupancy(
  scope: OccupancyScope & { readonly id: string },
  input: OccupancyInput,
): Result<Occupancy, DomainError> {
  const issues = new Issues();
  if (!(OCCUPANCY_TYPES as readonly string[]).includes(input.type))
    issues.add('type', 'must be owner, tenant_occupant, family or lessee');
  if (!isIsoDate(input.startDate)) issues.add('startDate', 'must be a calendar date in YYYY-MM-DD form');
  const end = input.endDate ?? null;
  if (end !== null && !isIsoDate(end)) issues.add('endDate', 'must be a calendar date in YYYY-MM-DD form');
  if (isIsoDate(input.startDate) && end !== null && isIsoDate(end) && end <= input.startDate)
    issues.add('endDate', 'must be after the start date');
  if (input.isPrimary && input.type === 'family')
    issues.add('isPrimary', 'a family member cannot be the primary billing contact');
  return issues.result({
    id: scope.id,
    tenantId: scope.tenantId,
    propertyId: scope.propertyId,
    unitId: scope.unitId,
    memberId: input.memberId,
    type: input.type,
    startDate: input.startDate,
    endDate: end,
    isPrimary: input.isPrimary,
    version: 1,
  });
}

/** MEM-02 active on a date: start ≤ date < end (open end = still living there). */
export function isActiveOn(o: Pick<Occupancy, 'startDate' | 'endDate'>, date: string): boolean {
  return o.startDate <= date && (o.endDate === null || date < o.endDate);
}

/** Half-open interval overlap; a null end is unbounded. */
export function periodsOverlap(
  a: Pick<Occupancy, 'startDate' | 'endDate'>,
  b: Pick<Occupancy, 'startDate' | 'endDate'>,
): boolean {
  const aBeforeBEnd = b.endDate === null || a.startDate < b.endDate;
  const bBeforeAEnd = a.endDate === null || b.startDate < a.endDate;
  return aBeforeBEnd && bBeforeAEnd;
}

/** MEM-03 invariant: no two primary occupancies on the same unit have overlapping periods. */
export function assertSinglePrimaryPerUnit(list: readonly Occupancy[]): Result<true, DomainError> {
  const primaries = list.filter((o) => o.isPrimary);
  for (let i = 0; i < primaries.length; i++) {
    for (let j = i + 1; j < primaries.length; j++) {
      const a = primaries[i] as Occupancy;
      const b = primaries[j] as Occupancy;
      if (a.unitId === b.unitId && periodsOverlap(a, b)) {
        return err(
          domainError(ErrorCodes.INVALID_STATE, 'A unit can have only one primary billing contact at a time', [
            { unitId: a.unitId, occupancyIds: [a.id, b.id] },
          ]),
        );
      }
    }
  }
  return ok(true);
}

/**
 * MEM-06 move-out: ends an open occupancy on a date. A primary keeps its flag: the closed period is the history of
 * who was the primary billing contact when (the exclusion constraint is over the period, so a closed primary and its
 * successor never clash).
 */
export function endOccupancy(o: Occupancy, date: string): Result<Occupancy, DomainError> {
  if (o.endDate !== null) return err(domainError(ErrorCodes.INVALID_STATE, 'The occupancy has already ended'));
  if (!isIsoDate(date)) return invalid('endDate', 'must be a calendar date in YYYY-MM-DD form');
  if (date <= o.startDate) return invalid('endDate', 'must be after the start date');
  return ok({ ...o, endDate: date, version: o.version + 1 });
}

export interface ChangePrimaryInput {
  readonly scope: OccupancyScope;
  /** Existing occupancy being promoted, or null to add the new primary as a new occupancy. */
  readonly targetOccupancyId: string | null;
  readonly newPrimaryMemberId: string;
  readonly effectiveDate: string;
  /** Id for the new primary row, or for the tail segment created when a target is split. */
  readonly newId: string;
  /** Type of a new occupancy when no target is given. */
  readonly newType?: OccupancyType;
}

/**
 * MEM-03: changing the primary contact. The current primary (if active on the effective date) is
 * closed at that date; the target becomes primary from that date. A target that started before the
 * date is split so history keeps who was primary when. Returns the full updated unit timeline.
 */
export function changePrimaryContact(
  list: readonly Occupancy[],
  input: ChangePrimaryInput,
): Result<Occupancy[], DomainError> {
  if (!isIsoDate(input.effectiveDate)) return invalid('effectiveDate', 'must be a calendar date in YYYY-MM-DD form');
  const date = input.effectiveDate;
  const current = list.find((o) => o.isPrimary && isActiveOn(o, date)) ?? null;
  if (current && current.startDate >= date)
    return invalid('effectiveDate', 'must be after the current primary contact started');

  if (input.targetOccupancyId === null) {
    const opened: Occupancy = {
      id: input.newId,
      tenantId: input.scope.tenantId,
      propertyId: input.scope.propertyId,
      unitId: input.scope.unitId,
      memberId: input.newPrimaryMemberId,
      type: input.newType ?? 'owner',
      startDate: date,
      endDate: null,
      isPrimary: true,
      version: 1,
    };
    if (opened.type === 'family') return invalid('type', 'a family member cannot be the primary billing contact');
    const closed = current ? list.map((o) => (o.id === current.id ? closeAt(o, date) : o)) : [...list];
    return ok([...closed, opened]);
  }

  const target = list.find((o) => o.id === input.targetOccupancyId);
  if (!target) return err(domainError('NOT_FOUND', 'Occupancy not found'));
  if (target.type === 'family') return invalid('type', 'a family member cannot be the primary billing contact');
  if (target.isPrimary && current?.id === target.id)
    return invalid('targetOccupancyId', 'is already the primary contact');
  if (!isActiveOn(target, date))
    return invalid('effectiveDate', 'the new primary must be active on the effective date');

  let next = list.map((o) => (current && o.id === current.id ? closeAt(o, date) : o));
  if (target.startDate < date) {
    // Split: the earlier part stays a non-primary history row, the tail becomes the primary.
    next = next.map((o) =>
      o.id === target.id ? { ...o, endDate: date, isPrimary: false, version: o.version + 1 } : o,
    );
    next.push({ ...target, id: input.newId, startDate: date, isPrimary: true, version: 1 });
  } else {
    next = next.map((o) => (o.id === target.id ? { ...o, isPrimary: true, version: o.version + 1 } : o));
  }
  return ok(next);
}

/** The previous primary's period ends; the primary flag stays so the history says who was primary when (MEM-06). */
function closeAt(o: Occupancy, date: string): Occupancy {
  return { ...o, endDate: date, version: o.version + 1 };
}
