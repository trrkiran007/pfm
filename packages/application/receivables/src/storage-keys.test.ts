import { describe, expect, it } from 'vitest';
import { invoicePdfKey, statementPdfKey } from './storage-keys';

const TENANT = '0193a1c2-7b4e-7c1d-9f00-00000000a001';
const PROPERTY = '0193a1c2-7b4e-7c1d-9f00-00000000a002';
const INVOICE = '0193a1c2-7b4e-7c1d-9f00-00000000a003';
const EXPORT = '0193a1c2-7b4e-7c1d-9f00-00000000a004';

describe('BIL-07 / ADR-0008 storage keys name UUIDs only', () => {
  it('BIL-07: an invoice PDF key is receivables/{tenantId}/{propertyId}/invoices/{id}.pdf', () => {
    expect(invoicePdfKey(TENANT, PROPERTY, INVOICE)).toBe(`receivables/${TENANT}/${PROPERTY}/invoices/${INVOICE}.pdf`);
  });

  it('BIL-13: a statement PDF key is receivables/{tenantId}/{propertyId}/statements/{exportId}.pdf', () => {
    expect(statementPdfKey(TENANT, PROPERTY, EXPORT)).toBe(
      `receivables/${TENANT}/${PROPERTY}/statements/${EXPORT}.pdf`,
    );
  });

  it('BIL-07: a sequential number is never a key segment; anything but a UUID is refused', () => {
    expect(() => invoicePdfKey(TENANT, PROPERTY, 'INV/2627/000001')).toThrow();
    expect(() => invoicePdfKey(TENANT, 'Green Meadows', INVOICE)).toThrow();
    expect(() => statementPdfKey('../other', PROPERTY, EXPORT)).toThrow();
  });
});
