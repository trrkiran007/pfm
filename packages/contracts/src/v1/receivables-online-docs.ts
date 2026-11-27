/**
 * I5 slice 4 (PAY-01 to PAY-03, BR-PAY-01 to BR-PAY-03, OQ-107): the stable codes each online payment operation answers, per
 * status, and synthetic examples. Idempotent writes also answer the Idempotency-Key codes (routes `codesOf`).
 */
const PROPERTY = '0196f4e0-7777-7fff-8aaa-000000000001';
const ACCOUNT = '0196f4e0-7777-7fff-8aaa-000000000020';
const PAYMENT = '0196f4e0-7777-7fff-8aaa-000000000041';
const INVOICE = '0196f4e0-7777-7fff-8aaa-000000000023';
const RECEIPT = '0196f4e0-7777-7fff-8aaa-000000000042';

const initiated = {
  paymentId: PAYMENT,
  propertyId: PROPERTY,
  accountId: ACCOUNT,
  state: 'initiated',
  amountMinor: 118000,
  currency: 'INR',
  invoiceIds: [INVOICE],
  checkout: { provider: 'razorpay', keyId: 'rzp_test_SYNTH0001', orderId: 'order_SYNTH00000001' },
  allocatedMinor: 0,
  advanceMinor: 0,
  receipt: null,
  createdAt: '2026-11-27T10:00:00.000Z',
  version: 1,
};
const succeeded = {
  ...initiated,
  state: 'success',
  allocatedMinor: 118000,
  receipt: { id: RECEIPT, number: 'RCT/2627/000001', state: 'issued' },
  version: 2,
};

const order = {
  400: ['VALIDATION_FAILED'],
  403: ['FORBIDDEN', 'MODULE_DISABLED'],
  404: ['NOT_FOUND'],
  // OQ-151: no ENTITY_CHANGE_PENDING: an open balance already blocks an entity change, so no order request can meet one.
  409: ['INVALID_STATE', 'CONFLICT'],
  422: ['GATEWAY_NOT_CONFIGURED', 'NO_COLLECTING_ENTITY', 'PROPERTY_ARCHIVED'],
  429: ['RATE_LIMITED'],
  503: ['GATEWAY_UNAVAILABLE'],
};
const verify = {
  400: ['VALIDATION_FAILED'],
  403: ['FORBIDDEN', 'MODULE_DISABLED'],
  404: ['NOT_FOUND'],
  // F10: a concurrent change of the payment while it posts is VERSION_CONFLICT; a lock collision is CONFLICT (retry).
  409: ['INVALID_STATE', 'CONFLICT', 'VERSION_CONFLICT'],
  422: ['PROPERTY_ARCHIVED'],
  429: ['RATE_LIMITED'],
  503: ['GATEWAY_UNAVAILABLE'],
};

export const codes = {
  createOnlinePaymentOrder: order,
  payMyInvoice: order,
  verifyOnlinePayment: verify,
  verifyMyOnlinePayment: verify,
  // OQ-143: 200 once the event is stored; applying it is the server's concern (inline, else the worker's backstop).
  receiveRazorpayWebhook: {
    400: ['WEBHOOK_SIGNATURE_INVALID', 'VALIDATION_FAILED'],
    404: ['NOT_FOUND'],
    429: ['RATE_LIMITED'],
  },
};

export const examples = {
  createOnlinePaymentOrder: { request: { invoiceIds: [INVOICE] }, response: initiated },
  payMyInvoice: { request: {}, response: initiated },
  verifyOnlinePayment: { request: { gatewayPaymentId: 'pay_SYNTH00000001' }, response: succeeded },
  verifyMyOnlinePayment: { request: { gatewayPaymentId: 'pay_SYNTH00000001' }, response: succeeded },
  receiveRazorpayWebhook: { request: { event: 'payment.captured' }, response: { received: true } },
};
