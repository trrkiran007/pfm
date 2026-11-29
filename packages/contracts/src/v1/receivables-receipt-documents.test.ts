import { describe, expect, it } from 'vitest';
import { API_BASE_PATH } from '../common';
import { EVENT_TYPE_RE } from '../events/envelope';
import {
  RECEIPT_DOCUMENT_EVENT_SCHEMAS,
  RECEIPT_RENDERED_V1,
  ReceiptRenderedPayloadSchema,
} from '../events/receivables-receipt-documents';
import { generateOpenApiDocument } from '../openapi-registry';
import {
  DocumentTemplateView,
  PublicReceiptVerificationView,
  PutDocumentTemplateBody,
  ReceiptVerificationBody,
  TemplateImageUploadBody,
} from './receivables-receipt-documents';
import { codesOf, V1_ROUTES } from './routes';

/**
 * I5 slice 6 contracts (RCT-01, RCT-03 to RCT-05, RCT-08, OQ-98, OQ-100, OQ-108, API-07; ADR-0006, ADR-0007, ADR-0008 with
 * Addendum A2): the per-property document template and its signed image upload, the receipt PDF links (staff and /me), the
 * instrument download link, the public verification route with exactly five fields, and `receivables.receipt.rendered.v1`
 * (strict, ids and versions only).
 */
const ID = '0196f4e0-7777-7fff-8aaa-000000000031';
const route = (operationId: string) => {
  const r = V1_ROUTES.find((x) => x.operationId === operationId);
  if (!r) throw new Error(`no route ${operationId}`);
  return r;
};
const doc = generateOpenApiDocument('0.0.0-test') as unknown as {
  paths: Record<
    string,
    Record<string, { description?: string; security?: unknown[]; responses: Record<string, unknown> }>
  >;
};

describe('RCT-04 / RCT-01 / RCT-08 the slice 6 routes', () => {
  it.each([
    ['getDocumentTemplate', 'get', '/properties/{propertyId}/document-template', 200, true, false],
    ['putDocumentTemplate', 'put', '/properties/{propertyId}/document-template', 200, true, false],
    [
      'requestDocumentTemplateImageUpload',
      'post',
      '/properties/{propertyId}/document-template/image-uploads',
      201,
      true,
      true,
    ],
    ['getReceiptPdfLink', 'get', '/properties/{propertyId}/receipts/{receiptId}/pdf', 200, true, false],
    ['getPaymentInstrumentLink', 'get', '/properties/{propertyId}/payments/{paymentId}/instrument', 200, true, false],
    ['getMyReceiptPdfLink', 'get', '/me/receipts/{receiptId}/pdf', 200, true, false],
    ['verifyReceipt', 'post', '/public/receipts/verifications', 200, false, false],
  ] as const)('%s is %s %s (%s), auth %s, idempotent %s', (operationId, method, path, status, auth, idempotent) => {
    const r = route(operationId);
    expect(r.method).toBe(method);
    expect(r.path).toBe(path);
    expect(r.status ?? 200).toBe(status);
    expect(r.auth).toBe(auth);
    expect(Boolean(r.idempotent)).toBe(idempotent);
    expect(doc.paths[`${API_BASE_PATH}${path}`]?.[method]).toBeDefined();
  });

  it('ADR-0008: every slice 6 route names records by UUID or the verification token, never a document number', () => {
    for (const id of [
      'getReceiptPdfLink',
      'getPaymentInstrumentLink',
      'getMyReceiptPdfLink',
      'verifyReceipt',
      'getDocumentTemplate',
    ]) {
      const r = route(id);
      expect(r.path, id).not.toMatch(/number/i);
    }
  });

  it('RCT-08 / API-05: the public route is unauthenticated and documents only 404 and 429 besides 426 (not exempt from the client-version check)', () => {
    const r = route('verifyReceipt');
    expect(r.clientVersionExempt ?? false).toBe(false);
    expect([...r.errors].sort()).toEqual([404, 429]);
    const op = doc.paths[`${API_BASE_PATH}/public/receipts/verifications`]!.post!;
    expect(op.security ?? []).toEqual([]);
    expect(Object.keys(op.responses).sort()).toEqual(['200', '404', '426', '429']);
    expect(codesOf(r)).toEqual({ 404: ['NOT_FOUND'], 429: ['RATE_LIMITED'] });
  });

  it('OQ-160: the token travels in a POST body, never in a path or query; the GET route by token is gone', () => {
    const r = route('verifyReceipt');
    expect(r.path).not.toMatch(/\{token\}/);
    expect(r.params).toBeUndefined();
    expect(r.query).toBeUndefined();
    expect(r.body).toBe(ReceiptVerificationBody);
    expect(Boolean(r.idempotent)).toBe(false);
    expect(Object.keys(doc.paths).filter((p) => p.includes('/public/receipts/'))).toEqual([
      `${API_BASE_PATH}/public/receipts/verifications`,
    ]);
    expect(ReceiptVerificationBody.safeParse({ token: 'A'.repeat(44) }).success).toBe(true);
    expect(ReceiptVerificationBody.safeParse({ token: 'A'.repeat(44), extra: 1 }).success).toBe(false);
    expect(ReceiptVerificationBody.safeParse({}).success).toBe(false);
  });

  it('F7: the public route description states the five fields, the POST body and the fragment link', () => {
    const d = route('verifyReceipt').description ?? '';
    for (const word of ['number', 'date', 'amount', 'property name', 'status', 'POST', 'body', 'fragment', '#'])
      expect(d, word).toContain(word);
  });

  it('API-07 / BIL-07: the PDF links answer 409 INVALID_STATE (pdf_not_rendered) while the worker renders, as the invoice PDF', () => {
    for (const id of ['getReceiptPdfLink', 'getMyReceiptPdfLink']) {
      expect(codesOf(route(id))[409], id).toEqual(['INVALID_STATE']);
      expect(route(id).description, id).toMatch(/pdf_not_rendered/);
    }
    expect(codesOf(route('getPaymentInstrumentLink'))[409]).toEqual(['INVALID_STATE']);
    expect(route('getPaymentInstrumentLink').description).toMatch(/no_instrument/);
  });

  it('RCT-04: the template write is versioned (409 VERSION_CONFLICT) and the image upload is keyed (OQ-135 precedent)', () => {
    expect(codesOf(route('putDocumentTemplate'))[409]).toEqual(['VERSION_CONFLICT']);
    expect(codesOf(route('requestDocumentTemplateImageUpload'))[422]).toEqual(
      expect.arrayContaining(['IDEMPOTENCY_KEY_REUSED']),
    );
  });
});

describe('RCT-08 / ADR-0008 A2 the public verification answer has exactly five fields', () => {
  const valid = {
    number: 'RCT/2627/000001',
    date: '2026-11-26',
    amount: { minor: 150000, currency: 'INR' },
    propertyName: 'Green Meadows',
    status: 'VALID',
  };

  it('RCT-08: number, date, amount (minor units and currency), property name and status; no other key at any depth', () => {
    expect(Object.keys(PublicReceiptVerificationView.shape).sort()).toEqual([
      'amount',
      'date',
      'number',
      'propertyName',
      'status',
    ]);
    expect(PublicReceiptVerificationView.safeParse(valid).success).toBe(true);
    for (const extra of ['tenantId', 'propertyId', 'receiptId', 'id', 'payerName', 'unitLabel', 'reason', 'paymentId'])
      expect(PublicReceiptVerificationView.safeParse({ ...valid, [extra]: 'x' }).success, extra).toBe(false);
    expect(
      PublicReceiptVerificationView.safeParse({ ...valid, amount: { ...valid.amount, accountId: ID } }).success,
    ).toBe(false);
  });

  it('RCT-08: the status is VALID, CANCELLED or SUBJECT_TO_REALISATION only', () => {
    for (const status of ['VALID', 'CANCELLED', 'SUBJECT_TO_REALISATION'])
      expect(PublicReceiptVerificationView.safeParse({ ...valid, status }).success, status).toBe(true);
    expect(PublicReceiptVerificationView.safeParse({ ...valid, status: 'issued' }).success).toBe(false);
  });

  it('RCT-08: the documented response schema in OpenAPI has the same five properties and allows no others', () => {
    const op = doc.paths[`${API_BASE_PATH}/public/receipts/verifications`]!.post! as unknown as {
      responses: { 200: { content: { 'application/json': { schema: { $ref?: string } } } } };
    };
    const ref = op.responses[200].content['application/json'].schema.$ref!;
    const name = ref.split('/').pop()!;
    const schema = (
      doc as unknown as {
        components: {
          schemas: Record<string, { properties: Record<string, unknown>; additionalProperties?: unknown }>;
        };
      }
    ).components.schemas[name]!;
    expect(Object.keys(schema.properties).sort()).toEqual(['amount', 'date', 'number', 'propertyName', 'status']);
    expect(schema.additionalProperties).toBe(false);
  });
});

describe('RCT-04 / OQ-100 the template bodies and view', () => {
  it('RCT-04: the PUT takes the version, the footer text (at most 500) and the two image ids; nothing else', () => {
    const body = { version: 0, footerText: 'Thank you', logoImageId: ID, signatureImageId: null };
    expect(PutDocumentTemplateBody.safeParse(body).success).toBe(true);
    expect(PutDocumentTemplateBody.safeParse({ ...body, footerText: 'x'.repeat(501) }).success).toBe(false);
    expect(PutDocumentTemplateBody.safeParse({ ...body, logoKey: 'receivables/x' }).success).toBe(false);
    expect(PutDocumentTemplateBody.safeParse({ ...body, version: -1 }).success).toBe(false);
    expect(PutDocumentTemplateBody.safeParse({ ...body, logoImageId: 'not-a-uuid' }).success).toBe(false);
  });

  it('RCT-04: an image upload is a PNG or JPEG for the logo or the signature', () => {
    expect(TemplateImageUploadBody.safeParse({ purpose: 'logo', contentType: 'image/png' }).success).toBe(true);
    expect(TemplateImageUploadBody.safeParse({ purpose: 'signature', contentType: 'image/jpeg' }).success).toBe(true);
    expect(TemplateImageUploadBody.safeParse({ purpose: 'logo', contentType: 'image/svg+xml' }).success).toBe(false);
    expect(TemplateImageUploadBody.safeParse({ purpose: 'stamp', contentType: 'image/png' }).success).toBe(false);
  });

  it('API-07 / ADR-0008: the view names image ids, never an object key', () => {
    expect(Object.keys(DocumentTemplateView.shape).sort()).toEqual([
      'footerText',
      'logoImageId',
      'propertyId',
      'signatureImageId',
      'updatedAt',
      'version',
    ]);
  });
});

describe('RCT-05 receivables.receipt.rendered.v1 (ADR-0006, CLAUDE.md section 9)', () => {
  const payload = {
    receiptId: ID,
    paymentId: ID,
    accountId: ID,
    state: 'issued',
    receiptVersion: 1,
    templateVersion: null,
  };

  it('RCT-05: the event is named by the convention and registered with its schema', () => {
    expect(RECEIPT_RENDERED_V1).toBe('receivables.receipt.rendered.v1');
    expect(EVENT_TYPE_RE.test(RECEIPT_RENDERED_V1)).toBe(true);
    expect(RECEIPT_DOCUMENT_EVENT_SCHEMAS[RECEIPT_RENDERED_V1]).toBe(ReceiptRenderedPayloadSchema);
  });

  it('RCT-05: ids, the state and the versions only; strict (no number, name, key or token)', () => {
    expect(ReceiptRenderedPayloadSchema.safeParse(payload).success).toBe(true);
    expect(ReceiptRenderedPayloadSchema.safeParse({ ...payload, templateVersion: 2 }).success).toBe(true);
    for (const extra of ['number', 'payerName', 'pdfKey', 'token', 'url'])
      expect(ReceiptRenderedPayloadSchema.safeParse({ ...payload, [extra]: 'x' }).success, extra).toBe(false);
    expect(ReceiptRenderedPayloadSchema.safeParse({ ...payload, receiptVersion: 0 }).success).toBe(false);
    expect(ReceiptRenderedPayloadSchema.safeParse({ ...payload, state: 'draft' }).success).toBe(false);
  });
});
