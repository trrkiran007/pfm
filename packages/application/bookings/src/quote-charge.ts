import {
  bookingChargeSnapshot,
  chargeQuote,
  type BookingChargeSnapshot,
  type ChargedQuote,
  type Quote,
} from '@propsquare/domain-bookings';
import { localDateInZone, ok } from '@propsquare/shared-kernel';
import type { BookingsDeps, R } from './ports';

/** Where a charge is priced: the tenant, the property and its zone (the day of the request is the property-local day). */
export interface ChargeScope {
  readonly tenantId: string;
  readonly propertyId: string;
  readonly timezone: string;
}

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
): R<BookingChargeSnapshot | null> {
  if (!quote.requiresPayment) return ok(null);
  const priced = await d.charges.price({
    tenantId: scope.tenantId,
    propertyId: scope.propertyId,
    chargeHeadId,
    feeMinor: quote.feeMinor,
    depositMinor: quote.depositMinor,
    onDate: localDateInZone(d.clock.now(), scope.timezone),
  });
  if (!priced.ok) return priced;
  return bookingChargeSnapshot({
    feeMinor: quote.feeMinor,
    depositMinor: quote.depositMinor,
    chargeHeadId,
    charge: priced.value,
  });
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
  return chargeQuote(quote, snapshot.value);
}
