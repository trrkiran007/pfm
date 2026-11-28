import { describe, expect, it } from 'vitest';
import {
  RAZORPAY_CHECKOUT_SCRIPT,
  loadRazorpay,
  openRazorpay,
  settleRazorpay,
  type RazorpayConstructor,
  type RazorpayOptions,
} from './razorpay';

/**
 * I5 slice 8 fix (owner ruling Q1, architect M1; PAY-01, PAY-03, BR-PAY-01, API-04, OQ-101): Razorpay Standard Checkout in the
 * browser, tested with a stubbed `window.Razorpay` (no network, no script fetched). The client opens checkout with the key id
 * and the order id only (no amount: the order carries it, API-04), sends exactly the ids the success handler received to the
 * server's verify route, and shows the server's state; dismissal and failure are handled without marking anything paid.
 */
const KEY = 'rzp_test_SYNTH0001';
const ORDER = 'order_SYNTH0000001';
const SIG = 'c'.repeat(64);

type Handlers = { failed?: (r: unknown) => void };

function stub(behaviour: (options: RazorpayOptions, handlers: Handlers) => void) {
  const seen: RazorpayOptions[] = [];
  let opened = 0;
  class FakeRazorpay {
    private readonly handlers: Handlers = {};
    constructor(private readonly options: RazorpayOptions) {
      seen.push(options);
    }
    on(event: string, cb: (r: unknown) => void) {
      if (event === 'payment.failed') this.handlers.failed = cb;
    }
    open() {
      opened += 1;
      behaviour(this.options, this.handlers);
    }
  }
  return { Ctor: FakeRazorpay as unknown as RazorpayConstructor, seen, opened: () => opened };
}

describe('OQ-101 the Razorpay checkout script', () => {
  it('OQ-101: the script is Razorpay’s official Standard Checkout script, added once at the time of payment', async () => {
    expect(RAZORPAY_CHECKOUT_SCRIPT).toBe('https://checkout.razorpay.com/v1/checkout.js');
    const appended: Array<Record<string, unknown>> = [];
    const win: { Razorpay?: RazorpayConstructor } = {};
    const doc = {
      querySelector: () => null,
      createElement: () => ({}) as Record<string, unknown>,
      head: {
        appendChild: (el: Record<string, unknown>) => {
          appended.push(el);
          win.Razorpay = stub(() => undefined).Ctor;
          (el.onload as () => void)();
        },
      },
    };
    const ctor = await loadRazorpay({ document: doc, window: win });
    expect(ctor).toBe(win.Razorpay);
    expect(appended).toHaveLength(1);
    expect(appended[0]).toMatchObject({ src: RAZORPAY_CHECKOUT_SCRIPT, async: true });
    // Already loaded: no second tag.
    expect(await loadRazorpay({ document: doc, window: win })).toBe(win.Razorpay);
    expect(appended).toHaveLength(1);
  });

  it('OQ-101: a script that fails to load (blocked, offline) answers null; nothing is opened', async () => {
    const doc = {
      querySelector: () => null,
      createElement: () => ({}) as Record<string, unknown>,
      head: { appendChild: (el: Record<string, unknown>) => (el.onerror as () => void)() },
    };
    expect(await loadRazorpay({ document: doc, window: {} })).toBeNull();
  });
});

describe('PAY-01 / API-04 opening Razorpay Standard Checkout', () => {
  it('API-04: the options are the key id, the order id, the success handler and the dismiss handler; no amount, currency or payer data', async () => {
    const s = stub((options) =>
      options.handler({ razorpay_payment_id: 'pay_SYNTH0001', razorpay_order_id: ORDER, razorpay_signature: SIG }),
    );
    const result = await openRazorpay(s.Ctor, { keyId: KEY, orderId: ORDER });
    expect(s.opened()).toBe(1);
    expect(Object.keys(s.seen[0]!).sort()).toEqual(['handler', 'key', 'modal', 'order_id']);
    expect(s.seen[0]).toMatchObject({ key: KEY, order_id: ORDER });
    expect(Object.keys(s.seen[0]!.modal)).toEqual(['ondismiss']);
    expect(result).toEqual({ kind: 'success', gatewayPaymentId: 'pay_SYNTH0001', signature: SIG });
  });

  it('PAY-03: a dismissal with no attempt is dismissed; after a failed attempt it carries the failed attempt’s payment id', async () => {
    const dismissed = await openRazorpay(stub((o) => o.modal.ondismiss()).Ctor, { keyId: KEY, orderId: ORDER });
    expect(dismissed).toEqual({ kind: 'dismissed', failedPaymentId: null });
    const failed = await openRazorpay(
      stub((o, h) => {
        h.failed?.({
          error: { code: 'BAD_REQUEST_ERROR', metadata: { payment_id: 'pay_SYNTHFAIL1', order_id: ORDER } },
        });
        o.modal.ondismiss();
      }).Ctor,
      { keyId: KEY, orderId: ORDER },
    );
    expect(failed).toEqual({ kind: 'dismissed', failedPaymentId: 'pay_SYNTHFAIL1' });
  });

  it('PAY-03: a handler answer that is not well formed is never sent on as a success', async () => {
    const bad = await openRazorpay(
      stub((o) => o.handler({ razorpay_payment_id: '<x>', razorpay_order_id: ORDER, razorpay_signature: SIG })).Ctor,
      { keyId: KEY, orderId: ORDER },
    );
    expect(bad).toEqual({ kind: 'dismissed', failedPaymentId: null });
  });
});

describe('PAY-03 / BR-PAY-01 settling through the server', () => {
  it('BR-PAY-01: on success the server is asked with exactly the handler’s payment id and signature, and its answer is what is shown', async () => {
    const calls: unknown[] = [];
    const answer = { state: 'success' };
    const settled = await settleRazorpay({
      open: async () => ({ kind: 'success', gatewayPaymentId: 'pay_SYNTH0001', signature: SIG }),
      verify: async (ids) => {
        calls.push(ids);
        return answer;
      },
    });
    expect(calls).toEqual([{ gatewayPaymentId: 'pay_SYNTH0001', signature: SIG }]);
    expect(settled).toEqual({ kind: 'verified', answer });
  });

  it('PAY-03: after a failed attempt the server is asked about that attempt (no signature); a plain dismissal asks nothing', async () => {
    const calls: unknown[] = [];
    const verify = async (ids: unknown) => {
      calls.push(ids);
      return { state: 'initiated' };
    };
    expect(
      await settleRazorpay({ open: async () => ({ kind: 'dismissed', failedPaymentId: 'pay_SYNTHFAIL1' }), verify }),
    ).toEqual({
      kind: 'verified',
      answer: { state: 'initiated' },
    });
    expect(calls).toEqual([{ gatewayPaymentId: 'pay_SYNTHFAIL1' }]);
    expect(await settleRazorpay({ open: async () => ({ kind: 'dismissed', failedPaymentId: null }), verify })).toEqual({
      kind: 'dismissed',
    });
    expect(calls).toHaveLength(1);
  });
});
