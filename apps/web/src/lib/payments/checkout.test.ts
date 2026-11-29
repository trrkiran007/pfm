import { describe, expect, it } from 'vitest';
import {
  checkoutMode,
  checkoutTarget,
  parseRazorpayFragment,
  parseReturn,
  paymentReturnPath,
  razorpayCheckoutPath,
  returnOutcome,
  startPayment,
  verifyRequest,
} from './checkout';

const PAYMENT = '0196f4e0-7777-7fff-8aaa-000000000021';
const TENANT = '0196f4e0-7777-7fff-8aaa-000000000009';

describe('PAY-01 / OQ-101 hosted checkout launch', () => {
  it('PAY-01: the return page is addressed by the payment id only (ADR-0008)', () => {
    expect(paymentReturnPath(PAYMENT)).toBe(`/app/my-billing/payments/${PAYMENT}/return`);
    expect(() => paymentReturnPath('RCT/2627/000001')).toThrow();
  });

  it('OQ-101: with the local checkout configured, the browser goes to it with the order and the return page (no tenant: the step takes it from the order credential)', () => {
    const url = new URL(
      checkoutTarget({
        fakeCheckoutBase: 'http://127.0.0.1:4000/dev/fake-checkout',
        orderId: 'order_SYNTH0000001',
        paymentId: PAYMENT,
        webOrigin: 'http://127.0.0.1:3001',
      })!,
    );
    expect(url.pathname).toBe('/dev/fake-checkout/order_SYNTH0000001');
    expect(url.searchParams.get('tenantId')).toBeNull();
    expect(url.searchParams.get('return')).toBe(`http://127.0.0.1:3001/app/my-billing/payments/${PAYMENT}/return`);
  });

  it('PAY-01: without a checkout configured for this build there is no target (the page says checkout is unavailable)', () => {
    const base = { orderId: 'order_SYNTH0000001', paymentId: PAYMENT, webOrigin: 'http://x.test' };
    expect(checkoutTarget({ ...base, fakeCheckoutBase: undefined })).toBeNull();
    expect(checkoutTarget({ ...base, fakeCheckoutBase: '' })).toBeNull();
    expect(checkoutTarget({ ...base, fakeCheckoutBase: 'http://x.test', orderId: '../evil' })).toBeNull();
  });
});

describe('PAY-03 the return from hosted checkout', () => {
  const SIG = 'a'.repeat(64);

  it('PAY-03: the fragment gives the gateway payment id and the checkout signature; nothing else is trusted', () => {
    expect(parseReturn(`#status=captured&gateway_payment_id=pay_SYNTH0001&signature=${SIG}`)).toEqual({
      status: 'captured',
      gatewayPaymentId: 'pay_SYNTH0001',
      signature: SIG,
    });
    expect(parseReturn('#status=failed&gateway_payment_id=pay_SYNTH0002')).toEqual({
      status: 'failed',
      gatewayPaymentId: 'pay_SYNTH0002',
      signature: null,
    });
    expect(parseReturn('')).toEqual({ status: null, gatewayPaymentId: null, signature: null });
    expect(parseReturn('#gateway_payment_id=<script>&signature=zz&status=paid')).toEqual({
      status: null,
      gatewayPaymentId: null,
      signature: null,
    });
  });

  it('PAY-03: the page shows only what the server answered: paid on success, waiting while initiated, failed and reversed as such', () => {
    expect(returnOutcome('success')).toBe('paid');
    expect(returnOutcome('initiated')).toBe('waiting');
    expect(returnOutcome('failed')).toBe('failed');
    expect(returnOutcome('reversed')).toBe('reversed');
    expect(returnOutcome('something_new')).toBe('waiting');
  });
});

/**
 * I5 slice 8 fix (owner ruling Q1, architect M1; PAY-01, BR-PAY-01, API-04, OQ-101, OQ-102): the pay card decides before any
 * order is created whether a checkout can be launched in this build (the fake hosted checkout step of local and test builds, or
 * Razorpay Standard Checkout); with none, or without a tenant in the session, nothing is POSTed.
 */
describe('PAY-01 / BR-PAY-01 the pay card decides availability before POST /me/invoices/{id}/pay', () => {
  const ORDER = {
    paymentId: PAYMENT,
    checkout: { provider: 'razorpay' as const, keyId: 'rzp_test_SYNTH0001', orderId: 'order_SYNTH0000001' },
  };

  it('PAY-01: the fake step when it is configured, else Razorpay when enabled, else none', () => {
    expect(checkoutMode({ fakeCheckoutBase: 'http://x.test/dev/fake-checkout', razorpayEnabled: true })).toBe('fake');
    expect(checkoutMode({ fakeCheckoutBase: undefined, razorpayEnabled: true })).toBe('razorpay');
    expect(checkoutMode({ fakeCheckoutBase: '', razorpayEnabled: false })).toBeNull();
    expect(checkoutMode({ fakeCheckoutBase: undefined, razorpayEnabled: false })).toBeNull();
  });

  it('PAY-01: with no checkout available, or no tenant in the session, no order is created', async () => {
    let posts = 0;
    const post = async () => {
      posts += 1;
      return { data: ORDER };
    };
    expect(await startPayment({ mode: null, tenantId: TENANT, post, webOrigin: 'http://x.test' })).toEqual({
      kind: 'unavailable',
    });
    for (const tenantId of [null, undefined, '', 'not-a-uuid'])
      expect(await startPayment({ mode: 'razorpay', tenantId, post, webOrigin: 'http://x.test' })).toEqual({
        kind: 'unavailable',
      });
    expect(posts).toBe(0);
  });

  it('PAY-01 / OQ-101: the fake step is opened at its address; Razorpay on the checkout page with the key id and order id in the fragment', async () => {
    const post = async () => ({ data: ORDER });
    const fake = await startPayment({
      mode: 'fake',
      tenantId: TENANT,
      post,
      fakeCheckoutBase: 'http://127.0.0.1:4000/dev/fake-checkout',
      webOrigin: 'http://127.0.0.1:3001',
    });
    expect(fake).toMatchObject({ kind: 'go' });
    expect((fake as { url: string }).url).toMatch(
      /^http:\/\/127\.0\.0\.1:4000\/dev\/fake-checkout\/order_SYNTH0000001\?/,
    );
    const real = await startPayment({ mode: 'razorpay', tenantId: TENANT, post, webOrigin: 'http://127.0.0.1:3001' });
    expect(real).toEqual({
      kind: 'go',
      url: `/app/my-billing/payments/${PAYMENT}/checkout#key_id=rzp_test_SYNTH0001&order_id=order_SYNTH0000001`,
    });
    const error = { error: { code: 'VALIDATION_FAILED' } };
    expect(
      await startPayment({ mode: 'razorpay', tenantId: TENANT, post: async () => ({ error }), webOrigin: 'x' }),
    ).toEqual({
      kind: 'error',
      error,
    });
    expect(await startPayment({ mode: 'razorpay', tenantId: TENANT, post: async () => null, webOrigin: 'x' })).toEqual({
      kind: 'error',
      error: { error: { code: 'NETWORK' } },
    });
  });

  it('ADR-0008 / API-04: the Razorpay checkout page is addressed by the payment id; its fragment carries only the public key id and the order id', () => {
    expect(razorpayCheckoutPath(PAYMENT, { keyId: 'rzp_test_SYNTH0001', orderId: 'order_SYNTH0000001' })).toBe(
      `/app/my-billing/payments/${PAYMENT}/checkout#key_id=rzp_test_SYNTH0001&order_id=order_SYNTH0000001`,
    );
    expect(() =>
      razorpayCheckoutPath('RCT/2627/000001', { keyId: 'rzp_test_X', orderId: 'order_SYNTH0000001' }),
    ).toThrow();
    expect(parseRazorpayFragment('#key_id=rzp_test_SYNTH0001&order_id=order_SYNTH0000001')).toEqual({
      keyId: 'rzp_test_SYNTH0001',
      orderId: 'order_SYNTH0000001',
    });
    for (const bad of [
      '',
      '#key_id=rzp_test_SYNTH0001',
      '#key_id=<x>&order_id=order_SYNTH0000001',
      '#key_id=rzp_test_SYNTH0001&order_id=../x',
    ])
      expect(parseRazorpayFragment(bad), bad).toBeNull();
  });

  it('PAY-03: one verify request for both paths: the gateway payment id, and the signature only when there is a well-formed one', () => {
    const SIG = 'b'.repeat(64);
    expect(verifyRequest({ gatewayPaymentId: 'pay_SYNTH0001', signature: SIG })).toEqual({
      gatewayPaymentId: 'pay_SYNTH0001',
      signature: SIG,
    });
    expect(verifyRequest({ gatewayPaymentId: 'pay_SYNTH0001', signature: null })).toEqual({
      gatewayPaymentId: 'pay_SYNTH0001',
    });
    expect(verifyRequest({ gatewayPaymentId: 'pay_SYNTH0001', signature: 'zz' })).toEqual({
      gatewayPaymentId: 'pay_SYNTH0001',
    });
    expect(verifyRequest({ gatewayPaymentId: null, signature: SIG })).toBeNull();
    expect(verifyRequest({ gatewayPaymentId: '<script>', signature: SIG })).toBeNull();
  });
});
