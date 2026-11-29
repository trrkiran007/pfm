/**
 * I5 slice 2 (PAY-04, PAY-06, BR-PAY-06, BR-PAY-07, RCT-01, RCT-02, OQ-07): the stable codes each payment and receipt operation
 * answers, per status, and synthetic examples. Idempotent writes also answer the Idempotency-Key codes (routes `codesOf`).
 */
const PROPERTY = '0196f4e0-7777-7fff-8aaa-000000000001';
const TENANT = '0196f4e0-7777-7fff-8aaa-000000000009';
const ACCOUNT = '0196f4e0-7777-7fff-8aaa-000000000020';
const ENTITY = '0196f4e0-7777-7fff-8aaa-000000000003';
const PAYMENT = '0196f4e0-7777-7fff-8aaa-000000000021';
const RECEIPT = '0196f4e0-7777-7fff-8aaa-000000000022';
const INVOICE = '0196f4e0-7777-7fff-8aaa-000000000023';
const LINE = '0196f4e0-7777-7fff-8aaa-000000000024';
const STAFF = '0196f4e0-7777-7fff-8aaa-000000000025';

const receiptRef = { id: RECEIPT, number: 'RCT/2627/000001', state: 'issued' };
const REQUEST = '0196f4e0-7777-7fff-8aaa-000000000026';
const DECIDER = '0196f4e0-7777-7fff-8aaa-000000000027';
const reversalRequest = {
  id: REQUEST,
  state: 'pending',
  reason: 'Recorded against the wrong flat',
  requestedBy: STAFF,
  requestedAt: '2026-11-27T10:00:00.000Z',
  decidedBy: null,
  decidedAt: null,
  decisionReason: null,
  version: 1,
};
const payment = {
  id: PAYMENT,
  propertyId: PROPERTY,
  accountId: ACCOUNT,
  collectingEntityId: ENTITY,
  channel: 'offline',
  mode: 'cash',
  state: 'success',
  amountMinor: 150000,
  currency: 'INR',
  paymentDate: '2026-11-26',
  reference: 'CASH-0001',
  bankName: null,
  recordedBy: STAFF,
  approvalLimits: { cashLimitMinor: 2000000, backdateLimitDays: 30 },
  allocatedMinor: 118000,
  advanceMinor: 32000,
  allocations: [{ invoiceId: INVOICE, amountMinor: 118000, lines: [{ lineId: LINE, amountMinor: 118000 }] }],
  approvals: [],
  reversalRequests: [],
  receipt: receiptRef,
  cheque: null,
  instrumentUploadKey: null,
  postedAt: '2026-11-26T10:00:00.000Z',
  createdAt: '2026-11-26T10:00:00.000Z',
  version: 1,
};
const pending = {
  ...payment,
  state: 'pending_confirmation',
  amountMinor: 2500000,
  allocatedMinor: 0,
  advanceMinor: 0,
  allocations: [],
  approvals: [{ kind: 'cash_limit', decision: null, reason: null, decidedBy: null, decidedAt: null }],
  receipt: null,
  postedAt: null,
};
const receipt = {
  id: RECEIPT,
  propertyId: PROPERTY,
  paymentId: PAYMENT,
  accountId: ACCOUNT,
  collectingEntityId: ENTITY,
  number: 'RCT/2627/000001',
  financialYear: 2026,
  state: 'issued',
  amountMinor: 150000,
  currency: 'INR',
  issueDate: '2026-11-26',
  issuedAt: '2026-11-26T10:00:00.000Z',
  paymentDate: '2026-11-26',
  watermark: null,
  cancelledCause: null,
  version: 1,
};

/** I5 slice 3 (PAY-05): a cheque, deposited then bounced, with its cancelled receipt and the bounce charge. */
const CHARGE = '0196f4e0-7777-7fff-8aaa-000000000026';
const chequePayment = {
  ...payment,
  mode: 'cheque',
  state: 'deposited',
  reference: null,
  bankName: 'Synthetic Test Bank',
  allocatedMinor: 118000,
  advanceMinor: 0,
  allocations: [{ ...payment.allocations[0], provisional: true }],
  receipt: { ...receiptRef, state: 'provisional' },
  cheque: {
    number: '000123',
    date: '2026-11-25',
    creditOnReceipt: false,
    history: [
      {
        fromState: null,
        toState: 'received',
        statusDate: '2026-11-26',
        reason: null,
        bounceChargeOutcome: null,
        bounceChargeInvoiceId: null,
        by: STAFF,
        at: '2026-11-26T10:00:00.000Z',
      },
    ],
  },
  version: 1,
};
const bouncedCheque = {
  ...chequePayment,
  state: 'bounced',
  allocatedMinor: 0,
  allocations: [],
  receipt: { ...receiptRef, state: 'cancelled' },
  cheque: {
    ...chequePayment.cheque,
    history: [
      ...chequePayment.cheque.history,
      {
        fromState: 'received',
        toState: 'deposited',
        statusDate: '2026-11-27',
        reason: null,
        bounceChargeOutcome: null,
        bounceChargeInvoiceId: null,
        by: STAFF,
        at: '2026-11-27T10:00:00.000Z',
      },
      {
        fromState: 'deposited',
        toState: 'bounced',
        statusDate: '2026-11-29',
        reason: 'Funds insufficient',
        bounceChargeOutcome: 'charged',
        bounceChargeInvoiceId: CHARGE,
        by: STAFF,
        at: '2026-11-29T10:00:00.000Z',
      },
    ],
  },
  version: 3,
};
const page = <T>(item: T) => ({ items: [item], pageInfo: { nextCursor: null, hasNextPage: false } });

const read = { 400: ['VALIDATION_FAILED'], 403: ['FORBIDDEN', 'MODULE_DISABLED'], 404: ['NOT_FOUND'] };

export const codes = {
  recordOfflinePayment: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['ENTITY_CHANGE_PENDING', 'VERSION_CONFLICT', 'CONFLICT'],
    422: ['NO_COLLECTING_ENTITY', 'PROPERTY_ARCHIVED', 'NUMBER_SERIES_EXHAUSTED', 'AMOUNT_OUT_OF_RANGE'],
  },
  confirmPayment: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['VERSION_CONFLICT', 'INVALID_STATE', 'ALLOCATION_STALE', 'ENTITY_CHANGE_PENDING', 'CONFLICT'],
    422: ['NO_COLLECTING_ENTITY', 'PROPERTY_ARCHIVED', 'NUMBER_SERIES_EXHAUSTED', 'AMOUNT_OUT_OF_RANGE'],
  },
  rejectPayment: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['VERSION_CONFLICT', 'INVALID_STATE', 'CONFLICT'],
    422: ['PROPERTY_ARCHIVED'],
  },
  changeChequeStatus: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    // OQ-136 (a): ENTITY_CHANGE_PENDING and NO_COLLECTING_ENTITY are not documented: a cheque status change cannot produce them.
    409: ['VERSION_CONFLICT', 'INVALID_STATE', 'CONFLICT'],
    // OQ-127: the bounce charge's posting refusals are recorded as charge_not_postable; the bounce itself never answers them.
    422: ['PROPERTY_ARCHIVED', 'AMOUNT_OUT_OF_RANGE'],
  },
  requestPaymentInstrumentUpload: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    // OQ-135: the required Idempotency-Key reused for another request (also added by codesOf for an idempotent route).
    422: ['PROPERTY_ARCHIVED', 'IDEMPOTENCY_KEY_REUSED'],
    // Contract-tester gap 4: the per-user limit.
    429: ['RATE_LIMITED'],
  },
  // I5 slice 5 (PAY-07, OQ-07): the reversal routes. A request and a rejection move no money and never meet the posting gate.
  // I5 slice 5 fix (OQ-155): an approval runs the full posting-gate check, so it documents ENTITY_CHANGE_PENDING (a change
  // pending) beside INVALID_STATE (entity_changed). NO_COLLECTING_ENTITY cannot be met: a payment exists only under an entity,
  // whose gate row the property keeps.
  requestPaymentReversal: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['INVALID_STATE', 'CONFLICT'],
    422: ['PROPERTY_ARCHIVED'],
  },
  approvePaymentReversal: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['INVALID_STATE', 'VERSION_CONFLICT', 'CONFLICT', 'ENTITY_CHANGE_PENDING'],
    422: ['PROPERTY_ARCHIVED', 'AMOUNT_OUT_OF_RANGE'],
  },
  rejectPaymentReversal: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['INVALID_STATE', 'VERSION_CONFLICT', 'CONFLICT'],
    422: ['PROPERTY_ARCHIVED'],
  },
  listPayments: read,
  // I5 slice 8 (PAY-06): read only; an archived property refuses new payments, so its preview is refused alike.
  previewOfflineAllocation: { ...read, 422: ['PROPERTY_ARCHIVED'] },
  getPayment: read,
  // I5 slice 7 (ADR-0008 A1, OQ-116): the number search is limited per user.
  listReceipts: { ...read, 429: ['RATE_LIMITED'] },
  getReceipt: read,
  listMyPayments: read,
  listMyReceipts: read,
};

export const examples = {
  recordOfflinePayment: {
    request: {
      accountId: ACCOUNT,
      mode: 'cash',
      amountMinor: 150000,
      paymentDate: '2026-11-26',
      reference: 'CASH-0001',
    },
    response: payment,
  },
  confirmPayment: { request: { version: 1 }, response: { ...payment, version: 2 } },
  rejectPayment: {
    request: { version: 1, reason: 'Cash not handed over' },
    response: {
      ...pending,
      state: 'rejected',
      approvals: [
        {
          kind: 'cash_limit',
          decision: 'rejected',
          reason: 'Cash not handed over',
          decidedBy: STAFF,
          decidedAt: '2026-11-26T11:00:00.000Z',
        },
      ],
      version: 2,
    },
  },
  changeChequeStatus: {
    request: { version: 2, status: 'bounced', date: '2026-11-29', reason: 'Funds insufficient' },
    response: bouncedCheque,
  },
  requestPaymentInstrumentUpload: {
    request: { contentType: 'image/jpeg' },
    response: {
      key: `receivables/${TENANT}/${PROPERTY}/instruments/${PAYMENT}`,
      url: 'https://objects.example.invalid/uploads',
      fields: { key: `receivables/${TENANT}/${PROPERTY}/instruments/${PAYMENT}`, 'Content-Type': 'image/jpeg' },
      expiresAt: '2026-11-26T10:10:00.000Z',
      maxBytes: 5242880,
    },
  },
  requestPaymentReversal: {
    request: { reason: 'Recorded against the wrong flat' },
    response: { ...payment, reversalRequests: [reversalRequest] },
  },
  approvePaymentReversal: {
    request: { version: 1 },
    response: {
      ...payment,
      state: 'reversed',
      allocatedMinor: 0,
      advanceMinor: 0,
      allocations: [],
      receipt: { ...receiptRef, state: 'cancelled' },
      reversalRequests: [
        {
          ...reversalRequest,
          state: 'approved',
          decidedBy: DECIDER,
          decidedAt: '2026-11-27T11:00:00.000Z',
          version: 2,
        },
      ],
      version: 2,
    },
  },
  rejectPaymentReversal: {
    request: { version: 1, reason: 'Not a duplicate' },
    response: {
      ...payment,
      reversalRequests: [
        {
          ...reversalRequest,
          state: 'rejected',
          decidedBy: DECIDER,
          decidedAt: '2026-11-27T11:00:00.000Z',
          decisionReason: 'Not a duplicate',
          version: 2,
        },
      ],
    },
  },
  listPayments: { response: page(payment) },
  getPayment: { response: { ...payment, gateway: null } },
  previewOfflineAllocation: {
    response: {
      accountId: ACCOUNT,
      amountMinor: 150000,
      currency: 'INR',
      invoices: [
        {
          invoiceId: INVOICE,
          number: 'INV/2627/000001',
          dueDate: '2026-11-30',
          openMinor: 118000,
          amountMinor: 118000,
        },
      ],
      allocatedMinor: 118000,
      advanceMinor: 32000,
      approvalsRequired: [],
    },
  },
  listReceipts: { response: page(receipt) },
  getReceipt: { response: receipt },
  listMyPayments: {
    response: page({
      id: PAYMENT,
      propertyId: PROPERTY,
      accountId: ACCOUNT,
      mode: 'cash',
      state: 'success',
      amountMinor: 150000,
      currency: 'INR',
      paymentDate: '2026-11-26',
      allocations: payment.allocations,
      receipt: receiptRef,
    }),
  },
  listMyReceipts: { response: page(receipt) },
};
