import { describe, expect, it } from 'vitest';
import type { InvoiceDocumentSnapshot } from '@propsquare/application-receivables';
import { invoiceDocumentView } from './invoice-pdf';

const ID = '0193a1c2-7b4e-7c1d-9f00-0000000000c1';
const snapshot: InvoiceDocumentSnapshot = {
  invoiceId: ID,
  number: 'INV/2627/000001',
  issueDate: '2026-04-01',
  dueDate: '2026-04-16',
  entityLegalName: 'Green Meadows Developers LLP',
  entityTaxRegistration: null,
  billToName: 'Asha Rao',
  unitLabel: 'Tower A / 101',
  lines: [],
  subtotalMinor: 0n,
  taxMinor: 0n,
  roundOffMinor: 0n,
  totalMinor: 0n,
  previousBalanceMinor: 0n,
  cancelled: false,
  cancelledOn: null,
  deepLink: `/invoices/${ID}`,
};

describe('m13 (fix 3, OQ-77, BIL-07): the invoice deep link is absolute, from the configured web base', () => {
  it('m13: the deep link is the web base followed by the invoice UUID path', () => {
    expect(invoiceDocumentView(snapshot, 'https://app.propsquare.example').deepLink).toBe(
      `https://app.propsquare.example/invoices/${ID}`,
    );
  });

  it('m13: a trailing slash on the base does not double the separator', () => {
    expect(invoiceDocumentView(snapshot, 'https://app.propsquare.example/').deepLink).toBe(
      `https://app.propsquare.example/invoices/${ID}`,
    );
  });
});
