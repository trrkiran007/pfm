import {
  bookingChargeSnapshot,
  BookingErrorCodes,
  chargeQuote,
  type BookingChargeSnapshot,
  type ChargedQuote,
  type Quote,
} from '@propsquare/domain-bookings';
import {
  domainError,
  err,
  localDateInZone,
  ok,
  type DomainError,
  type LocalDate,
  type Result,
} from '@propsquare/shared-kernel';
import type { BookingsDeps, R } from './ports';

/** Where a charge is priced: the tenant, the property and its zone (the day of the request is the property-local day). */
export interface ChargeScope {
  readonly tenantId: string;
  readonly propertyId: string;
  readonly timezone: string;
}

/**
 * I6 slice 2 fix F2 (owner R12): a paid amenity is quoted and booked only while the property's billing module is enabled;
 * otherwise the answer is the billing routes' 403 MODULE_DISABLED (same code, message and detail), before any pricing.
 */
export const billingDisabled = (): DomainError =>
  domainError('MODULE_DISABLED', 'The billing module is not enabled for this property', [{ module: 'billing' }]);

export async function billingEnabled(d: BookingsDeps, tenantId: string, propertyId: string): Promise<boolean> {
  return d.modules.isEnabled(tenantId, propertyId, 'billing');
}

/**
 * I6 slice 2 fix F6 (architect m1): a Receivables price that does not match the quote (or a round-off beyond half a rupee,
 * F7) is an internal invariant broken, never a client error. It is counted and alerted with ids only (tenant, property,
 * amenity and the field that did not match), and the client gets the stable internal code without detail (500 on the API).
 * Any other error passes unchanged.
 */
export function reportInvariant(
  d: BookingsDeps,
  scope: { readonly tenantId: string; readonly propertyId: string },
  amenityId: string,
  error: DomainError,
): DomainError {
  if (error.code !== BookingErrorCodes.BOOKING_CHARGE_INVARIANT) return error;
  const field = error.details?.[0]?.field;
  const attrs = {
    tenantId: scope.tenantId,
    propertyId: scope.propertyId,
    amenityId,
    field: typeof field === 'string' ? field : 'unknown',
  };
  d.monitor?.count('bookings.charge_invariant', attrs);
  d.monitor?.alert('booking_charge_invariant', attrs);
  return domainError(
    BookingErrorCodes.BOOKING_CHARGE_INVARIANT,
    'The booking charge could not be confirmed; please try again later',
  );
}

const reported = <T>(
  d: BookingsDeps,
  scope: ChargeScope,
  amenityId: string,
  r: Result<T, DomainError>,
): Result<T, DomainError> => (r.ok ? r : err(reportInvariant(d, scope, amenityId, r.error)));

/**
 * I6 slice 2 (BKG-02, OQ-208, OQ-229, OQ-230): the snapshot of a paid selection's charge, priced by Receivables' published
 * BookingChargeQuery on the property-local day of the request, never the slot date. Null for a free selection (no call).
 * The caller runs it outside every bookings transaction (charge snapshot section of the I6 plan): no Receivables call is
 * made while a bookings row lock is held. A refusal is Receivables' typed 422 BOOKING_CHARGE_NOT_POSTABLE, passed on as is
 * with its stable reason code (OQ-232).
 */
export async function priceSelection(
  d: BookingsDeps,
  scope: ChargeScope,
  quote: Quote,
  chargeHeadId: string | null,
  /** I6 slice 3 (OQ-230): the property-local day to price on, when the caller stores it with the hold; else today. */
  onDate: LocalDate = localDateInZone(d.clock.now(), scope.timezone),
): R<BookingChargeSnapshot | null> {
  if (!quote.requiresPayment) return ok(null);
  const priced = await d.charges.price({
    tenantId: scope.tenantId,
    propertyId: scope.propertyId,
    chargeHeadId,
    feeMinor: quote.feeMinor,
    depositMinor: quote.depositMinor,
    onDate,
  });
  if (!priced.ok) return priced;
  return reported(
    d,
    scope,
    quote.amenityId,
    bookingChargeSnapshot({
      feeMinor: quote.feeMinor,
      depositMinor: quote.depositMinor,
      chargeHeadId,
      charge: priced.value,
    }),
  );
}

/** BKG-02: the quote with its priced charge (terms v2 when paid, the I3 terms v1 when free). */
export async function priceQuote(
  d: BookingsDeps,
  scope: ChargeScope,
  quote: Quote,
  chargeHeadId: string | null,
): R<ChargedQuote> {
  const snapshot = await priceSelection(d, scope, quote, chargeHeadId);
  if (!snapshot.ok) return snapshot;
  return reported(d, scope, quote.amenityId, chargeQuote(quote, snapshot.value));
}
