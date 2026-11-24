/**
 * I4 slice 5 (BIL-05, BIL-08): the stable codes each run operation answers, per status, and synthetic examples. Identifiers,
 * dates and amounts are invented and belong to no property. Every code here is one the use cases return
 * (application/receivables invoice-runs.ts).
 */

const PROPERTY = '0196f3a0-1111-7aaa-8bbb-000000000001';
const RUN = '0196f5a0-1111-7aaa-8bbb-000000000001';
const UNIT = '0196f4e0-6666-7aaa-8bbb-000000000007';
const UNIT_B = '0196f4e0-6666-7aaa-8bbb-000000000008';
const HEAD = '0196f4a0-2222-7aaa-8bbb-000000000002';
const PLAN = '0196f4b0-3333-7aaa-8bbb-000000000004';
const ITEM = '0196f5b0-2222-7aaa-8bbb-000000000002';

const run = {
  id: RUN,
  propertyId: PROPERTY,
  kind: 'recurring',
  state: 'previewed',
  periodStart: '2026-12-01',
  periodEnd: '2026-12-31',
  cycle: 'monthly',
  issueDate: null,
  dueDate: null,
  batchSize: 100,
  snapshotHash: 'd2c1a7e0f4b8a9c3e5d7f1a2b4c6d8e0f2a4b6c8d0e2f4a6b8c0d2e4f6a8b0c2',
  counts: { items: 3, ready: 2, posted: 0, skipped: 0, exception: 1 },
  currency: 'INR',
  totalMinor: 236000,
  postedTotalMinor: 0,
  failureCode: null,
  createdAt: '2026-11-23T09:00:00.000Z',
  updatedAt: '2026-11-23T09:00:00.000Z',
  version: 1,
};

const item = {
  id: ITEM,
  position: 1,
  subjectKind: 'unit',
  subjectId: UNIT,
  accountId: null,
  state: 'ready',
  code: null,
  warnings: [],
  feePlanId: PLAN,
  feePlanVersion: 1,
  totalMinor: 118000,
  invoiceId: null,
};

const exceptionItem = {
  ...item,
  id: '0196f5b0-3333-7aaa-8bbb-000000000003',
  position: 3,
  subjectId: UNIT_B,
  state: 'exception',
  code: 'NO_FEE_PLAN',
  feePlanId: null,
  feePlanVersion: null,
  totalMinor: 0,
};

export const codes = {
  previewInvoiceRun: {
    400: ['VALIDATION_FAILED', 'IDEMPOTENCY_KEY_REQUIRED', 'IDEMPOTENCY_KEY_INVALID'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['RUN_EXISTS', 'IDEMPOTENCY_IN_PROGRESS'],
    422: ['PROPERTY_ARCHIVED', 'IDEMPOTENCY_KEY_REUSED', 'AMOUNT_OUT_OF_RANGE'],
  },
  listInvoiceRuns: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
  },
  getInvoiceRun: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
  },
  listInvoiceRunItems: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
  },
  postInvoiceRun: {
    400: ['VALIDATION_FAILED', 'IDEMPOTENCY_KEY_REQUIRED', 'IDEMPOTENCY_KEY_INVALID'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: [
      'INVALID_STATE',
      'VERSION_CONFLICT',
      'PREVIEW_STALE',
      'ENTITY_CHANGE_PENDING',
      'CONFLICT',
      'IDEMPOTENCY_IN_PROGRESS',
    ],
    422: ['PROPERTY_ARCHIVED', 'IDEMPOTENCY_KEY_REUSED', 'NO_COLLECTING_ENTITY', 'RUN_NOT_DUE'],
  },
  resumeInvoiceRun: {
    400: ['VALIDATION_FAILED', 'IDEMPOTENCY_KEY_REQUIRED', 'IDEMPOTENCY_KEY_INVALID'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['INVALID_STATE', 'VERSION_CONFLICT', 'ENTITY_CHANGE_PENDING', 'CONFLICT', 'IDEMPOTENCY_IN_PROGRESS'],
    422: ['PROPERTY_ARCHIVED', 'IDEMPOTENCY_KEY_REUSED', 'NO_COLLECTING_ENTITY'],
  },
  discardInvoiceRun: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['INVALID_STATE', 'VERSION_CONFLICT'],
    422: ['PROPERTY_ARCHIVED'],
  },
} as const;

export const examples = {
  previewInvoiceRun: {
    request: { kind: 'recurring', period: '2026-12-01' },
    response: run,
  },
  listInvoiceRuns: { response: { items: [run], pageInfo: { nextCursor: null, hasNextPage: false } } },
  getInvoiceRun: { response: run },
  listInvoiceRunItems: {
    response: { items: [item, exceptionItem], pageInfo: { nextCursor: null, hasNextPage: false } },
  },
  postInvoiceRun: {
    request: { version: 1 },
    response: { ...run, state: 'posting', issueDate: '2026-11-23', dueDate: '2026-12-08', version: 2 },
  },
  resumeInvoiceRun: {
    request: { version: 3 },
    response: {
      ...run,
      state: 'posting',
      issueDate: '2026-11-23',
      dueDate: '2026-12-08',
      failureCode: null,
      version: 4,
    },
  },
  discardInvoiceRun: {
    request: { version: 1 },
    response: { ...run, state: 'discarded', version: 2 },
  },
  previewInvoiceRunAdHoc: {
    request: {
      kind: 'ad_hoc',
      targets: [{ kind: 'unit', id: UNIT }],
      lines: [{ chargeHeadId: HEAD, amountMinor: 50000, description: 'Common area levy' }],
    },
  },
} as const;
