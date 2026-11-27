import { describe, expect, it } from 'vitest';
import { EVENT_TYPE_RE } from '../events/envelope';
import {
  PAYMENT_REVERSED_V1,
  PaymentReversedPayloadSchema,
  RECEIPT_CANCELLED_V1,
  REVERSAL_EVENT_SCHEMAS,
} from '../events/receivables';
import { API_BASE_PATH } from '../common';
import { generateOpenApiDocument } from '../openapi-registry';
import {
  ApproveReversalBody,
  PaymentView,
  ReceiptView,
  RejectReversalBody,
  RequestReversalBody,
  ReversalRequestParams,
} from './receivables-payments';
import { examples } from './receivables-payments-docs';
import { codesOf, V1_ROUTES } from './routes';

/**
 * I5 slice 5 contracts (PAY-07, OQ-07, RCT-06, BR-PAY-08, OQ-128; ADR-0006, ADR-0007, ADR-0008, ADR-0011): the reversal request,
 * approve and reject routes (by payment and request id, never a number); their bodies and documented codes; the payment view
 * lists its reversal requests and the receipt view names its cancelled cause (additive); `receivables.payment.reversed.v1`
 * (strict, versions as OQ-128, no reason, number or name). An online reversal moves only our books (PAY-13 is R1).
 */
const ID = '0196f4e0-7777-7fff-8aaa-000000000021';
const route = (operationId: string) => {
  const r = V1_ROUTES.find((x) => x.operationId === operationId);
  if (!r) throw new Error(`no route ${operationId}`);
  return r;
};
const doc = generateOpenApiDocument('0.0.0-test') as unknown as {
  paths: Record<string, Record<string, { description?: string; responses: Record<string, unknown> }>>;
};

describe('PAY-07 the reversal routes', () => {
  it.each([
    ['requestPaymentReversal', '/properties/{propertyId}/payments/{paymentId}/reversal-requests', 201, true],
    [
      'approvePaymentReversal',
      '/properties/{propertyId}/payments/{paymentId}/reversal-requests/{requestId}/approve',
      200,
      true,
    ],
    [
      'rejectPaymentReversal',
      '/properties/{propertyId}/payments/{paymentId}/reversal-requests/{requestId}/reject',
      200,
      false,
    ],
  ] as const)(
    'PAY-07: %s is an authenticated POST %s answering %i (idempotent: %s)',
    (id, path, status, idempotent) => {
      const r = route(id);
      expect([r.method, r.path, r.status ?? 200, r.auth, !!r.idempotent]).toEqual([
        'post',
        path,
        status,
        true,
        idempotent,
      ]);
      // ADR-0008: ids only in the path; no number is a segment.
      expect(r.path).not.toMatch(/number/i);
      expect(Object.keys(doc.paths[`${API_BASE_PATH}${path}`]!.post!.responses)).toEqual(
        expect.arrayContaining(['400', '401', '403', '404', '409', '422']),
      );
    },
  );

  it('PAY-07: the request documents INVALID_STATE and CONFLICT; the decisions add VERSION_CONFLICT; FORBIDDEN for the wrong role', () => {
    expect(codesOf(route('requestPaymentReversal'))[409]).toEqual(
      expect.arrayContaining(['INVALID_STATE', 'CONFLICT', 'IDEMPOTENCY_IN_PROGRESS']),
    );
    for (const id of ['approvePaymentReversal', 'rejectPaymentReversal']) {
      expect(codesOf(route(id))[409]).toEqual(
        expect.arrayContaining(['INVALID_STATE', 'VERSION_CONFLICT', 'CONFLICT']),
      );
      expect(codesOf(route(id))[403]).toEqual(['FORBIDDEN', 'MODULE_DISABLED']);
    }
    expect(codesOf(route('requestPaymentReversal'))[409]).not.toContain('ENTITY_CHANGE_PENDING');
    expect(codesOf(route('approvePaymentReversal'))[409]).not.toContain('ENTITY_CHANGE_PENDING');
  });

  it('PAY-07 / PAY-13: the approve route says an online reversal moves only our books (no gateway refund)', () => {
    const d = doc.paths[`${API_BASE_PATH}${route('approvePaymentReversal').path}`]!.post!.description ?? '';
    expect(d).toMatch(/no gateway refund/i);
    expect(d).toContain('PAY-13');
  });

  it('PAY-07: the request reason is 1 to 500 characters; a decision names its version; a rejection needs a reason', () => {
    expect(RequestReversalBody.safeParse({ reason: 'Entered twice' }).success).toBe(true);
    for (const reason of ['', '   ', 'x'.repeat(501), 1])
      expect(RequestReversalBody.safeParse({ reason }).success).toBe(false);
    expect(ApproveReversalBody.safeParse({ version: 1 }).success).toBe(true);
    for (const body of [{}, { version: 0 }, { version: 1.5 }])
      expect(ApproveReversalBody.safeParse(body).success).toBe(false);
    expect(RejectReversalBody.safeParse({ version: 1, reason: 'Not a duplicate' }).success).toBe(true);
    for (const body of [{ version: 1 }, { version: 1, reason: ' ' }, { reason: 'x' }])
      expect(RejectReversalBody.safeParse(body).success).toBe(false);
    expect(ReversalRequestParams.safeParse({ propertyId: ID, paymentId: ID, requestId: ID }).success).toBe(true);
    expect(
      ReversalRequestParams.safeParse({ propertyId: ID, paymentId: ID, requestId: 'RCT/2627/000001' }).success,
    ).toBe(false);
  });
});

describe('PAY-07 / RCT-06 the views', () => {
  it('PAY-07: the payment view lists its reversal requests with their decisions', () => {
    const shape = PaymentView.shape as Record<string, unknown>;
    expect(Object.keys(shape)).toContain('reversalRequests');
    const example = examples.approvePaymentReversal.response;
    expect(PaymentView.safeParse(example).success).toBe(true);
    expect(example.reversalRequests[0]).toMatchObject({ state: 'approved' });
  });

  it('RCT-06: the receipt view names the cancelled cause (cheque_bounced, payment_reversed, or none)', () => {
    const cause = ReceiptView.shape.cancelledCause;
    for (const v of ['cheque_bounced', 'payment_reversed', null]) expect(cause.safeParse(v).success).toBe(true);
    expect(cause.safeParse('other').success).toBe(false);
  });
});

describe('PAY-07 / OQ-128 the reversal event', () => {
  const payload = {
    paymentId: ID,
    accountId: ID,
    collectingEntityId: ID,
    channel: 'offline',
    mode: 'cash',
    requestId: ID,
    reversedOn: '2026-11-27',
    amountMinor: '150000',
    reversedMinor: '118000',
    advanceReversedMinor: '32000',
    invoices: [{ invoiceId: ID, amountMinor: '118000', state: 'posted' }],
    creditReversedMinor: '0',
    creditInvoices: [],
    receiptId: ID,
    receiptVersion: 2,
    paymentVersion: 3,
  };

  it('PAY-07: receivables.payment.reversed.v1 parses strictly, with receiptVersion and paymentVersion', () => {
    expect(PAYMENT_REVERSED_V1).toBe('receivables.payment.reversed.v1');
    expect(EVENT_TYPE_RE.test(PAYMENT_REVERSED_V1)).toBe(true);
    expect(PaymentReversedPayloadSchema.parse(payload)).toEqual(payload);
    expect(PaymentReversedPayloadSchema.safeParse({ ...payload, extra: 1 }).success).toBe(false);
    expect(PaymentReversedPayloadSchema.safeParse({ ...payload, receiptVersion: 0 }).success).toBe(false);
    expect(PaymentReversedPayloadSchema.safeParse({ ...payload, amountMinor: 1 }).success).toBe(false);
  });

  it('ADR-0008 / ADR-0014: no reason, number, name, bank or gateway secret travels on it', () => {
    const keys = Object.keys(PaymentReversedPayloadSchema.shape);
    expect(keys.filter((k) => /reason|number|name|bank|secret|token/i.test(k))).toEqual([]);
  });

  it('ADR-0006: the reversal registry carries payment.reversed.v1 and receipt.cancelled.v1', () => {
    expect(Object.keys(REVERSAL_EVENT_SCHEMAS).sort()).toEqual([PAYMENT_REVERSED_V1, RECEIPT_CANCELLED_V1].sort());
  });
});
