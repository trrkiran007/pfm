/**
 * PAY-01 / PAY-03 / OQ-101 (I5 slice 8): launching hosted checkout and reading its return. Pure. The client never marks anything
 * paid: the return page sends what checkout handed back to the server's verify route and shows the server's state.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ORDER_ID = /^[A-Za-z]{2,10}_[A-Za-z0-9]{6,40}$/;
const GATEWAY_ID = /^[A-Za-z]{2,10}_[A-Za-z0-9]{6,40}$/;
const SIGNATURE = /^[0-9a-f]{64}$/;

/** The page hosted checkout returns to, addressed by the payment id only (ADR-0008). */
export function paymentReturnPath(paymentId: string): string {
  if (!UUID.test(paymentId)) throw new Error('a payment is addressed by its id');
  return `/app/my-billing/payments/${paymentId}/return`;
}

/**
 * Where the browser goes to pay with the fake gateway's local checkout step (NEXT_PUBLIC_FAKE_CHECKOUT_URL, local and test
 * builds only). No tenant travels: the step takes the webhook's tenant from the order's credential (I5 slice 8 fix, D2).
 */
export function checkoutTarget(input: {
  readonly fakeCheckoutBase: string | undefined;
  readonly orderId: string;
  readonly paymentId: string;
  readonly webOrigin: string;
  /** I6 slice 10 (OQ-218): the page to return to (a booking's return page); the I5 payment return page by default. */
  readonly returnPath?: string;
}): string | null {
  if (!input.fakeCheckoutBase || !ORDER_ID.test(input.orderId)) return null;
  const url = new URL(`${input.fakeCheckoutBase.replace(/\/+$/, '')}/${input.orderId}`);
  url.searchParams.set('return', `${input.webOrigin}${input.returnPath ?? paymentReturnPath(input.paymentId)}`);
  return url.toString();
}

/** I5 slice 8 fix (owner ruling Q1): which hosted checkout this build can launch. */
export type CheckoutMode = 'fake' | 'razorpay';

/**
 * PAY-01 (owner ruling Q1, architect M1): decided before any order is created. The fake step when this build names it (local and
 * test), else Razorpay Standard Checkout when the build enables it (NEXT_PUBLIC_RAZORPAY_CHECKOUT), else none: the pay card then
 * says online payment is not available and creates nothing.
 */
export function checkoutMode(cfg: {
  readonly fakeCheckoutBase: string | undefined;
  readonly razorpayEnabled: boolean;
}): CheckoutMode | null {
  if (cfg.fakeCheckoutBase) return 'fake';
  return cfg.razorpayEnabled ? 'razorpay' : null;
}

const KEY_ID = /^rzp_(?:test|live)_[A-Za-z0-9]{1,40}$/;

/** The Razorpay checkout page of a payment (by its id, ADR-0008); the public key id and the order id travel in the fragment. */
/** I5 slice 9 fix (C1): the online methods a checkout may be restricted to (the server names it; never an amount). */
export type CheckoutMethod = 'upi' | 'card' | 'netbanking' | 'wallet';
export const CHECKOUT_METHODS = ['upi', 'card', 'netbanking', 'wallet'] as const;
const isCheckoutMethod = (v: unknown): v is CheckoutMethod =>
  typeof v === 'string' && (CHECKOUT_METHODS as readonly string[]).includes(v);

export function razorpayCheckoutPath(
  paymentId: string,
  checkout: { keyId: string; orderId: string },
  method?: CheckoutMethod | null,
  /** I6 slice 10 (OQ-218): a booking order's checkout closes after the hold left (whole seconds above 0). */
  timeoutSeconds?: number | null,
  /** I6 slice 10 fix (F2, ADR-0008): a booking order's booking, so the page returns to it after verify (a UUID or none). */
  bookingId?: string | null,
): string {
  if (!UUID.test(paymentId)) throw new Error('a payment is addressed by its id');
  if (bookingId != null && !UUID.test(bookingId)) throw new Error('a booking is addressed by its id');
  const fragment = new URLSearchParams({ key_id: checkout.keyId, order_id: checkout.orderId });
  // C1: the server's checkout restriction (the method the payer's fee was computed for).
  if (method && isCheckoutMethod(method)) fragment.set('method', method);
  if (timeoutSeconds && Number.isInteger(timeoutSeconds) && timeoutSeconds > 0)
    fragment.set('timeout', String(timeoutSeconds));
  if (bookingId) fragment.set('booking_id', bookingId);
  return `/app/my-billing/payments/${paymentId}/checkout#${fragment.toString()}`;
}

/** What the checkout page needs from its fragment; anything malformed is none (an unknown method is dropped). */
export function parseRazorpayFragment(
  hash: string,
): { keyId: string; orderId: string; method?: CheckoutMethod; timeoutSeconds?: number; bookingId?: string } | null {
  const params = new URLSearchParams(hash.replace(/^#/, ''));
  const keyId = params.get('key_id');
  const orderId = params.get('order_id');
  if (!(keyId && orderId && KEY_ID.test(keyId) && ORDER_ID.test(orderId))) return null;
  const method = params.get('method');
  // I6 slice 10 (OQ-218): whole seconds above 0, else dropped (an invoice payment carries none).
  const timeout = params.get('timeout');
  const seconds = timeout && /^[1-9]\d{0,3}$/.test(timeout) ? Number(timeout) : null;
  // I6 slice 10 fix (F2, ADR-0008): the booking of a booking order, a UUID or dropped.
  const bookingId = params.get('booking_id');
  return {
    keyId,
    orderId,
    ...(isCheckoutMethod(method) ? { method } : {}),
    ...(seconds !== null ? { timeoutSeconds: seconds } : {}),
    ...(bookingId && UUID.test(bookingId) ? { bookingId } : {}),
  };
}

export type StartOutcome =
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'error'; readonly error: unknown }
  | { readonly kind: 'go'; readonly url: string };

interface OrderAnswer {
  readonly data?: {
    readonly paymentId: string;
    readonly checkout: { readonly provider: string; readonly keyId: string; readonly orderId: string };
    /** C1: present only when the payer bore a fee: the method checkout opens for. */
    readonly checkoutRestriction?: { readonly method: CheckoutMethod };
  };
  readonly error?: unknown;
}

/**
 * PAY-01 / BR-PAY-01 / OQ-102: the pay card's one step. Nothing is POSTed when no checkout can be launched or the session names
 * no tenant; otherwise the order is created (one per account) and the browser is sent to the checkout this build launches. The
 * amount is the server's (API-04): the client passes none to checkout.
 */
export async function startPayment(input: {
  readonly mode: CheckoutMode | null;
  readonly tenantId: string | null | undefined;
  readonly post: () => Promise<OrderAnswer | null>;
  readonly fakeCheckoutBase?: string | undefined;
  readonly webOrigin: string;
}): Promise<StartOutcome> {
  if (input.mode === null || !input.tenantId || !UUID.test(input.tenantId)) return { kind: 'unavailable' };
  const res = await input.post();
  if (!res?.data) return { kind: 'error', error: res?.error ?? { error: { code: 'NETWORK' } } };
  const { paymentId, checkout } = res.data;
  if (input.mode === 'fake') {
    const url = checkoutTarget({
      fakeCheckoutBase: input.fakeCheckoutBase,
      orderId: checkout.orderId,
      paymentId,
      webOrigin: input.webOrigin,
    });
    return url ? { kind: 'go', url } : { kind: 'unavailable' };
  }
  return { kind: 'go', url: razorpayCheckoutPath(paymentId, checkout, res.data.checkoutRestriction?.method ?? null) };
}

/** PAY-03: the one verify request of both paths (the fake's fragment and Razorpay's handler); null without a payment id. */
export function verifyRequest(ids: {
  readonly gatewayPaymentId: string | null;
  readonly signature?: string | null;
}): { gatewayPaymentId: string; signature?: string } | null {
  if (!ids.gatewayPaymentId || !GATEWAY_ID.test(ids.gatewayPaymentId)) return null;
  return {
    gatewayPaymentId: ids.gatewayPaymentId,
    ...(ids.signature && SIGNATURE.test(ids.signature) ? { signature: ids.signature } : {}),
  };
}

export interface CheckoutReturn {
  readonly status: 'captured' | 'failed' | null;
  readonly gatewayPaymentId: string | null;
  readonly signature: string | null;
}

/** PAY-03: what hosted checkout handed back in the fragment; anything malformed is dropped. */
export function parseReturn(hash: string): CheckoutReturn {
  const params = new URLSearchParams(hash.replace(/^#/, ''));
  const status = params.get('status');
  const id = params.get('gateway_payment_id');
  const sig = params.get('signature');
  return {
    status: status === 'captured' || status === 'failed' ? status : null,
    gatewayPaymentId: id && GATEWAY_ID.test(id) ? id : null,
    signature: sig && SIGNATURE.test(sig) ? sig : null,
  };
}

/** PAY-03: what the return page shows for the state the server answered. */
export function returnOutcome(state: string): 'paid' | 'waiting' | 'failed' | 'reversed' {
  if (state === 'success') return 'paid';
  if (state === 'failed') return 'failed';
  if (state === 'reversed') return 'reversed';
  return 'waiting';
}
