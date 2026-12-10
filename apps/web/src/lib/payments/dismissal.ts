import type { ResponseOf } from '@propsquare/contracts/client';

/**
 * I6 slice 0 (OQ-183, PAY-01, PAY-03, API-04, ADR-0008): what the Razorpay checkout page and the return page show after a
 * dismissed checkout. They read the payment from the server (`GET /me/payments/{paymentId}`) and show its state; when the
 * server has no such payment here (404) they say so, neutrally. The client never decides a payment's state. Pure.
 */
export type MyPayment = ResponseOf<'/api/v1/me/payments/{paymentId}', 'get'>;

export type DismissalView =
  | { readonly kind: 'payment'; readonly payment: MyPayment }
  | { readonly kind: 'none' }
  | { readonly kind: 'error'; readonly error: unknown };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The read names the payment by its id and the property (ADR-0008: never a number). */
export function myPaymentRequest(paymentId: string, propertyId: string) {
  if (!UUID.test(paymentId)) throw new Error('a payment is addressed by its id');
  if (!UUID.test(propertyId)) throw new Error('a property is addressed by its id');
  return { params: { path: { paymentId }, query: { propertyId } } };
}

/** The server's answer: its payment, no such payment here (404), or an error to show. */
export function dismissalView(
  res: { data?: MyPayment; error?: unknown; response?: { status: number } } | null,
): DismissalView {
  if (res === null) return { kind: 'error', error: { error: { code: 'NETWORK' } } };
  if (res.data) return { kind: 'payment', payment: res.data };
  if (res.response?.status === 404) return { kind: 'none' };
  return { kind: 'error', error: res.error ?? { error: { code: 'NETWORK' } } };
}

/**
 * The notice above the outcome. With a payment each page says the payment below is what the server has. Without one (404) each
 * says the payment was not found here and that any money taken shows under My payments: never "nothing was charged", because a
 * 404 may be a payment of another property (I6 slice 0 fix, F10). An error shows the error state instead.
 */
export function dismissalNoticeKey(page: 'checkout' | 'return', view: DismissalView): string | null {
  if (view.kind === 'error') return null;
  if (page === 'checkout')
    return view.kind === 'payment' ? 'payments.checkout.dismissedState' : 'payments.checkout.notFoundHere';
  return view.kind === 'payment' ? 'payments.return.dismissedState' : 'payments.return.notFoundHere';
}

/** PAY-03: an initiated payment after a dismissal is not paid yet (nothing reached the gateway); other states keep their help. */
export function dismissalHelpKey(state: string): string | null {
  return state === 'initiated' ? 'payments.checkout.notPaidYet' : null;
}
