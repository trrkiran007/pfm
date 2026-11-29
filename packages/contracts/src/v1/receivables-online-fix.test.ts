import { describe, expect, it } from 'vitest';
import { API_BASE_PATH } from '../common';
import {
  GATEWAY_EVENT_RECEIVED_V1,
  GATEWAY_EVENT_SCHEMAS,
  GatewayEventReceivedPayloadSchema,
  PaymentSucceededPayloadSchema,
} from '../events/receivables';
import { generateOpenApiDocument } from '../openapi-registry';
import { razorpayWebhookPath } from './receivables';
import { RazorpayWebhookParams } from './receivables-online';
import { codesOf, V1_ROUTES } from './routes';

/**
 * I5 slice 4 fix pass, contracts (OQ-143, OQ-147, PAY-03, API-05; ADR-0016 as reworked; contract-tester D4 and F10, architect m8):
 * the webhook path names the tenant; its signature and event id headers are documented; it is exempt from the client-version
 * check (no X-Client-Version, no 426) and answers no 409 (the answer is 200 once the event is stored); verification documents
 * VERSION_CONFLICT; the stored event leaves as `receivables.gateway-event.received.v1` (strict); `payment.succeeded.v1` gains an
 * optional purpose and booking reference (additive).
 */
const T = '0196f4e0-7777-7fff-8aaa-0000000000f1';
const C = '0196f4e0-7777-7fff-8aaa-0000000000f2';
const route = (operationId: string) => {
  const r = V1_ROUTES.find((x) => x.operationId === operationId);
  if (!r) throw new Error(`no route ${operationId}`);
  return r;
};
const doc = generateOpenApiDocument('0.0.0-test') as unknown as {
  paths: Record<
    string,
    Record<
      string,
      { parameters?: { in: string; name: string; required?: boolean }[]; responses: Record<string, unknown> }
    >
  >;
};

describe('OQ-143 the webhook route names the tenant', () => {
  it('OQ-143: POST /webhooks/payments/razorpay/{tenantId}/{credentialId}, the path the credential view publishes', () => {
    const r = route('receiveRazorpayWebhook');
    expect(r.path).toBe('/webhooks/payments/razorpay/{tenantId}/{credentialId}');
    expect(razorpayWebhookPath(T, C)).toBe(`/api/v1/webhooks/payments/razorpay/${T}/${C}`);
    expect(`${API_BASE_PATH}${r.path}`.replace('{tenantId}', T).replace('{credentialId}', C)).toBe(
      razorpayWebhookPath(T, C),
    );
    expect(RazorpayWebhookParams.safeParse({ tenantId: T, credentialId: C }).success).toBe(true);
    expect(RazorpayWebhookParams.safeParse({ credentialId: C }).success).toBe(false);
  });

  it('F10: X-Razorpay-Signature and X-Razorpay-Event-Id are documented headers; no X-Client-Version and no 426 (D4, m8)', () => {
    const op = doc.paths[`${API_BASE_PATH}/webhooks/payments/razorpay/{tenantId}/{credentialId}`]!.post!;
    const headers = (op.parameters ?? []).filter((p) => p.in === 'header').map((p) => p.name.toLowerCase());
    expect(headers.sort()).toEqual(['x-razorpay-event-id', 'x-razorpay-signature']);
    expect(Object.keys(op.responses)).not.toContain('426');
    expect(Object.keys(op.responses)).not.toContain('409');
  });

  it('OQ-143: the webhook answers 200 once stored: 400 for a bad signature or a malformed path, 404 unknown, 429 limited', () => {
    expect(codesOf(route('receiveRazorpayWebhook'))).toEqual({
      400: ['WEBHOOK_SIGNATURE_INVALID', 'VALIDATION_FAILED'],
      404: ['NOT_FOUND'],
      429: ['RATE_LIMITED'],
    });
  });

  it('F10: verification documents VERSION_CONFLICT beside INVALID_STATE and CONFLICT', () => {
    for (const id of ['verifyOnlinePayment', 'verifyMyOnlinePayment'])
      expect(codesOf(route(id))[409]).toEqual(
        expect.arrayContaining(['INVALID_STATE', 'CONFLICT', 'VERSION_CONFLICT']),
      );
  });
});

describe('OQ-143 / OQ-147 the events', () => {
  it('OQ-143: receivables.gateway-event.received.v1 carries the stored event row id and the credential id only (strict)', () => {
    expect(GATEWAY_EVENT_RECEIVED_V1).toBe('receivables.gateway-event.received.v1');
    expect(Object.keys(GATEWAY_EVENT_SCHEMAS)).toEqual([GATEWAY_EVENT_RECEIVED_V1]);
    expect(GatewayEventReceivedPayloadSchema.safeParse({ gatewayEventRowId: T, credentialId: C }).success).toBe(true);
    expect(
      GatewayEventReceivedPayloadSchema.safeParse({ gatewayEventRowId: T, credentialId: C, payload: {} }).success,
    ).toBe(false);
  });

  it('OQ-147: payment.succeeded.v1 takes an optional purpose and booking id (the booking reference; no field named reference, F10); nothing else is added', () => {
    const base = {
      paymentId: T,
      accountId: T,
      collectingEntityId: T,
      channel: 'online',
      mode: 'online',
      paymentDate: '2026-11-27',
      amountMinor: '118000',
      allocatedMinor: '118000',
      advanceMinor: '0',
      allocations: [],
      receiptId: T,
      realisation: 'final',
      postedOn: '2026-11-27',
    };
    expect(PaymentSucceededPayloadSchema.safeParse(base).success).toBe(true);
    expect(PaymentSucceededPayloadSchema.safeParse({ ...base, purpose: 'invoices' }).success).toBe(true);
    expect(PaymentSucceededPayloadSchema.safeParse({ ...base, purpose: 'booking', bookingId: C }).success).toBe(true);
    expect(PaymentSucceededPayloadSchema.safeParse({ ...base, purpose: 'rent' }).success).toBe(false);
    expect(PaymentSucceededPayloadSchema.safeParse({ ...base, bookingId: 'x' }).success).toBe(false);
  });
});
