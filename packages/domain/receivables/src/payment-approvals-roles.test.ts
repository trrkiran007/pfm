import { describe, expect, it } from 'vitest';
import { parseLocalDate, type TenantRole } from '@propsquare/shared-kernel';
import { canDecideApproval, planOfflinePayment, plannedRecorderRole } from './payment-approvals';

/**
 * I5 slice 1 review m1 (BR-PAY-06, BR-PAY-07, OQ-105, OQ-106): the approval plan uses the recorder's highest-ranked role on the
 * property (RoleRank in the shared kernel), so a user holding FRONT_DESK and ACCOUNTANT is planned as ACCOUNTANT. The recorder
 * still never approves their own payment. Synthetic dates and ids only.
 */
const TODAY = parseLocalDate('2026-12-10');
const LIMIT = 2_000_000;
const plan = (recorderRole: TenantRole | readonly TenantRole[], mode: 'cash' | 'cheque', amountMinor: number) =>
  planOfflinePayment({
    mode,
    recorderRole,
    amountMinor: BigInt(amountMinor),
    paymentDate: TODAY,
    today: TODAY,
    frontDeskCashLimitMinor: BigInt(LIMIT),
    backdateLimitDays: 30,
  });

describe('m1 the approval plan takes the highest-ranked role (RoleRank)', () => {
  it('OQ-105: a recorder holding FRONT_DESK and ACCOUNTANT is planned as ACCOUNTANT', () => {
    expect(plannedRecorderRole(['FRONT_DESK', 'ACCOUNTANT'])).toBe('ACCOUNTANT');
    expect(plannedRecorderRole(['ACCOUNTANT', 'FRONT_DESK'])).toBe('ACCOUNTANT');
  });

  it('BR-PAY-07: front-desk-and-accountant cash above the front-desk limit needs no cash-limit approval', () => {
    const r = plan(['FRONT_DESK', 'ACCOUNTANT'], 'cash', LIMIT + 1);
    expect(r).toEqual({ ok: true, value: { approvals: [], initialState: 'success' } });
  });

  it('OQ-105: front-desk-and-accountant may record a cheque (front desk alone may not)', () => {
    expect(plan(['FRONT_DESK', 'ACCOUNTANT'], 'cheque', 10_000)).toEqual({
      ok: true,
      value: { approvals: [], initialState: 'received' },
    });
    const alone = plan(['FRONT_DESK'], 'cheque', 10_000);
    expect(alone.ok).toBe(false);
    if (!alone.ok) expect(alone.error.code).toBe('FORBIDDEN');
  });

  it('OQ-105: on a rank tie the more restricted role is planned (FRONT_DESK with AUDITOR stays FRONT_DESK)', () => {
    expect(plannedRecorderRole(['AUDITOR', 'FRONT_DESK'])).toBe('FRONT_DESK');
    expect(plannedRecorderRole(['FRONT_DESK', 'AUDITOR'])).toBe('FRONT_DESK');
    const r = plan(['AUDITOR', 'FRONT_DESK'], 'cash', LIMIT + 1);
    expect(r.ok && r.value.approvals).toEqual(['cash_limit']);
  });

  it('PAY-04: a recorder with no role is refused (VALIDATION_FAILED)', () => {
    const r = plan([], 'cash', 100);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('VALIDATION_FAILED');
  });

  it('OQ-106: a front-desk-and-accountant recorder never approves their own cash-limit payment', () => {
    const recorder = 'user-dual-role';
    const r = canDecideApproval('cash_limit', { role: 'ACCOUNTANT', userId: recorder }, { recordedBy: recorder });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('FORBIDDEN');
  });
});
