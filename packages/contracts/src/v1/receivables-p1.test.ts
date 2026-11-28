import { describe, expect, it } from 'vitest';
import { API_BASE_PATH } from '../common';
import {
  RECEIPT_REPRINT_RENDERED_V1,
  RECEIPT_REPRINT_REQUESTED_V1,
  ReceiptReprintRenderedPayloadSchema,
  ReceiptReprintRequestedPayloadSchema,
} from '../events/receivables-p1';
import { generateOpenApiDocument } from '../openapi-registry';
import { DailyCollectionsView } from './receivables-collections';
import { CreateOnlineOrderBody, OnlinePaymentView, PayMyInvoiceBody } from './receivables-online';
import { PaymentDetailView } from './receivables-payments';
import {
  ConvenienceFeesView,
  DailyConvenienceFeesView,
  PatchConvenienceFeesBody,
  PayQuoteQuery,
  PayQuoteView,
  ReceiptReprintList,
  ReceiptReprintView,
  SettlementImportBody,
  SettlementImportList,
  SettlementImportView,
  SettlementLineList,
  SettlementUploadView,
} from './receivables-p1';
import { examples } from './receivables-p1-docs';
import { codesOf, V1_ROUTES } from './routes';

/**
 * I5 slice 9 contracts (PAY-09, PAY-11, RCT-07, Q-12, OQ-08, OQ-99, OQ-161, ADR-0008, API-08, BR-MNY-01): the P1 routes behind
 * their flags, additive only. Every one answers 404 FEATURE_DISABLED (the platform's flag-off code, as PRK-09) with its flag off;
 * none is tagged `billing` (the I4 read snapshots stay as they were) and none is Idempotency-Key marked (the ADR-0007 list is
 * unchanged); ids only in paths. The existing order, online payment and daily summary schemas gain optional fields only.
 */
const route = (operationId: string) => {
  const r = V1_ROUTES.find((x) => x.operationId === operationId);
  if (!r) throw new Error(`no route ${operationId}`);
  return r;
};
const doc = generateOpenApiDocument('0.0.0-test') as unknown as {
  paths: Record<string, Record<string, { responses: Record<string, unknown>; parameters?: { name: string }[] }>>;
};

const ROUTES = [
  ['getConvenienceFees', 'get', '/properties/{propertyId}/payment-settings/convenience-fees', 'pay.convenience_fee'],
  [
    'updateConvenienceFees',
    'patch',
    '/properties/{propertyId}/payment-settings/convenience-fees',
    'pay.convenience_fee',
  ],
  ['getMyInvoicePayQuote', 'get', '/me/invoices/{invoiceId}/pay-quote', 'pay.convenience_fee'],
  [
    'getDailyConvenienceFees',
    'get',
    '/properties/{propertyId}/collections/daily/convenience-fees',
    'pay.convenience_fee',
  ],
  ['requestSettlementUpload', 'post', '/properties/{propertyId}/settlements/uploads', 'pay.settlement_import'],
  ['importSettlementReport', 'post', '/properties/{propertyId}/settlements/import', 'pay.settlement_import'],
  ['listSettlementImports', 'get', '/properties/{propertyId}/settlements/imports', 'pay.settlement_import'],
  ['getSettlementImport', 'get', '/properties/{propertyId}/settlements/imports/{importId}', 'pay.settlement_import'],
  [
    'listSettlementLines',
    'get',
    '/properties/{propertyId}/settlements/imports/{importId}/lines',
    'pay.settlement_import',
  ],
  ['requestReceiptReprint', 'post', '/properties/{propertyId}/receipts/{receiptId}/reprints', 'rct.duplicate_reprint'],
  ['resendReceipt', 'post', '/properties/{propertyId}/receipts/{receiptId}/resend', 'rct.duplicate_reprint'],
  ['listReceiptReprints', 'get', '/properties/{propertyId}/receipts/{receiptId}/reprints', 'rct.duplicate_reprint'],
  [
    'getReceiptReprintPdfLink',
    'get',
    '/properties/{propertyId}/receipts/{receiptId}/reprints/{reprintId}/pdf',
    'rct.duplicate_reprint',
  ],
] as const;

describe('Q-12 the P1 routes of slice 9', () => {
  it.each(ROUTES)(
    'Q-12: %s is %s %s, authenticated, documented with 404 FEATURE_DISABLED (flag %s)',
    (id, method, path, flag) => {
      const r = route(id);
      expect(r).toMatchObject({ method, path, auth: true });
      expect(r.tag).not.toBe('billing');
      expect(codesOf(r)[404]).toEqual(expect.arrayContaining(['NOT_FOUND', 'FEATURE_DISABLED']));
      expect(codesOf(r)[403]).toEqual(expect.arrayContaining(['FORBIDDEN']));
      expect(r.description ?? '').toContain(flag);
      expect(r.idempotent ?? false).toBe(false);
      expect(doc.paths[`${API_BASE_PATH}${path}`]?.[method]).toBeDefined();
    },
  );

  it('ADR-0008: no new path names a number; every parameter is an id', () => {
    for (const [, , path] of ROUTES) expect(path).not.toMatch(/number/i);
  });

  it('API-08: every new read accepts fields and include; the lists take limit and cursor and answer pageInfo', () => {
    for (const [id, method, path] of ROUTES) {
      if (method !== 'get' || id === 'getReceiptReprintPdfLink') continue;
      const names = (doc.paths[`${API_BASE_PATH}${path}`]![method]!.parameters ?? []).map((p) => p.name);
      expect(names, id).toEqual(expect.arrayContaining(['fields', 'include']));
    }
    for (const id of ['listSettlementImports', 'listSettlementLines']) {
      const names = (doc.paths[`${API_BASE_PATH}${route(id).path}`]!.get!.parameters ?? []).map((p) => p.name);
      expect(names).toEqual(expect.arrayContaining(['limit', 'cursor']));
    }
    expect(Object.keys(SettlementImportList.shape)).toEqual(['items', 'pageInfo']);
    expect(Object.keys(SettlementLineList.shape)).toEqual(['items', 'pageInfo']);
  });

  it('RCT-07: a copy is answered 202 (the worker renders it); a re-print waiting for the first render is 409 pdf_not_rendered', () => {
    for (const id of ['requestReceiptReprint', 'resendReceipt']) {
      expect(route(id).status).toBe(202);
      expect(codesOf(route(id))[409]).toEqual(['INVALID_STATE']);
      expect(codesOf(route(id))[429]).toEqual(['RATE_LIMITED']);
    }
    expect(route('resendReceipt').description).toMatch(/no_recipient/);
    expect(route('getReceiptReprintPdfLink').description).toMatch(/pdf_not_rendered/);
  });

  it('PAY-11: an import is 201 when new and 200 for a file already imported; uploads are rate limited', () => {
    const r = route('importSettlementReport');
    expect(r.status).toBe(201);
    expect(Object.keys(doc.paths[`${API_BASE_PATH}${r.path}`]!.post!.responses)).toEqual(
      expect.arrayContaining(['200', '201', '400', '403', '404']),
    );
    expect(codesOf(route('requestSettlementUpload'))[429]).toEqual(['RATE_LIMITED']);
  });
});

describe('PAY-09 / PAY-11 / RCT-07 schemas and synthetic examples', () => {
  it('the synthetic examples parse with their schemas', () => {
    expect(ConvenienceFeesView.parse(examples.getConvenienceFees.response)).toBeDefined();
    expect(PatchConvenienceFeesBody.parse(examples.updateConvenienceFees.request)).toBeDefined();
    expect(PayQuoteView.parse(examples.getMyInvoicePayQuote.response)).toBeDefined();
    expect(SettlementUploadView.parse(examples.requestSettlementUpload.response)).toBeDefined();
    expect(SettlementImportBody.parse(examples.importSettlementReport.request)).toBeDefined();
    expect(SettlementImportView.parse(examples.importSettlementReport.response)).toBeDefined();
    expect(SettlementLineList.parse(examples.listSettlementLines.response)).toBeDefined();
    expect(ReceiptReprintView.parse(examples.requestReceiptReprint.response)).toBeDefined();
    expect(ReceiptReprintList.parse(examples.listReceiptReprints.response)).toBeDefined();
  });

  it('PAY-09: a fee rule is whole paise and basis points 0 to 10000; an unknown method is refused', () => {
    const ok = { version: 3, rules: { card: { bearer: 'payer', fixedMinor: 0, percentBp: 150 } } };
    expect(PatchConvenienceFeesBody.safeParse(ok).success).toBe(true);
    for (const bad of [
      { version: 3, rules: { emi: { bearer: 'payer', fixedMinor: 0, percentBp: 1 } } },
      { version: 3, rules: { card: { bearer: 'payer', fixedMinor: -1, percentBp: 0 } } },
      { version: 3, rules: { card: { bearer: 'payer', fixedMinor: 0, percentBp: 10001 } } },
      { version: 3, rules: { card: { bearer: 'bank', fixedMinor: 0, percentBp: 0 } } },
      { version: 3, rules: { card: { bearer: 'payer', fixedMinor: 1.5, percentBp: 0 } } },
      { rules: {} },
    ])
      expect(PatchConvenienceFeesBody.safeParse(bad).success).toBe(false);
    expect(PayQuoteQuery.safeParse({ method: 'emi' }).success).toBe(false);
  });

  it('PAY-09: an order and a consumer payment may name their method (optional, additive); another is refused', () => {
    const invoiceIds = ['0196f4e0-0000-7000-8000-0000000000e1'];
    expect(CreateOnlineOrderBody.safeParse({ invoiceIds }).success).toBe(true);
    expect(CreateOnlineOrderBody.safeParse({ invoiceIds, method: 'card' }).success).toBe(true);
    expect(CreateOnlineOrderBody.safeParse({ invoiceIds, method: 'emi' }).success).toBe(false);
    expect(PayMyInvoiceBody.safeParse({}).success).toBe(true);
    expect(PayMyInvoiceBody.safeParse({ method: 'upi' }).success).toBe(true);
    expect(PayMyInvoiceBody.safeParse({ method: 'cash' }).success).toBe(false);
  });

  it('OQ-08: the fee line is on the staff payment detail (optional) and on its own daily read; the pinned answers keep their keys', () => {
    // The order answer and the daily summary have pinned key lists (slice 9 OQ): they do not gain the fee fields.
    expect(Object.keys(OnlinePaymentView.shape)).not.toContain('convenienceFee');
    expect(Object.keys(DailyCollectionsView.shape)).not.toContain('convenienceFees');
    const gateway = {
      orderId: 'order_SYNTH0000001',
      paymentId: 'pay_SYNTH0000001',
      captureReview: null,
      convenienceFee: { method: 'card', amountMinor: 2360 },
      orderAmountMinor: 120360,
    };
    const block = PaymentDetailView.shape.gateway;
    expect(block.safeParse(gateway).success).toBe(true);
    expect(block.safeParse({ orderId: null, paymentId: null, captureReview: null }).success).toBe(true);
    expect(DailyConvenienceFeesView.parse(examples.getDailyConvenienceFees.response)).toBeDefined();
  });

  it('PAY-11 / ADR-0008: an import names a settlement upload key of the form the route issues, nothing else', () => {
    const good = examples.importSettlementReport.request;
    expect(SettlementImportBody.safeParse(good).success).toBe(true);
    expect(
      SettlementImportBody.safeParse({ ...good, uploadKey: good.uploadKey.replace('/settlements/', '/instruments/') })
        .success,
    ).toBe(false);
    expect(SettlementImportBody.safeParse({ ...good, extra: 1 }).success).toBe(false);
  });
});

describe('RCT-07 the duplicate copy events (additive, strict, ids only)', () => {
  const ids = {
    reprintId: '0196f4e0-0000-7000-8000-0000000000c9',
    receiptId: '0196f4e0-0000-7000-8000-0000000000c1',
  };
  it.each([
    [RECEIPT_REPRINT_REQUESTED_V1, ReceiptReprintRequestedPayloadSchema],
    [RECEIPT_REPRINT_RENDERED_V1, ReceiptReprintRenderedPayloadSchema],
  ])('RCT-07: %s carries the copy, the receipt and the kind only', (type, schema) => {
    expect(type).toMatch(/^receivables\.receipt\.reprint-(requested|rendered)\.v1$/);
    expect(schema.safeParse({ ...ids, kind: 'print' }).success).toBe(true);
    expect(schema.safeParse({ ...ids, kind: 'fax' }).success).toBe(false);
    expect(schema.safeParse({ ...ids, kind: 'resend', number: 'RCT/2627/000001' }).success).toBe(false);
  });
});
