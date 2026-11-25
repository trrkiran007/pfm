/**
 * C1 and C2 for the I4 slice 3 operations: the stable codes each operation answers, per status, and synthetic request and
 * response examples. Identifiers, dates and amounts are invented and belong to no property.
 */

const APPLICATION = '0196f5a0-9999-7aaa-8bbb-000000000009';
const ACCOUNT = '0196f3a0-3333-7aaa-8bbb-000000000003';
const INVOICE = '0196f4f0-7777-7aaa-8bbb-000000000007';
const LOT = '0196f5b0-aaaa-7aaa-8bbb-00000000000a';
const REVERSAL = '0196f5c0-bbbb-7aaa-8bbb-00000000000b';
const IMPORT = '0196f5d0-cccc-7aaa-8bbb-00000000000c';

const application = {
  id: REVERSAL,
  accountId: ACCOUNT,
  lotId: LOT,
  invoiceId: INVOICE,
  reversesId: APPLICATION,
  amountMinor: -25000,
  createdAt: '2026-11-23T09:00:00.000Z',
};

const importView = {
  id: IMPORT,
  mode: 'commit',
  businessDate: '2026-11-23',
  rowCount: 2,
  loadedCount: 1,
  rejectedCount: 1,
  loadedTotalMinor: 40000,
  createdAt: '2026-11-23T09:05:00.000Z',
  rows: [
    { row: 1, status: 'loaded', kind: 'due', invoiceId: INVOICE },
    { row: 2, status: 'rejected', kind: 'advance', field: 'unitId', code: 'UNIT_NOT_BILLABLE' },
  ],
};

export const codes = {
  reverseCredit: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    // B2 / ADR-0015: a pending entity change refuses the reversal before any row is written (ENTITY_CHANGE_PENDING).
    409: ['INVALID_STATE', 'VERSION_CONFLICT', 'CONFLICT', 'ENTITY_CHANGE_PENDING'],
    // B2 / ADR-0015: no collecting entity in force on the posting day refuses the reversal (NO_COLLECTING_ENTITY).
    422: ['PROPERTY_ARCHIVED', 'NO_COLLECTING_ENTITY'],
  },
  reverseOpeningLot: {
    400: ['VALIDATION_FAILED', 'IDEMPOTENCY_KEY_REQUIRED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    // L1: ENTITY_CHANGE_PENDING is not listed. While an unused opening lot exists its account holds an advance, so a change
    // of entity is ENTITY_CHANGE_BLOCKED and cannot be pending (proved by a test in receivables-i4s3-fix2).
    409: ['INVALID_STATE', 'CONFLICT'],
    422: ['PROPERTY_ARCHIVED', 'NO_COLLECTING_ENTITY', 'IDEMPOTENCY_KEY_REUSED'],
  },
  importOpeningBalances: {
    // A commit without its Idempotency-Key is 400; a dry run needs none (the header is required only when dryRun=false).
    400: ['VALIDATION_FAILED', 'IDEMPOTENCY_KEY_REQUIRED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['CONFLICT', 'ENTITY_CHANGE_PENDING'],
    // A commit above 1,000 data rows is OPENING_FILE_TOO_LARGE; a file whose amounts would pass 2^53-1 paise is
    // AMOUNT_OUT_OF_RANGE for the whole file (the error names the rows), in a dry run and a commit alike.
    422: [
      'PROPERTY_ARCHIVED',
      'NO_COLLECTING_ENTITY',
      'AMOUNT_OUT_OF_RANGE',
      'OPENING_FILE_TOO_LARGE',
      'IDEMPOTENCY_KEY_REUSED',
    ],
  },
  getOpeningImport: { 400: ['VALIDATION_FAILED'], 403: ['FORBIDDEN', 'MODULE_DISABLED'], 404: ['NOT_FOUND'] },
} as const;

export const examples = {
  reverseCredit: {
    request: { reason: 'Credit applied to the wrong levy' },
    response: application,
  },
  importOpeningBalances: {
    request: 'kind,unitId,memberId,amountMinor,date\r\ndue,0196f3a0-2222-7aaa-8bbb-000000000002,,40000,2026-01-15\r\n',
    response: importView,
  },
  reverseOpeningLot: {
    request: { reason: 'Imported twice by mistake' },
    response: {
      id: REVERSAL,
      accountId: ACCOUNT,
      lotId: LOT,
      amountMinor: -30000,
      createdAt: '2026-11-23T09:10:00.000Z',
    },
  },
  getOpeningImport: { response: importView },
} as const;
