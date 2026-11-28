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
 * Where the browser goes to pay. In local and test builds the fake gateway's checkout step (NEXT_PUBLIC_FAKE_CHECKOUT_URL); a
 * build without a configured checkout has none, and the screen says online payment is not available here.
 */
export function checkoutTarget(input: {
  readonly fakeCheckoutBase: string | undefined;
  readonly orderId: string;
  readonly tenantId: string;
  readonly paymentId: string;
  readonly webOrigin: string;
}): string | null {
  if (!input.fakeCheckoutBase || !ORDER_ID.test(input.orderId) || !UUID.test(input.tenantId)) return null;
  const url = new URL(`${input.fakeCheckoutBase.replace(/\/+$/, '')}/${input.orderId}`);
  url.searchParams.set('tenantId', input.tenantId);
  url.searchParams.set('return', `${input.webOrigin}${paymentReturnPath(input.paymentId)}`);
  return url.toString();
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
