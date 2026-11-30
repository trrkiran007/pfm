import {
  bookingCharge,
  DEFAULT_BILLING_SETTINGS,
  ReceivablesErrorCodes,
  type BookingCharge,
} from '@propsquare/domain-receivables';
import {
  compareLocalDate,
  domainError,
  err,
  ok,
  type DomainError,
  type LocalDate,
  type Result,
} from '@propsquare/shared-kernel';
import type { CollectingEntityRow, ReceivablesDeps } from './ports';

/**
 * I6 slice 1 (AMN-04, BKG-02, OQ-208): what Bookings asks Receivables about a booking's money. Plain values only; money is
 * bigint paise. The query is read-only and may be stale (CLAUDE.md section 5): the booking invoice posted at confirmation
 * re-reads the head and the entity in its own transaction.
 */
export interface BookingChargeRequest {
  readonly tenantId: string;
  readonly propertyId: string;
  /** The price rule's charge head (null for a rule without a fee). */
  readonly chargeHeadId: string | null;
  readonly feeMinor: bigint;
  readonly depositMinor: bigint;
  /** The property-local day the charge is priced on: the issuing entity is the one in force that day (OQ-67). */
  readonly onDate: LocalDate;
}

/** The fee line as the booking invoice will carry it (tax half-up; CGST floor(tax / 2), SGST the rest, OQ-70). */
export interface BookingChargeFeeLine {
  readonly amountMinor: bigint;
  readonly taxMinor: bigint;
  readonly cgstMinor: bigint;
  readonly sgstMinor: bigint;
}

export interface BookingChargePrice {
  readonly chargeHeadId: string | null;
  /** The head's rate (basis points) on the day; 0 when there is no fee. */
  readonly taxRateBp: number;
  /** The entity in force on `onDate`; null only for a free booking (nothing to post). */
  readonly collectingEntityId: string | null;
  readonly fee: BookingChargeFeeLine | null;
  /** The untaxed deposit line (OQ-11). */
  readonly depositMinor: bigint;
  readonly subtotalMinor: bigint;
  readonly taxMinor: bigint;
  readonly roundOffEnabled: boolean;
  /** BR-MNY-02: a separate untaxed line, positive or negative; 0 when off. */
  readonly roundOffMinor: bigint;
  readonly totalMinor: bigint;
  readonly currency: 'INR';
}

/** Why a charge cannot be posted. Bookings answers every one as 422 BOOKING_CHARGE_NOT_POSTABLE before any hold. */
export type BookingChargeRefusal =
  'charge_head_unusable' | 'no_collecting_entity' | 'tax_registration_required' | 'amount_not_postable';

const refused = (reason: BookingChargeRefusal): Result<never, DomainError> =>
  err(
    domainError(
      ReceivablesErrorCodes.BOOKING_CHARGE_NOT_POSTABLE,
      'The property cannot post this booking charge (OQ-208)',
      [{ field: 'reason', message: reason }],
    ),
  );

/** OQ-67: the live entity whose period holds the day (from inclusive, to exclusive). A later one is not yet in force. */
const inForceOn = (entities: readonly CollectingEntityRow[], day: LocalDate): CollectingEntityRow | null =>
  entities.find(
    (e) =>
      e.cancelledAt === null &&
      compareLocalDate(e.effectiveFrom, day) <= 0 &&
      (e.effectiveTo === null || compareLocalDate(e.effectiveTo, day) > 0),
  ) ?? null;

/**
 * OQ-208: Receivables' published booking-charge query (ADR-0005). The tax of the fee at its charge head's rate, the untaxed
 * deposit, the property's round-off and the total come from bookingCharge, which prices the lines with invoiceTotals (the
 * one definition of BR-MNY-02), so the quote equals the booking invoice. A charge the property could not post is a typed
 * refusal, never a throw. Other tenants' and properties' heads are invisible (RLS and the property scope of the reads).
 */
export class BookingChargeQuery {
  constructor(private readonly d: ReceivablesDeps) {}

  async price(input: BookingChargeRequest): Promise<Result<BookingChargePrice, DomainError>> {
    const free = input.feeMinor === 0n && input.depositMinor === 0n;
    if (free)
      return ok({
        chargeHeadId: input.chargeHeadId,
        taxRateBp: 0,
        collectingEntityId: null,
        fee: null,
        depositMinor: 0n,
        subtotalMinor: 0n,
        taxMinor: 0n,
        roundOffEnabled: false,
        roundOffMinor: 0n,
        totalMinor: 0n,
        currency: 'INR',
      });
    return this.d.uow.run({ tenantId: input.tenantId, propertyId: input.propertyId, userId: null }, async (tx) => {
      let taxRateBp = 0;
      if (input.chargeHeadId !== null) {
        const head = await tx.chargeHeads.get(input.chargeHeadId);
        if (!head) return refused('charge_head_unusable');
        taxRateBp = head.taxRateBp;
      } else if (input.feeMinor > 0n) return refused('charge_head_unusable');
      const fee = input.feeMinor > 0n;

      const entity = inForceOn(await tx.entities.listForProperty(), input.onDate);
      if (!entity) return refused('no_collecting_entity');
      // OQ-70: a taxed line needs the issuing entity's tax registration; an untaxed fee or a deposit does not.
      if (fee && taxRateBp > 0 && entity.taxRegistration === null) return refused('tax_registration_required');

      const roundOffEnabled = ((await tx.settings.get())?.settings ?? DEFAULT_BILLING_SETTINGS).roundOffEnabled;
      const charge = bookingCharge({
        feeMinor: input.feeMinor,
        depositMinor: input.depositMinor,
        taxRateBp: BigInt(fee ? taxRateBp : 0),
        roundOffEnabled,
      });
      if (!charge.ok) return refused('amount_not_postable');
      return ok(priceOf(input.chargeHeadId, fee ? taxRateBp : 0, entity.id, roundOffEnabled, charge.value));
    });
  }

  /** AMN-04: the ids (of those given) that name a live charge head of this tenant and property. One read for the batch. */
  async usableChargeHeads(tenantId: string, propertyId: string, ids: readonly string[]): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const wanted = new Set(ids);
    return this.d.uow.run({ tenantId, propertyId, userId: null }, async (tx) => {
      const live = await tx.chargeHeads.listLive();
      return new Set(live.filter((h) => h.tenantId === tenantId && wanted.has(h.id)).map((h) => h.id));
    });
  }
}

const priceOf = (
  chargeHeadId: string | null,
  taxRateBp: number,
  collectingEntityId: string,
  roundOffEnabled: boolean,
  c: BookingCharge,
): BookingChargePrice => ({
  chargeHeadId,
  taxRateBp,
  collectingEntityId,
  fee: c.fee
    ? {
        amountMinor: c.fee.amountMinor,
        taxMinor: c.fee.taxMinor,
        cgstMinor: c.fee.cgstMinor,
        sgstMinor: c.fee.sgstMinor,
      }
    : null,
  depositMinor: c.deposit?.amountMinor ?? 0n,
  subtotalMinor: c.subtotalMinor,
  taxMinor: c.taxMinor,
  roundOffEnabled,
  roundOffMinor: c.roundOffMinor,
  totalMinor: c.totalMinor,
  currency: 'INR',
});
