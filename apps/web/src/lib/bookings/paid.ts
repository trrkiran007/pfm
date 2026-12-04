/**
 * I6 slice 10 (BKG-02, BKG-04, BKG-06, BKG-12, BR-BKG-03, BR-BKG-06, OQ-213, OQ-218, OQ-219, OQ-297, OQ-299, API-04): the
 * helpers of the paid booking screens. Pure. Every amount, tax, refund, credit and decision is the server's answer: these
 * functions choose what to show from it and shape what the user typed (rupees to integer paise, trimmed text). No money rule
 * lives here.
 */
import { errorCodeOf } from '../errors';
import { formatMinor, parseRupeesToPaise } from '../money';
import { checkoutTarget, razorpayCheckoutPath, type CheckoutMode } from '../payments/checkout';
import type { Checked } from '../payments/forms';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type PayChoice = 'online' | 'account_credit';

/**
 * OQ-213: how a consumer may pay a paid quote. Online always; from account credit only when the server says the usable credit
 * covers the whole total (no mixed payment in MVP). A free quote names no option.
 */
export function consumerPayChoices(quote: {
  readonly requiresPayment: boolean;
  readonly credit?: { readonly coversTotal: boolean } | null;
}): PayChoice[] {
  if (!quote.requiresPayment) return [];
  return quote.credit?.coversTotal ? ['online', 'account_credit'] : ['online'];
}

/** BR-MNY-02: a signed amount of integer paise (the round-off), with a minus sign when negative. */
export function formatSignedMinor(minor: string, currency: string): string {
  if (!/^-?\d+$/.test(minor)) throw new RangeError(`money must be integer minor units, got "${minor}"`);
  return minor.startsWith('-') ? `−${formatMinor(minor.slice(1), currency)}` : formatMinor(minor, currency);
}

type DefaulterStatus = {
  readonly blocked: boolean;
  readonly daysOverdue: number | null;
  readonly reason?: 'overdue' | 'unavailable';
} | null;

/** BR-BKG-06 / OQ-292: what the quote says about the defaulter block: the days overdue, or that it could not be read. */
export function defaulterNotice(quote: {
  readonly defaulter?: DefaulterStatus;
}): { kind: 'overdue'; days: number } | { kind: 'unavailable' } | null {
  const d = quote.defaulter;
  if (!d || !d.blocked) return null;
  if (d.reason === 'unavailable' || d.daysOverdue === null) return { kind: 'unavailable' };
  return { kind: 'overdue', days: d.daysOverdue };
}

/** BR-BKG-06: the days of a 422 BOOKING_DEFAULTER_BLOCKED refusal (no amounts or numbers travel); null for anything else. */
export function defaulterDaysOf(error: unknown): number | null {
  if (errorCodeOf(error) !== 'BOOKING_DEFAULTER_BLOCKED') return null;
  const details = (error as { error?: { details?: Array<Record<string, unknown>> } }).error?.details ?? [];
  const days = details.find((d) => typeof d.daysOverdue === 'number')?.daysOverdue;
  return typeof days === 'number' ? days : null;
}

/** BKG-04: whole seconds left until the server's hold expiry at `nowMs`, floored at 0; 0 without a hold. */
export function holdSecondsLeft(holdExpiresAt: string | null | undefined, nowMs: number): number {
  if (!holdExpiresAt) return 0;
  const left = Date.parse(holdExpiresAt) - nowMs;
  return left > 0 ? Math.ceil(left / 1000) : 0;
}

/** BKG-04: a countdown as `m:ss`. */
export function formatCountdown(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** OQ-218: the hosted checkout's timeout: the server's remaining hold, never beyond the hold left now; 0 means do not open. */
export function checkoutTimeoutSeconds(
  order: { readonly checkoutTimeoutSeconds: number; readonly holdExpiresAt: string },
  nowMs: number,
): number {
  return Math.max(0, Math.min(order.checkoutTimeoutSeconds, holdSecondsLeft(order.holdExpiresAt, nowMs)));
}

/** ADR-0008: the page hosted checkout returns to for a booking order (ids only). */
export function bookingReturnPath(bookingId: string, paymentId: string): string {
  if (!UUID.test(bookingId) || !UUID.test(paymentId)) throw new Error('a booking and a payment are addressed by id');
  return `/app/my-bookings/${bookingId}/payments/${paymentId}/return`;
}

export interface BookingOrder {
  readonly bookingId: string;
  readonly paymentId: string;
  readonly checkout: { readonly provider: string; readonly keyId: string; readonly orderId: string };
  readonly holdExpiresAt: string;
  readonly checkoutTimeoutSeconds: number;
  readonly checkoutRestriction?: { readonly method: 'upi' | 'card' | 'netbanking' | 'wallet' };
}

/**
 * PAY-01 / OQ-218: where the browser goes to pay a booking order. The fake step (local and test builds) returns to the booking's
 * return page; Razorpay Standard Checkout opens on the I5 checkout page with the hold left as its timeout. Nothing opens once the
 * hold is gone (`expired`: the page re-reads the booking) or when this build has no checkout (`unavailable`).
 */
export function bookingCheckoutTarget(input: {
  readonly mode: CheckoutMode | null;
  readonly fakeCheckoutBase?: string | undefined;
  readonly webOrigin: string;
  readonly order: BookingOrder;
  readonly nowMs: number;
}): { kind: 'go'; url: string } | { kind: 'expired' } | { kind: 'unavailable' } {
  if (input.mode === null) return { kind: 'unavailable' };
  const timeout = checkoutTimeoutSeconds(input.order, input.nowMs);
  if (timeout <= 0) return { kind: 'expired' };
  const { order } = input;
  if (input.mode === 'fake') {
    const url = checkoutTarget({
      fakeCheckoutBase: input.fakeCheckoutBase,
      orderId: order.checkout.orderId,
      paymentId: order.paymentId,
      webOrigin: input.webOrigin,
      returnPath: bookingReturnPath(order.bookingId, order.paymentId),
    });
    return url ? { kind: 'go', url } : { kind: 'unavailable' };
  }
  return {
    kind: 'go',
    url: razorpayCheckoutPath(order.paymentId, order.checkout, order.checkoutRestriction?.method ?? null, timeout),
  };
}

export type ReturnState = 'payment' | 'deciding' | 'confirmed' | 'pending_approval' | 'lapsed' | 'credit';

/**
 * PAY-03 / BR-BKG-03: what the booking return page says, from the payment state and the booking status the server answered.
 * Until the payment succeeded only the payment outcome is shown. A successful payment on a live hold is being decided; on a
 * lapsed hold it confirms only if the slot is still free (else it stays as credit); on a closed booking it stays as credit.
 */
export function paymentReturnState(paymentState: string, bookingStatus: string): ReturnState {
  if (paymentState !== 'success') return 'payment';
  if (bookingStatus === 'confirmed' || bookingStatus === 'checked_in' || bookingStatus === 'completed')
    return 'confirmed';
  if (bookingStatus === 'pending_approval') return 'pending_approval';
  if (bookingStatus === 'held') return 'deciding';
  if (bookingStatus === 'expired') return 'lapsed';
  return 'credit';
}

export interface DepositRelease {
  readonly state: string;
  readonly held: string;
  readonly released: string | null;
  readonly deducted: string | null;
  readonly decidedBy?: string | null;
  readonly decidedAt?: string | null;
  readonly reason?: string | null;
}

/** OQ-297: what the member sees of a deposit: its state and amounts, never a reason (even if one were sent). */
export function memberDepositView(
  d: DepositRelease | null | undefined,
): { state: string; held: string; released: string | null; deducted: string | null } | null {
  if (!d) return null;
  return { state: d.state, held: d.held, released: d.released, deducted: d.deducted };
}

/**
 * BKG-12 / OQ-299: the deposit controls a staff member sees. Front desk releases in full only; the property manager and the
 * tenant admin may also deduct or forfeit. The server is the control (403 otherwise); this only hides what would be refused.
 */
export function depositReleaseControls(roles: readonly string[]): { release: boolean; deduct: boolean } {
  const deduct = roles.some((r) => r === 'TENANT_ADMIN' || r === 'PROPERTY_MANAGER');
  return { release: deduct || roles.includes('FRONT_DESK'), deduct };
}

export interface DepositReleaseDraft {
  readonly kind: 'full' | 'part' | 'forfeit';
  readonly amount: string;
  readonly reason: string;
}

/** BKG-12: the release body: in full (the held paise), in part (rupees typed, with a reason) or forfeited (0, with a reason). */
export function depositReleaseBody(
  d: DepositReleaseDraft,
  held: string,
  version: number,
): Checked<{ version: number; released: string; reason?: string }> {
  if (d.kind === 'full') return { ok: true, body: { version, released: held } };
  const reason = d.reason.trim();
  const released = d.kind === 'forfeit' ? '0' : parseRupeesToPaise(d.amount);
  const errors: string[] = [];
  if (released === null) errors.push('depositRelease.invalidAmount');
  if (reason === '') errors.push('depositRelease.reasonRequired');
  else if ([...reason].length > 300) errors.push('depositRelease.reasonTooLong');
  if (errors.length > 0 || released === null) return { ok: false, errors };
  return { ok: true, body: { version, released, reason } };
}

const DECIDABLE = ['confirmed', 'checked_in', 'completed', 'no_show'];

/** BKG-12: a held deposit may be decided once the booking ended (the server checks state and time again). */
export function canDecideDeposit(
  b: { readonly status: string; readonly endsAt: string; readonly depositRelease?: { readonly state: string } | null },
  nowMs: number,
): boolean {
  return b.depositRelease?.state === 'held' && DECIDABLE.includes(b.status) && Date.parse(b.endsAt) <= nowMs;
}

export type StaffOption = '' | 'offline' | 'add_to_invoice';
export type OfflineMode = 'cash' | 'bank_transfer' | 'upi' | 'demand_draft';

export interface StaffBookingDraft {
  readonly option: StaffOption;
  readonly mode: OfflineMode;
  readonly receivedOn: string;
  readonly reference: string;
  readonly bankName: string;
  readonly overrideReason: string;
}

type StaffExtras = {
  paymentOption?: 'offline' | 'add_to_invoice';
  offline?: { mode: OfflineMode; amount: string; receivedOn: string; reference?: string; bankName?: string };
  defaulterOverrideReason?: string;
};

/**
 * BKG-06 / OQ-214 / OQ-219: what a staff booking adds to its body. A paid quote names offline (the mode, the quoted total and
 * the day received: no part payment) or add to the next invoice; a free one names nothing. While the quote shows the account
 * blocked, staff give a reason (1 to 300 characters) to book over the block; otherwise none is sent.
 */
export function staffBookingExtras(
  quote: { readonly total: string; readonly requiresPayment: boolean; readonly defaulter?: DefaulterStatus },
  d: StaffBookingDraft,
): Checked<StaffExtras> {
  const errors: string[] = [];
  const body: StaffExtras = {};
  if (quote.requiresPayment) {
    if (d.option === '') errors.push('staffBook.optionRequired');
    else if (d.option === 'add_to_invoice') body.paymentOption = 'add_to_invoice';
    else if (!/^\d{4}-\d{2}-\d{2}$/.test(d.receivedOn)) errors.push('staffBook.receivedOnRequired');
    else {
      const reference = d.reference.trim();
      const bankName = d.bankName.trim();
      body.paymentOption = 'offline';
      body.offline = {
        mode: d.mode,
        amount: quote.total,
        receivedOn: d.receivedOn,
        ...(reference ? { reference } : {}),
        ...(bankName ? { bankName } : {}),
      };
    }
  }
  if (quote.defaulter?.blocked) {
    const reason = d.overrideReason.trim();
    if (reason === '') errors.push('staffBook.overrideRequired');
    else if ([...reason].length > 300) errors.push('staffBook.overrideTooLong');
    else body.defaulterOverrideReason = reason;
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, body };
}
