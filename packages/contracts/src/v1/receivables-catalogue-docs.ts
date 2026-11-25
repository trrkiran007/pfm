/**
 * C1 and C2 for the catalogue operations (I4 slice 4): the stable codes each operation answers per status, and synthetic
 * examples. Identifiers, amounts and names are invented and belong to no property. Every code here is one the use
 * cases return (application/receivables catalogue-service.ts).
 */

const PROPERTY = '0196f3a0-1111-7aaa-8bbb-000000000001';
const HEAD = '0196f4a0-2222-7aaa-8bbb-000000000002';
const HEAD_B = '0196f4a0-2222-7aaa-8bbb-000000000003';
const PLAN = '0196f4b0-3333-7aaa-8bbb-000000000004';
const ASSIGNMENT = '0196f4c0-4444-7aaa-8bbb-000000000005';
const UNIT_TYPE = '0196f4d0-5555-7aaa-8bbb-000000000006';
const UNIT = '0196f4e0-6666-7aaa-8bbb-000000000007';

const head = {
  id: HEAD,
  name: 'Maintenance',
  taxRateBp: 1800,
  hsnSac: '997212',
  ledgerCode: 'GL-4100',
  allocationPriority: 1,
  version: 1,
};

const lines = [
  {
    currency: 'INR',
    id: '0196f4f0-7777-7aaa-8bbb-000000000008',
    sortOrder: 1,
    kind: 'fixed',
    chargeHeadId: HEAD,
    amountMinor: 50000,
    ratePerUnitMinor: null,
    rateUom: null,
    unitTypeId: null,
  },
  {
    currency: 'INR',
    id: '0196f4f0-7777-7aaa-8bbb-000000000009',
    sortOrder: 2,
    kind: 'per_area',
    chargeHeadId: HEAD,
    amountMinor: null,
    ratePerUnitMinor: 350,
    rateUom: 'sqft',
    unitTypeId: null,
  },
];

const plan = {
  currency: 'INR',
  id: PLAN,
  name: 'Standard',
  cycle: 'monthly',
  version: 1,
  cycleMatchesProperty: true,
  lines,
};

const assignment = { id: ASSIGNMENT, feePlanId: PLAN, targetType: 'unit', targetId: UNIT, version: 1 };

const page = (items: unknown[]) => ({ items, pageInfo: { nextCursor: null, hasNextPage: false } });

const ERRORS_READ = { 400: ['VALIDATION_FAILED'], 403: ['FORBIDDEN', 'MODULE_DISABLED'], 404: ['NOT_FOUND'] };

export const codes = {
  listChargeHeads: ERRORS_READ,
  createChargeHead: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['CONFLICT'],
    422: ['PROPERTY_ARCHIVED'],
  },
  getChargeHead: ERRORS_READ,
  updateChargeHead: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['VERSION_CONFLICT', 'CONFLICT'],
    422: ['PROPERTY_ARCHIVED'],
  },
  listFeePlans: ERRORS_READ,
  createFeePlan: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['CONFLICT'],
    422: ['PROPERTY_ARCHIVED'],
  },
  getFeePlan: ERRORS_READ,
  updateFeePlan: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['VERSION_CONFLICT', 'CONFLICT'],
    422: ['PROPERTY_ARCHIVED'],
  },
  listFeePlanAssignments: ERRORS_READ,
  createFeePlanAssignment: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['CONFLICT'],
    422: ['PROPERTY_ARCHIVED'],
  },
  deleteFeePlanAssignment: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['VERSION_CONFLICT'],
    422: ['PROPERTY_ARCHIVED'],
  },
} as const;

export const examples = {
  listChargeHeads: { response: page([head]) },
  createChargeHead: {
    request: { name: 'Maintenance', taxRateBp: 1800, hsnSac: '997212', ledgerCode: 'GL-4100', allocationPriority: 1 },
    response: head,
  },
  getChargeHead: { response: head },
  updateChargeHead: { request: { version: 1, taxRateBp: 500 }, response: { ...head, taxRateBp: 500, version: 2 } },
  listFeePlans: { response: page([plan]) },
  createFeePlan: {
    request: {
      name: 'Standard',
      cycle: 'monthly',
      lines: [
        { kind: 'fixed', chargeHeadId: HEAD, amountMinor: 50000 },
        { kind: 'per_area', chargeHeadId: HEAD, ratePerUnitMinor: 350, rateUom: 'sqft' },
      ],
    },
    response: plan,
  },
  getFeePlan: { response: plan },
  updateFeePlan: {
    request: { version: 1, lines: [{ kind: 'fixed', chargeHeadId: HEAD_B, amountMinor: 60000 }] },
    response: {
      ...plan,
      version: 2,
      lines: [{ ...lines[0], id: '0196f4f0-7777-7aaa-8bbb-00000000000a', chargeHeadId: HEAD_B, amountMinor: 60000 }],
    },
  },
  listFeePlanAssignments: { response: page([assignment]) },
  createFeePlanAssignment: {
    request: { feePlanId: PLAN, targetType: 'unit', targetId: UNIT },
    response: assignment,
  },
  deleteFeePlanAssignment: { response: { ok: true } },
} as const;

export { PROPERTY, UNIT_TYPE };
