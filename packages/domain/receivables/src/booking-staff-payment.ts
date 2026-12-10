import {
  addDays,
  domainError,
  err,
  ok,
  type DomainError,
  type LocalDate,
  type Result,
} from '@propsquare/shared-kernel';
import { planOfflinePayment, type OfflinePaymentInput } from './payment-approvals';
import { billingPeriodContaining, type PeriodSettings } from './periods';

/**
 * I6 slice 6 (BKG-06, OQ-214): the offline modes a staff booking can be paid with. A cheque is not one: it is subject to
 * realisation (OQ-128) and a booking has no compensation for a bounce.
 */
export const BOOKING_OFFLINE_MODES = ['cash', 'bank_transfer', 'upi', 'demand_draft'] as const;
export type BookingOfflineMode = (typeof BOOKING_OFFLINE_MODES)[number];

export interface BookingOfflinePaymentInput extends Omit<OfflinePaymentInput, 'mode'> {
  readonly mode: BookingOfflineMode;
}

/** The stable code of an offline booking payment that would wait for an approval (OQ-214); a 422 business rule. */
export const BOOKING_PAYMENT_NEEDS_APPROVAL = 'BOOKING_PAYMENT_NEEDS_APPROVAL';

const MODES: ReadonlySet<string> = new Set(BOOKING_OFFLINE_MODES);

/**
 * BKG-06 / OQ-214 / BR-PAY-06 / BR-PAY-07 / OQ-105: whether a staff booking's offline payment can post at once. The mode must be
 * one of the booking offline modes (a cheque or any other value is 400 on `mode`); the I5 plan then decides as for any offline
 * payment (a future date is 400, front desk records cash only: 403). A payment the plan would send for approval (front-desk cash
 * above the property limit, a date back beyond the configured days, or both) cannot hold a slot while it waits: 422
 * BOOKING_PAYMENT_NEEDS_APPROVAL naming the approvals; staff use add to invoice instead. Otherwise it posts as `success`.
 */
export function planBookingOfflinePayment(
  input: BookingOfflinePaymentInput,
): Result<{ readonly initialState: 'success' }, DomainError> {
  if (!MODES.has(input.mode as string))
    return err(
      domainError('VALIDATION_FAILED', 'Validation failed', [
        { field: 'mode', message: 'must be cash, bank_transfer, upi or demand_draft (a cheque cannot pay a booking)' },
      ]),
    );
  const plan = planOfflinePayment(input);
  if (!plan.ok) return plan;
  if (plan.value.approvals.length > 0)
    return err(
      domainError(
        BOOKING_PAYMENT_NEEDS_APPROVAL,
        'This offline payment needs an approval, so it cannot pay a booking now; add the fee to the next invoice instead',
        [{ approvals: [...plan.value.approvals] }],
      ),
    );
  return ok({ initialState: 'success' });
}

/**
 * OQ-215 / OQ-81 / BIL-04 / R26 (OQ-281): the due date of an add-to-invoice booking invoice: the property's next recurring due
 * date after the current or already-triggered cycle. `referenceDay` is the property-local day the booking was confirmed or
 * approved (BR-MNY-06), never the day a consumer happens to post it. Before the invoice day of the period containing it, that
 * period's due date; on the invoice day itself, that period's due date while no recurring invoice run for the period has started
 * (`currentRunStarted` false), else the following period's; after the invoice day (the day has passed), the following period's.
 * An in-flight run is never altered: the booking invoice is a separate invoice either way. A setting outside its range is a
 * RangeError.
 */
export function nextRecurringDueDate(
  referenceDay: LocalDate,
  s: PeriodSettings,
  currentRunStarted: boolean,
): LocalDate {
  const current = billingPeriodContaining(referenceDay, s);
  if (current.issueDate > referenceDay) return current.dueDate;
  if (current.issueDate === referenceDay && !currentRunStarted) return current.dueDate;
  return billingPeriodContaining(addDays(current.end, 1), s).dueDate;
}
