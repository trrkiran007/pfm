import { depositReleaseMode, paymentDecisionOf } from '@propsquare/domain-bookings';
import type { BookingDto } from './dto';
import type { BookingPaymentRow } from './ports';

/**
 * I6 slice 10 fix (R37 / OQ-308, BR-BKG-03): the single read of a paid booking answers its payment decision, from the booking's
 * own `booking_payment` rows read in the same bookings transaction (Bookings never reads Receivables tables). A free booking
 * answers as before (no key).
 */
export function withPaymentDecision(dto: BookingDto, rows: readonly Pick<BookingPaymentRow, 'outcome'>[]): BookingDto {
  const decision = paymentDecisionOf(
    dto.paymentOption,
    rows.map((r) => r.outcome),
  );
  return decision === null ? dto : { ...dto, paymentDecision: decision };
}

/**
 * I6 slice 10 fix (R38 / OQ-309, BKG-12): the staff read of a booking with a deposit says who decides it: staff (`manual`, flag
 * `bkg.deposit_release` on) or the system's sweep in full after the end (`automatic`, flag off). Otherwise as before.
 */
export function withDepositMode(dto: BookingDto, flagOn: boolean): BookingDto {
  if (!dto.deposit) return dto;
  return { ...dto, deposit: { ...dto.deposit, mode: depositReleaseMode(flagOn) } };
}
