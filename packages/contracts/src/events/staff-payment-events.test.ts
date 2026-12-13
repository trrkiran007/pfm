import { describe, expect, it } from 'vitest';
import {
  PAYMENT_CONFIRMATION_REQUESTED_V1,
  PAYMENT_REVERSAL_REQUESTED_V1,
  PaymentConfirmationRequestedPayloadSchema,
  PaymentReversalRequestedPayloadSchema,
  STAFF_PAYMENT_EVENT_SCHEMAS,
} from './receivables';

/**
 * I7 slice 5 (OQ-332, BR-PAY-06, BR-PAY-07, PAY-07; ADR-0006 additive events): the two receivables events the staff notices hang
 * off. Ids, the payment date, approval kinds and digit-string paise only; never a reason, a reference, a name or a number.
 * Registered apart from the committed lists.
 */
const ID = '01936f00-0000-7000-8000-000000000001';
const ID2 = '01936f00-0000-7000-8000-000000000002';
const ID3 = '01936f00-0000-7000-8000-000000000003';

describe('OQ-332 receivables.payment.confirmation-requested.v1', () => {
  const payload = {
    paymentId: ID,
    accountId: ID2,
    mode: 'cash',
    amountMinor: '250000',
    paymentDate: '2026-11-01',
    approvals: ['cash_limit', 'backdate'],
  };
  it('OQ-332: ids, mode, digit-string paise, the payment date and the approvals it needs; strict', () => {
    expect(PAYMENT_CONFIRMATION_REQUESTED_V1).toBe('receivables.payment.confirmation-requested.v1');
    expect(PaymentConfirmationRequestedPayloadSchema.safeParse(payload).success).toBe(true);
    expect(PaymentConfirmationRequestedPayloadSchema.safeParse({ ...payload, reference: 'UTR123' }).success).toBe(
      false,
    );
    expect(PaymentConfirmationRequestedPayloadSchema.safeParse({ ...payload, approvals: [] }).success).toBe(false);
    expect(PaymentConfirmationRequestedPayloadSchema.safeParse({ ...payload, approvals: ['reversal'] }).success).toBe(
      false,
    );
    expect(PaymentConfirmationRequestedPayloadSchema.safeParse({ ...payload, amountMinor: '12.5' }).success).toBe(
      false,
    );
  });
});

describe('OQ-332 receivables.payment.reversal-requested.v1', () => {
  const payload = { paymentId: ID, requestId: ID3, accountId: ID2, amountMinor: '118000' };
  it('PAY-07: ids and digit-string paise only (never the free-text reason); strict', () => {
    expect(PAYMENT_REVERSAL_REQUESTED_V1).toBe('receivables.payment.reversal-requested.v1');
    expect(PaymentReversalRequestedPayloadSchema.safeParse(payload).success).toBe(true);
    expect(PaymentReversalRequestedPayloadSchema.safeParse({ ...payload, reason: 'wrong flat' }).success).toBe(false);
    expect(PaymentReversalRequestedPayloadSchema.safeParse({ ...payload, requestId: 'r1' }).success).toBe(false);
  });

  it('ADR-0006: both are registered in their own list (the committed lists are unchanged)', () => {
    expect(Object.keys(STAFF_PAYMENT_EVENT_SCHEMAS)).toEqual([
      PAYMENT_CONFIRMATION_REQUESTED_V1,
      PAYMENT_REVERSAL_REQUESTED_V1,
    ]);
  });
});

// ---- contract-tester additions (I7 slice 5 mutation review) ----
describe('OQ-332 confirmation-requested.v1 bounds (mutation review)', () => {
  const ok = {
    paymentId: '01936f00-0000-7000-8000-000000000001',
    accountId: '01936f00-0000-7000-8000-000000000002',
    mode: 'cash',
    amountMinor: '250000',
    paymentDate: '2026-11-01',
    approvals: ['cash_limit'],
  };
  it('OQ-332: at most the two approvals, a YYYY-MM-DD payment date only (K04, K05)', () => {
    expect(PaymentConfirmationRequestedPayloadSchema.safeParse(ok).success).toBe(true);
    expect(
      PaymentConfirmationRequestedPayloadSchema.safeParse({ ...ok, approvals: ['cash_limit', 'backdate', 'backdate'] })
        .success,
    ).toBe(false);
    for (const paymentDate of ['01-11-2026', '2026-11-01T00:00:00Z', 'yesterday'])
      expect(PaymentConfirmationRequestedPayloadSchema.safeParse({ ...ok, paymentDate }).success, paymentDate).toBe(
        false,
      );
  });
});
