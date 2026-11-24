import { SIGNED_LINK_MAX_SECONDS, SIGNED_LINK_MIN_SECONDS } from '@propsquare/domain-receivables';
import { domainError, err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';

/**
 * BR-ACC-02 / OQ-78 (pure): what a consumer may see of an account. Facts are read by the caller through published queries
 * in one batch per request (residency's active occupancies, the user's member); this function decides and nothing else.
 */

/** The account fields the decision reads: a unit account names a unit, a member account names a member (never both). */
export interface VisibleAccount {
  readonly id: string;
  readonly unitId: string | null;
  readonly memberId: string | null;
}

/** The consumer's facts in one property: their member there (or null) and the units they occupy now (not formerly). */
export interface ConsumerFacts {
  readonly memberId: string | null;
  readonly activeUnitIds: ReadonlySet<string>;
}

/**
 * A consumer sees their own member account always, and a unit account only while holding an active occupancy of that unit.
 * Every active occupant sees the unit's documents, earlier ones included; a former occupant and a member of another unit see
 * nothing of it. An account with neither a unit nor a member is never visible (fail closed).
 */
export function canViewAccount(account: VisibleAccount, facts: ConsumerFacts): boolean {
  if (account.memberId !== null) return facts.memberId !== null && account.memberId === facts.memberId;
  if (account.unitId !== null) return facts.activeUnitIds.has(account.unitId);
  return false;
}

/** API-07: the signed-link bounds are the domain values (60 to 900 whole seconds, R1). */
export { SIGNED_LINK_MAX_SECONDS, SIGNED_LINK_MIN_SECONDS };

/** The instant a signed link stops working, from the injected clock. A lifetime outside the bounds is refused (INVALID_STATE). */
export function signedLinkExpiry(now: Date, lifetimeSeconds: number): Result<Date, DomainError> {
  if (
    !Number.isInteger(lifetimeSeconds) ||
    lifetimeSeconds < SIGNED_LINK_MIN_SECONDS ||
    lifetimeSeconds > SIGNED_LINK_MAX_SECONDS
  )
    return err(
      domainError(
        'INVALID_STATE',
        `A signed link lasts between ${SIGNED_LINK_MIN_SECONDS} and ${SIGNED_LINK_MAX_SECONDS} seconds (API-07)`,
      ),
    );
  return ok(new Date(now.getTime() + lifetimeSeconds * 1000));
}
