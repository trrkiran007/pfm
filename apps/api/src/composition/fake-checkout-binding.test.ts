import { describe, expect, it } from 'vitest';
import { FakePaymentGateway, RazorpayPaymentGateway } from '@propsquare/infrastructure-receivables';
import type { GatewaySecretVault } from '@propsquare/application-receivables';
import { bindsFakeCheckout } from './fake-checkout-binding';

/**
 * I5 slice 8 fix (contract-tester B12, OQ-101, BR-PAY-01): the composition root binds the fake gateway's local checkout step only
 * when the fake gateway is bound in development or test. Staging and production never serve it, whatever gateway is bound.
 */
const vault = {} as GatewaySecretVault;

describe('OQ-101 the fake checkout step is bound only in development and test', () => {
  it('OQ-101 / BR-PAY-01: staging and production bind no fake checkout, with the fake or the Razorpay gateway', () => {
    for (const env of ['staging', 'production', 'prod', '']) {
      expect(bindsFakeCheckout(env, new FakePaymentGateway(vault)), env).toBe(false);
      expect(bindsFakeCheckout(env, new RazorpayPaymentGateway(vault)), env).toBe(false);
    }
  });

  it('OQ-101: development and test bind it with the fake gateway only, never with Razorpay', () => {
    for (const env of ['development', 'test']) {
      expect(bindsFakeCheckout(env, new FakePaymentGateway(vault)), env).toBe(true);
      expect(bindsFakeCheckout(env, new RazorpayPaymentGateway(vault)), env).toBe(false);
    }
  });
});
