/**
 * I6 slice 10 (BKG-02, BKG-04, BKG-06, BKG-12, BR-BKG-03, BR-BKG-06, OQ-213, OQ-218, OQ-219, OQ-297, OQ-299, API-04): the
 * helpers of the paid booking screens. Pure. Every amount, tax, refund, credit and decision is the server's answer: these
 * functions choose what to show from it and shape what the user typed (rupees to integer paise, trimmed text). No money rule
 * lives here.
 */
import { errorCodeOf } from '../errors';
import type { Attempt } from '../idempotency';
import { parseRupeesToPaise } from '../money';
import {
  CHECKOUT_METHODS,
  checkoutTarget,
  razorpayCheckoutPath,
  type CheckoutMethod,
  type CheckoutMode,
} from '../payments/checkout';
import type { Checked } from '../payments/forms';

/** BR-MNY-02 (fix F14): the one signed formatter of the web app (lib/payments/format.ts), re-exported for the booking screens. */
export { formatSignedMinor } from '../payments/format';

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

/**
 * BR-BKG-06 / OQ-292 (fix F8, arch m2): what a 422 BOOKING_DEFAULTER_BLOCKED refusal at creation says: the days overdue
 * (`account_overdue`), or that the standing could not be read (`standing_unavailable`, or no days): never shown as debt.
 */
export function defaulterRefusal(error: unknown): { kind: 'overdue'; days: number } | { kind: 'unavailable' } | null {
  if (errorCodeOf(error) !== 'BOOKING_DEFAULTER_BLOCKED') return null;
  const details = (error as { error?: { details?: Array<Record<string, unknown>> } }).error?.details ?? [];
  if (details.some((d) => d.code === 'standing_unavailable')) return { kind: 'unavailable' };
  const days = defaulterDaysOf(error);
  return days === null ? { kind: 'unavailable' } : { kind: 'overdue', days };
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

/**
 * BKG-04 (fix F1, arch M1): the countdown asks its page to re-read the booking once per hold expiry, however often it re-renders
 * at 0 seconds left; another hold (a new expiry) may ask once more.
 */
export function createLapseGate(): { fire(holdExpiresAt: string, secondsLeft: number): boolean } {
  const fired = new Set<string>();
  return {
    fire(holdExpiresAt, secondsLeft) {
      if (secondsLeft > 0 || fired.has(holdExpiresAt)) return false;
      fired.add(holdExpiresAt);
      return true;
    },
  };
}

/** BKG-04 (fix F13, arch m7): the polite announcement of a hold: its time at the start (not every second), then its lapse. */
export function holdAnnouncement(
  startSeconds: number,
  secondsLeft: number,
): { key: 'paid.holdStarted'; vars: { time: string } } | { key: 'paid.holdLapsedAnnounce' } {
  return secondsLeft > 0
    ? { key: 'paid.holdStarted', vars: { time: formatCountdown(startSeconds) } }
    : { key: 'paid.holdLapsedAnnounce' };
}

/**
 * OQ-218 (fix F4, arch m1): the hosted checkout's timeout: the server's `checkoutTimeoutSeconds` (the hold left on the server's
 * clock) less the time elapsed since its answer (a monotonic clock), so the device clock never vetoes checkout; 0 means do not open.
 */
export function checkoutTimeoutSeconds(order: { readonly checkoutTimeoutSeconds: number }, elapsedMs: number): number {
  return Math.max(0, Math.floor(order.checkoutTimeoutSeconds - Math.max(0, elapsedMs) / 1000));
}

/**
 * OQ-218 (fix F4): the server clock's offset from this device, from the server's own time (the documented health answer, read on
 * the injected clock) at the midpoint of the round trip. 0 when the answer carries no time.
 */
export function serverOffsetMs(serverTime: string, sentAtMs: number, receivedAtMs: number): number {
  const at = Date.parse(serverTime);
  return Number.isNaN(at) ? 0 : at - Math.round((sentAtMs + receivedAtMs) / 2);
}

/** BKG-04 (fix F5, ct m7): a hold whose expiry passed on the server's clock is lapsed even before the sweep marks it expired. */
export function heldView(
  b: { readonly status: string; readonly holdExpiresAt: string | null },
  serverNowMs: number,
): 'pay' | 'lapsed' | null {
  if (b.status !== 'held' || !b.holdExpiresAt) return null;
  return holdSecondsLeft(b.holdExpiresAt, serverNowMs) > 0 ? 'pay' : 'lapsed';
}

export type PaymentDecision = 'pending' | 'placed' | 'unplaced';

/** BR-BKG-03 / R37 (fix F5): an expired paid booking's notice: definite credit once the server says the money was unplaced. */
export function expiredNoticeKey(b: {
  readonly status: string;
  readonly paymentOption: string | null;
  readonly paymentDecision?: PaymentDecision | null;
}): 'paid.expiredCredit' | 'paid.expiredHelp' | null {
  if (b.status !== 'expired' || !b.paymentOption) return null;
  return b.paymentDecision === 'unplaced' ? 'paid.expiredCredit' : 'paid.expiredHelp';
}

/** ADR-0008: the page hosted checkout returns to for a booking order (ids only). */
export function bookingReturnPath(bookingId: string, paymentId: string): string {
  if (!UUID.test(bookingId) || !UUID.test(paymentId)) throw new Error('a booking and a payment are addressed by id');
  return `/app/my-bookings/${bookingId}/payments/${paymentId}/return`;
}

/** PAY-03 (fix F2, arch M2): after the server verified a booking payment, the Razorpay checkout page goes to its return page. */
export function razorpayBookingReturn(
  fragment: { readonly bookingId?: string } | null,
  paymentId: string,
): string | null {
  return fragment?.bookingId ? bookingReturnPath(fragment.bookingId, paymentId) : null;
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
  /** Milliseconds since the order's answer arrived (a monotonic clock, never the device's wall clock). */
  readonly elapsedMs: number;
}): { kind: 'go'; url: string } | { kind: 'expired' } | { kind: 'unavailable' } {
  if (input.mode === null) return { kind: 'unavailable' };
  const timeout = checkoutTimeoutSeconds(input.order, input.elapsedMs);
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
    url: razorpayCheckoutPath(
      order.paymentId,
      order.checkout,
      order.checkoutRestriction?.method ?? null,
      timeout,
      order.bookingId,
    ),
  };
}

/** The return page states (their messages are paid.return.<state> and paid.return.<state>.help). */
export const RETURN_STATES = ['deciding', 'confirmed', 'pending_approval', 'lapsed', 'credit'] as const;
export type ReturnState = 'payment' | (typeof RETURN_STATES)[number];

/**
 * PAY-03 / BR-BKG-03: what the booking return page says, from the payment state and the booking status the server answered.
 * Until the payment succeeded only the payment outcome is shown. A successful payment on a live hold is being decided; on a
 * lapsed hold it confirms only if the slot is still free (else it stays as credit); on a closed booking it stays as credit.
 */
export function paymentReturnState(
  paymentState: string,
  bookingStatus: string,
  /** R37 / OQ-308 (fix F5): the server's payment decision; unplaced is definite credit. */
  paymentDecision?: PaymentDecision | null,
): ReturnState {
  if (paymentState !== 'success') return 'payment';
  if (paymentDecision === 'unplaced') return 'credit';
  if (bookingStatus === 'confirmed' || bookingStatus === 'checked_in' || bookingStatus === 'completed')
    return 'confirmed';
  if (bookingStatus === 'pending_approval') return 'pending_approval';
  if (bookingStatus === 'held') return 'deciding';
  if (bookingStatus === 'expired') return 'lapsed';
  return 'credit';
}

/** PAY-03 (fix F12, arch m6): the booking card of the return page: nothing yet, the booking read's error, loading, or a state. */
export function bookingReturnView(
  payment: { readonly state: string } | null,
  booking: { readonly status: string; readonly paymentDecision?: PaymentDecision | null } | null,
  bookingError: unknown,
):
  | { kind: 'none' }
  | { kind: 'error' }
  | { kind: 'loading' }
  | { kind: 'state'; state: Exclude<ReturnState, 'payment'> } {
  if (!payment) return { kind: 'none' };
  if (!booking) return bookingError != null ? { kind: 'error' } : { kind: 'loading' };
  const state = paymentReturnState(payment.state, booking.status, booking.paymentDecision ?? null);
  return state === 'payment' ? { kind: 'none' } : { kind: 'state', state };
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

/** The member-facing deposit states (paid.deposit.<state>). */
export const DEPOSIT_VIEW_STATES = [
  'held',
  'released',
  'partially_released',
  'forfeited',
  'refunded',
  'not_taken',
] as const;

/** OQ-299 (fix F10, arch m4): the roles a user holds in the active property: its own grants and the tenant-wide ones. */
export function rolesAt(
  grants: readonly { readonly role: string; readonly propertyId: string | null }[],
  propertyId: string | null,
): string[] {
  if (!propertyId) return [];
  return grants.filter((g) => g.propertyId === null || g.propertyId === propertyId).map((g) => g.role);
}

/** R38 / OQ-309 (fix F6): the system releases this deposit (mode automatic, or the route answered FEATURE_DISABLED). */
export function depositDecidedBySystem(d: { readonly mode?: string } | null | undefined, featureOff: boolean): boolean {
  if (!d) return false;
  return featureOff || d.mode === 'automatic';
}

/**
 * BKG-12 / OQ-299: the deposit controls a staff member sees. Front desk releases in full only; the property manager and the
 * tenant admin may also deduct or forfeit. The server is the control (403 otherwise); this only hides what would be refused.
 */
export function depositReleaseControls(roles: readonly string[]): { release: boolean; deduct: boolean } {
  const deduct = roles.some((r) => r === 'TENANT_ADMIN' || r === 'PROPERTY_MANAGER');
  return { release: deduct || roles.includes('FRONT_DESK'), deduct };
}

export const DEPOSIT_KINDS = ['full', 'part', 'forfeit'] as const;

export interface DepositReleaseDraft {
  readonly kind: (typeof DEPOSIT_KINDS)[number];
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
export const OFFLINE_MODES = ['cash', 'bank_transfer', 'upi', 'demand_draft'] as const;
export type OfflineMode = (typeof OFFLINE_MODES)[number];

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

/** ADR-0007 (fix F9, arch m3): the key of one submission: the same body keeps its key, a changed body (pay option) gets a new one. */
export function submissionKey(attempt: Attempt, body: unknown): string {
  return attempt.key(JSON.stringify(body));
}

/** OQ-56 (fix F11, arch m5): only the latest request may set its answer; `clear` ends every earlier one. */
export function createLatest(): { next(): number; isLatest(n: number): boolean; clear(): void } {
  let current = 0;
  return {
    next: () => ++current,
    isLatest: (n) => n === current,
    clear: () => void ++current,
  };
}

type QuoteFees = {
  readonly requiresPayment: boolean;
  readonly convenienceFees?: {
    readonly methodRequired: boolean;
    readonly methods: readonly {
      readonly method: CheckoutMethod;
      readonly bearer: 'property' | 'payer';
      readonly convenienceFee: string;
      readonly amountPayable: string;
    }[];
  };
};

/** PAY-09 / OQ-306 (fix F3): the online methods the payer chooses from while the quote requires a method (the quote's fees). */
export function payMethodChoices(quote: QuoteFees): NonNullable<QuoteFees['convenienceFees']>['methods'] {
  if (!quote.requiresPayment || !quote.convenienceFees?.methodRequired) return [];
  return quote.convenienceFees.methods;
}

/** PAY-09 / OQ-306: what the booking's payment order names: the method and exactly the quote's fee for it, or nothing. */
export type BookingOrderBody = { method?: CheckoutMethod; convenienceFee?: string };

export function bookingOrderBody(quote: QuoteFees, method: string | null): Checked<BookingOrderBody> {
  const choices = payMethodChoices(quote);
  if (choices.length === 0) return { ok: true, body: {} };
  const chosen = choices.find((m) => m.method === method);
  if (!chosen) return { ok: false, errors: ['paid.methodRequired'] };
  return { ok: true, body: { method: chosen.method, convenienceFee: chosen.convenienceFee } };
}

/** OQ-306: the held booking's page (by id, ADR-0008) carrying the payer's method and quoted fee in its query. */
export function heldBookingPath(bookingId: string, body: BookingOrderBody): string {
  if (!UUID.test(bookingId)) throw new Error('a booking is addressed by its id');
  const path = `/app/my-bookings/${bookingId}`;
  if (!body.method || body.convenienceFee === undefined) return path;
  return `${path}?${new URLSearchParams({ method: body.method, fee: body.convenienceFee }).toString()}`;
}

/** OQ-306: the method and fee the held page sends with the payment order; anything malformed is none (the server re-checks). */
export function parseHeldChoice(search: string): BookingOrderBody {
  const params = new URLSearchParams(search.replace(/^\?/, ''));
  const method = params.get('method');
  const fee = params.get('fee');
  if (!method || !(CHECKOUT_METHODS as readonly string[]).includes(method) || !fee || !/^\d{1,10}$/.test(fee))
    return {};
  return { method: method as CheckoutMethod, convenienceFee: fee };
}

/** The pay option labels (paid.option.<option>): the consumer's and the staff options. */
export const PAY_OPTION_LABELS = ['online', 'account_credit', 'offline', 'add_to_invoice'] as const;

/** The quote's line codes (quote.<code>). */
export const QUOTE_LINE_CODES = ['fee', 'tax', 'deposit'] as const;

/** NFR-15 (fix F16): every message key these helpers return for the screens to translate. */
export const PAID_MESSAGE_KEYS = [
  'depositRelease.invalidAmount',
  'depositRelease.reasonRequired',
  'depositRelease.reasonTooLong',
  'staffBook.optionRequired',
  'staffBook.receivedOnRequired',
  'staffBook.overrideRequired',
  'staffBook.overrideTooLong',
  'paid.methodRequired',
  'paid.holdStarted',
  'paid.holdLapsedAnnounce',
  'paid.expiredCredit',
  'paid.expiredHelp',
] as const;
