import { describe, expect, it } from 'vitest';
import { checkoutTarget, parseRazorpayFragment, razorpayCheckoutPath } from './checkout';
import { openRazorpay, type RazorpayConstructor, type RazorpayOptions } from './razorpay';

/**
 * I6 slice 10 (OQ-218, BKG-04, PAY-01): a booking order's hosted checkout closes when the hold runs out. The fake step returns
 * to the page the caller names; Razorpay Standard Checkout gets the remaining hold as its `timeout` (seconds) through the
 * checkout page's fragment. Invoice payments are unchanged (no timeout, the I5 return page).
 */
const PAYMENT = '0196f4e0-7777-7fff-8aaa-000000000021';
const KEY = 'rzp_test_SYNTH0001';
const ORDER = 'order_SYNTH0000001';

describe('OQ-218 the checkout timeout of a booking order', () => {
  it('OQ-218: the fake step returns to the page the caller names (by ids only)', () => {
    const url = new URL(
      checkoutTarget({
        fakeCheckoutBase: 'http://127.0.0.1:4000/dev/fake-checkout',
        orderId: ORDER,
        paymentId: PAYMENT,
        webOrigin: 'http://127.0.0.1:3001',
        returnPath: `/app/my-bookings/${PAYMENT}/payments/${PAYMENT}/return`,
      })!,
    );
    expect(url.searchParams.get('return')).toBe(
      `http://127.0.0.1:3001/app/my-bookings/${PAYMENT}/payments/${PAYMENT}/return`,
    );
  });

  it('OQ-218: the Razorpay checkout page carries the timeout in its fragment; a malformed one is dropped', () => {
    const path = razorpayCheckoutPath(PAYMENT, { keyId: KEY, orderId: ORDER }, null, 540);
    expect(path).toBe(`/app/my-billing/payments/${PAYMENT}/checkout#key_id=${KEY}&order_id=${ORDER}&timeout=540`);
    expect(parseRazorpayFragment(path.split('#')[1]!)).toEqual({ keyId: KEY, orderId: ORDER, timeoutSeconds: 540 });
    expect(parseRazorpayFragment(`#key_id=${KEY}&order_id=${ORDER}&timeout=-1`)).toEqual({
      keyId: KEY,
      orderId: ORDER,
    });
    expect(parseRazorpayFragment(`#key_id=${KEY}&order_id=${ORDER}&timeout=abc`)).toEqual({
      keyId: KEY,
      orderId: ORDER,
    });
    // An invoice payment has no timeout (I5 unchanged).
    expect(razorpayCheckoutPath(PAYMENT, { keyId: KEY, orderId: ORDER })).not.toContain('timeout');
  });

  it('OQ-218: Razorpay Standard Checkout is opened with the timeout only when one is given', async () => {
    const seen: RazorpayOptions[] = [];
    class FakeRazorpay {
      constructor(private readonly options: RazorpayOptions) {
        seen.push(options);
      }
      on() {}
      open() {
        this.options.modal.ondismiss();
      }
    }
    const Ctor = FakeRazorpay as unknown as RazorpayConstructor;
    await openRazorpay(Ctor, { keyId: KEY, orderId: ORDER, timeoutSeconds: 300 });
    await openRazorpay(Ctor, { keyId: KEY, orderId: ORDER });
    expect(seen[0]).toMatchObject({ key: KEY, order_id: ORDER, timeout: 300 });
    expect(Object.keys(seen[1]!).sort()).toEqual(['handler', 'key', 'modal', 'order_id']);
  });
});
