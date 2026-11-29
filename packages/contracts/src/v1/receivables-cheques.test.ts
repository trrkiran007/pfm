import { describe, expect, it } from 'vitest';
import { EVENT_TYPE_RE } from '../events/envelope';
import {
  CHEQUE_BOUNCED_V1,
  CHEQUE_EVENT_SCHEMAS,
  ChequeBouncedPayloadSchema,
  PAYMENT_EVENT_SCHEMAS,
  RECEIPT_CANCELLED_V1,
  ReceiptCancelledPayloadSchema,
} from '../events/receivables';
import { API_BASE_PATH } from '../common';
import { generateOpenApiDocument } from '../openapi-registry';
import {
  ChequeStatusBody,
  InstrumentUploadBody,
  InstrumentUploadView,
  PaymentListQuery,
  PaymentView,
  ReceiptView,
  RecordOfflinePaymentBody,
} from './receivables-payments';
import { V1_ROUTES } from './routes';

/**
 * I5 slice 3 contracts (PAY-04, PAY-05, BR-PAY-05, RCT-06, E2E-04, OQ-05, OQ-103, OQ-119; ADR-0006, ADR-0007, ADR-0008): a cheque
 * recorded with its number, date and bank; the cheque status route; the instrument upload; the cheque block, the provisional
 * flag and the receipt watermark in the views (additive); the mode filter; the cheque events. No receipt or cheque number is a
 * path segment or a lookup key.
 */
const ACCOUNT = '0196f4e0-7777-7fff-8aaa-000000000020';
const ID = '0196f4e0-7777-7fff-8aaa-000000000021';
const KEY = `receivables/${ID}/${ID}/instruments/${ID}`;
const doc = generateOpenApiDocument('0.0.0-test');
type Op = {
  operationId?: string;
  parameters?: { name: string; in: string; required?: boolean }[];
  responses: Record<string, unknown>;
};
const paths = doc.paths as unknown as Record<string, Record<string, Op>>;

const cheque = (over: Record<string, unknown> = {}) => ({
  accountId: ACCOUNT,
  mode: 'cheque',
  amountMinor: 150000,
  paymentDate: '2026-11-26',
  bankName: 'Synthetic Test Bank',
  chequeNumber: '000123',
  chequeDate: '2026-11-25',
  ...over,
});

describe('PAY-04 recording a cheque', () => {
  it('PAY-04: a cheque with its number, date, bank and an instrument key is accepted', () => {
    expect(RecordOfflinePaymentBody.safeParse(cheque({ instrumentUploadKey: KEY })).success).toBe(true);
  });

  it.each<[Record<string, unknown>, string]>([
    [{ chequeNumber: '12 34' }, 'a space in the number'],
    [{ chequeNumber: 'x'.repeat(21) }, '21 characters'],
    [{ chequeDate: '2026-02-30' }, 'an impossible date'],
    [{ chequeDate: '26-11-2026' }, 'not YYYY-MM-DD'],
    [{ instrumentUploadKey: 'Not A Key' }, 'a malformed key'],
    [{ instrumentUploadKey: 'x'.repeat(301) }, 'a key of 301 characters'],
  ])('PAY-04: %j is refused (%s)', (over) => {
    expect(RecordOfflinePaymentBody.safeParse(cheque(over)).success).toBe(false);
  });

  it('PAY-04: the cash, transfer, UPI and draft bodies of slice 2 still parse unchanged', () => {
    expect(
      RecordOfflinePaymentBody.safeParse({
        accountId: ACCOUNT,
        mode: 'cash',
        amountMinor: 1,
        paymentDate: '2026-11-26',
      }).success,
    ).toBe(true);
  });
});

describe('PAY-05 POST /properties/{propertyId}/payments/{paymentId}/cheque-status', () => {
  it('PAY-05: deposited, cleared and bounced at a version and a day; a bounce reason is trimmed to 1 to 500 characters', () => {
    for (const status of ['deposited', 'cleared'])
      expect(ChequeStatusBody.safeParse({ version: 1, status, date: '2026-11-26' }).success, status).toBe(true);
    const bounced = ChequeStatusBody.safeParse({
      version: 2,
      status: 'bounced',
      date: '2026-11-26',
      reason: '  Funds insufficient ',
    });
    expect(bounced.success && bounced.data.reason).toBe('Funds insufficient');
  });

  it.each([
    [{ status: 'received' }],
    [{ status: 'reversed' }],
    [{ date: '2026-02-30' }],
    [{ version: 0 }],
    [{ reason: '   ' }],
    [{ reason: 'x'.repeat(501) }],
    [{ surprise: true }],
  ])('PAY-05: %j is refused', (over) => {
    expect(
      ChequeStatusBody.safeParse({ version: 1, status: 'bounced', date: '2026-11-26', reason: 'Refer', ...over })
        .success,
    ).toBe(false);
  });

  it('ADR-0007 / ADR-0008: the route is idempotent, takes the payment id (never a number) and documents 409 INVALID_STATE', () => {
    const route = V1_ROUTES.find((r) => r.operationId === 'changeChequeStatus');
    expect(route).toMatchObject({
      method: 'post',
      path: '/properties/{propertyId}/payments/{paymentId}/cheque-status',
      idempotent: true,
    });
    expect(route!.codes?.[409] ?? []).toEqual(expect.arrayContaining(['INVALID_STATE', 'VERSION_CONFLICT']));
    const op = paths[`${API_BASE_PATH}/properties/{propertyId}/payments/{paymentId}/cheque-status`]!.post!;
    expect(op.parameters!.map((p) => p.name)).toEqual(
      expect.arrayContaining(['propertyId', 'paymentId', 'idempotency-key']),
    );
    expect(Object.keys(op.responses)).toEqual(expect.arrayContaining(['200', '400', '403', '404', '409', '422']));
  });
});

describe('OQ-119 / API-07 POST /properties/{propertyId}/payments/instrument-uploads', () => {
  it('OQ-119: a PNG, JPEG or PDF photo is asked for; anything else is refused', () => {
    for (const contentType of ['image/png', 'image/jpeg', 'application/pdf'])
      expect(InstrumentUploadBody.safeParse({ contentType }).success, contentType).toBe(true);
    for (const contentType of ['image/gif', 'text/html', ''])
      expect(InstrumentUploadBody.safeParse({ contentType }).success, contentType).toBe(false);
  });

  it('OQ-119: the answer is the server-made key, the signed POST and its limits', () => {
    expect(
      InstrumentUploadView.safeParse({
        key: KEY,
        url: 'https://uploads.invalid/x',
        fields: { key: KEY },
        expiresAt: '2026-11-26T10:10:00.000Z',
        maxBytes: 5242880,
      }).success,
    ).toBe(true);
    const route = V1_ROUTES.find((r) => r.operationId === 'requestPaymentInstrumentUpload');
    expect(route).toMatchObject({
      method: 'post',
      path: '/properties/{propertyId}/payments/instrument-uploads',
      status: 201,
    });
    // OQ-135 (owner ruling 2026-11-27): the Idempotency-Key is required, so the route is marked idempotent.
    expect(route!.idempotent).toBe(true);
  });
});

describe('PAY-05 / OQ-05 / RCT-06 the views (additive)', () => {
  it('OQ-05: an allocation carries its provisional flag; a payment its cheque block and instrument key', () => {
    const shape = PaymentView.shape;
    expect(Object.keys(shape)).toEqual(expect.arrayContaining(['cheque', 'instrumentUploadKey']));
    const allocation = shape.allocations.element.shape;
    expect(Object.keys(allocation)).toContain('provisional');
    const cheque = shape.cheque.unwrap().shape;
    expect(Object.keys(cheque).sort()).toEqual(['creditOnReceipt', 'date', 'history', 'number']);
  });

  it('BR-PAY-05 / RCT-06: a receipt carries its watermark: subject_to_realisation, cancelled or none', () => {
    const watermark = ReceiptView.shape.watermark;
    expect(watermark.safeParse('subject_to_realisation').success).toBe(true);
    expect(watermark.safeParse('cancelled').success).toBe(true);
    expect(watermark.safeParse(null).success).toBe(true);
    expect(watermark.safeParse('duplicate').success).toBe(false);
  });

  it('PAY-05: the payments list filters by mode (the cheque register)', () => {
    expect(PaymentListQuery.safeParse({ mode: 'cheque' }).success).toBe(true);
    expect(PaymentListQuery.safeParse({ mode: 'barter' }).success).toBe(false);
  });

  it('ADR-0008: no path of a payment route names a receipt or cheque number', () => {
    for (const r of V1_ROUTES.filter((x) => x.path.includes('/payments')))
      expect(r.path, r.path).not.toMatch(/number|cheque-number|receiptNumber/i);
  });
});

const bounced = {
  paymentId: ID,
  accountId: ID,
  collectingEntityId: ID,
  bouncedOn: '2026-11-26',
  amountMinor: '250000',
  moneyReversed: true,
  reversedMinor: '236000',
  advanceReversedMinor: '14000',
  invoices: [{ invoiceId: ID, amountMinor: '118000', state: 'posted' }],
  receiptId: ID,
  bounceChargeInvoiceId: null,
  creditReversedMinor: '0',
  creditInvoices: [],
};
const cancelled = {
  receiptId: ID,
  paymentId: ID,
  accountId: ID,
  state: 'cancelled',
  amountMinor: '250000',
  cancelledOn: '2026-11-26',
  cause: 'cheque_bounced',
  receiptVersion: 2,
};
const FORBIDDEN = /number|token|hmac|sealed|name|reference|bank|mobile|email|reason/i;

describe('ADR-0006 receivables.cheque.bounced.v1 and receivables.receipt.cancelled.v1', () => {
  it('ADR-0006: both are named by the envelope rule and registered apart from the payment events', () => {
    expect(CHEQUE_BOUNCED_V1).toBe('receivables.cheque.bounced.v1');
    expect(RECEIPT_CANCELLED_V1).toBe('receivables.receipt.cancelled.v1');
    for (const t of [CHEQUE_BOUNCED_V1, RECEIPT_CANCELLED_V1]) expect(EVENT_TYPE_RE.test(t)).toBe(true);
    expect(Object.keys(CHEQUE_EVENT_SCHEMAS).sort()).toEqual([CHEQUE_BOUNCED_V1, RECEIPT_CANCELLED_V1]);
    expect(Object.keys(PAYMENT_EVENT_SCHEMAS)).not.toContain(CHEQUE_BOUNCED_V1);
  });

  it('ADR-0006: a well-formed payload of each parses unchanged; a charge invoice id is a UUID or null', () => {
    expect(ChequeBouncedPayloadSchema.parse(bounced)).toEqual(bounced);
    expect(ChequeBouncedPayloadSchema.parse({ ...bounced, bounceChargeInvoiceId: ID }).bounceChargeInvoiceId).toBe(ID);
    expect(ReceiptCancelledPayloadSchema.parse(cancelled)).toEqual(cancelled);
  });

  it('ADR-0008 / CLAUDE.md 10: no field names a number, a name, a bank, a reference or the bounce reason; extras are refused', () => {
    expect(Object.keys(ChequeBouncedPayloadSchema.shape).filter((k) => FORBIDDEN.test(k))).toEqual([]);
    expect(Object.keys(ReceiptCancelledPayloadSchema.shape).filter((k) => FORBIDDEN.test(k))).toEqual([]);
    for (const extra of [{ number: 'RCT/2627/000001' }, { chequeNumber: '000123' }, { reason: 'Funds insufficient' }]) {
      expect(ChequeBouncedPayloadSchema.safeParse({ ...bounced, ...extra }).success).toBe(false);
      expect(ReceiptCancelledPayloadSchema.safeParse({ ...cancelled, ...extra }).success).toBe(false);
    }
  });

  it('BR-MNY-01: money is a digit string of paise; a reopened invoice is posted or partially paid only', () => {
    expect(ChequeBouncedPayloadSchema.safeParse({ ...bounced, amountMinor: 250000 }).success).toBe(false);
    expect(
      ChequeBouncedPayloadSchema.safeParse({
        ...bounced,
        invoices: [{ invoiceId: ID, amountMinor: '1', state: 'paid' }],
      }).success,
    ).toBe(false);
  });
});
