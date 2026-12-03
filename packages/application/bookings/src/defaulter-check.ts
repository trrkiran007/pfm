import {
  defaulterBlocked,
  defaulterStandingUnavailable,
  defaulterStatus,
  type Amenity,
} from '@propsquare/domain-bookings';
import { err, ok, type DomainError, type LocalDate, type Result } from '@propsquare/shared-kernel';
import type { BookingCreditParty, BookingsDeps } from './ports';

/** OQ-219: how long the standing is waited for when no other value is configured. */
const DEFAULT_STANDING_TIMEOUT_MS = 2_000;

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

/**
 * BR-BKG-06 / ADR-0005: asks Receivables' published AccountStanding query for one party's account, once, outside every bookings
 * transaction. A thrown error, an answer without the party, or no answer within the timeout is `unavailable`: never an exception.
 */
export async function readStanding(
  d: BookingsDeps,
  scope: { readonly tenantId: string; readonly propertyId: string },
  party: BookingCreditParty,
  today: LocalDate,
): Promise<StandingRead> {
  const unavailable: StandingRead = { kind: 'unavailable' };
  try {
    const work = d.standing.forParties({
      tenantId: scope.tenantId,
      propertyId: scope.propertyId,
      parties: [party],
      today,
    });
    const answers = await (d.deadline
      ? d.deadline.within(work, d.standingTimeoutMs ?? DEFAULT_STANDING_TIMEOUT_MS)
      : work);
    const found = answers.find((a) => a.party.kind === party.kind && a.party.id === party.id);
    if (!found) return unavailable;
    return { kind: 'read', accountId: found.accountId, oldestOverdueDueDate: found.oldestOverdueDueDate, today };
  } catch {
    // A failing or late query is a refusal for consumers (fail closed), never a 500 (OQ-219).
    return unavailable;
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
): Result<DefaulterOverride | null, DomainError> {
  if (!amenity.eligibility.blockDefaulters) return ok(null);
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

/** BR-BKG-06: what the quote shows while the amenity's block is on (null days when the standing could not be read). */
export interface QuoteDefaulter {
  readonly blocked: boolean;
  readonly daysOverdue: number | null;
}

export function quoteDefaulter(amenity: Amenity, standing: StandingRead): QuoteDefaulter {
  if (standing.kind !== 'read') return { blocked: true, daysOverdue: null };
  return defaulterStatus(standing, amenity.eligibility.defaulterDays, standing.today);
}
