import { describe, expect, it } from 'vitest';
import { FakePaymentGateway } from './fake-payment-gateway';
import { ReceivablesGatewayVault } from './gateway-vault';
import { createPaymentGateway, paymentGatewayChoice } from './payment-gateway-choice';
import { RazorpayPaymentGateway } from './razorpay-gateway';

/**
 * I5 slice 4 fix pass (architect m14, OQ-101): the payment gateway is an explicit setting PAYMENT_GATEWAY (`fake` or `razorpay`).
 * Development and test default to the fake; elsewhere the setting is required and `fake` is refused at startup.
 */
describe('m14 the explicit PAYMENT_GATEWAY setting', () => {
  it('m14: development and test default to the fake and may name either', () => {
    for (const env of ['development', 'test']) {
      expect(paymentGatewayChoice(env, undefined)).toBe('fake');
      expect(paymentGatewayChoice(env, 'razorpay')).toBe('razorpay');
    }
  });

  it('m14: staging and production require razorpay; unset or fake refuses to start', () => {
    for (const env of ['staging', 'production']) {
      expect(paymentGatewayChoice(env, 'razorpay')).toBe('razorpay');
      expect(() => paymentGatewayChoice(env, undefined)).toThrow(/PAYMENT_GATEWAY/);
      expect(() => paymentGatewayChoice(env, 'fake')).toThrow(/PAYMENT_GATEWAY/);
    }
  });

  it('m14: the choice builds the matching adapter over the vault', () => {
    const vault = new ReceivablesGatewayVault(Buffer.alloc(32, 6));
    expect(createPaymentGateway('fake', vault)).toBeInstanceOf(FakePaymentGateway);
    expect(createPaymentGateway('razorpay', vault)).toBeInstanceOf(RazorpayPaymentGateway);
  });
});
