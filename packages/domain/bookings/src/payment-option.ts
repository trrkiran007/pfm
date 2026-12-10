import { domainError, err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';
import { holdSecondsLeft, type Booking } from './booking';
import { BookingErrorCodes } from './errors';

/** R14 / OQ-253: the two options a held booking may switch between. */
export type SwitchableOption = 'online' | 'account_credit';
const SWITCHABLE: ReadonlySet<string> = new Set<SwitchableOption>(['online', 'account_credit']);

const invalid = (b: Booking, reason: string): DomainError =>
  domainError(BookingErrorCodes.INVALID_STATE, 'The payment option of this booking cannot change now', [
    { entity: 'Booking', status: b.status, reason },
  ]);

/**
 * Fix F13 (owner ruling R14, OQ-253): a held paid booking of a consumer switches between `online` and `account_credit` only while
 * its hold is live at `now` (the injected clock; under a whole second left counts as lapsed, as for the order: 409 HOLD_EXPIRED).
 * Any other state, a free booking, another option (offline, add to invoice: slice 6), a staff hold or the same option is 409
 * INVALID_STATE. Only the option and the version move: the charge snapshot, the hold and the money stay as held. The caller
 * checks the booker and that no payment row, order or reservation exists for the booking.
 */
export function switchPaymentOption(b: Booking, to: SwitchableOption, now: Date): Result<Booking, DomainError> {
  if (!SWITCHABLE.has(to)) return err(invalid(b, 'option_not_switchable'));
  const left = b.holdExpiresAt ? holdSecondsLeft(b.holdExpiresAt, now) : 0;
  if (b.status === 'expired' || (b.status === 'held' && left < 1))
    return err(domainError(BookingErrorCodes.HOLD_EXPIRED, 'The hold on this slot has expired; quote again'));
  if (b.status !== 'held') return err(invalid(b, 'not_held'));
  if (!b.charge || !b.paymentOption || !SWITCHABLE.has(b.paymentOption))
    return err(invalid(b, 'option_not_switchable'));
  if (b.createdByKind !== 'consumer') return err(invalid(b, 'option_not_switchable'));
  if (b.paymentOption === to) return err(invalid(b, 'option_unchanged'));
  return ok({ ...b, paymentOption: to, version: b.version + 1 });
}
