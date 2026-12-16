import { describe, expect, it } from 'vitest';
import {
  allowedMergeFields,
  catalogueEntry,
  invitationLink,
  isReceiptPdf,
  isRecipient,
  noticeMergeValues,
  RECEIPT_PDF_MAX_BYTES,
  renderWhatsApp,
  staffAudiencePermissions,
  staffAudienceSkipReason,
  supersedingWhatsAppMapping,
  type NoticeFacts,
  type WhatsAppMapping,
} from './index';

/**
 * I7 slice 5 fix pass (owner rulings R32 to R35): the ad-hoc invoice run label (M3), the invitation link in the fragment (m9),
 * the WhatsApp receipt link variable and the v2 mapping that supersedes v1 once approved (OQ-388), and the receipt PDF check
 * (m3: 5 MB at most, `%PDF` magic, else link-only).
 */
const BASE = 'https://app.propsquare.test';
const ID = (n: number) => `01950000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const facts = (over: Partial<NoticeFacts> = {}): NoticeFacts => ({
  webBaseUrl: BASE,
  recipientName: 'Asha Example',
  property: { name: 'Sample Residency', terminology: {} },
  tenantName: null,
  unitCode: 'A-101',
  invoice: null,
  receipt: null,
  payment: null,
  booking: null,
  ...over,
});

describe('M3 / OQ-91 the period of an ad-hoc invoice run', () => {
  it('OQ-91: a run without a period is labelled "ad hoc" with its issue date (DD-MM-YYYY), so its notices render', () => {
    const v = noticeMergeValues(
      { runId: ID(1), periodStartDate: null, periodEndDate: null, issueDate: '2026-12-13', invoiceCount: 2 },
      facts(),
      'staff.invoice_run.posted',
    );
    expect(v['run.period']).toBe('ad hoc, 13-12-2026');
  });

  it('OQ-91: a run with a period keeps its period label; without a period or issue date nothing is invented', () => {
    expect(
      noticeMergeValues(
        { periodStartDate: '2026-12-01', periodEndDate: '2026-12-31', issueDate: '2026-12-13' },
        facts(),
        'staff.invoice_run.posted',
      )['run.period'],
    ).toBe('December 2026');
    expect(noticeMergeValues({ issueDate: 'soon' }, facts(), 'staff.invoice_run.posted')['run.period']).toBeUndefined();
  });
});

describe('m9 / OQ-331 the invitation link carries its token in the fragment', () => {
  it('OQ-331: the token is after #token= (never sent to a server in a request line or a referrer)', () => {
    expect(invitationLink(`${BASE}/`, 'abc_DEF-123')).toBe(`${BASE}/invite#token=abc_DEF-123`);
    expect(invitationLink(BASE, 'a b&c')).toBe(`${BASE}/invite#token=a%20b%26c`);
  });
});

const mapping = (over: Partial<WhatsAppMapping>): WhatsAppMapping => ({
  id: ID(10),
  templateKey: 'receivables.receipt.issued',
  providerTemplateName: 'ps_receivables_receipt_issued_v1',
  language: 'en',
  variables: ['recipient.name', 'property.name', 'receipt.number', 'receipt.amount', 'receipt.date'],
  bodyPreview: 'Hello {{1}}, receipt at {{2}}: {{3}}, {{4}}, {{5}}.',
  approvalStatus: 'approved',
  version: 1,
  ...over,
});

describe('OQ-388 the WhatsApp receipt v2 mapping', () => {
  const v1 = mapping({});
  const v2 = mapping({
    id: ID(11),
    providerTemplateName: 'ps_receivables_receipt_issued_v2',
    variables: [...v1.variables, 'receipt.link'],
    bodyPreview: 'Hello {{1}}, receipt at {{2}}: {{3}}, {{4}}, {{5}}. [View: {{6}}]',
    approvalStatus: 'pending',
  });

  it('OQ-388: v2 supersedes v1 only once approved; until then v1 is used', () => {
    expect(supersedingWhatsAppMapping(v1, [v1, v2])).toBe(v1);
    const approved = { ...v2, approvalStatus: 'approved' as const };
    expect(supersedingWhatsAppMapping(v1, [v1, approved])).toBe(approved);
    expect(supersedingWhatsAppMapping(v1, [v1, { ...approved, language: 'hi' }])).toBe(v1);
    expect(supersedingWhatsAppMapping(v1, [v1, { ...approved, templateKey: 'receivables.receipt.cancelled' }])).toBe(
      v1,
    );
    expect(supersedingWhatsAppMapping(approved, [v1, approved])).toBe(approved);
  });

  it('OQ-388: a link variable is sent as the UUID suffix of the URL button (the provider template holds the prefix)', () => {
    const entry = catalogueEntry('receivables.receipt.issued')!;
    const r = renderWhatsApp(
      entry,
      { ...v2, approvalStatus: 'approved' },
      {
        'recipient.name': 'Asha Example',
        'property.name': 'Sample Residency',
        'receipt.number': 'RC/2026-27/000007',
        'receipt.amount': '118000',
        'receipt.date': '2026-12-13',
        'receipt.link': `${BASE}/me/receipts/${ID(5)}`,
      },
      { timeZone: 'Asia/Kolkata' },
    );
    expect(r.ok && r.value.variables[5]).toBe(ID(5));
    const bad = renderWhatsApp(
      entry,
      { ...v2, approvalStatus: 'approved' },
      {
        'recipient.name': 'Asha Example',
        'property.name': 'Sample Residency',
        'receipt.number': 'RC/2026-27/000007',
        'receipt.amount': '118000',
        'receipt.date': '2026-12-13',
        'receipt.link': `${BASE}/me/receipts/7`,
      },
      { timeZone: 'Asia/Kolkata' },
    );
    expect(bad.ok).toBe(false);
  });
});

describe('m3 / OQ-394 the receipt PDF an email may attach', () => {
  const pdf = (n: number) => {
    const b = new Uint8Array(n);
    b.set([0x25, 0x50, 0x44, 0x46, 0x2d]);
    return b;
  };
  it('OQ-394: a PDF of at most 5 MB starting with %PDF is attached; anything else is not (link-only)', () => {
    expect(RECEIPT_PDF_MAX_BYTES).toBe(5 * 1024 * 1024);
    expect(isReceiptPdf(pdf(64))).toBe(true);
    expect(isReceiptPdf(pdf(RECEIPT_PDF_MAX_BYTES))).toBe(true);
    expect(isReceiptPdf(pdf(RECEIPT_PDF_MAX_BYTES + 1))).toBe(false);
    expect(isReceiptPdf(new Uint8Array([0x3c, 0x68, 0x74, 0x6d, 0x6c]))).toBe(false);
    expect(isReceiptPdf(new Uint8Array(0))).toBe(false);
  });
});

describe('OQ-392 / OQ-393 a staff audience of several permissions, approver roles and an excluded recorder', () => {
  const P = 'payment.reversal:approve';
  it('OQ-392: alsoPermissions, roles and exceptUserIds are accepted in their shapes (additive to { kind, permission })', () => {
    expect(isRecipient({ kind: 'staff', permission: P, alsoPermissions: ['payment.reversal:update'] })).toBe(true);
    expect(
      isRecipient({ kind: 'staff', permission: 'payment:update', roles: ['ACCOUNTANT'], exceptUserIds: [ID(3)] }),
    ).toBe(true);
    expect(isRecipient({ kind: 'staff', permission: P, alsoPermissions: ['nope'] })).toBe(false);
    expect(isRecipient({ kind: 'staff', permission: P, roles: ['accountant'] })).toBe(false);
    expect(isRecipient({ kind: 'staff', permission: P, exceptUserIds: ['x'] })).toBe(false);
    expect(isRecipient({ kind: 'staff', permission: P, alsoPermissions: [P, P, P, P, P] })).toBe(false);
  });
  it('OQ-392: every permission of the audience must exist (unknown_permission otherwise)', () => {
    expect(
      staffAudiencePermissions({ kind: 'staff', permission: P, alsoPermissions: ['payment.reversal:update'] }),
    ).toEqual([P, 'payment.reversal:update']);
    expect(staffAudienceSkipReason(P, ['payment.reversal:launch'])).toBe('unknown_permission');
    expect(staffAudienceSkipReason(P, ['payment.reversal:update'])).toBeNull();
  });
});

describe('OQ-387 (R32) the staff approval notice names the account', () => {
  it('OQ-387: staff.booking.approval_needed may name {{account.label}} (the unit code, or the member number of a club member)', () => {
    expect(allowedMergeFields(catalogueEntry('staff.booking.approval_needed')!)).toContain('account.label');
    expect(allowedMergeFields(catalogueEntry('staff.payment.confirmation_needed')!)).toContain('account.label');
  });
});
