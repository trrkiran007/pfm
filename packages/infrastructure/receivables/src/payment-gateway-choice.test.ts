import { describe, expect, it } from 'vitest';
import { FakePaymentGateway } from './fake-payment-gateway';
import { ReceivablesGatewayVault } from './gateway-vault';
import { createPaymentGateway, paymentGatewayChoice } from './payment-gateway-choice';
import { RazorpayPaymentGateway } from './razorpay-gateway';

/**
 * I5 slice 4 fix pass (architect m14, OQ-101): the payment gateway is an explicit setting PAYMENT_GATEWAY (`fake` or `razorpay`).
 * Development and test default to the fake; elsewhere razorpay is the default and `fake` is refused at startup (an existing
 * assertion, receivables-qa-secrets.int.test.ts, starts production with a valid key and no further setting).
 */
describe('m14 the explicit PAYMENT_GATEWAY setting', () => {
  it('m14: development and test default to the fake and may name either', () => {
    for (const env of ['development', 'test']) {
      expect(paymentGatewayChoice(env, undefined)).toBe('fake');
      expect(paymentGatewayChoice(env, 'razorpay')).toBe('razorpay');
    }
  });

  it('m14: staging and production use razorpay (unset means razorpay); fake refuses to start', () => {
    for (const env of ['staging', 'production']) {
      expect(paymentGatewayChoice(env, 'razorpay')).toBe('razorpay');
      expect(paymentGatewayChoice(env, undefined)).toBe('razorpay');
      expect(() => paymentGatewayChoice(env, 'fake')).toThrow(/PAYMENT_GATEWAY/);
    }
  });

  it('m14: the choice builds the matching adapter over the vault', () => {
    const vault = new ReceivablesGatewayVault(Buffer.alloc(32, 6));
    expect(createPaymentGateway('fake', vault)).toBeInstanceOf(FakePaymentGateway);
    expect(createPaymentGateway('razorpay', vault)).toBeInstanceOf(RazorpayPaymentGateway);
  });
});
