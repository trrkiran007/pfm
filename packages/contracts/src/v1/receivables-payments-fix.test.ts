import { describe, expect, it } from 'vitest';
import { generateOpenApiDocument } from '../openapi-registry';
import { ConfirmPaymentBody, RecordOfflinePaymentBody, RejectPaymentBody } from './receivables-payments';
import { V1_ROUTES } from './routes';

/**
 * I5 slice 2 fix pass, contracts: F5 (contract-tester D1: the payment date is a real calendar day of 2000 to 2999, as the I4
 * invoice contracts), F4 (architect M4: the confirmation's allocation override and ALLOCATION_STALE), F10 (the rejection
 * reason documented as the server checks it), OQ-123 (the receipt shows the payment date) and OQ-125 (the duplicate
 * reference warning, additive and optional).
 */
const ACCOUNT = '0196f4e0-7777-7fff-8aaa-000000000020';
const INVOICE = '0196f4e0-7777-7fff-8aaa-000000000023';
const doc = generateOpenApiDocument('0.0.0-test');
type Schema = {
  properties?: Record<string, { description?: string; maxLength?: number; minLength?: number }>;
  required?: string[];
};
const schemas = (doc.components as unknown as { schemas: Record<string, Schema> }).schemas;
const record = (paymentDate: string) =>
  RecordOfflinePaymentBody.safeParse({ accountId: ACCOUNT, mode: 'cash', amountMinor: 1, paymentDate });

describe('F5 / BR-MNY-06 the payment date is a real calendar day of 2000 to 2999', () => {
  it.each(['2026-02-30', '2025-13-01', '0001-01-01', '3000-01-01', '1999-12-31'])('F5: %s is refused', (day) => {
    expect(record(day).success).toBe(false);
  });

  it('F5: a real day of the range is accepted, a leap day included', () => {
    expect(record('2026-11-26').success).toBe(true);
    expect(record('2028-02-29').success).toBe(true);
  });
});

describe('F10 / OQ-07 the rejection reason is 1 to 500 characters after trimming, as the server checks it', () => {
  it('F10: spaces only and 501 characters are refused; the trimmed value is what is sent on', () => {
    expect(RejectPaymentBody.safeParse({ version: 1, reason: '   ' }).success).toBe(false);
    expect(RejectPaymentBody.safeParse({ version: 1, reason: 'x'.repeat(501) }).success).toBe(false);
    const ok = RejectPaymentBody.safeParse({ version: 1, reason: '  Not handed over ' });
    expect(ok.success && ok.data.reason).toBe('Not handed over');
  });

  it('F10: the document states the bounds', () => {
    const reason = schemas.RejectPayment!.properties!.reason!;
    expect(reason.minLength).toBe(1);
    expect(reason.maxLength).toBe(500);
    expect(reason.description).toMatch(/trimm/i);
  });
});

describe('F4 / PAY-06 the confirmation allocation override', () => {
  it('F4: oldest_due or a list of invoice amounts is accepted; anything else is refused', () => {
    expect(ConfirmPaymentBody.safeParse({ version: 1, allocation: 'oldest_due' }).success).toBe(true);
    expect(
      ConfirmPaymentBody.safeParse({ version: 1, allocation: [{ invoiceId: INVOICE, amountMinor: 100 }] }).success,
    ).toBe(true);
    expect(ConfirmPaymentBody.safeParse({ version: 1, allocation: 'newest_first' }).success).toBe(false);
    expect(ConfirmPaymentBody.safeParse({ version: 1, allocation: [] }).success).toBe(false);
    expect(
      ConfirmPaymentBody.safeParse({ version: 1, allocation: [{ invoiceId: INVOICE, amountMinor: 0 }] }).success,
    ).toBe(false);
  });

  it('F4: ALLOCATION_STALE is a documented 409 of confirmPayment', () => {
    const route = V1_ROUTES.find((r) => r.operationId === 'confirmPayment')!;
    expect((route.codes as Record<number, readonly string[]>)[409]).toContain('ALLOCATION_STALE');
  });
});

describe('OQ-123 / OQ-125 additive response fields', () => {
  it('OQ-123: a receipt shows the payment date beside its issue date', () => {
    expect(Object.keys(schemas.Receipt!.properties!)).toEqual(expect.arrayContaining(['issueDate', 'paymentDate']));
  });

  it('OQ-125: a payment may carry a duplicateReference warning; it is optional and documented', () => {
    const field = schemas.Payment!.properties!.duplicateReference;
    expect(field).toBeDefined();
    expect(schemas.Payment!.required ?? []).not.toContain('duplicateReference');
    expect(JSON.stringify(field)).toMatch(/OQ-125/);
  });
});
