import { describe, expect, it } from 'vitest';
import { checkoutTarget, parseReturn, paymentReturnPath, returnOutcome } from './checkout';

const PAYMENT = '0196f4e0-7777-7fff-8aaa-000000000021';
const TENANT = '0196f4e0-7777-7fff-8aaa-000000000009';

describe('PAY-01 / OQ-101 hosted checkout launch', () => {
  it('PAY-01: the return page is addressed by the payment id only (ADR-0008)', () => {
    expect(paymentReturnPath(PAYMENT)).toBe(`/app/my-billing/payments/${PAYMENT}/return`);
    expect(() => paymentReturnPath('RCT/2627/000001')).toThrow();
  });

  it('OQ-101: with the local checkout configured, the browser goes to it with the order, the tenant and the return page', () => {
    const url = new URL(
      checkoutTarget({
        fakeCheckoutBase: 'http://127.0.0.1:4000/dev/fake-checkout',
        orderId: 'order_SYNTH0000001',
        tenantId: TENANT,
        paymentId: PAYMENT,
        webOrigin: 'http://127.0.0.1:3001',
      })!,
    );
    expect(url.pathname).toBe('/dev/fake-checkout/order_SYNTH0000001');
    expect(url.searchParams.get('tenantId')).toBe(TENANT);
    expect(url.searchParams.get('return')).toBe(`http://127.0.0.1:3001/app/my-billing/payments/${PAYMENT}/return`);
  });

  it('PAY-01: without a checkout configured for this build there is no target (the page says checkout is unavailable)', () => {
    const base = { orderId: 'order_SYNTH0000001', tenantId: TENANT, paymentId: PAYMENT, webOrigin: 'http://x.test' };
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
