import { abortable, AppErrorCodes, auditBy, type RequestMeta } from '@propsquare/application-kernel';
import {
  BOOKING_OFFLINE_MODES,
  bookingInvoiceLines,
  DEFAULT_PAYMENT_SETTINGS,
  planBookingOfflinePayment,
  ReceivablesErrorCodes,
  type BookingOfflineMode,
} from '@propsquare/domain-receivables';
import { enter } from './access';
import {
  domainError,
  err,
  isLocalDate,
  isUuid,
  localDateInZone,
  ok,
  type Actor,
  type DomainError,
  type LocalDate,
  type Result,
} from '@propsquare/shared-kernel';
import { chargeRowOf, MAX_BOOKING_ORDER_MINOR, type BookingChargeSnapshotInput } from './online-payments';
import { postPayment, referenceKeyOf, rolesOnProperty, type ReceiptTokenIssuer } from './payments';
import { enterPostingGate, type PostingContext, type PostingGate } from './posting';
import type { AccountParty, PaymentRow, R, ReceivablesDeps, ReceivablesTx } from './ports';

/**
 * I6 slice 6 (BKG-06, OQ-214): the offline details staff take for a booking: one of the booking offline modes, the day the money
 * was received (property-local), an optional reference and bank. The amount is the booking's snapshot total (no part payment).
 */
export interface BookingOfflineDetails {
  readonly mode: BookingOfflineMode;
  /** YYYY-MM-DD, the property-local day the money was received (a real calendar day, not in the future). */
  readonly receivedOn: string;
  readonly reference: string | null;
  readonly bankName: string | null;
}

/** I6 slice 6 (BKG-06, OQ-214): Bookings' request to record the offline payment of a staff booking's live hold. */
export interface BookingOfflineRequest {
  readonly tenantId: string;
  readonly propertyId: string;
  readonly bookingId: string;
  readonly party: AccountParty;
  readonly amountMinor: bigint;
  readonly charge: BookingChargeSnapshotInput;
  readonly offline: BookingOfflineDetails;
  /** The staff member who took the money (their roles on the property decide the I5 approval plan, OQ-105). */
  readonly actor: Actor;
  readonly meta: RequestMeta;
}

/** What Receivables recorded for an offline booking payment: the payment, its receipt and the account (ids only). */
export interface BookingOfflineRecorded {
  readonly paymentId: string;
  readonly receiptId: string;
  readonly accountId: string;
  readonly amountMinor: bigint;
  /** OQ-125 (fix F11): other payments of the property with this non-cash mode and reference (a warning; ids only). */
  readonly duplicateReference?: readonly string[];
}

/** I6 slice 6 (BKG-06, OQ-215): Bookings' request to bill a staff booking to the member's next invoice. */
export interface BookingInvoiceChargeRequest {
  readonly tenantId: string;
  readonly propertyId: string;
  readonly bookingId: string;
  readonly party: AccountParty;
  readonly charge: BookingChargeSnapshotInput;
  readonly actor: Actor;
  readonly meta: RequestMeta;
}

/** I6 slice 6 (BKG-06, API-08): the Receivables ids of a booking, where known (ids only; never numbers, ADR-0008). */
export interface BookingPaymentRefs {
  readonly offlinePaymentId: string | null;
  readonly receiptId: string | null;
  readonly invoiceId: string | null;
}

const MAX_TEXT = 100;
const invalid = (field: string, message: string): DomainError =>
  domainError(AppErrorCodes.VALIDATION_FAILED, 'Validation failed', [{ field, message }]);
const billingOff = () =>
  domainError('MODULE_DISABLED', 'The billing module is not enabled for this property', [{ module: 'billing' }]);
const entityChanged = () =>
  domainError(AppErrorCodes.COLLECTING_ENTITY_CHANGED, 'The collecting entity changed since the quote; quote again', [
    { reason: 'entity_changed' },
  ]);
const bookingClosed = () =>
  domainError(AppErrorCodes.HOLD_EXPIRED, 'The hold on this slot has expired; quote again', [
    { reason: 'booking_closed' },
  ]);
const alreadyInvoiced = () =>
  domainError(AppErrorCodes.INVALID_STATE, 'This booking is already invoiced', [{ reason: 'already_paid' }]);
const NOT_POSTABLE_TEXT = {
  amount_not_postable: 'The amount cannot be stated on an invoice',
  tax_registration_required: 'A taxed fee needs the collecting entity to have a tax registration',
} as const;
/** The quote's refusal shape (OQ-208, F6 of slice 3): the reason is the stable `code` of the detail. */
const notPostable = (reason: keyof typeof NOT_POSTABLE_TEXT) =>
  domainError(
    ReceivablesErrorCodes.BOOKING_CHARGE_NOT_POSTABLE,
    'The property cannot post this booking charge (OQ-208)',
    [{ field: 'reason', code: reason, message: NOT_POSTABLE_TEXT[reason] }],
  );
const notFound = () => domainError('NOT_FOUND', 'Not found');

/**
 * Fix F4 (architect M2, OQ-264): the checks the booking settlement will run, run before any money is taken or any confirmation:
 * the snapshot's lines must give its tax, round-off and total (the BR-MNY-02 definition; else amount_not_postable), and a taxed fee needs the snapshot
 * entity's tax registration (OQ-70). `not_postable` then arises only from drift after the confirmation.
 */
function settlementPrecheck(charge: BookingChargeSnapshotInput, gate: PostingGate): DomainError | null {
  const lines = bookingInvoiceLines(chargeRowOf('', '', charge));
  if (!lines.ok) return notPostable('amount_not_postable');
  const taxed = lines.value.lines.some((l) => l.taxRateBp > 0n);
  if (taxed && gate.entity.taxRegistration === null) return notPostable('tax_registration_required');
  return null;
}

const text = (v: string | null): boolean => v === null || (v.trim().length > 0 && v.length <= MAX_TEXT);

/** The checks that need no row: ids, party, amount against the snapshot, the offline details' shape. */
function shape(input: {
  readonly bookingId: string;
  readonly party: AccountParty;
  readonly charge: BookingChargeSnapshotInput;
  readonly amountMinor?: bigint;
  readonly offline?: BookingOfflineDetails;
}): DomainError | null {
  if (!isUuid(input.bookingId)) return invalid('bookingId', 'must be a booking id');
  if ((input.party.kind !== 'unit' && input.party.kind !== 'member') || !isUuid(input.party.id))
    return invalid('party', 'must name a unit or a member by id');
  const total = input.charge.totalMinor;
  if (
    typeof total !== 'bigint' ||
    total < 1n ||
    total > MAX_BOOKING_ORDER_MINOR ||
    !isUuid(input.charge.collectingEntityId)
  )
    return invalid('charge', 'must be the booking snapshot');
  if (input.amountMinor !== undefined && input.amountMinor !== total)
    return invalid('amountMinor', 'must equal the booking total (no part payment)');
  return input.offline ? offlineShape(input.offline) : null;
}

/** OQ-214: the offline details' shape (a booking offline mode, a calendar day, short texts). */
function offlineShape(o: BookingOfflineDetails): DomainError | null {
  if (!(BOOKING_OFFLINE_MODES as readonly string[]).includes(o.mode))
    return invalid('mode', 'must be cash, bank_transfer, upi or demand_draft (a cheque cannot pay a booking)');
  if (!isLocalDate(o.receivedOn)) return invalid('receivedOn', 'must be a calendar date (YYYY-MM-DD)');
  if (!text(o.reference)) return invalid('reference', 'must be 1 to 100 characters');
  if (!text(o.bankName)) return invalid('bankName', 'must be 1 to 100 characters');
  return null;
}

/**
 * I6 slice 6 (BKG-06, OQ-214, OQ-215, OQ-259, ADR-0005, ADR-0015): Receivables' side of staff booking on behalf of a member,
 * published through `BookingCheckout`. Each command runs in Receivables' own transaction (never inside a bookings transaction),
 * takes the per-booking lock first (OQ-262: a closure marker written meanwhile is seen), refuses a booking closed before
 * confirmation (409 HOLD_EXPIRED) and an entity in force other than the snapshot's (409 COLLECTING_ENTITY_CHANGED, R10), and is
 * idempotent per booking.
 *
 * - `offlinePlan`: before any hold, whether the offline payment would post at once (no cheque; front desk cash only; no
 *   approval: 422 BOOKING_PAYMENT_NEEDS_APPROVAL). Read-only.
 * - `recordOffline`: the I5 offline payment as `success` with `purpose = booking` and the booking reference (migration 0105), the
 *   snapshot kept for the booking invoice (OQ-259), posted with no invoices so its whole amount is an advance lot reserved for
 *   the booking (OQ-212), its receipt numbered in the posting transaction (RCT-01, RCT-02); `payment.succeeded.v1` carries the
 *   booking, so the Bookings payment consumer decides it if the caller never does (crash recovery).
 * - `chargeToInvoice`: the snapshot kept for the booking invoice and the booking's account (created at first use, OQ-64); no
 *   money moves. The invoice is posted from it when the booking is confirmed (the settlement consumer), due on the next recurring
 *   due date (OQ-215).
 * - `paymentRefs`: the offline payment, its receipt and the booking invoice of each booking, where they exist (read-only).
 */
export class BookingStaffPayments {
  constructor(
    private readonly d: ReceivablesDeps,
    private readonly tokens: ReceiptTokenIssuer,
  ) {}

  async offlinePlan(input: {
    readonly tenantId: string;
    readonly propertyId: string;
    readonly amountMinor: bigint;
    readonly offline: BookingOfflineDetails;
    readonly actor: Actor;
    readonly meta?: RequestMeta;
  }): Promise<Result<true, DomainError>> {
    if (typeof input.amountMinor !== 'bigint' || input.amountMinor < 1n || input.amountMinor > MAX_BOOKING_ORDER_MINOR)
      return err(invalid('amountMinor', `must be 1 to ${MAX_BOOKING_ORDER_MINOR} paise`));
    const bad = offlineShape(input.offline);
    if (bad) return err(bad);
    // Fix F9 (architect m5, m6): the recorder's payment-create grant and the property's own timezone (never the caller's).
    const e = await this.enterPayment(input);
    if (!e.ok) return e;
    const settings = await this.d.uow.run(
      { tenantId: input.tenantId, propertyId: input.propertyId, userId: input.actor.userId },
      async (tx) => (await tx.paymentSettings.get())?.settings ?? DEFAULT_PAYMENT_SETTINGS,
    );
    const planned = planBookingOfflinePayment({
      mode: input.offline.mode,
      recorderRole: rolesOnProperty(input.actor, input.tenantId, input.propertyId),
      amountMinor: input.amountMinor,
      paymentDate: input.offline.receivedOn as LocalDate,
      today: localDateInZone(this.d.clock.now(), e.value.timezone),
      frontDeskCashLimitMinor: settings.frontDeskCashLimitMinor,
      backdateLimitDays: settings.backdateLimitDays,
    });
    return planned.ok ? ok(true) : planned;
  }

  async recordOffline(input: BookingOfflineRequest): R<BookingOfflineRecorded> {
    const bad = shape(input);
    if (bad) return err(bad);
    const { tenantId, propertyId, actor, meta, bookingId } = input;
    // Fix F9 (architect m5, m6): payment-create asserted for the recorder (front desk: cash within the limit, OQ-105), billing
    // enabled, and the property's own timezone.
    const e = await this.enterPayment(input);
    if (!e.ok) return e;
    const roles = rolesOnProperty(actor, tenantId, propertyId);
    const ctx = this.ctxOf(input, e.value.timezone);
    return abortable(() =>
      this.d.uow.run({ tenantId, propertyId, userId: actor.userId }, async (tx) => {
        const charges = need(tx.bookingCharges, 'booking charges');
        // OQ-262: the booking lock first, so a closure marker written meanwhile is seen (or waits for this one).
        await charges.lockBooking(bookingId);
        // Idempotent per booking: the offline payment already recorded for it is answered as it is.
        const kept = await this.keptOffline(tx, bookingId);
        if (kept) return ok(kept);
        if (await charges.isClosed(bookingId)) return err(bookingClosed());
        if ((await charges.get(bookingId))?.settlement === 'invoiced') return err(alreadyInvoiced());
        // ADR-0015: the posting gate (FOR SHARE) and the entity in force: the snapshot's or nothing (R10).
        const gate = await enterPostingGate(tx, ctx);
        if (gate.entity.id !== input.charge.collectingEntityId) return err(entityChanged());
        const unpostable = settlementPrecheck(input.charge, gate);
        if (unpostable) return err(unpostable);
        const settings = (await tx.paymentSettings.get())?.settings ?? DEFAULT_PAYMENT_SETTINGS;
        // BR-PAY-06 / BR-PAY-07 under the gate: a payment that would wait for an approval is refused, nothing written.
        const planned = planBookingOfflinePayment({
          mode: input.offline.mode,
          recorderRole: roles,
          amountMinor: input.amountMinor,
          paymentDate: input.offline.receivedOn as LocalDate,
          today: gate.today,
          frontDeskCashLimitMinor: settings.frontDeskCashLimitMinor,
          backdateLimitDays: settings.backdateLimitDays,
        });
        if (!planned.ok) return planned;
        const [account] = await tx.accounts.lockParties([input.party]);
        if (!account) return err(domainError('NOT_FOUND', 'Not found'));
        const now = this.d.clock.now();
        const row: PaymentRow = {
          id: this.d.ids.next(),
          tenantId,
          propertyId,
          accountId: account.id,
          collectingEntityId: gate.entity.id,
          channel: 'offline',
          mode: input.offline.mode,
          state: 'success',
          amountMinor: input.amountMinor,
          paymentDate: input.offline.receivedOn as LocalDate,
          reference: input.offline.reference,
          bankName: input.offline.bankName,
          instrumentUploadKey: null,
          recordedBy: actor.userId,
          cashLimitMinor: settings.frontDeskCashLimitMinor,
          backdateLimitDays: settings.backdateLimitDays,
          manualAllocation: null,
          chequeNumber: null,
          chequeDate: null,
          creditOnReceipt: null,
          // OQ-214 (migration 0105): an offline payment for a booking names it; it pays no invoice.
          purpose: 'booking',
          bookingReference: bookingId,
          postedAt: now,
          createdAt: now,
          version: 1,
        };
        // OQ-125 (fix F11): a repeated non-cash reference is a warning, compared inside this transaction (as the I5 record).
        const referenceKey = referenceKeyOf(row.mode, row.reference);
        const duplicates = referenceKey ? await tx.payments.duplicateReferences(row.mode, referenceKey) : [];
        await tx.payments.insert(row);
        // OQ-259: the snapshot the booking invoice posts from, kept once per booking.
        await charges.insertIfAbsent(chargeRowOf(bookingId, account.id, input.charge));
        await tx.audit.record({
          action: 'receivables.payment.recorded',
          entityType: 'payment',
          entityId: row.id,
          tenantId,
          propertyId,
          ...auditBy(actor, meta),
          after: {
            accountId: account.id,
            mode: row.mode,
            state: row.state,
            amountMinor: row.amountMinor.toString(),
            paymentDate: row.paymentDate,
            approvals: [],
            manualAllocation: false,
            duplicateReference: duplicates.length,
            purpose: 'booking',
            bookingId,
          },
        });
        // No invoices: the whole amount becomes the payment's advance lot, reserved for the booking (OQ-212); the receipt is
        // numbered here, last (RCT-02, BR-MNY-05).
        const posted = await postPayment(tx, ctx, gate, this.tokens, row, account, 'validation', undefined, []);
        return ok({
          paymentId: row.id,
          receiptId: posted.receipt.id,
          accountId: account.id,
          amountMinor: row.amountMinor,
          ...(duplicates.length > 0 ? { duplicateReference: duplicates } : {}),
        });
      }),
    );
  }

  async chargeToInvoice(input: BookingInvoiceChargeRequest): R<{ readonly accountId: string }> {
    const bad = shape(input);
    if (bad) return err(bad);
    const { tenantId, propertyId, actor, meta, bookingId } = input;
    if (!(await this.d.modules.isEnabled(tenantId, propertyId, 'billing'))) return err(billingOff());
    // Fix F9 (architect m5): the property's own timezone, never the caller's.
    const property = await this.d.properties.find(tenantId, propertyId);
    if (!property) return err(notFound());
    const ctx = this.ctxOf(input, property.timezone);
    return abortable(() =>
      this.d.uow.run({ tenantId, propertyId, userId: actor.userId }, async (tx) => {
        const charges = need(tx.bookingCharges, 'booking charges');
        await charges.lockBooking(bookingId);
        if (await charges.isClosed(bookingId)) return err(bookingClosed());
        const existing = await charges.get(bookingId);
        if (existing) return ok({ accountId: existing.accountId });
        const gate = await enterPostingGate(tx, ctx);
        if (gate.entity.id !== input.charge.collectingEntityId) return err(entityChanged());
        const unpostable = settlementPrecheck(input.charge, gate);
        if (unpostable) return err(unpostable);
        const [account] = await tx.accounts.lockParties([input.party]);
        if (!account) return err(domainError('NOT_FOUND', 'Not found'));
        await charges.insertIfAbsent(chargeRowOf(bookingId, account.id, input.charge));
        await tx.audit.record({
          action: 'receivables.booking_charge.to_invoice',
          entityType: 'account',
          entityId: account.id,
          tenantId,
          propertyId,
          ...auditBy(actor, meta),
          after: { bookingId, amountMinor: input.charge.totalMinor.toString() },
        });
        return ok({ accountId: account.id });
      }),
    );
  }

  async paymentRefs(input: {
    readonly tenantId: string;
    readonly propertyId: string;
    readonly bookingIds: readonly string[];
  }): Promise<ReadonlyMap<string, BookingPaymentRefs>> {
    const ids = [...new Set(input.bookingIds.filter(isUuid))];
    if (ids.length === 0) return new Map();
    return this.d.uow.run({ tenantId: input.tenantId, propertyId: input.propertyId, userId: null }, async (tx) =>
      tx.payments.bookingRefsOf ? tx.payments.bookingRefsOf(ids) : new Map(),
    );
  }

  private async keptOffline(tx: ReceivablesTx, bookingId: string): Promise<BookingOfflineRecorded | null> {
    const found = tx.payments.offlineBookingPayment ? await tx.payments.offlineBookingPayment(bookingId) : null;
    if (!found) return null;
    const receipt = (await tx.receipts.ofPayments([found.id])).get(found.id);
    if (!receipt) throw new Error(`offline booking payment ${found.id} has no receipt`);
    return { paymentId: found.id, receiptId: receipt.id, accountId: found.accountId, amountMinor: found.amountMinor };
  }

  /**
   * Fix F9 (architect m6, BR-ACC-01): the recorder's payment-create grant (front desk: cash within the limit, OQ-105; the plan
   * and the record refuse front desk's other modes), billing enabled and the property found in the actor's tenant; answers the
   * property's timezone. A request naming another tenant than the actor's is not found.
   */
  private async enterPayment(input: {
    readonly tenantId: string;
    readonly propertyId: string;
    readonly actor: Actor;
    readonly meta?: RequestMeta;
  }): Promise<Result<{ readonly timezone: string }, DomainError>> {
    const meta = input.meta ?? { requestId: this.d.ids.next(), ip: null, userAgent: null };
    const e = await enter(
      this.d,
      input.actor,
      input.propertyId,
      'payment:create',
      meta,
      { type: 'payment' },
      'cash_within_limit',
    );
    if (!e.ok) return e;
    if (e.value.tenantId !== input.tenantId) return err(notFound());
    return ok({ timezone: e.value.timezone });
  }

  private ctxOf(
    input: {
      readonly tenantId: string;
      readonly propertyId: string;
      readonly actor: Actor;
      readonly meta: RequestMeta;
    },
    timezone: string,
  ): PostingContext {
    return {
      tenantId: input.tenantId,
      propertyId: input.propertyId,
      timezone,
      actor: input.actor,
      meta: input.meta,
      ids: this.d.ids,
      clock: this.d.clock,
    };
  }
}

const need = <T>(v: T | undefined, what: string): T => {
  if (v === undefined) throw new Error(`the receivables unit of work has no ${what}`);
  return v;
};
