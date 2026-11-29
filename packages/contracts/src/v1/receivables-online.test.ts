import { describe, expect, it } from 'vitest';
import { API_BASE_PATH } from '../common';
import { ONLINE_PAYMENT_EVENT_SCHEMAS, PAYMENT_FAILED_V1, PaymentFailedPayloadSchema } from '../events/receivables';
import { generateOpenApiDocument } from '../openapi-registry';
import { razorpayWebhookPath } from './receivables';
import {
  CreateOnlineOrderBody,
  OnlinePaymentView,
  PayMyInvoiceBody,
  VerifyOnlinePaymentBody,
} from './receivables-online';
import { codesOf, V1_ROUTES } from './routes';

/**
 * I5 slice 4, contracts (PAY-01 to PAY-03, PAY-08, BR-PAY-01, BR-PAY-09, NFR-13, ADR-0016): the online order, verification and
 * webhook routes, their bodies and answer, their documented codes, and the strict `payment.failed.v1` payload.
 */
const ID = '0196f4e0-7777-7fff-8aaa-000000000001';
const route = (operationId: string) => {
  const r = V1_ROUTES.find((x) => x.operationId === operationId);
  if (!r) throw new Error(`no route ${operationId}`);
  return r;
};
const doc = generateOpenApiDocument('0.0.0-test') as unknown as {
  paths: Record<string, Record<string, { security?: unknown[]; responses: Record<string, unknown> }>>;
};

describe('PAY-01 / PAY-03 the online routes', () => {
  it.each([
    ['createOnlinePaymentOrder', 'post', '/properties/{propertyId}/payments/online/orders', 201],
    ['verifyOnlinePayment', 'post', '/properties/{propertyId}/payments/{paymentId}/verify', 200],
    ['payMyInvoice', 'post', '/me/invoices/{invoiceId}/pay', 201],
    ['verifyMyOnlinePayment', 'post', '/me/payments/{paymentId}/verify', 200],
  ] as const)(
    'PAY-01 / ADR-0007: %s is an authenticated, idempotent %s %s answering %i, 429 and 503',
    (id, method, path, status) => {
      const r = route(id);
      expect([r.method, r.path, r.status ?? 200, r.auth, r.idempotent]).toEqual([method, path, status, true, true]);
      const codes = codesOf(r);
      expect(codes[503]).toEqual(['GATEWAY_UNAVAILABLE']);
      expect(codes[429]).toContain('RATE_LIMITED');
      expect(Object.keys(doc.paths[`${API_BASE_PATH}${path}`]![method]!.responses)).toEqual(
        expect.arrayContaining(['400', '401', '403', '404', '409', '422', '429', '503']),
      );
    },
  );

  it('PAY-08: an order answers GATEWAY_NOT_CONFIGURED as a 422', () => {
    expect(codesOf(route('createOnlinePaymentOrder'))[422]).toContain('GATEWAY_NOT_CONFIGURED');
    expect(codesOf(route('payMyInvoice'))[422]).toContain('GATEWAY_NOT_CONFIGURED');
  });

  it('PAY-03 / ADR-0016: the webhook is public at the credential path the slice 1 view publishes, with no Idempotency-Key', () => {
    const r = route('receiveRazorpayWebhook');
    expect(r.auth).toBe(false);
    expect(r.idempotent).toBeFalsy();
    expect(`${API_BASE_PATH}${r.path}`.replace('{tenantId}', ID).replace('{credentialId}', ID)).toBe(
      razorpayWebhookPath(ID, ID),
    );
    expect(codesOf(r)[400]).toContain('WEBHOOK_SIGNATURE_INVALID');
    const op = doc.paths[`${API_BASE_PATH}${r.path}`]!.post!;
    expect(op.security ?? []).toEqual([]);
    expect(Object.keys(op.responses)).not.toContain('401');
  });
});

describe('BR-PAY-01 / BR-PAY-09 the bodies and the answer', () => {
  it('BR-PAY-01: an order names 1 to 50 invoice ids and an optional positive amount; anything else is refused', () => {
    expect(CreateOnlineOrderBody.safeParse({ invoiceIds: [ID] }).success).toBe(true);
    expect(CreateOnlineOrderBody.safeParse({ invoiceIds: [ID], amountMinor: 1 }).success).toBe(true);
    for (const body of [
      { invoiceIds: [] },
      { invoiceIds: Array.from({ length: 51 }, () => ID) },
      { invoiceIds: ['x'] },
      { invoiceIds: [ID], amountMinor: 0 },
      { invoiceIds: [ID], amountMinor: 1.5 },
      { invoiceIds: [ID], accountId: ID },
    ])
      expect(CreateOnlineOrderBody.safeParse(body).success, JSON.stringify(body)).toBe(false);
    expect(PayMyInvoiceBody.safeParse({ amountMinor: 5, invoiceId: ID }).success).toBe(false);
  });

  it('PAY-03: a verification names a gateway payment id and optionally a 64-hex checkout signature', () => {
    expect(VerifyOnlinePaymentBody.safeParse({ gatewayPaymentId: 'pay_SYNTH00000001' }).success).toBe(true);
    for (const body of [{}, { gatewayPaymentId: 'nope' }, { gatewayPaymentId: 'pay_SYNTH00000001', signature: 'abc' }])
      expect(VerifyOnlinePaymentBody.safeParse(body).success).toBe(false);
  });

  it('BR-PAY-09: the answer carries the provider, the public key id and the order id for checkout, and no secret field', () => {
    const keys = Object.keys(OnlinePaymentView.shape).sort();
    expect(keys).toEqual(
      [
        'paymentId',
        'propertyId',
        'accountId',
        'state',
        'amountMinor',
        'currency',
        'invoiceIds',
        'checkout',
        'allocatedMinor',
        'advanceMinor',
        'receipt',
        'createdAt',
        'version',
        // I5 slice 9 fix (owner ruling R4, coordinator default C1): optional, present only with a payer-borne fee.
        'convenienceFee',
        'orderAmountMinor',
        'checkoutRestriction',
      ].sort(),
    );
    expect(Object.keys(OnlinePaymentView.shape.checkout.shape).sort()).toEqual(['keyId', 'orderId', 'provider']);
    expect(JSON.stringify(Object.keys(OnlinePaymentView.shape)).toLowerCase()).not.toMatch(/secret|signature/);
  });
});

describe('PAY-03 / NFR-13 payment.failed.v1', () => {
  const payload = {
    paymentId: ID,
    accountId: ID,
    collectingEntityId: ID,
    channel: 'online',
    amountMinor: '118000',
    failedOn: '2026-11-27',
  };
  it('NFR-13: the payload is ids, the day and digit-string paise only, strict, registered apart from the other lists', () => {
    expect(PaymentFailedPayloadSchema.safeParse(payload).success).toBe(true);
    expect(PaymentFailedPayloadSchema.safeParse({ ...payload, reason: 'card declined' }).success).toBe(false);
    expect(PaymentFailedPayloadSchema.safeParse({ ...payload, channel: 'offline' }).success).toBe(false);
    expect(Object.keys(ONLINE_PAYMENT_EVENT_SCHEMAS)).toEqual([PAYMENT_FAILED_V1]);
    expect(PAYMENT_FAILED_V1).toBe('receivables.payment.failed.v1');
  });
});
