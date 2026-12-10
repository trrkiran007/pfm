/**
 * I6 slice 0 (OQ-183, PAY-01, BR-ACC-02): the stable codes and the synthetic example of the consumer's one payment,
 * `GET /me/payments/{paymentId}`. The shape is the `/me/payments` list item: no recorder, approvals, limits or gateway ids.
 */
const PROPERTY = '0196f4e0-7777-7fff-8aaa-000000000001';
const ACCOUNT = '0196f4e0-7777-7fff-8aaa-000000000020';
const PAYMENT = '0196f4e0-7777-7fff-8aaa-000000000021';
const RECEIPT = '0196f4e0-7777-7fff-8aaa-000000000022';
const INVOICE = '0196f4e0-7777-7fff-8aaa-000000000023';
const LINE = '0196f4e0-7777-7fff-8aaa-000000000024';

export const codes = {
  getMyPayment: { 400: ['VALIDATION_FAILED'], 403: ['FORBIDDEN', 'MODULE_DISABLED'], 404: ['NOT_FOUND'] },
};

export const examples = {
  getMyPayment: {
    response: {
      id: PAYMENT,
      propertyId: PROPERTY,
      accountId: ACCOUNT,
      mode: 'online',
      state: 'success',
      amountMinor: 118000,
      currency: 'INR',
      paymentDate: '2026-11-26',
      allocations: [{ invoiceId: INVOICE, amountMinor: 118000, lines: [{ lineId: LINE, amountMinor: 118000 }] }],
      receipt: { id: RECEIPT, number: 'RCT/2627/000001', state: 'issued' },
    },
  },
};
