/**
 * I5 slice 8 fix (owner ruling Q1, architect M1; PAY-01, PAY-03, BR-PAY-01, API-04, OQ-101): Razorpay Standard Checkout in the
 * browser. Razorpay's own checkout script is added at the time of payment (a runtime script tag from Razorpay's checkout origin;
 * no npm package), opened with the public key id and the order id only (the order carries the amount, API-04), and what its
 * handler returns is sent to the server's verify route; the screen shows the server's state and never marks anything paid.
 * Razorpay publishes no subresource-integrity hash for checkout.js, so the CSP of the checkout page names its origin instead.
 * OQ-101: the real sandbox run with the owner's own test keys stays the launch gate; CI and local runs use the fake checkout step.
 */
export const RAZORPAY_CHECKOUT_SCRIPT = 'https://checkout.razorpay.com/v1/checkout.js';

const GATEWAY_ID = /^[A-Za-z]{2,10}_[A-Za-z0-9]{6,40}$/;
const SIGNATURE = /^[0-9a-f]{64}$/;

export interface RazorpaySuccess {
  readonly razorpay_payment_id?: unknown;
  readonly razorpay_order_id?: unknown;
  readonly razorpay_signature?: unknown;
}

/** Exactly the options passed: no amount, currency, name or prefill (API-04, BR-PAY-09). */
export interface RazorpayOptions {
  readonly key: string;
  readonly order_id: string;
  readonly handler: (response: RazorpaySuccess) => void;
  readonly modal: { readonly ondismiss: () => void };
  /** I5 slice 9 fix (C1): only when the order is restricted to one method (Standard Checkout's display configuration). */
  readonly config?: ReturnType<typeof razorpayMethodConfig>;
  /** I6 slice 10 (OQ-218): only for a booking order: Standard Checkout closes after this many seconds (the hold left). */
  readonly timeout?: number;
}

/**
 * I5 slice 9 fix (PAY-09, C1): Razorpay Standard Checkout's display configuration showing one method only: the method the
 * server restricted the order to (the payer's fee was computed for it). A method, never an amount (API-04).
 */
export function razorpayMethodConfig(method: string) {
  return {
    display: {
      blocks: { restricted: { name: `Pay by ${method}`, instruments: [{ method }] } },
      sequence: ['block.restricted'],
      preferences: { show_default_blocks: false },
    },
  };
}

export interface RazorpayInstance {
  open(): void;
  on(event: 'payment.failed', cb: (response: unknown) => void): void;
}

export type RazorpayConstructor = new (options: RazorpayOptions) => RazorpayInstance;

interface ScriptElement {
  src?: string;
  async?: boolean;
  onload?: (() => void) | null;
  onerror?: (() => void) | null;
}

/** The parts of `document` and `window` the loader touches (stubbed in the unit tests). */
export interface BrowserLike {
  readonly document: {
    querySelector(selector: string): unknown;
    createElement(tag: 'script'): unknown;
    readonly head: { appendChild(el: never): unknown };
  };
  readonly window: { Razorpay?: RazorpayConstructor };
}

/** One load at a time per window (a second call while loading waits for the same script). */
const loading = new WeakMap<object, Promise<RazorpayConstructor | null>>();

/** Adds Razorpay's checkout script once; answers its constructor, or null when the script cannot load (blocked, offline). */
export function loadRazorpay(env: BrowserLike): Promise<RazorpayConstructor | null> {
  if (env.window.Razorpay) return Promise.resolve(env.window.Razorpay);
  const pending = loading.get(env.window);
  if (pending) return pending;
  const load = new Promise<RazorpayConstructor | null>((resolve) => {
    const el = env.document.createElement('script') as ScriptElement;
    el.src = RAZORPAY_CHECKOUT_SCRIPT;
    el.async = true;
    el.onload = () => resolve(env.window.Razorpay ?? null);
    el.onerror = () => resolve(null);
    env.document.head.appendChild(el as never);
  }).then((ctor) => {
    // A failed load may be retried later (a new tag); a loaded script is found on the window.
    loading.delete(env.window);
    return ctor;
  });
  loading.set(env.window, load);
  return load;
}

export type RazorpayResult =
  | { readonly kind: 'success'; readonly gatewayPaymentId: string; readonly signature: string }
  | { readonly kind: 'dismissed'; readonly failedPaymentId: string | null };

const failedIdOf = (response: unknown): string | null => {
  const id = (response as { error?: { metadata?: { payment_id?: unknown } } } | null)?.error?.metadata?.payment_id;
  return typeof id === 'string' && GATEWAY_ID.test(id) ? id : null;
};

/**
 * Opens Razorpay Standard Checkout for the order. Razorpay reports each failed attempt and lets the payer retry in the same
 * window (OQ-141), so a failure is remembered and the window stays open; closing it answers the last failed attempt, if any.
 */
export function openRazorpay(
  Ctor: RazorpayConstructor,
  checkout: { keyId: string; orderId: string; method?: string; timeoutSeconds?: number },
): Promise<RazorpayResult> {
  return new Promise<RazorpayResult>((resolve) => {
    let failedPaymentId: string | null = null;
    let settled = false;
    const done = (result: RazorpayResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const rzp = new Ctor({
      key: checkout.keyId,
      order_id: checkout.orderId,
      handler: (response) => {
        const id = response.razorpay_payment_id;
        const sig = response.razorpay_signature;
        if (typeof id === 'string' && GATEWAY_ID.test(id) && typeof sig === 'string' && SIGNATURE.test(sig))
          done({ kind: 'success', gatewayPaymentId: id, signature: sig });
        else done({ kind: 'dismissed', failedPaymentId });
      },
      modal: { ondismiss: () => done({ kind: 'dismissed', failedPaymentId }) },
      ...(checkout.method ? { config: razorpayMethodConfig(checkout.method) } : {}),
      ...(checkout.timeoutSeconds ? { timeout: checkout.timeoutSeconds } : {}),
    });
    rzp.on('payment.failed', (response) => {
      failedPaymentId = failedIdOf(response) ?? failedPaymentId;
    });
    rzp.open();
  });
}

/**
 * PAY-03 / BR-PAY-01: what the checkout page shows. A success is sent to the server's verify route with exactly the handler's
 * payment id and signature; after a failed attempt the server is asked about that attempt (no signature); a plain dismissal asks
 * nothing. The answer shown is always the server's.
 */
export async function settleRazorpay<T>(deps: {
  readonly open: () => Promise<RazorpayResult>;
  readonly verify: (ids: { gatewayPaymentId: string; signature?: string }) => Promise<T>;
}): Promise<{ readonly kind: 'verified'; readonly answer: T } | { readonly kind: 'dismissed' }> {
  const result = await deps.open();
  if (result.kind === 'success')
    return {
      kind: 'verified',
      answer: await deps.verify({ gatewayPaymentId: result.gatewayPaymentId, signature: result.signature }),
    };
  if (result.failedPaymentId)
    return { kind: 'verified', answer: await deps.verify({ gatewayPaymentId: result.failedPaymentId }) };
  return { kind: 'dismissed' };
}
