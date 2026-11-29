/**
 * I5 slice 9 (PAY-09, PAY-11, RCT-07; Q-12): the stable codes of the P1 routes, per status, and synthetic examples. Every route
 * answers 404 FEATURE_DISABLED while its flag is off (the platform's flag-off code, as PRK-09), beside NOT_FOUND for another
 * tenant's or property's record (audited).
 */
const TENANT = '0196f4e0-9999-7fff-8aaa-000000000001';
const PROPERTY = '0196f4e0-9999-7fff-8aaa-000000000002';
const ENTITY = '0196f4e0-9999-7fff-8aaa-000000000003';
const INVOICE = '0196f4e0-9999-7fff-8aaa-000000000004';
const IMPORT = '0196f4e0-9999-7fff-8aaa-000000000005';
const ACCOUNTANT = '0196f4e0-9999-7fff-8aaa-000000000006';
const PAYMENT_A = '0196f4e0-9999-7fff-8aaa-000000000007';
const PAYMENT_B = '0196f4e0-9999-7fff-8aaa-000000000008';
const RECEIPT = '0196f4e0-9999-7fff-8aaa-000000000009';
const REPRINT = '0196f4e0-9999-7fff-8aaa-00000000000a';
const UPLOAD = '0196f4e0-9999-7fff-8aaa-00000000000b';

const flagged = { 403: ['FORBIDDEN', 'MODULE_DISABLED'], 404: ['NOT_FOUND', 'FEATURE_DISABLED'] };
const absorbed = { bearer: 'property' as const, fixedMinor: 0, percentBp: 0 };
const KEY = `receivables/${TENANT}/${PROPERTY}/settlements/${UPLOAD}`;

export const codes = {
  getConvenienceFees: { ...flagged },
  updateConvenienceFees: { 400: ['VALIDATION_FAILED'], ...flagged, 409: ['VERSION_CONFLICT'] },
  getMyInvoicePayQuote: { 400: ['VALIDATION_FAILED'], ...flagged, 409: ['INVALID_STATE'] },
  getDailyConvenienceFees: { 400: ['VALIDATION_FAILED'], ...flagged },
  requestSettlementUpload: { ...flagged, 429: ['RATE_LIMITED'] },
  importSettlementReport: {
    400: ['VALIDATION_FAILED'],
    ...flagged,
    409: ['INVALID_STATE'],
    429: ['RATE_LIMITED'],
  },
  getSettlementLag: { ...flagged },
  updateSettlementLag: { 400: ['VALIDATION_FAILED'], ...flagged, 409: ['VERSION_CONFLICT'] },
  listSettlementImports: { 400: ['VALIDATION_FAILED'], ...flagged },
  getSettlementImport: { ...flagged },
  listSettlementLines: { 400: ['VALIDATION_FAILED'], ...flagged },
  requestReceiptReprint: { ...flagged, 409: ['INVALID_STATE'], 429: ['RATE_LIMITED'] },
  resendReceipt: { ...flagged, 409: ['INVALID_STATE'], 429: ['RATE_LIMITED'] },
  listReceiptReprints: { ...flagged },
  getReceiptReprintPdfLink: { ...flagged, 409: ['INVALID_STATE'] },
};

const reprint = {
  id: REPRINT,
  receiptId: RECEIPT,
  kind: 'print' as const,
  state: 'requested' as const,
  deliveryOutcome: null,
  requestedAt: '2026-11-27T05:30:00.000Z',
  renderedAt: null,
  renderedReceiptVersion: null,
};

const settlementImport = {
  id: IMPORT,
  propertyId: PROPERTY,
  collectingEntityId: ENTITY,
  periodFrom: '2026-11-27',
  periodTo: '2026-11-27',
  settlementLagDays: 5,
  lineCount: 3,
  counts: {
    matched: 1,
    amount_mismatch: 1,
    unknown: 0,
    missing: 1,
    duplicate_line: 0,
    ignored: 1,
    awaiting_settlement: 1,
    non_payment_entry: 0,
  },
  flagged: 2,
  importedBy: ACCOUNTANT,
  importedAt: '2026-11-28T04:30:00.000Z',
};

export const examples = {
  getConvenienceFees: {
    response: {
      rules: {
        upi: absorbed,
        card: { bearer: 'payer' as const, fixedMinor: 0, percentBp: 200 },
        netbanking: absorbed,
        wallet: absorbed,
      },
      version: 4,
    },
  },
  updateConvenienceFees: {
    request: { version: 3, rules: { card: { bearer: 'payer' as const, fixedMinor: 0, percentBp: 200 } } },
    response: {
      rules: {
        upi: absorbed,
        card: { bearer: 'payer' as const, fixedMinor: 0, percentBp: 200 },
        netbanking: absorbed,
        wallet: absorbed,
      },
      version: 4,
    },
  },
  getMyInvoicePayQuote: {
    response: {
      invoiceId: INVOICE,
      amountMinor: 118000,
      currency: 'INR' as const,
      methodRequired: true,
      methods: [
        { method: 'upi' as const, bearer: 'property' as const, convenienceFeeMinor: 0, orderAmountMinor: 118000 },
        { method: 'card' as const, bearer: 'payer' as const, convenienceFeeMinor: 2360, orderAmountMinor: 120360 },
        {
          method: 'netbanking' as const,
          bearer: 'property' as const,
          convenienceFeeMinor: 0,
          orderAmountMinor: 118000,
        },
        { method: 'wallet' as const, bearer: 'property' as const, convenienceFeeMinor: 0, orderAmountMinor: 118000 },
      ],
    },
  },
  getDailyConvenienceFees: {
    response: {
      propertyId: PROPERTY,
      date: '2026-11-27',
      timezone: 'Asia/Kolkata',
      currency: 'INR' as const,
      convenienceFees: { count: 1, amountMinor: 2360 },
    },
  },
  getSettlementLag: { response: { settlementLagDays: 5, version: 4 } },
  updateSettlementLag: {
    request: { version: 4, settlementLagDays: 2 },
    response: { settlementLagDays: 2, version: 5 },
  },
  requestSettlementUpload: {
    response: {
      key: KEY,
      url: 'https://objects.example.test/uploads',
      fields: { key: KEY, 'Content-Type': 'text/csv' },
      contentType: 'text/csv' as const,
      maxBytes: 5242880,
      expiresAt: '2026-11-28T04:40:00.000Z',
    },
  },
  importSettlementReport: {
    request: { uploadKey: KEY, collectingEntityId: ENTITY, periodFrom: '2026-11-27', periodTo: '2026-11-27' },
    response: settlementImport,
  },
  listSettlementImports: {
    response: { items: [settlementImport], pageInfo: { nextCursor: null, hasNextPage: false } },
  },
  getSettlementImport: { response: settlementImport },
  listSettlementLines: {
    response: {
      items: [
        {
          position: 1,
          lineNo: 2,
          entryType: 'payment',
          gatewayPaymentId: 'pay_SYNTH00000001',
          paymentId: PAYMENT_A,
          outcome: 'matched' as const,
          reportedMinor: 118000,
          expectedMinor: 118000,
          feeMinor: 2000,
          taxMinor: 360,
        },
        {
          position: 4,
          lineNo: null,
          entryType: null,
          gatewayPaymentId: 'pay_SYNTH00000003',
          paymentId: PAYMENT_B,
          outcome: 'missing' as const,
          reportedMinor: null,
          expectedMinor: 118000,
          feeMinor: null,
          taxMinor: null,
        },
      ],
      pageInfo: { nextCursor: null, hasNextPage: false },
    },
  },
  requestReceiptReprint: { response: reprint },
  resendReceipt: { response: { ...reprint, kind: 'resend' as const } },
  listReceiptReprints: {
    response: {
      items: [
        {
          ...reprint,
          kind: 'resend' as const,
          state: 'rendered' as const,
          deliveryOutcome: 'sent' as const,
          renderedAt: '2026-11-27T05:30:20.000Z',
          renderedReceiptVersion: 1,
        },
      ],
    },
  },
  getReceiptReprintPdfLink: {
    response: {
      url: 'https://objects.example.test/receivables/...?X-Expires=...',
      expiresAt: '2026-11-27T05:35:00.000Z',
    },
  },
};
