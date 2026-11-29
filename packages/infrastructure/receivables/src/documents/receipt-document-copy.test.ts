import { describe, expect, it } from 'vitest';
import { renderReceiptHtml, type ReceiptDocumentView } from './receipt-document';

/**
 * I5 slice 9 (RCT-07, PAY-09, OQ-08; I5.md Design "Watermarks"): a duplicate copy prints "Duplicate" beside any watermark, and a
 * receipt whose payer bore a convenience fee prints the fee and the total paid as their own lines. Without either the HTML is the
 * receipt as before. Every value is escaped.
 */
const view = (over: Partial<ReceiptDocumentView> = {}): ReceiptDocumentView => ({
  receiptId: '0196f4d0-5555-7aaa-8bbb-0000000000a1',
  number: 'RC/2627/000007',
  date: '2026-11-23',
  paymentDate: '2026-11-22',
  propertyName: 'Green Meadows',
  propertyAddress: ['1 Synthetic Road'],
  issuerName: 'Synthetic Maintenance Trust',
  taxRegistration: null,
  payerName: 'Asha Synthetic',
  unitLabel: 'A-101',
  collectorName: 'Online payment',
  modeLabel: 'Online (gateway)',
  reference: 'pay_SYNTH0001',
  bankName: null,
  amountFigures: '₹ 1,180.00',
  amountWords: 'Rupees One Thousand One Hundred Eighty only',
  settled: [{ invoiceNumber: 'GM/2627/000003', amount: '₹ 1,180.00' }],
  settledTitle: 'Invoices settled',
  settledEmptyText: 'None (held as advance credit)',
  balanceAfter: '₹ 0.00',
  advanceAfter: null,
  watermark: null,
  cancelNote: null,
  verification: null,
  qr: null,
  template: null,
  ...over,
});

describe('RCT-07 / PAY-09 receipt HTML of a copy and of a fee', () => {
  it('RCT-07: a copy prints the Duplicate mark; the original does not; the number is the same', () => {
    const original = renderReceiptHtml(view());
    const copy = renderReceiptHtml(view({ duplicateMark: 'Duplicate' }));
    expect(original).not.toContain('Duplicate');
    expect(copy).toContain('<div class="duplicate">Duplicate</div>');
    expect(copy).toContain('RC/2627/000007');
    expect(copy.replace('<div class="duplicate">Duplicate</div>\n', '')).toBe(original);
  });

  it('RCT-07 / RCT-06: a copy of a cancelled receipt keeps the Cancelled watermark beside the mark', () => {
    const html = renderReceiptHtml(view({ duplicateMark: 'Duplicate', watermark: 'Cancelled' }));
    expect(html).toContain('<div class="watermark">Cancelled</div>');
    expect(html).toContain('<div class="duplicate">Duplicate</div>');
  });

  it('OQ-08: a payer-borne fee prints as its own line with the total paid; none prints nothing', () => {
    const html = renderReceiptHtml(view({ convenienceFee: '₹ 23.60', totalPaid: '₹ 1,203.60' }));
    expect(html).toContain('<p class="fee">Convenience fee ₹ 23.60 &middot; Total paid ₹ 1,203.60</p>');
    expect(renderReceiptHtml(view())).not.toContain('Convenience fee');
  });
});
