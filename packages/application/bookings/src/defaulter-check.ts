import {
  defaulterBlockApplies,
  defaulterBlocked,
  defaulterStandingUnavailable,
  defaulterStatus,
  type Amenity,
} from '@propsquare/domain-bookings';
import { err, ok, type DomainError, type LocalDate, type Result } from '@propsquare/shared-kernel';
import type { BookingCreditParty, BookingsDeps } from './ports';

/** Fix F2 (NFR-13): the counter of standing reads that did not answer (labels: ids, operation and reason only). */
export const STANDING_UNAVAILABLE_METRIC = 'bookings_defaulter_standing_unavailable_total';
/** Fix F2 (NFR-13): the alert raised with every unavailable standing read (the rule on its rate is I8 operations work). */
export const STANDING_UNAVAILABLE_ALERT = 'bookings_defaulter_standing_unavailable';

/**
 * I6 slice 7 (BR-BKG-06, OQ-219): what the read of the booking account's standing gave, before the booking transaction opens.
 * `skipped`: the amenity's block was off when read (no query); `read`: the answer of Receivables on the property day `today`;
 * `unavailable`: the query failed or did not answer in time (fail closed for consumers).
 */
export type StandingRead =
  | { readonly kind: 'skipped' }
  | {
      readonly kind: 'read';
      readonly accountId: string | null;
      readonly oldestOverdueDueDate: LocalDate | null;
      readonly today: LocalDate;
    }
  | { readonly kind: 'unavailable' };

/** Fix F2: where an unavailable read happened, for the monitor (ids only). */
export interface StandingReadSite {
  readonly amenityId: string;
  readonly operation: 'create' | 'quote';
}

/**
 * BR-BKG-06 / ADR-0005: asks Receivables' published AccountStanding query for one party's account, once, outside every bookings
 * transaction, bounded by the deadline for the configured time. A thrown error, an answer without the party, or no answer in time
 * is `unavailable`: never an exception, and never silent (fix F2): it is counted and alerted with the ids and the reason
 * (`timeout` when the deadline or the database's statement or lock timeout ended it, `error` otherwise), never a message.
 */
export async function readStanding(
  d: BookingsDeps,
  scope: { readonly tenantId: string; readonly propertyId: string },
  party: BookingCreditParty,
  today: LocalDate,
  site: StandingReadSite,
): Promise<StandingRead> {
  const unavailable = (reason: 'timeout' | 'error'): StandingRead => {
    const attrs = {
      tenantId: scope.tenantId,
      propertyId: scope.propertyId,
      amenityId: site.amenityId,
      operation: site.operation,
      reason,
    };
    d.monitor?.count(STANDING_UNAVAILABLE_METRIC, attrs);
    d.monitor?.alert(STANDING_UNAVAILABLE_ALERT, attrs);
    return { kind: 'unavailable' };
  };
  try {
    const work = d.standing.forParties({
      tenantId: scope.tenantId,
      propertyId: scope.propertyId,
      parties: [party],
      today,
    });
    const answers = await d.deadline.within(work, d.standingTimeoutMs);
    const found = answers.find((a) => a.party.kind === party.kind && a.party.id === party.id);
    if (!found) return unavailable('error');
    return { kind: 'read', accountId: found.accountId, oldestOverdueDueDate: found.oldestOverdueDueDate, today };
  } catch (e) {
    // A failing or late query is a refusal for consumers (fail closed), never a 500 (OQ-219).
    return unavailable(e instanceof Error && e.name === 'TimeoutError' ? 'timeout' : 'error');
  }
}

/** OQ-219: the facts an accepted staff override records (audit row; the reason itself is stored on the booking). */
export interface DefaulterOverride {
  readonly accountId: string | null;
  readonly daysOverdue: number | null;
  readonly defaulterDays: number;
  readonly standingUnavailable: boolean;
}

/**
 * BR-BKG-06 / OQ-219: the decision under the amenity lock, with the amenity as locked now. Block off: nothing to decide. Block on:
 * the domain rule on the standing read before the transaction; a standing that was not read (the block was off at the read, or the
 * query failed) is unavailable. Blocked or unavailable: refused unless staff gave an override reason (`reason` is only ever set
 * for staff), which is then accepted with the facts to audit.
 */
export function decideDefaulter(
  amenity: Amenity,
  standing: StandingRead,
  reason: string | null,
  billingOn: boolean,
): Result<DefaulterOverride | null, DomainError> {
  // Fix F12 (OQ-289, R31): no block while billing is off for the property (a staff reason is then ignored).
  if (!defaulterBlockApplies(amenity.eligibility.blockDefaulters, billingOn)) return ok(null);
  const defaulterDays = amenity.eligibility.defaulterDays;
  if (standing.kind !== 'read') {
    if (reason === null) return err(defaulterStandingUnavailable());
    return ok({ accountId: null, daysOverdue: null, defaulterDays, standingUnavailable: true });
  }
  const status = defaulterStatus(standing, defaulterDays, standing.today);
  if (!status.blocked) return ok(null);
  if (reason === null) return err(defaulterBlocked(status.daysOverdue));
  return ok({
    accountId: standing.accountId,
    daysOverdue: status.daysOverdue,
    defaulterDays,
    standingUnavailable: false,
  });
}

/**
 * BR-BKG-06: what the quote shows while the amenity's block is on (null days when the standing could not be read). Fix F7: while
 * blocked, `reason` says why: `overdue` (the account is more than N days overdue) or `unavailable` (the standing could not be read),
 * so an outage is never shown as debt; absent when not blocked.
 */
export interface QuoteDefaulter {
  readonly blocked: boolean;
  readonly daysOverdue: number | null;
  readonly reason?: 'overdue' | 'unavailable';
}

export function quoteDefaulter(amenity: Amenity, standing: StandingRead): QuoteDefaulter {
  if (standing.kind !== 'read') return { blocked: true, daysOverdue: null, reason: 'unavailable' };
  const status = defaulterStatus(standing, amenity.eligibility.defaulterDays, standing.today);
  return status.blocked ? { ...status, reason: 'overdue' } : status;
}
