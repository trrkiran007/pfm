/**
 * C1 and C2 for the I4 slice 2 invoicing operations: the stable codes each operation answers, per status, and synthetic
 * request and response examples. Identifiers, dates and amounts are invented and belong to no property; the bill-to name
 * is a synthetic placeholder and is shown on reads only.
 */

const PROPERTY = '0196f3a0-1111-7aaa-8bbb-000000000001';
const UNIT = '0196f3a0-2222-7aaa-8bbb-000000000002';
const ACCOUNT = '0196f3a0-3333-7aaa-8bbb-000000000003';
const ENTITY = '0196f4e0-5555-7fff-8aaa-000000000005';
const INVOICE = '0196f4f0-7777-7aaa-8bbb-000000000007';
const MEMBER = '0196f4f0-8888-7aaa-8bbb-000000000008';

const invoice = {
  id: INVOICE,
  propertyId: PROPERTY,
  accountId: ACCOUNT,
  number: 'INV/2627/000001',
  financialYear: 2026,
  status: 'posted',
  source: 'ad_hoc',
  issueDate: '2026-11-23',
  dueDate: '2026-12-08',
  isOverdue: false,
  currency: 'INR',
  subtotalMinor: 100000,
  taxMinor: 18000,
  roundOffMinor: 0,
  totalMinor: 118000,
  amountPaidMinor: 0,
  previousBalanceMinor: 0,
  billTo: { memberId: MEMBER, name: 'Synthetic Resident One' },
  collectingEntity: { id: ENTITY, legalName: 'Green Meadows Maintenance Trust', taxRegistration: null },
  cancelledAt: null,
  cancelReason: null,
  version: 1,
};

const account = {
  id: ACCOUNT,
  propertyId: PROPERTY,
  unitId: UNIT,
  memberId: null,
  balanceMinor: 118000,
  advanceBalanceMinor: 0,
  currency: 'INR',
  version: 2,
};

export const codes = {
  listInvoices: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    429: ['RATE_LIMITED'],
  },
  createInvoice: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['ENTITY_CHANGE_PENDING', 'CONFLICT'],
    422: [
      'NO_COLLECTING_ENTITY',
      'PROPERTY_ARCHIVED',
      'NUMBER_SERIES_EXHAUSTED',
      'TAX_REGISTRATION_REQUIRED',
      'AMOUNT_OUT_OF_RANGE',
      'UNIT_BLOCKED',
      'UNIT_NOT_BILLABLE',
    ],
  },
  getInvoice: { 400: ['VALIDATION_FAILED'], 403: ['FORBIDDEN', 'MODULE_DISABLED'], 404: ['NOT_FOUND'] },
  cancelInvoice: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['VERSION_CONFLICT', 'INVALID_STATE', 'CONFLICT'],
    422: ['INVOICE_HAS_ALLOCATIONS', 'PROPERTY_ARCHIVED'],
  },
  listAccounts: { 400: ['VALIDATION_FAILED'], 403: ['FORBIDDEN', 'MODULE_DISABLED'], 404: ['NOT_FOUND'] },
  getAccount: { 400: ['VALIDATION_FAILED'], 403: ['FORBIDDEN', 'MODULE_DISABLED'], 404: ['NOT_FOUND'] },
} as const;

export const examples = {
  listInvoices: { response: { items: [invoice], pageInfo: { nextCursor: null, hasNextPage: false } } },
  createInvoice: {
    request: {
      target: { unitId: UNIT },
      lines: [{ description: 'Maintenance charge', hsnSac: '998713', taxRateBp: 1800, amountMinor: 100000 }],
    },
    response: invoice,
  },
  getInvoice: { response: invoice },
  cancelInvoice: {
    request: { reason: 'Raised against the wrong unit', version: 1 },
    response: {
      ...invoice,
      status: 'cancelled',
      cancelledAt: '2026-11-24T09:00:00.000Z',
      cancelReason: 'Raised against the wrong unit',
      version: 2,
    },
  },
  listAccounts: { response: { items: [account], pageInfo: { nextCursor: null, hasNextPage: false } } },
  getAccount: { response: account },
} as const;
