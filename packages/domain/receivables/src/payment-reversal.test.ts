import { describe, expect, it } from 'vitest';
import { expectedReceiptState, paymentMoneyInEffect, type PaymentAllocationFact } from './cheque';
import { blockersOfChange } from './collecting-entity';
import type { DecidablePayment, PaymentState } from './payment-machine';
import {
  bounceAllowedWithReversal,
  receiptCancelCause,
  reversalDecision,
  reversalEntityCheck,
  reversalPlan,
  reversalRequestable,
  reversalTransition,
} from './payment-reversal';

/**
 * I5 slice 5 domain (PAY-07, OQ-07, RCT-06, BR-PAY-08, BR-MNY-03, BR-MNY-04, OQ-62, OQ-126; ADR-0011 with Addenda A and B,
 * ADR-0015 addendum F): which payments may be reversed (online or offline `success`, a `cleared` cheque), who may decide a
 * reversal (a property manager or a tenant administrator, never the requester), one pending request at a time, and the plan of
 * the reversal (credit applications newest first, then the allocations and the lot, one combined ledger delta). Bigint paise,
 * synthetic ids only.
 */
const pay = (channel: DecidablePayment['channel'], mode: DecidablePayment['mode'], state: PaymentState) => ({
  channel,
  mode,
  state,
});
const online = (s: PaymentState) => pay('online', 'online', s);
const cash = (s: PaymentState) => pay('offline', 'cash', s);
const cheque = (s: PaymentState) => pay('offline', 'cheque', s);

describe('PAY-07 / OQ-07 / ADR-0011 which payments may be reversed', () => {
  it('PAY-07: online success, offline success (every non-cheque mode) and a cleared cheque move to reversed', () => {
    expect(reversalTransition(online('success'))).toEqual({ ok: true, value: 'reversed' });
    for (const mode of ['cash', 'bank_transfer', 'upi', 'demand_draft'] as const)
      expect(reversalTransition(pay('offline', mode, 'success')), mode).toEqual({ ok: true, value: 'reversed' });
    expect(reversalTransition(cheque('cleared'))).toEqual({ ok: true, value: 'reversed' });
  });

  it('ADR-0011: any other source is INVALID_STATE (online initiated, failed, reversed; offline pending, rejected, reversed)', () => {
    for (const p of [
      online('initiated'),
      online('failed'),
      online('reversed'),
      cash('pending_confirmation'),
      cash('rejected'),
      cash('reversed'),
    ]) {
      const r = reversalTransition(p);
      expect(r.ok, `${p.channel} ${p.state}`).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('INVALID_STATE');
    }
  });

  it('OQ-07: a cheque is reversed only once cleared; received, deposited, bounced, rejected, pending or reversed is INVALID_STATE', () => {
    for (const s of ['pending_confirmation', 'received', 'deposited', 'bounced', 'rejected', 'reversed'] as const) {
      const r = reversalTransition(cheque(s));
      expect(r.ok, s).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('INVALID_STATE');
    }
  });

  it('ADR-0011: a state outside the payment kind (a cheque state on cash, a cash state on an online payment) is INVALID_STATE', () => {
    for (const p of [cash('cleared'), online('cleared'), pay('offline', 'upi', 'deposited')]) {
      const r = reversalTransition(p);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('INVALID_STATE');
    }
  });
});

describe('PAY-07 one pending reversal request at a time', () => {
  it('PAY-07: a reversible payment with no pending request may be requested', () => {
    expect(reversalRequestable({ payment: cash('success'), pendingRequest: false })).toEqual({ ok: true, value: true });
    expect(reversalRequestable({ payment: cheque('cleared'), pendingRequest: false }).ok).toBe(true);
  });

  it('PAY-07: a pending request blocks a second one (INVALID_STATE reversal_pending)', () => {
    const r = reversalRequestable({ payment: cash('success'), pendingRequest: true });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('INVALID_STATE');
      expect(r.error.details).toEqual([{ reason: 'reversal_pending' }]);
    }
  });

  it('PAY-07: a payment that cannot be reversed cannot be requested (INVALID_STATE)', () => {
    const r = reversalRequestable({ payment: cheque('deposited'), pendingRequest: false });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('INVALID_STATE');
  });

  it('PAY-05 / PAY-07: a pending reversal request blocks a cheque status change (INVALID_STATE reversal_pending); none, it passes', () => {
    expect(bounceAllowedWithReversal(false)).toEqual({ ok: true, value: true });
    const r = bounceAllowedWithReversal(true);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.details).toEqual([{ reason: 'reversal_pending' }]);
  });
});

describe('PAY-07 / OQ-07 who decides a reversal', () => {
  const REQ = 'user-requester';
  const decide = (
    roles: readonly ('TENANT_ADMIN' | 'PROPERTY_MANAGER' | 'ACCOUNTANT' | 'FRONT_DESK' | 'AUDITOR' | 'CONSUMER')[],
    userId: string,
    decision: 'approve' | 'reject',
    decided: 'approved' | 'rejected' | null = null,
  ) => reversalDecision({ deciderRoles: roles, deciderId: userId, requestedBy: REQ, decision, decided });

  it('PAY-07: a property manager or a tenant administrator approves or rejects', () => {
    for (const role of ['PROPERTY_MANAGER', 'TENANT_ADMIN'] as const)
      for (const d of ['approve', 'reject'] as const)
        expect(decide([role], 'user-other', d), `${role} ${d}`).toEqual({
          ok: true,
          value: true,
        });
  });

  it('PAY-07: the requester never decides their own request, whatever roles they hold (FORBIDDEN)', () => {
    for (const d of ['approve', 'reject'] as const) {
      const r = decide(['TENANT_ADMIN', 'PROPERTY_MANAGER'], REQ, d);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('FORBIDDEN');
    }
  });

  it('PAY-07: an accountant, front desk, auditor or consumer may not decide (FORBIDDEN)', () => {
    for (const role of ['ACCOUNTANT', 'FRONT_DESK', 'AUDITOR', 'CONSUMER'] as const) {
      const r = decide([role], 'user-other', 'approve');
      expect(r.ok, role).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('FORBIDDEN');
    }
  });

  it('Slice 1 note: every role the decider holds counts (an accountant who is also property manager approves)', () => {
    expect(decide(['ACCOUNTANT', 'PROPERTY_MANAGER'], 'user-other', 'approve').ok).toBe(true);
  });

  it('OQ-07: a decided request is decided once (INVALID_STATE reversal_decided), before any role check', () => {
    for (const decided of ['approved', 'rejected'] as const) {
      const r = decide(['PROPERTY_MANAGER'], 'user-other', 'approve', decided);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error.code).toBe('INVALID_STATE');
        expect(r.error.details).toEqual([{ reason: 'reversal_decided' }]);
      }
    }
  });
});

const alloc = (over: Partial<PaymentAllocationFact> & Pick<PaymentAllocationFact, 'id' | 'invoiceId'>) => ({
  amountMinor: 100_000n,
  provisional: false,
  reversesId: null,
  ...over,
});

describe('PAY-07 / BR-MNY-03 / BR-MNY-04 the reversal plan', () => {
  it('PAY-07: a payment that paid one invoice whole: one reversal row, the invoice back to posted, the dues come back', () => {
    const r = reversalPlan({
      amountMinor: 100_000n,
      allocations: [alloc({ id: 'a1', invoiceId: 'i1' })],
      lots: [],
      applications: [],
      invoices: [{ invoiceId: 'i1', totalMinor: 100_000n, paidMinor: 100_000n, state: 'paid' }],
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.bounce.reversals).toEqual([
      { reversesId: 'a1', invoiceId: 'i1', amountMinor: -100_000n, provisional: false },
    ]);
    expect(r.value.invoices).toEqual([{ invoiceId: 'i1', paidAfterMinor: 0n, stateAfter: 'posted' }]);
    expect(r.value.ledger).toEqual({ balanceDelta: 100_000n, advanceDelta: 0n });
  });

  it('PAY-02 / PAY-07: a partial payment reversed leaves another payment on the invoice: partially_paid stays partially_paid', () => {
    const r = reversalPlan({
      amountMinor: 40_000n,
      allocations: [alloc({ id: 'a1', invoiceId: 'i1', amountMinor: 40_000n })],
      lots: [],
      applications: [],
      invoices: [{ invoiceId: 'i1', totalMinor: 100_000n, paidMinor: 70_000n, state: 'partially_paid' }],
    });
    expect(r.ok && r.value.invoices).toEqual([
      { invoiceId: 'i1', paidAfterMinor: 30_000n, stateAfter: 'partially_paid' },
    ]);
  });

  it('BR-PAY-03 / PAY-07: an overpayment lot still whole is reversed whole; the advance leaves with it', () => {
    const r = reversalPlan({
      amountMinor: 150_000n,
      allocations: [alloc({ id: 'a1', invoiceId: 'i1' })],
      lots: [{ lotId: 'l1', originalMinor: 50_000n, remainingMinor: 50_000n }],
      applications: [],
      invoices: [{ invoiceId: 'i1', totalMinor: 100_000n, paidMinor: 100_000n, state: 'paid' }],
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.bounce.lotReversals).toEqual([{ lotId: 'l1', amountMinor: 50_000n }]);
    expect(r.value.ledger).toEqual({ balanceDelta: 100_000n, advanceDelta: -50_000n });
  });

  it('BR-BIL-05 / OQ-126: a lot a later invoice run applied is made whole first (newest first), then reversed; one combined delta', () => {
    const r = reversalPlan({
      amountMinor: 150_000n,
      allocations: [alloc({ id: 'a1', invoiceId: 'i1' })],
      lots: [{ lotId: 'l1', originalMinor: 50_000n, remainingMinor: 0n }],
      applications: [
        { id: 'c1', lotId: 'l1', invoiceId: 'i2', amountMinor: 30_000n, appliedAt: '2026-12-01T00:00:00.000Z' },
        { id: 'c2', lotId: 'l1', invoiceId: 'i3', amountMinor: 20_000n, appliedAt: '2027-01-01T00:00:00.000Z' },
      ],
      invoices: [
        { invoiceId: 'i1', totalMinor: 100_000n, paidMinor: 100_000n, state: 'paid' },
        { invoiceId: 'i2', totalMinor: 100_000n, paidMinor: 30_000n, state: 'partially_paid' },
        { invoiceId: 'i3', totalMinor: 20_000n, paidMinor: 20_000n, state: 'paid' },
      ],
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.credit.reversals.map((x) => x.reversesId)).toEqual(['c2', 'c1']);
    expect(r.value.invoices).toEqual([
      { invoiceId: 'i1', paidAfterMinor: 0n, stateAfter: 'posted' },
      { invoiceId: 'i2', paidAfterMinor: 0n, stateAfter: 'posted' },
      { invoiceId: 'i3', paidAfterMinor: 0n, stateAfter: 'posted' },
    ]);
    // Dues: 100,000 (the allocation) + 50,000 (the credit) come back; advance: +50,000 (credit back) - 50,000 (lot) = 0.
    expect(r.value.ledger).toEqual({ balanceDelta: 150_000n, advanceDelta: 0n });
  });

  it('OQ-05: a live provisional allocation means the money never took effect: INVALID_STATE, nothing to reverse', () => {
    const r = reversalPlan({
      amountMinor: 100_000n,
      allocations: [alloc({ id: 'a1', invoiceId: 'i1', provisional: true })],
      lots: [],
      applications: [],
      invoices: [{ invoiceId: 'i1', totalMinor: 100_000n, paidMinor: 0n, state: 'posted' }],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('INVALID_STATE');
  });

  it('BR-MNY-04: allocations and lots that do not add up to the payment are INVALID_STATE', () => {
    const r = reversalPlan({
      amountMinor: 120_000n,
      allocations: [alloc({ id: 'a1', invoiceId: 'i1' })],
      lots: [],
      applications: [],
      invoices: [{ invoiceId: 'i1', totalMinor: 100_000n, paidMinor: 100_000n, state: 'paid' }],
    });
    expect(r.ok).toBe(false);
  });

  it('PAY-07: an advance-only payment (no invoice) reverses its lot alone', () => {
    const r = reversalPlan({
      amountMinor: 50_000n,
      allocations: [],
      lots: [{ lotId: 'l1', originalMinor: 50_000n, remainingMinor: 50_000n }],
      applications: [],
      invoices: [],
    });
    expect(r.ok && r.value.ledger).toEqual({ balanceDelta: 0n, advanceDelta: -50_000n });
  });
});

describe('RCT-06 / R-01 a reversed payment and its receipt', () => {
  it('BR-MNY-04: a reversed payment has no money in effect (cheque or not)', () => {
    expect(paymentMoneyInEffect({ mode: 'cash', state: 'reversed', posted: true, creditOnReceipt: null })).toBe(false);
    expect(paymentMoneyInEffect({ mode: 'online', state: 'reversed', posted: true, creditOnReceipt: null })).toBe(
      false,
    );
    expect(paymentMoneyInEffect({ mode: 'cheque', state: 'reversed', posted: true, creditOnReceipt: false })).toBe(
      false,
    );
  });

  it('BR-PAY-08 / R-01: a reversed payment implies a cancelled receipt', () => {
    for (const mode of ['cash', 'online', 'cheque'])
      expect(expectedReceiptState({ mode, state: 'reversed' }), mode).toBe('cancelled');
  });

  it('RCT-06: the cause of a cancelled receipt follows its payment: bounced is cheque_bounced, reversed is payment_reversed', () => {
    expect(receiptCancelCause('cancelled', 'bounced')).toBe('cheque_bounced');
    expect(receiptCancelCause('cancelled', 'reversed')).toBe('payment_reversed');
    expect(receiptCancelCause('issued', 'success')).toBeNull();
    expect(receiptCancelCause('provisional', 'received')).toBeNull();
    expect(receiptCancelCause('cancelled', undefined)).toBeNull();
  });
});

describe('OQ-155 / OQ-67 / ADR-0015 a reversal is a money write under the posting gate', () => {
  it('OQ-155: a waiting reversal request blocks a collecting-entity change (its own blocker, as an unsettled cheque does)', () => {
    expect(
      blockersOfChange({ accountsWithBalance: 0, accountsWithAdvance: 0, unfinishedRuns: 0, pendingReversals: 1 }),
    ).toEqual(['reversal_pending']);
    expect(
      blockersOfChange({
        accountsWithBalance: 0,
        accountsWithAdvance: 0,
        unfinishedRuns: 0,
        unsettledPayments: 1,
        pendingReversals: 2,
      }),
    ).toEqual(['unsettled_payment', 'reversal_pending']);
    expect(
      blockersOfChange({ accountsWithBalance: 0, accountsWithAdvance: 0, unfinishedRuns: 0, pendingReversals: 0 }),
    ).toEqual([]);
  });

  it('OQ-155: an approval posts only under the entity the payment was recorded with; another entity in force is INVALID_STATE entity_changed', () => {
    const E1 = '0195f3a0-0000-7000-8000-0000000000e1';
    const E2 = '0195f3a0-0000-7000-8000-0000000000e2';
    expect(reversalEntityCheck({ paymentEntityId: E1, inForceEntityId: E1 })).toEqual({ ok: true, value: true });
    const changed = reversalEntityCheck({ paymentEntityId: E1, inForceEntityId: E2 });
    expect(changed.ok).toBe(false);
    if (!changed.ok) {
      expect(changed.error.code).toBe('INVALID_STATE');
      expect(changed.error.details).toEqual([{ reason: 'entity_changed' }]);
    }
  });
});
