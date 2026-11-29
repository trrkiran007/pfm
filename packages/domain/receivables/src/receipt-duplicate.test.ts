import { describe, expect, it } from 'vitest';
import {
  buildReceiptDocument,
  DUPLICATE_MARK,
  type ReceiptDocumentFacts,
  type ReceiptDocumentState,
} from './receipt-document';

/**
 * I5 slice 9 domain (RCT-07, PAY-09, OQ-08, OQ-161; I5.md Design "Watermarks"): a reprint of a receipt is the same document built
 * from the same stored facts and names as issued, marked "Duplicate", never a new number. A receipt whose online payment carried a
 * payer-borne convenience fee prints the fee as its own line beside the amount received (OQ-08); the receipt amount, its words and
 * the invoices settled are the payment's amount without the fee. Without either option the document is exactly as before.
 */
const facts = (over: Partial<ReceiptDocumentFacts> = {}): ReceiptDocumentFacts => ({
  receiptId: '0196f4d0-5555-7aaa-8bbb-0000000000a1',
  number: 'RC/2627/000007',
  issueDate: '2026-11-23',
  paymentDate: '2026-11-22',
  amountMinor: 118_050n,
  propertyName: 'Green Meadows',
  propertyAddress: ['1 Synthetic Road'],
  issuerName: 'Synthetic Maintenance Trust',
  taxRegistration: null,
  payerName: 'Asha Synthetic',
  unitLabel: 'A-101',
  collectorName: null,
  mode: 'online',
  reference: 'pay_SYNTH0001',
  bankName: null,
  chequeNumber: null,
  ...over,
});
const state = (over: Partial<ReceiptDocumentState> = {}): ReceiptDocumentState => ({
  state: 'issued',
  receiptVersion: 1,
  cancelCause: null,
  cancelledOn: null,
  settled: [{ invoiceNumber: 'GM/2627/000003', amountMinor: 118_050n }],
  balanceAfterMinor: 0n,
  advanceAfterMinor: 0n,
  ...over,
});

describe('RCT-07 duplicate mark', () => {
  it('RCT-07: a reprint is marked "Duplicate" and keeps the number, the names and the amount as issued', () => {
    const original = buildReceiptDocument(facts(), state(), null);
    const copy = buildReceiptDocument(facts(), state(), null, { duplicate: true });
    expect(DUPLICATE_MARK).toBe('Duplicate');
    expect(copy.ok && copy.value.duplicateMark).toBe('Duplicate');
    expect(original.ok && 'duplicateMark' in original.value).toBe(false);
    if (!original.ok || !copy.ok) return;
    const { duplicateMark: _mark, ...rest } = copy.value;
    expect(rest).toEqual(original.value);
  });

  it('RCT-07 / RCT-06: a reprint of a cancelled receipt carries both the cancelled watermark and the duplicate mark', () => {
    const copy = buildReceiptDocument(
      facts(),
      state({ state: 'cancelled', cancelCause: 'payment_reversed', cancelledOn: '2026-11-25' }),
      null,
      { duplicate: true },
    );
    expect(copy.ok && copy.value.watermark).toBe('Cancelled');
    expect(copy.ok && copy.value.duplicateMark).toBe('Duplicate');
  });

  it('RCT-07: duplicate false is the original document', () => {
    const r = buildReceiptDocument(facts(), state(), null, { duplicate: false });
    expect(r.ok && 'duplicateMark' in r.value).toBe(false);
  });
});

describe('PAY-09 / OQ-08 convenience fee line on the receipt', () => {
  it('OQ-08: a payer-borne fee prints as its own line and the total paid; the amount received is without it', () => {
    const r = buildReceiptDocument(facts(), state({ convenienceFeeMinor: 2_361n }), null);
    expect(r.ok && r.value).toMatchObject({
      amountFigures: '₹ 1,180.50',
      amountWords: 'Rupees One Thousand One Hundred Eighty and Fifty paise only',
      convenienceFee: '₹ 23.61',
      totalPaid: '₹ 1,204.11',
    });
  });

  it('PAY-09: no fee (absent or zero) prints no fee line', () => {
    const none = buildReceiptDocument(facts(), state(), null);
    const zero = buildReceiptDocument(facts(), state({ convenienceFeeMinor: 0n }), null);
    for (const r of [none, zero]) {
      expect(r.ok && 'convenienceFee' in r.value).toBe(false);
      expect(r.ok && 'totalPaid' in r.value).toBe(false);
    }
  });

  it('PAY-09: a negative fee is refused', () => {
    const r = buildReceiptDocument(facts(), state({ convenienceFeeMinor: -1n }), null);
    expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
  });
});
