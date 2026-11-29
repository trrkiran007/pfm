import { describe, expect, it } from 'vitest';
import { generateOpenApiDocument } from '../openapi-registry';
import { ConsumerReadQuery } from './receivables-documents';
import { MyPaymentParams } from './receivables-online';
import { ConsumerPaymentView } from './receivables-payments';
import { codesOf, V1_ROUTES } from './routes';

/**
 * I6 slice 0 contracts (OQ-183, PAY-01, BR-ACC-02, API-08, ADR-0008): the consumer's one payment, `GET /me/payments/{paymentId}`,
 * for the checkout return page. The list's consumer shape (no recorder, approvals, limits or gateway ids), `fields` and
 * `include` with the consumer's optional property, the payment addressed by its id only; documented 400, 403 and 404 with a
 * synthetic example. Appended after the I5 routes, so the existing order is unchanged.
 */
const PAYMENT = '0196f4e0-7777-7fff-8aaa-000000000021';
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
      {
        operationId: string;
        security?: unknown[];
        parameters?: { name: string; in: string; required?: boolean }[];
        responses: Record<string, { content?: Record<string, { example?: unknown }> }>;
      }
    >
  >;
};

describe('OQ-183 GET /me/payments/{paymentId}', () => {
  it('OQ-183 / BR-ACC-02: an authenticated consumer read under /me, tagged me, not idempotent-keyed, answering the consumer payment shape', () => {
    const r = route('getMyPayment');
    expect([r.method, r.path, r.tag, r.auth, r.idempotent ?? false, r.status ?? 200]).toEqual([
      'get',
      '/me/payments/{paymentId}',
      'me',
      true,
      false,
      200,
    ]);
    expect(r.params).toBe(MyPaymentParams);
    expect(r.query).toBe(ConsumerReadQuery);
    expect(r.response).toBe(ConsumerPaymentView);
    expect(r.requirements).toEqual(expect.arrayContaining(['OQ-183', 'PAY-01', 'BR-ACC-02', 'API-08']));
  });

  it('BR-ACC-01: it documents 400 VALIDATION_FAILED, 403 FORBIDDEN and MODULE_DISABLED, 404 NOT_FOUND, and nothing more', () => {
    const r = route('getMyPayment');
    expect([...r.errors].sort()).toEqual([400, 403, 404]);
    expect(codesOf(r)).toEqual({
      400: ['VALIDATION_FAILED'],
      403: ['FORBIDDEN', 'MODULE_DISABLED'],
      404: ['NOT_FOUND'],
    });
  });

  it('C2: the synthetic example is a consumer payment that parses strictly, with no gateway id, recorder or limit', () => {
    const r = route('getMyPayment');
    const example = r.examples?.response as Record<string, unknown>;
    expect(ConsumerPaymentView.strict().safeParse(example).success).toBe(true);
    expect(JSON.stringify(example)).not.toMatch(/order_|pay_|recordedBy|approval|cashLimit|gateway/);
  });

  it('API-08 / ADR-0008: the id is a UUID path parameter; fields, include and propertyId are the only query parameters; no number', () => {
    expect(MyPaymentParams.safeParse({ paymentId: PAYMENT }).success).toBe(true);
    for (const bad of ['RCT/2627/000001', '000001', 'not-a-uuid', ''])
      expect(MyPaymentParams.safeParse({ paymentId: bad }).success, bad).toBe(false);
    expect(ConsumerReadQuery.safeParse({ fields: 'id,state', include: 'receipt' }).success).toBe(true);
    expect(ConsumerReadQuery.safeParse({ number: 'RCT/2627/000001' }).success).toBe(false);
    const op = doc.paths['/api/v1/me/payments/{paymentId}']!.get!;
    expect(op.operationId).toBe('getMyPayment');
    expect(op.security).toEqual([{ bearerAuth: [] }]);
    const params = op.parameters ?? [];
    expect(params.filter((p) => p.in === 'path').map((p) => [p.name, p.required])).toEqual([['paymentId', true]]);
    expect(
      params
        .filter((p) => p.in === 'query')
        .map((p) => p.name)
        .sort(),
    ).toEqual(['fields', 'include', 'propertyId']);
    expect(Object.keys(op.responses)).toEqual(expect.arrayContaining(['200', '400', '401', '403', '404']));
    expect(op.responses['200']!.content!['application/json']!.example).toEqual(
      route('getMyPayment').examples?.response,
    );
  });

  it('OQ-183: the route is appended after every I5 route (the existing order is unchanged)', () => {
    const at = V1_ROUTES.findIndex((x) => x.operationId === 'getMyPayment');
    expect(at).toBeGreaterThan(V1_ROUTES.findIndex((x) => x.operationId === 'getReceiptReprintPdfLink'));
    expect(V1_ROUTES.findIndex((x) => x.operationId === 'listMyPayments')).toBeLessThan(at);
  });
});
