import type { PaymentGateway } from '@propsquare/application-receivables';
import { FakePaymentGateway } from '@propsquare/infrastructure-receivables';

/**
 * I5 slice 8 (OQ-101; fix B12): the fake gateway's local checkout step is bound only when the deterministic fake gateway is bound
 * in development or test. Staging and production never serve it, whatever gateway is bound (the fake itself is refused there).
 */
export function bindsFakeCheckout(nodeEnv: string, gateway: PaymentGateway): boolean {
  return (nodeEnv === 'development' || nodeEnv === 'test') && gateway instanceof FakePaymentGateway;
}
