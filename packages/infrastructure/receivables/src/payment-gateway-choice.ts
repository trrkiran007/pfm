import type { GatewaySecretVault, PaymentGateway } from '@propsquare/application-receivables';
import { FakePaymentGateway } from './fake-payment-gateway';
import { RazorpayPaymentGateway } from './razorpay-gateway';

/** I5 slice 4 fix (architect m14, OQ-101): the explicit payment gateway setting (env PAYMENT_GATEWAY). */
export type PaymentGatewayChoice = 'fake' | 'razorpay';

/**
 * m14: development and test default to the deterministic fake; anywhere else PAYMENT_GATEWAY must be set and `fake` is refused,
 * so a deployment never takes payments against the fake by an unset variable. Names only in the error, never a value.
 */
export function paymentGatewayChoice(
  nodeEnv: string,
  configured: PaymentGatewayChoice | undefined,
): PaymentGatewayChoice {
  const local = nodeEnv === 'development' || nodeEnv === 'test';
  if (configured === undefined) {
    if (local) return 'fake';
    throw new Error('PAYMENT_GATEWAY must be set (razorpay) outside development and test');
  }
  if (configured === 'fake' && !local) throw new Error('PAYMENT_GATEWAY=fake is refused outside development and test');
  return configured;
}

/** The adapter of a choice; secrets are opened through the vault inside each call (BR-PAY-09). */
export function createPaymentGateway(choice: PaymentGatewayChoice, vault: GatewaySecretVault): PaymentGateway {
  return choice === 'fake' ? new FakePaymentGateway(vault) : new RazorpayPaymentGateway(vault);
}
