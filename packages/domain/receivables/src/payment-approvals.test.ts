import { describe, expect, it } from 'vitest';
import { parseLocalDate } from '@propsquare/shared-kernel';
import {
  approvalsSatisfied,
  approverRolesFor,
  canDecideApproval,
  planOfflinePayment,
  requireReason,
  type ApprovalKind,
} from './payment-approvals';

/**
 * BR-PAY-06 (back-dating, default 30 days), BR-PAY-07 (front-desk cash above the per-property limit, default 2,000,000 paise),
 * OQ-05 to OQ-07, OQ-105 and OQ-106. Synthetic dates and ids only.
 */
const TODAY = parseLocalDate('2026-12-10');
const day = (n: number) => parseLocalDate(`2026-11-${String(n).padStart(2, '0')}`);
const LIMIT = 2_000_000n;
const BACKDATE = 30;
const base = {
  today: TODAY,
  frontDeskCashLimitMinor: LIMIT,
  backdateLimitDays: BACKDATE,
} as const;

type PlanInput = Parameters<typeof planOfflinePayment>[0];
function plan(input: Partial<PlanInput> = {}) {
  return planOfflinePayment({
    mode: 'upi',
    recorderRole: 'PROPERTY_MANAGER',
    amountMinor: 10_000n,
    paymentDate: TODAY,
    ...base,
    ...input,
  });
}

const approvalsOf = (r: ReturnType<typeof planOfflinePayment>): ApprovalKind[] => {
  if (!r.ok) throw new Error(`expected a plan, got ${r.error.code}`);
  return [...r.value.approvals];
};

describe('BR-PAY-07 front-desk cash limit (OQ-105)', () => {
  it('BR-PAY-07: front-desk cash equal to the limit needs no approval and is recorded as success', () => {
    const r = plan({ mode: 'cash', recorderRole: 'FRONT_DESK', amountMinor: LIMIT });
    expect(approvalsOf(r)).toEqual([]);
    expect(r.ok && r.value.initialState).toBe('success');
  });

  it('BR-PAY-07: front-desk cash one paise above the limit waits for an accountant (pending_confirmation, no effect yet)', () => {
    const r = plan({ mode: 'cash', recorderRole: 'FRONT_DESK', amountMinor: LIMIT + 1n });
    expect(approvalsOf(r)).toEqual(['cash_limit']);
    expect(r.ok && r.value.initialState).toBe('pending_confirmation');
  });

  it('OQ-105: the limit applies to front-desk entries only; an accountant records any cash amount without it', () => {
    const r = plan({ mode: 'cash', recorderRole: 'ACCOUNTANT', amountMinor: LIMIT * 5n });
    expect(approvalsOf(r)).toEqual([]);
  });

  it('OQ-105: front desk may not record a cheque, bank transfer, UPI or demand draft (FORBIDDEN)', () => {
    for (const mode of ['cheque', 'bank_transfer', 'upi', 'demand_draft'] as const) {
      const r = plan({ mode, recorderRole: 'FRONT_DESK' });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('FORBIDDEN');
    }
  });

  it('BR-PAY-07: a per-property limit below the default is honoured (the limit is data, not a constant)', () => {
    expect(
      approvalsOf(plan({ mode: 'cash', recorderRole: 'FRONT_DESK', amountMinor: 500n, frontDeskCashLimitMinor: 499n })),
    ).toEqual(['cash_limit']);
  });
});

describe('BR-PAY-06 back-dating (OQ-106)', () => {
  it('BR-PAY-06: a payment dated today needs no approval', () => {
    expect(approvalsOf(plan({ paymentDate: TODAY }))).toEqual([]);
  });

  it('BR-PAY-06: exactly the back-dating limit (30 days) needs no approval', () => {
    expect(approvalsOf(plan({ paymentDate: day(10) }))).toEqual([]);
  });

  it('BR-PAY-06: one day beyond the limit (31 days) needs a property manager or tenant admin approval', () => {
    const r = plan({ paymentDate: parseLocalDate('2026-11-09') });
    expect(approvalsOf(r)).toEqual(['backdate']);
    expect(r.ok && r.value.initialState).toBe('pending_confirmation');
  });

  it('BR-PAY-06: the back-dating limit is data: 7 days when configured', () => {
    expect(approvalsOf(plan({ paymentDate: parseLocalDate('2026-12-02'), backdateLimitDays: 7 }))).toEqual([
      'backdate',
    ]);
    expect(approvalsOf(plan({ paymentDate: parseLocalDate('2026-12-03'), backdateLimitDays: 7 }))).toEqual([]);
  });

  it('BR-PAY-06: a payment dated in the future is refused (VALIDATION_FAILED)', () => {
    const r = plan({ paymentDate: parseLocalDate('2026-12-11') });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('VALIDATION_FAILED');
  });
});

describe('OQ-07 both approvals', () => {
  it('OQ-07: front-desk cash above the limit and dated 40 days back needs both approvals', () => {
    const r = plan({
      mode: 'cash',
      recorderRole: 'FRONT_DESK',
      amountMinor: LIMIT + 1n,
      paymentDate: parseLocalDate('2026-11-01'),
    });
    expect(approvalsOf(r).sort()).toEqual(['backdate', 'cash_limit']);
  });
});

describe('BR-PAY-05 cheques (PAY-04, PAY-05)', () => {
  it('BR-PAY-05: a cheque dated today is received at once, with its provisional receipt to follow', () => {
    const r = plan({ mode: 'cheque', recorderRole: 'ACCOUNTANT' });
    expect(approvalsOf(r)).toEqual([]);
    expect(r.ok && r.value.initialState).toBe('received');
  });

  it('BR-PAY-06: a back-dated cheque waits for approval, not received', () => {
    const r = plan({ mode: 'cheque', recorderRole: 'ACCOUNTANT', paymentDate: day(1) });
    expect(approvalsOf(r)).toEqual(['backdate']);
    expect(r.ok && r.value.initialState).toBe('pending_confirmation');
  });
});

describe('BR-PAY-06 / BR-PAY-07 amounts', () => {
  it.each([0n, -1n, 2n ** 53n])('BR-MNY-01: an amount of %s is refused (integer paise, positive, safe)', (amount) => {
    const r = plan({ amountMinor: amount });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('VALIDATION_FAILED');
  });
});

describe('OQ-07 / OQ-106 approval decisions', () => {
  const RECORDER = 'user-recorder';
  const decider = (
    role: 'ACCOUNTANT' | 'PROPERTY_MANAGER' | 'TENANT_ADMIN' | 'FRONT_DESK',
    userId = 'user-approver',
  ) => ({
    role,
    userId,
  });

  it('OQ-105: a cash-limit approval is an accountant decision', () => {
    expect(canDecideApproval('cash_limit', decider('ACCOUNTANT'), { recordedBy: RECORDER })).toEqual({
      ok: true,
      value: true,
    });
    const r = canDecideApproval('cash_limit', decider('PROPERTY_MANAGER'), { recordedBy: RECORDER });
    expect(r.ok).toBe(false);
  });

  it('OQ-106: a back-dating approval is a property manager or tenant admin decision', () => {
    expect(canDecideApproval('backdate', decider('PROPERTY_MANAGER'), { recordedBy: RECORDER }).ok).toBe(true);
    expect(canDecideApproval('backdate', decider('TENANT_ADMIN'), { recordedBy: RECORDER }).ok).toBe(true);
    expect(canDecideApproval('backdate', decider('ACCOUNTANT'), { recordedBy: RECORDER }).ok).toBe(false);
  });

  it('OQ-106: the person who recorded a payment never approves it', () => {
    const r = canDecideApproval('backdate', decider('PROPERTY_MANAGER', RECORDER), { recordedBy: RECORDER });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('FORBIDDEN');
  });

  it('PAY-07: a reversal is approved by a property manager or tenant admin, never by its requester', () => {
    expect(canDecideApproval('reversal', decider('PROPERTY_MANAGER'), { recordedBy: 'user-requester' }).ok).toBe(true);
    expect(canDecideApproval('reversal', decider('ACCOUNTANT'), { recordedBy: 'user-requester' }).ok).toBe(false);
    expect(
      canDecideApproval('reversal', decider('PROPERTY_MANAGER', 'user-requester'), { recordedBy: 'user-requester' }).ok,
    ).toBe(false);
  });

  it('OQ-07: a payment needing both approvals is released only once each is granted', () => {
    expect(approvalsSatisfied(['cash_limit', 'backdate'], ['cash_limit'])).toBe(false);
    expect(approvalsSatisfied(['cash_limit', 'backdate'], ['backdate'])).toBe(false);
    expect(approvalsSatisfied(['cash_limit', 'backdate'], ['cash_limit', 'backdate'])).toBe(true);
    expect(approvalsSatisfied([], [])).toBe(true);
  });

  it('OQ-07: a rejection needs a reason of 1 to 500 characters after trimming', () => {
    expect(requireReason('  ')).toMatchObject({ ok: false });
    expect(requireReason('x'.repeat(501))).toMatchObject({ ok: false });
    expect(requireReason(' Cheque photo unreadable ')).toEqual({ ok: true, value: 'Cheque photo unreadable' });
  });
});

describe('review m2: money in the approval plan is bigint paise (BR-MNY-01)', () => {
  it('BR-MNY-01: a JavaScript number as the amount or the limit is refused; the API seam converts first', () => {
    const asNumber = (v: number) => v as unknown as bigint;
    const amount = plan({ amountMinor: asNumber(10_000) });
    expect(amount.ok).toBe(false);
    if (!amount.ok) expect(amount.error.code).toBe('VALIDATION_FAILED');
    const limit = plan({ mode: 'cash', recorderRole: 'FRONT_DESK', frontDeskCashLimitMinor: asNumber(2_000_000) });
    expect(limit.ok).toBe(false);
    if (!limit.ok) expect(limit.error.code).toBe('VALIDATION_FAILED');
  });

  it('BR-MNY-01: the largest accepted amount is 2^53-1 paise', () => {
    expect(plan({ amountMinor: 2n ** 53n - 1n }).ok).toBe(true);
  });
});

describe('OQ-393 (R35) the staff a payment awaiting confirmation is told about', () => {
  it('OQ-393: back-dated → property manager or tenant admin; cash limit → accountant; both → each (BR-PAY-06, BR-PAY-07)', () => {
    expect(approverRolesFor(['backdate'])).toEqual(['PROPERTY_MANAGER', 'TENANT_ADMIN']);
    expect(approverRolesFor(['cash_limit'])).toEqual(['ACCOUNTANT']);
    expect(approverRolesFor(['cash_limit', 'backdate'])).toEqual(['ACCOUNTANT', 'PROPERTY_MANAGER', 'TENANT_ADMIN']);
    expect(approverRolesFor([])).toEqual([]);
  });
  it('OQ-393: every role named may decide that approval (the same table canDecideApproval reads)', () => {
    for (const kind of ['backdate', 'cash_limit', 'reversal'] as const)
      for (const role of approverRolesFor([kind]))
        expect(canDecideApproval(kind, { role, userId: 'u2' }, { recordedBy: 'u1' }).ok).toBe(true);
  });
});
