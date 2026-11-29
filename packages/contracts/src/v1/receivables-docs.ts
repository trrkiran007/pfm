/**
 * C1 and C2 for the receivables operations (I4 slice 1): the stable codes each operation answers, per status, and
 * synthetic request and response examples. Identifiers, dates and amounts are invented and belong to no property.
 * Bank details in examples are placeholders; the response shows the masked form only (RWA-01).
 */

const PROPERTY = '0196f3a0-1111-7aaa-8bbb-000000000001';
const ENTITY = '0196f4e0-5555-7fff-8aaa-000000000005';
const SERIES = '0196f4f0-6666-7aaa-8bbb-000000000006';
const SERIES_OPENING = '0196f4f1-6666-7aaa-8bbb-000000000007';

const entity = {
  id: ENTITY,
  propertyId: PROPERTY,
  legalName: 'Green Meadows Maintenance Trust',
  taxRegistration: '29ABCDE1234F1Z5',
  effectiveFrom: '2026-04-01',
  effectiveTo: null,
  status: 'in_force',
  used: false,
  bank: {
    accountHolderName: 'Green Meadows Maintenance Trust',
    accountNumberMasked: 'XXXXXXXX9012',
    ifsc: 'TEST0000001',
    bankName: 'Synthetic Test Bank',
  },
  version: 1,
};

const bankInput = {
  accountHolderName: 'Green Meadows Maintenance Trust',
  accountNumber: '123456789012',
  ifsc: 'TEST0000001',
  bankName: 'Synthetic Test Bank',
};

const settings = {
  cycle: 'monthly',
  invoiceDay: 1,
  dueOffsetDays: 15,
  skipVacantUnits: false,
  roundOffEnabled: false,
  runMode: 'wait_for_approval',
  batchSize: 100,
  proRataEnabled: false,
  parkingIncluded: true,
  financialYearStartMonth: 4,
  signedLinkSeconds: 300,
  version: 1,
};

const series = (id: string, kind: 'invoice' | 'opening', prefix: string) => ({
  id,
  collectingEntityId: ENTITY,
  series: kind,
  financialYear: 2026,
  financialYearLabel: '2026-27',
  prefix,
  nextNumber: 1,
  used: false,
  version: 1,
});

const paymentSettings = {
  partialPaymentsEnabled: false,
  partialMinimumMinor: null,
  creditOnReceipt: false,
  frontDeskCashLimitMinor: 2000000,
  backdateLimitDays: 30,
  bounceChargeHeadId: null,
  bounceChargeMinor: null,
  onlineOrderValidityMinutes: 1440,
  version: 1,
};

const CREDENTIAL = '0196f4e0-7777-7fff-8aaa-00000000000c';
const gatewayCredential = {
  collectingEntityId: ENTITY,
  credentialId: CREDENTIAL,
  provider: 'razorpay',
  configured: true,
  keyIdMasked: 'XXXXXXXXXXXX0001',
  updatedAt: '2026-11-26T10:00:00.000Z',
  webhookPath: `/api/v1/webhooks/payments/razorpay/0196f4e0-7777-7fff-8aaa-000000000000/${CREDENTIAL}`,
};

export const codes = {
  listCollectingEntities: { 400: ['VALIDATION_FAILED'], 403: ['FORBIDDEN', 'MODULE_DISABLED'], 404: ['NOT_FOUND'] },
  createCollectingEntity: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['ENTITY_CHANGE_PENDING', 'ENTITY_CHANGE_BLOCKED', 'CONFLICT', 'INVALID_STATE', 'VERSION_CONFLICT'],
    422: ['PROPERTY_ARCHIVED'],
  },
  getCollectingEntity: { 400: ['VALIDATION_FAILED'], 403: ['FORBIDDEN', 'MODULE_DISABLED'], 404: ['NOT_FOUND'] },
  updateCollectingEntity: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['VERSION_CONFLICT', 'INVALID_STATE', 'ENTITY_CHANGE_BLOCKED', 'CONFLICT'],
    422: ['PROPERTY_ARCHIVED'],
  },
  cancelCollectingEntityChange: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['VERSION_CONFLICT', 'INVALID_STATE'],
    422: ['PROPERTY_ARCHIVED'],
  },
  getBillingSettings: { 400: ['VALIDATION_FAILED'], 403: ['FORBIDDEN', 'MODULE_DISABLED'], 404: ['NOT_FOUND'] },
  updateBillingSettings: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND', 'FEATURE_DISABLED'],
    409: ['VERSION_CONFLICT', 'NUMBER_SERIES_IN_USE', 'CONFLICT'],
    422: ['PROPERTY_ARCHIVED'],
  },
  // I5 slice 1 (PAY-02, PAY-08): the payment settings and the gateway credential.
  getPaymentSettings: { 403: ['FORBIDDEN', 'MODULE_DISABLED'], 404: ['NOT_FOUND'] },
  updatePaymentSettings: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['VERSION_CONFLICT'],
    // OQ-127: a taxed bounce-charge head for a collecting entity without a tax registration.
    422: ['PROPERTY_ARCHIVED', 'TAX_REGISTRATION_REQUIRED'],
  },
  putGatewayCredential: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['INVALID_STATE', 'VERSION_CONFLICT'],
    422: ['PROPERTY_ARCHIVED'],
  },
  getGatewayCredential: { 403: ['FORBIDDEN', 'MODULE_DISABLED'], 404: ['NOT_FOUND'] },
  getParkingBilling: { 403: ['FORBIDDEN', 'MODULE_DISABLED'], 404: ['NOT_FOUND', 'FEATURE_DISABLED'] },
  updateParkingBilling: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND', 'FEATURE_DISABLED'],
    409: ['VERSION_CONFLICT'],
    422: ['PROPERTY_ARCHIVED'],
  },
  listNumberSeries: { 400: ['VALIDATION_FAILED'], 403: ['FORBIDDEN', 'MODULE_DISABLED'], 404: ['NOT_FOUND'] },
  openNumberSeries: {
    400: ['VALIDATION_FAILED', 'IDEMPOTENCY_KEY_REQUIRED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['CONFLICT', 'INVALID_STATE'],
    422: ['PROPERTY_ARCHIVED'],
  },
  updateNumberSeries: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['VERSION_CONFLICT', 'NUMBER_SERIES_IN_USE', 'CONFLICT'],
    422: ['PROPERTY_ARCHIVED'],
  },
} as const;

export const examples = {
  listCollectingEntities: { response: { items: [entity], pageInfo: { nextCursor: null, hasNextPage: false } } },
  createCollectingEntity: {
    request: {
      legalName: 'Green Meadows Maintenance Trust',
      taxRegistration: '29ABCDE1234F1Z5',
      bank: bankInput,
      effectiveFrom: '2026-04-01',
    },
    response: entity,
  },
  getCollectingEntity: { response: entity },
  updateCollectingEntity: {
    request: { version: 1, legalName: 'Green Meadows Maintenance Trust' },
    response: { ...entity, version: 2 },
  },
  cancelCollectingEntityChange: { request: { version: 1 }, response: { ...entity, status: 'cancelled', version: 2 } },
  getBillingSettings: { response: settings },
  updateBillingSettings: {
    request: { version: 1, cycle: 'quarterly' },
    response: { ...settings, cycle: 'quarterly', version: 2 },
  },
  getPaymentSettings: { response: paymentSettings },
  updatePaymentSettings: {
    request: { version: 1, frontDeskCashLimitMinor: 1500000 },
    response: { ...paymentSettings, frontDeskCashLimitMinor: 1500000, version: 2 },
  },
  putGatewayCredential: {
    request: {
      keyId: 'rzp_test_EXAMPLE0001',
      keySecret: 'SYNTHETIC-KEY-SECRET',
      webhookSecret: 'SYNTHETIC-WEBHOOK-SECRET',
    },
    response: gatewayCredential,
  },
  getGatewayCredential: { response: gatewayCredential },
  getParkingBilling: { response: { chargeHeadId: null, rateMinor: null, version: 1 } },
  updateParkingBilling: {
    request: { version: 1, chargeHeadId: '0196f4c0-7777-7aaa-8bbb-000000000003', rateMinor: 40000 },
    response: { chargeHeadId: '0196f4c0-7777-7aaa-8bbb-000000000003', rateMinor: 40000, version: 2 },
  },
  listNumberSeries: {
    response: {
      items: [series(SERIES, 'invoice', 'INV'), series(SERIES_OPENING, 'opening', 'OPN')],
      pageInfo: { nextCursor: null, hasNextPage: false },
    },
  },
  openNumberSeries: {
    request: { collectingEntityId: ENTITY, series: 'invoice', financialYear: 2027 },
    response: { ...series(SERIES, 'invoice', 'INV'), financialYear: 2027, financialYearLabel: '2027-28' },
  },
  updateNumberSeries: {
    request: { version: 1, nextNumber: 50 },
    response: { ...series(SERIES, 'invoice', 'INV'), nextNumber: 50, version: 2 },
  },
} as const;
