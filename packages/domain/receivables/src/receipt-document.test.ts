import { describe, expect, it } from 'vitest';
import {
  buildReceiptDocument,
  formatIndianRupees,
  isVerificationToken,
  maskedReference,
  publicVerificationOf,
  RECEIPT_VERIFICATION_STATUSES,
  verificationCodeOf,
  verificationLinkOf,
  verificationStatusOf,
  type ReceiptDocumentFacts,
  type ReceiptDocumentState,
} from './receipt-document';

/** Synthetic facts of one receipt (no real person, address or registration). */
const facts = (over: Partial<ReceiptDocumentFacts> = {}): ReceiptDocumentFacts => ({
  receiptId: '0196f4d0-5555-7aaa-8bbb-0000000000a1',
  number: 'RC/2627/000007',
  issueDate: '2026-11-23',
  paymentDate: '2026-11-22',
  amountMinor: 118_050n,
  propertyName: 'Green Meadows',
  propertyAddress: ['1 Synthetic Road', 'Hyderabad, Telangana 500001', 'IN'],
  issuerName: 'Synthetic Maintenance Trust',
  taxRegistration: '36SYNTH0002Q1Z5',
  payerName: 'Asha Synthetic',
  unitLabel: 'A-101',
  collectorName: 'Front Desk One',
  mode: 'upi',
  reference: 'UPI-REF-99887766',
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

const TOKEN = 'AbCdEfGhIjKlMnOpQrSt_-';

describe('RCT-08 verification status and token (ADR-0008 A2, OQ-98)', () => {
  it('RCT-08: issued is VALID, provisional is SUBJECT_TO_REALISATION, cancelled is CANCELLED', () => {
    expect(verificationStatusOf('issued')).toBe('VALID');
    expect(verificationStatusOf('provisional')).toBe('SUBJECT_TO_REALISATION');
    expect(verificationStatusOf('cancelled')).toBe('CANCELLED');
    expect([...RECEIPT_VERIFICATION_STATUSES]).toEqual(['VALID', 'CANCELLED', 'SUBJECT_TO_REALISATION']);
  });

  it('RCT-08: a token is 22 base64url characters (128 bits); anything else is malformed', () => {
    expect(isVerificationToken(TOKEN)).toBe(true);
    for (const bad of [
      '',
      'short',
      `${TOKEN}A`,
      'AbCdEfGhIjKlMnOpQrSt_=',
      'AbCdEfGhIjKlMnOpQrSt /',
      'RC/2627/000007',
      7,
      null,
    ])
      expect(isVerificationToken(bad), String(bad)).toBe(false);
  });

  it('RCT-08: the printed code groups the token in fours; the link names the token only (never an id or number)', () => {
    expect(verificationCodeOf(TOKEN)).toBe('AbCd EfGh IjKl MnOp QrSt _-');
    expect(verificationCodeOf(TOKEN).replace(/ /g, '')).toBe(TOKEN);
    expect(verificationLinkOf('https://app.example.test/', TOKEN)).toBe(
      `https://app.example.test/verify/receipts/${TOKEN}`,
    );
    expect(verificationLinkOf('https://app.example.test', TOKEN)).toBe(
      `https://app.example.test/verify/receipts/${TOKEN}`,
    );
  });

  it('RCT-08 / ADR-0008 A2: the public answer has exactly five fields: number, date, amount, property name, status', () => {
    const v = publicVerificationOf(
      { number: 'RC/2627/000007', issueDate: '2026-11-23', amountMinor: 118_050n, state: 'provisional' },
      'Green Meadows',
    );
    expect(v).toEqual({
      number: 'RC/2627/000007',
      date: '2026-11-23',
      amount: { minor: 118_050n, currency: 'INR' },
      propertyName: 'Green Meadows',
      status: 'SUBJECT_TO_REALISATION',
    });
    expect(Object.keys(v).sort()).toEqual(['amount', 'date', 'number', 'propertyName', 'status']);
  });
});

describe('RCT-03 reference masking (personal parts never printed in full)', () => {
  it('RCT-03: cash has no reference; bank transfer, UPI and demand draft show the last four only', () => {
    expect(maskedReference('cash', 'anything', null)).toBeNull();
    expect(maskedReference('upi', 'name@bank-99887766', null)).toBe('••••7766');
    expect(maskedReference('bank_transfer', 'UTR123456789', null)).toBe('••••6789');
    expect(maskedReference('demand_draft', 'DD-4471', null)).toBe('••••4471');
    expect(maskedReference('upi', null, null)).toBeNull();
    expect(maskedReference('upi', '  ', null)).toBeNull();
    // A reference of four characters or fewer is masked whole.
    expect(maskedReference('upi', 'abc', null)).toBe('••••');
  });

  it('RCT-03: a cheque shows its number masked to the last four; an online payment its gateway payment id', () => {
    expect(maskedReference('cheque', null, '00123456')).toBe('••••3456');
    expect(maskedReference('online', 'pay_SYNTH0001', null)).toBe('pay_SYNTH0001');
  });
});

describe('RCT-03 receipt document builder (pure, from the stored snapshot)', () => {
  it('RCT-03: an issued receipt shows every required field with the amount in figures and Indian-system words', () => {
    const r = buildReceiptDocument(facts(), state(), { code: verificationCodeOf(TOKEN), link: 'https://x.test/v' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const d = r.value;
    expect(d).toMatchObject({
      number: 'RC/2627/000007',
      date: '2026-11-23',
      paymentDate: '2026-11-22',
      propertyName: 'Green Meadows',
      propertyAddress: ['1 Synthetic Road', 'Hyderabad, Telangana 500001', 'IN'],
      issuerName: 'Synthetic Maintenance Trust',
      taxRegistration: '36SYNTH0002Q1Z5',
      payerName: 'Asha Synthetic',
      unitLabel: 'A-101',
      collectorName: 'Front Desk One',
      modeLabel: 'UPI',
      reference: '••••7766',
      amountFigures: '₹ 1,180.50',
      amountWords: 'Rupees One Thousand One Hundred Eighty and Fifty paise only',
      settled: [{ invoiceNumber: 'GM/2627/000003', amount: '₹ 1,180.50' }],
      balanceAfter: '₹ 0.00',
      advanceAfter: null,
      watermark: null,
      cancelNote: null,
      verification: { code: 'AbCd EfGh IjKl MnOp QrSt _-', link: 'https://x.test/v' },
    });
  });

  it('BR-PAY-05: a provisional receipt carries "Subject to Realisation"; its balance is not final', () => {
    const r = buildReceiptDocument(
      facts({ mode: 'cheque', chequeNumber: '00123456', bankName: 'Synthetic Bank', reference: null }),
      state({ state: 'provisional', balanceAfterMinor: null, advanceAfterMinor: null }),
      null,
    );
    expect(r.ok && r.value.watermark).toBe('Subject to Realisation');
    expect(r.ok && r.value.balanceAfter).toBeNull();
    expect(r.ok && r.value.modeLabel).toBe('Cheque');
    expect(r.ok && r.value.reference).toBe('••••3456');
    expect(r.ok && r.value.bankName).toBe('Synthetic Bank');
    expect(r.ok && r.value.verification).toBeNull();
  });

  it('RCT-06: a cancelled receipt carries "Cancelled" with its cause and date; the number is kept', () => {
    const bounced = buildReceiptDocument(
      facts(),
      state({ state: 'cancelled', cancelCause: 'cheque_bounced', cancelledOn: '2026-11-25' }),
      null,
    );
    expect(bounced.ok && bounced.value).toMatchObject({
      number: 'RC/2627/000007',
      watermark: 'Cancelled',
      cancelNote: 'Cancelled on 2026-11-25: the cheque was returned unpaid',
    });
    const reversed = buildReceiptDocument(
      facts(),
      state({ state: 'cancelled', cancelCause: 'payment_reversed', cancelledOn: null }),
      null,
    );
    expect(reversed.ok && reversed.value.cancelNote).toBe('Cancelled: the payment was reversed');
  });

  it('RCT-03: an overpayment shows the advance credit after it; a member account has no unit; a missing payer is a dash', () => {
    const r = buildReceiptDocument(
      facts({ unitLabel: null, payerName: null, collectorName: null, mode: 'online', reference: 'pay_SYNTH0002' }),
      state({ settled: [], balanceAfterMinor: 0n, advanceAfterMinor: 50_000n }),
      null,
    );
    expect(r.ok && r.value).toMatchObject({
      unitLabel: null,
      payerName: null,
      collectorName: 'Online payment',
      modeLabel: 'Online (gateway)',
      reference: 'pay_SYNTH0002',
      settled: [],
      advanceAfter: '₹ 500.00',
    });
  });

  it('RCT-03: an amount of zero paise or outside the money range is refused', () => {
    expect(buildReceiptDocument(facts({ amountMinor: 0n }), state(), null).ok).toBe(false);
    expect(buildReceiptDocument(facts({ amountMinor: -5n }), state(), null).ok).toBe(false);
  });

  it('BR-MNY-01: figures use Indian grouping with two decimals and a sign for a negative', () => {
    expect(formatIndianRupees(0n)).toBe('₹ 0.00');
    expect(formatIndianRupees(5n)).toBe('₹ 0.05');
    expect(formatIndianRupees(1_00_000_00n)).toBe('₹ 1,00,000.00');
    expect(formatIndianRupees(12_34_56_789_00n)).toBe('₹ 12,34,56,789.00');
    expect(formatIndianRupees(-1_234_56n)).toBe('-₹ 1,234.56');
  });
});
