import type { TenantRole } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { blockersOfChange } from './collecting-entity';
import { canDecideApproval } from './payment-approvals';
import { decisionTransition, UNSETTLED_PAYMENT_STATES } from './payment-machine';
import { decidableApprovals } from './payment-posting';

/**
 * I5 slice 2 fix pass (pure): OQ-122 (a tenant admin may reject, never confirm, a cash-limit approval), architect m9 (the
 * decision path dispatches on the payment's channel and mode) and architect M3 (an unsettled payment blocks an entity change).
 */
const RECORDER = 'user-recorder';
const DECIDER = 'user-decider';

describe('OQ-122 / BR-PAY-07 who may reject a cash-limit approval', () => {
  const decide = (roles: TenantRole[], decision: 'approve' | 'reject', deciderId = DECIDER) =>
    decidableApprovals({
      pending: ['cash_limit'],
      deciderRoles: roles,
      deciderId,
      recordedBy: RECORDER,
      decision,
    });

  it('OQ-122: a tenant admin may reject a cash-limit approval', () => {
    const r = decide(['TENANT_ADMIN'], 'reject');
    expect(r.ok && r.value).toEqual(['cash_limit']);
    expect(
      canDecideApproval('cash_limit', { role: 'TENANT_ADMIN', userId: DECIDER }, { recordedBy: RECORDER }, 'reject').ok,
    ).toBe(true);
  });

  it('OQ-122: a tenant admin still may not confirm a cash-limit approval; only an accountant confirms it', () => {
    const r = decide(['TENANT_ADMIN'], 'approve');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('FORBIDDEN');
    expect(decide(['ACCOUNTANT'], 'approve').ok).toBe(true);
  });

  it('OQ-122: an accountant rejects; a property manager, front desk and an auditor do not (FORBIDDEN)', () => {
    expect(decide(['ACCOUNTANT'], 'reject').ok).toBe(true);
    for (const role of ['PROPERTY_MANAGER', 'FRONT_DESK', 'AUDITOR'] as const) {
      const r = decide([role], 'reject');
      expect(r.ok, role).toBe(false);
      if (!r.ok) expect(r.error.code, role).toBe('FORBIDDEN');
    }
  });

  it('OQ-122 / OQ-106: the recorder never rejects, even as a tenant admin', () => {
    const r = decide(['TENANT_ADMIN'], 'reject', RECORDER);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('FORBIDDEN');
  });

  it('OQ-122: back-dating rejection keeps its approvers (property manager or tenant admin)', () => {
    const r = decidableApprovals({
      pending: ['backdate'],
      deciderRoles: ['PROPERTY_MANAGER'],
      deciderId: DECIDER,
      recordedBy: RECORDER,
      decision: 'reject',
    });
    expect(r.ok && r.value).toEqual(['backdate']);
  });
});

describe('architect m9 / ADR-0011 the decision path dispatches on channel and mode', () => {
  it('ADR-0011: an offline non-cheque payment waiting for confirmation moves to success on confirm and rejected on reject', () => {
    for (const mode of ['cash', 'bank_transfer', 'upi', 'demand_draft'] as const) {
      expect(decisionTransition({ channel: 'offline', mode, state: 'pending_confirmation' }, 'confirm')).toEqual({
        ok: true,
        value: 'success',
      });
      expect(decisionTransition({ channel: 'offline', mode, state: 'pending_confirmation' }, 'reject')).toEqual({
        ok: true,
        value: 'rejected',
      });
    }
  });

  it('ADR-0011: a decided offline payment is INVALID_STATE', () => {
    for (const state of ['success', 'rejected', 'reversed'] as const) {
      const r = decisionTransition({ channel: 'offline', mode: 'cash', state }, 'confirm');
      expect(r.ok, state).toBe(false);
      if (!r.ok) expect(r.error.code, state).toBe('INVALID_STATE');
    }
  });

  it('m9: a cheque and an online payment are not decided on this path in slice 2 (INVALID_STATE, never success)', () => {
    const cheque = decisionTransition({ channel: 'offline', mode: 'cheque', state: 'pending_confirmation' }, 'confirm');
    expect(cheque.ok).toBe(false);
    if (!cheque.ok) expect(cheque.error.code).toBe('INVALID_STATE');
    const online = decisionTransition({ channel: 'online', mode: 'online', state: 'initiated' }, 'confirm');
    expect(online.ok).toBe(false);
    if (!online.ok) expect(online.error.code).toBe('INVALID_STATE');
  });
});

describe('architect M3 / OQ-67 an unsettled payment blocks a collecting-entity change', () => {
  it('M3: the unsettled states are pending_confirmation and the later received, deposited and initiated', () => {
    expect([...UNSETTLED_PAYMENT_STATES].sort()).toEqual([
      'deposited',
      'initiated',
      'pending_confirmation',
      'received',
    ]);
  });

  it('M3: a payment in an unsettled state is a blocker of its own', () => {
    expect(
      blockersOfChange({ accountsWithBalance: 0, accountsWithAdvance: 0, unfinishedRuns: 0, unsettledPayments: 1 }),
    ).toEqual(['unsettled_payment']);
    expect(
      blockersOfChange({ accountsWithBalance: 0, accountsWithAdvance: 0, unfinishedRuns: 0, unsettledPayments: 0 }),
    ).toEqual([]);
  });
});
