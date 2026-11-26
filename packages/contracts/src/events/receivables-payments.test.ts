import { describe, expect, it } from 'vitest';
import { EVENT_TYPE_RE } from './envelope';
import {
  PAYMENT_EVENT_SCHEMAS,
  PAYMENT_SUCCEEDED_V1,
  PaymentSucceededPayloadSchema,
  RECEIPT_ISSUED_V1,
  ReceiptIssuedPayloadSchema,
} from './receivables';

/**
 * F10 (contract-tester coverage): the payment event payloads (ADR-0006, CLAUDE.md sections 9 and 10, ADR-0008): named by the
 * envelope rule, registered, ids, dates, states and paise as digit strings only; a number, a token or a name never rides.
 */
const ID = '0195f3a0-0000-7000-8000-000000000001';
const succeeded = {
  paymentId: ID,
  accountId: ID,
  collectingEntityId: ID,
  channel: 'offline',
  mode: 'upi',
  paymentDate: '2026-11-26',
  amountMinor: '150000',
  allocatedMinor: '118000',
  advanceMinor: '32000',
  allocations: [{ invoiceId: ID, amountMinor: '118000', state: 'paid' }],
  receiptId: ID,
  realisation: 'final',
  postedOn: '2026-11-26',
};
const issued = {
  receiptId: ID,
  paymentId: ID,
  accountId: ID,
  state: 'issued',
  amountMinor: '150000',
  issueDate: '2026-11-26',
  receiptVersion: 1,
};
const FORBIDDEN = /number|token|hmac|sealed|name|reference|bank|mobile|email/i;

describe('F10 / ADR-0006 receivables.payment.succeeded.v1 and receivables.receipt.issued.v1', () => {
  it('F10: both are named by the envelope rule and registered with their schemas, and nothing else is', () => {
    expect(PAYMENT_SUCCEEDED_V1).toBe('receivables.payment.succeeded.v1');
    expect(RECEIPT_ISSUED_V1).toBe('receivables.receipt.issued.v1');
    for (const t of [PAYMENT_SUCCEEDED_V1, RECEIPT_ISSUED_V1]) expect(EVENT_TYPE_RE.test(t)).toBe(true);
    expect(Object.keys(PAYMENT_EVENT_SCHEMAS).sort()).toEqual([PAYMENT_SUCCEEDED_V1, RECEIPT_ISSUED_V1]);
    expect(PAYMENT_EVENT_SCHEMAS[PAYMENT_SUCCEEDED_V1]).toBe(PaymentSucceededPayloadSchema);
    expect(PAYMENT_EVENT_SCHEMAS[RECEIPT_ISSUED_V1]).toBe(ReceiptIssuedPayloadSchema);
  });

  it('F10: a well-formed payload of each parses unchanged', () => {
    expect(PaymentSucceededPayloadSchema.parse(succeeded)).toEqual(succeeded);
    expect(ReceiptIssuedPayloadSchema.parse(issued)).toEqual(issued);
  });

  it('F10 / ADR-0008: no field is named for a number, a token, a name or a reference', () => {
    expect(Object.keys(PaymentSucceededPayloadSchema.shape).filter((k) => FORBIDDEN.test(k))).toEqual([]);
    expect(Object.keys(ReceiptIssuedPayloadSchema.shape).filter((k) => FORBIDDEN.test(k))).toEqual([]);
  });

  it('F10 / ADR-0008: a payload carrying a receipt number, a token or a name is refused, never carried', () => {
    for (const extra of [{ number: 'RCT/2627/000001' }, { token: 'abc' }, { payerName: 'Asha Rao' }]) {
      expect(PaymentSucceededPayloadSchema.safeParse({ ...succeeded, ...extra }).success, JSON.stringify(extra)).toBe(
        false,
      );
      expect(ReceiptIssuedPayloadSchema.safeParse({ ...issued, ...extra }).success, JSON.stringify(extra)).toBe(false);
    }
  });

  it('BR-MNY-01: money is a digit string of paise, never a number or a decimal', () => {
    expect(PaymentSucceededPayloadSchema.safeParse({ ...succeeded, amountMinor: 150000 }).success).toBe(false);
    expect(ReceiptIssuedPayloadSchema.safeParse({ ...issued, amountMinor: '1500.00' }).success).toBe(false);
  });
});
