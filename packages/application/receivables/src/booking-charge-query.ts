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
  isUuid,
  ok,
  type DomainError,
  type LocalDate,
  type Result,
} from '@propsquare/shared-kernel';
import type { ChargeHeadRow, CollectingEntityRow, ReceivablesDeps } from './ports';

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
  /** F4: the head's HSN/SAC code as an invoice line from the head carries it (null when the head has none). */
  readonly hsnSac: string | null;
  /** F4: the line description an invoice line from the head carries by default (the head's name). */
  readonly description: string;
}

export interface BookingChargePrice {
  /** The head of the fee line; null when there is no fee (a deposit-only or free charge reads no head, F5). */
  readonly chargeHeadId: string | null;
  /**
   * The head's current rate (basis points) at the time of the read; 0 when there is no fee. Heads keep no rate history,
   * so the caller snapshots this value with the booking and the booking invoice uses the snapshot (OQ-208).
   */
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

const REASON_TEXT: Readonly<Record<BookingChargeRefusal, string>> = {
  charge_head_unusable: 'The charge head of the fee is not a live charge head of this property',
  no_collecting_entity: 'No collecting entity is in force on the day',
  tax_registration_required: 'A taxed fee needs the collecting entity to have a tax registration',
  amount_not_postable: 'The amount cannot be stated on an invoice',
};

/**
 * F6: the reason travels in the stable `code` of the detail (`{ field: 'reason', code }`, the stable-detail shape the
 * receivables opening import uses for its faults); the message beside it is translatable text only.
 */
const refused = (reason: BookingChargeRefusal): Result<never, DomainError> =>
  err(
    domainError(
      ReceivablesErrorCodes.BOOKING_CHARGE_NOT_POSTABLE,
      'The property cannot post this booking charge (OQ-208)',
      [{ field: 'reason', code: reason, message: REASON_TEXT[reason] }],
    ),
  );

/** F7: a head counts only when the read itself proves it live, of this tenant and of this property. */
const usableIn = (h: ChargeHeadRow, tenantId: string, propertyId: string): boolean =>
  h.tenantId === tenantId && h.propertyId === propertyId && h.deletedAt === null;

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
        chargeHeadId: null,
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
    // F5: the head is looked up only for a fee; a zero fee (a deposit alone) has no taxed line and needs no head.
    const fee = input.feeMinor > 0n;
    // F10: a malformed id is a typed refusal before any read (the database would reject it as a uuid).
    if (fee && (input.chargeHeadId === null || !isUuid(input.chargeHeadId))) return refused('charge_head_unusable');
    return this.d.uow.run({ tenantId: input.tenantId, propertyId: input.propertyId, userId: null }, async (tx) => {
      let head: ChargeHeadRow | null = null;
      if (fee && input.chargeHeadId !== null) {
        head = await tx.chargeHeads.get(input.chargeHeadId);
        if (!head || !usableIn(head, input.tenantId, input.propertyId)) return refused('charge_head_unusable');
      }
      const taxRateBp = head?.taxRateBp ?? 0;

      const entity = inForceOn(await tx.entities.listForProperty(), input.onDate);
      if (!entity) return refused('no_collecting_entity');
      // OQ-70: a taxed line needs the issuing entity's tax registration; an untaxed fee or a deposit does not.
      if (head && taxRateBp > 0 && entity.taxRegistration === null) return refused('tax_registration_required');

      const roundOffEnabled = ((await tx.settings.get())?.settings ?? DEFAULT_BILLING_SETTINGS).roundOffEnabled;
      const charge = bookingCharge({
        feeMinor: input.feeMinor,
        depositMinor: input.depositMinor,
        taxRateBp: BigInt(taxRateBp),
        roundOffEnabled,
      });
      if (!charge.ok) return refused('amount_not_postable');
      return ok(priceOf(head, entity.id, roundOffEnabled, charge.value));
    });
  }

  /**
   * AMN-04: the ids (of those given) that name a live charge head of this tenant and property. F7: one batched read of the
   * named ids only, filtered here as well as by the repository and RLS; a malformed id is never sent to the database.
   */
  async usableChargeHeads(tenantId: string, propertyId: string, ids: readonly string[]): Promise<Set<string>> {
    const wanted: string[] = [...new Set(ids.filter((id) => isUuid(id)))];
    if (wanted.length === 0) return new Set();
    return this.d.uow.run({ tenantId, propertyId, userId: null }, async (tx) => {
      const found = await tx.chargeHeads.getMany(wanted);
      return new Set(found.filter((h) => wanted.includes(h.id) && usableIn(h, tenantId, propertyId)).map((h) => h.id));
    });
  }
}

const priceOf = (
  head: ChargeHeadRow | null,
  collectingEntityId: string,
  roundOffEnabled: boolean,
  c: BookingCharge,
): BookingChargePrice => ({
  chargeHeadId: c.fee && head ? head.id : null,
  taxRateBp: c.fee && head ? head.taxRateBp : 0,
  collectingEntityId,
  fee:
    c.fee && head
      ? {
          amountMinor: c.fee.amountMinor,
          taxMinor: c.fee.taxMinor,
          cgstMinor: c.fee.cgstMinor,
          sgstMinor: c.fee.sgstMinor,
          hsnSac: head.hsnSac,
          description: head.name,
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
