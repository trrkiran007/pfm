import {
  daysBetween,
  domainError,
  err,
  ok,
  type DomainError,
  type LocalDate,
  type Result,
} from '@propsquare/shared-kernel';
import { BookingErrorCodes, invalidField } from './errors';

/**
 * I6 slice 7 (BR-BKG-06, AMN-05, OQ-20, OQ-219): what the defaulter rule needs of the booking's account: the due date of its oldest
 * invoice that `is_overdue` marks (Receivables' published AccountStanding; null when nothing is overdue). Property-local date.
 */
export interface DefaulterStanding {
  readonly oldestOverdueDueDate: LocalDate | null;
}

/** BR-BKG-06: whether the account blocks the booking, and by how many whole days its oldest overdue invoice is past due. */
export interface DefaulterStatus {
  readonly blocked: boolean;
  readonly daysOverdue: number;
}

/**
 * BR-BKG-06 / OQ-219: the account is a defaulter when its oldest overdue invoice's due date is more than `defaulterDays` (N) days
 * before `today`, both property-local calendar dates (never instants). Overdue by exactly N days is not blocked; N + 1 is. No
 * amount threshold (OQ-219). A due date on or after today is not overdue (0 days).
 */
export function defaulterStatus(standing: DefaulterStanding, defaulterDays: number, today: LocalDate): DefaulterStatus {
  const due = standing.oldestOverdueDueDate;
  const daysOverdue = due === null ? 0 : Math.max(0, daysBetween(due, today));
  return { blocked: daysOverdue > defaulterDays, daysOverdue };
}

export function isDefaulter(standing: DefaulterStanding, defaulterDays: number, today: LocalDate): boolean {
  return defaulterStatus(standing, defaulterDays, today).blocked;
}

/** OQ-219 / 0092: the most characters an override reason may have (the column check counts characters). */
export const DEFAULTER_OVERRIDE_REASON_MAX = 300;

/**
 * OQ-219: the staff override reason, trimmed, 1 to 300 characters (code points, as PostgreSQL's char_length counts them). Anything
 * else is 400 VALIDATION_FAILED on `defaulterOverrideReason`.
 */
export function defaulterOverrideReason(raw: string): Result<string, DomainError> {
  const reason = raw.trim();
  const length = [...reason].length;
  if (length < 1 || length > DEFAULTER_OVERRIDE_REASON_MAX)
    return invalidField('defaulterOverrideReason', `must be 1 to ${DEFAULTER_OVERRIDE_REASON_MAX} characters`);
  return ok(reason);
}

/**
 * BR-BKG-06: 422 BOOKING_DEFAULTER_BLOCKED. The detail names the days overdue only: never an amount, an invoice number or anything
 * of another person (ADR-0008).
 */
export const defaulterBlocked = (daysOverdue: number): DomainError =>
  domainError(
    BookingErrorCodes.BOOKING_DEFAULTER_BLOCKED,
    'The account this booking is made against has dues overdue beyond the amenity limit',
    [{ field: 'reason', code: 'account_overdue', daysOverdue }],
  );

/** OQ-219: the account's standing could not be read (the query failed or timed out): refused, fail closed, the same code. */
export const defaulterStandingUnavailable = (): DomainError =>
  domainError(
    BookingErrorCodes.BOOKING_DEFAULTER_BLOCKED,
    'The account standing could not be checked; the booking cannot be made now',
    [{ field: 'reason', code: 'standing_unavailable' }],
  );

/**
 * Fix F12 (OQ-289, owner ruling R31): the overdue block applies only while billing is on for the property (residents cannot see or
 * pay invoices in the app while it is off). A block left on while billing is off is not applied: no standing read, no refusal.
 */
export function defaulterBlockApplies(blockDefaulters: boolean, billingEnabled: boolean): boolean {
  return blockDefaulters && billingEnabled;
}

/** Fix F12 (OQ-289): 422 DEFAULTER_BLOCK_NEEDS_BILLING, on the field, naming the module. */
export const defaulterBlockNeedsBilling = (): DomainError =>
  domainError(
    BookingErrorCodes.DEFAULTER_BLOCK_NEEDS_BILLING,
    'The defaulter block needs the billing module of this property',
    [{ field: 'eligibility.blockDefaulters', module: 'billing', message: 'needs the billing module' }],
  );

/**
 * Fix F12 (OQ-289, R31): turning the block on (`before` null on create, or false) while billing is off is refused; leaving a block
 * on, turning it off, or any change while billing is on is allowed.
 */
export function defaulterBlockChange(
  before: boolean | null,
  after: boolean,
  billingEnabled: boolean,
): Result<void, DomainError> {
  if (after && before !== true && !billingEnabled) return err(defaulterBlockNeedsBilling());
  return ok(undefined);
}
