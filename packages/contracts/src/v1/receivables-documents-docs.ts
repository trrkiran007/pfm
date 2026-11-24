/**
 * Documented statuses and codes of the receivables document routes (I4 slice 7 part 4), and their examples. The codes are the
 * stable codes of section 11; each status lists the codes a client may see on it.
 */
const ACCOUNT = '0196f3a0-3333-7aaa-8bbb-000000000003';
const INVOICE = '0196f4f0-7777-7aaa-8bbb-000000000007';
const EXPORT = '0196f5a0-9999-7aaa-8bbb-000000000009';
const LINK = {
  url: 'https://objects.example.test/receivables/0196f3a0-1111-7aaa-8bbb-000000000001/invoices/0196f4f0-7777-7aaa-8bbb-000000000007.pdf?X-Expires=2026-11-24T09:05:00.000Z',
  expiresAt: '2026-11-24T09:05:00.000Z',
};

export const codes = {
  getInvoicePdfLink: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['INVALID_STATE'],
    429: ['RATE_LIMITED'],
  },
  getStatement: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
  },
  requestStatementExport: {
    400: ['VALIDATION_FAILED', 'IDEMPOTENCY_KEY_REQUIRED', 'IDEMPOTENCY_KEY_INVALID'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['IDEMPOTENCY_IN_PROGRESS'],
    422: ['IDEMPOTENCY_KEY_REUSED'],
  },
  getStatementExport: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
  },
} as const;

const statementView = {
  accountId: ACCOUNT,
  from: '2026-04-01',
  to: '2026-04-30',
  currency: 'INR' as const,
  opening: { balanceMinor: 0, advanceMinor: 0 },
  lines: [
    {
      seq: 1,
      businessDate: '2026-04-05',
      entryType: 'invoice_posted',
      refType: 'invoice',
      refId: INVOICE,
      balanceDeltaMinor: 118000,
      advanceDeltaMinor: 0,
      runningBalanceMinor: 118000,
      runningAdvanceMinor: 0,
    },
  ],
  closing: { balanceMinor: 118000, advanceMinor: 0 },
};

const exportView = {
  id: EXPORT,
  accountId: ACCOUNT,
  from: '2026-04-01',
  to: '2026-04-30',
  state: 'rendered' as const,
  url: LINK.url,
  urlExpiresAt: LINK.expiresAt,
};

export const examples = {
  getInvoicePdfLink: { response: LINK },
  getStatement: { response: statementView },
  requestStatementExport: {
    request: { from: '2026-04-01', to: '2026-04-30' },
    response: { ...exportView, state: 'requested' as const, url: null, urlExpiresAt: null },
  },
  getStatementExport: { response: exportView },
} as const;
