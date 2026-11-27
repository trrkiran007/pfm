import type { Actor, Grant } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { PAYMENT_REVERSED } from './events';
import { PaymentService, paymentView, receiptView, type ReceiptTokenIssuer } from './payments';
import type { PaymentRow, ReceiptRow, ReversalRequestRow } from './ports';
import { FakeReceivables, META, PROPERTY, TENANT } from './testing';

/**
 * I5 slice 5 application (PAY-07, OQ-07, RCT-06, BR-ACC-01, ADR-0008, ADR-0011): the refusals the reversal use cases decide before
 * any transaction opens (the BRD matrix: an accountant or a tenant administrator requests; a property manager or a tenant
 * administrator decides; front desk, auditor and consumer do neither), the reason and version rules, the views of a payment's
 * reversal requests and of a cancelled receipt's cause, and the event name. The postings themselves are proved over PostgreSQL
 * (packages/infrastructure/receivables/test and apps/api/test).
 */
const USER = '0195f3a0-0000-7000-8000-0000000000a1';
const actor = (grants: Pick<Grant, 'role' | 'propertyId'>[], userId = USER): Actor => ({
  userId,
  sessionId: '0195f3a0-0000-7000-8000-0000000000a2',
  isPlatformAdmin: false,
  activeTenantId: TENANT,
  activePropertyId: PROPERTY,
  grants: grants.map((g) => ({ ...g, tenantId: TENANT })),
});
const on = (role: Grant['role']) => actor([{ role, propertyId: role === 'TENANT_ADMIN' ? null : PROPERTY }]);

const ACCOUNT = '0195f3a0-0000-7000-8000-0000000000c1';
const PAYMENT = '0195f3a0-0000-7000-8000-0000000000d1';
const REQUEST = '0195f3a0-0000-7000-8000-0000000000d2';
const tokens: ReceiptTokenIssuer = {
  issue: async () => ({ hmac: Uint8Array.of(1), hmacKeyVersion: 1, sealed: Uint8Array.of(2), sealKeyVersion: 1 }),
};
const facts = { consumerFacts: async () => ({ memberId: null, activeUnitIds: new Set<string>() }) };
const idem = { key: 'k-reversal-0001', requestHash: 'h1' };

function service() {
  const fake = new FakeReceivables();
  return { fake, svc: new PaymentService(fake.deps(), tokens, facts) };
}

describe('PAY-07 requesting a reversal: the refusals before any transaction', () => {
  it('PAY-07: a property manager, front desk, auditor or consumer may not request a reversal (FORBIDDEN, no transaction)', async () => {
    for (const role of ['PROPERTY_MANAGER', 'FRONT_DESK', 'AUDITOR', 'CONSUMER'] as const) {
      const { fake, svc } = service();
      const r = await svc.requestReversal(on(role), PROPERTY, PAYMENT, { reason: 'Entered twice' }, idem, META);
      expect(r.ok, role).toBe(false);
      if (!r.ok) expect(r.error.code, role).toBe('FORBIDDEN');
      expect(fake.txRuns, role).toBe(0);
    }
  });

  it('PAY-07: the reason is 1 to 500 characters after trimming (VALIDATION_FAILED on reason, no transaction)', async () => {
    for (const reason of [undefined, null, '', '   ', 'x'.repeat(501), 42]) {
      const { fake, svc } = service();
      const r = await svc.requestReversal(on('ACCOUNTANT'), PROPERTY, PAYMENT, { reason }, idem, META);
      expect(r.ok, String(reason)).toBe(false);
      if (!r.ok) {
        expect(r.error.code).toBe('VALIDATION_FAILED');
        expect(JSON.stringify(r.error.details)).toContain('reason');
      }
      expect(fake.txRuns).toBe(0);
    }
  });
});

describe('PAY-07 deciding a reversal: the refusals before any transaction', () => {
  it('PAY-07: an accountant, front desk, auditor or consumer may not approve or reject (FORBIDDEN, no transaction)', async () => {
    for (const role of ['ACCOUNTANT', 'FRONT_DESK', 'AUDITOR', 'CONSUMER'] as const) {
      const { fake, svc } = service();
      const a = await svc.approveReversal(on(role), PROPERTY, PAYMENT, REQUEST, { version: 1 }, idem, META);
      const j = await svc.rejectReversal(on(role), PROPERTY, PAYMENT, REQUEST, { version: 1, reason: 'No' }, META);
      for (const r of [a, j]) {
        expect(r.ok, role).toBe(false);
        if (!r.ok) expect(r.error.code, role).toBe('FORBIDDEN');
      }
      expect(fake.txRuns, role).toBe(0);
    }
  });

  it('OQ-07: a rejection needs a reason of 1 to 500 characters (VALIDATION_FAILED, no transaction)', async () => {
    for (const reason of [undefined, '', ' ', 'y'.repeat(501)]) {
      const { fake, svc } = service();
      const r = await svc.rejectReversal(
        on('PROPERTY_MANAGER'),
        PROPERTY,
        PAYMENT,
        REQUEST,
        { version: 1, reason },
        META,
      );
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('VALIDATION_FAILED');
      expect(fake.txRuns).toBe(0);
    }
  });

  it('CLAUDE.md section 8: a version that is not a positive whole number is VALIDATION_FAILED (no transaction)', async () => {
    for (const version of [0, -1, 1.5, Number.NaN]) {
      const { fake, svc } = service();
      const a = await svc.approveReversal(on('PROPERTY_MANAGER'), PROPERTY, PAYMENT, REQUEST, { version }, idem, META);
      expect(a.ok).toBe(false);
      if (!a.ok) expect(a.error.code).toBe('VALIDATION_FAILED');
      expect(fake.txRuns).toBe(0);
    }
  });
});

const paymentRow = (over: Partial<PaymentRow> = {}): PaymentRow =>
  ({
    id: PAYMENT,
    tenantId: TENANT,
    propertyId: PROPERTY,
    accountId: ACCOUNT,
    collectingEntityId: '0195f3a0-0000-7000-8000-0000000000f1',
    channel: 'offline',
    mode: 'cash',
    state: 'success',
    amountMinor: 150_000n,
    paymentDate: '2026-11-20',
    reference: null,
    bankName: null,
    instrumentUploadKey: null,
    recordedBy: USER,
    cashLimitMinor: 2_000_000n,
    backdateLimitDays: 30,
    manualAllocation: null,
    postedAt: new Date('2026-11-20T10:00:00Z'),
    createdAt: new Date('2026-11-20T10:00:00Z'),
    version: 1,
    ...over,
  }) as PaymentRow;

const requestRow = (over: Partial<ReversalRequestRow> = {}): ReversalRequestRow => ({
  id: REQUEST,
  paymentId: PAYMENT,
  reason: 'Entered twice',
  requestedBy: USER,
  requestedAt: new Date('2026-11-27T10:00:00Z'),
  decision: null,
  decisionReason: null,
  decidedBy: null,
  decidedAt: null,
  version: 1,
  ...over,
});

describe('PAY-07 / ADR-0008 the payment view shows its reversal requests and their decisions', () => {
  it('PAY-07: each request with its state, reason, requester, decider, decision reason and version, oldest first', () => {
    const DECIDER = '0195f3a0-0000-7000-8000-0000000000a9';
    const view = paymentView(paymentRow({ state: 'reversed' }), {
      allocations: [],
      approvals: [],
      receipt: null,
      reversalRequests: [
        requestRow({
          id: 'q1',
          decision: 'rejected',
          decisionReason: 'Not a duplicate',
          decidedBy: DECIDER,
          decidedAt: new Date('2026-11-27T11:00:00Z'),
          version: 2,
        }),
        requestRow({ id: 'q2', decision: 'approved', decidedBy: DECIDER, decidedAt: new Date('2026-11-27T12:00:00Z') }),
      ],
    });
    expect(view.reversalRequests).toEqual([
      {
        id: 'q1',
        state: 'rejected',
        reason: 'Entered twice',
        requestedBy: USER,
        requestedAt: '2026-11-27T10:00:00.000Z',
        decidedBy: DECIDER,
        decidedAt: '2026-11-27T11:00:00.000Z',
        decisionReason: 'Not a duplicate',
        version: 2,
      },
      {
        id: 'q2',
        state: 'approved',
        reason: 'Entered twice',
        requestedBy: USER,
        requestedAt: '2026-11-27T10:00:00.000Z',
        decidedBy: DECIDER,
        decidedAt: '2026-11-27T12:00:00.000Z',
        decisionReason: null,
        version: 1,
      },
    ]);
    expect([view.allocatedMinor, view.advanceMinor]).toEqual([0, 0]);
  });

  it('PAY-07: a pending request is state pending; a payment with none lists none', () => {
    const pending = paymentView(paymentRow(), {
      allocations: [],
      approvals: [],
      receipt: null,
      reversalRequests: [requestRow()],
    });
    expect(pending.reversalRequests.map((r) => r.state)).toEqual(['pending']);
    expect(paymentView(paymentRow(), { allocations: [], approvals: [], receipt: null }).reversalRequests).toEqual([]);
  });
});

describe('RCT-06 a cancelled receipt names its cause', () => {
  const receipt = (state: ReceiptRow['state'], paymentState: ReceiptRow['paymentState']): ReceiptRow =>
    ({
      id: 'r',
      tenantId: TENANT,
      propertyId: PROPERTY,
      paymentId: PAYMENT,
      accountId: ACCOUNT,
      collectingEntityId: 'e',
      numberSeriesId: 's',
      sequenceNo: 1,
      number: 'RCT/2627/000001',
      financialYear: 2026,
      state,
      amountMinor: 150_000n,
      issueDate: '2026-11-20',
      issuedAt: new Date('2026-11-20T10:00:00Z'),
      tokenHmac: Uint8Array.of(1),
      tokenHmacKeyVersion: 1,
      paymentDate: '2026-11-20',
      paymentState,
      createdAt: new Date('2026-11-20T10:00:00Z'),
      version: 2,
    }) as ReceiptRow;

  it('RCT-06: payment_reversed for a reversed payment, cheque_bounced for a bounced cheque, none otherwise; the number is kept', () => {
    expect(receiptView(receipt('cancelled', 'reversed'))).toMatchObject({
      watermark: 'cancelled',
      cancelledCause: 'payment_reversed',
      number: 'RCT/2627/000001',
    });
    expect(receiptView(receipt('cancelled', 'bounced')).cancelledCause).toBe('cheque_bounced');
    expect(receiptView(receipt('issued', 'success')).cancelledCause).toBeNull();
  });
});

describe('PAY-07 the event', () => {
  it('PAY-07: the reversal leaves as receivables.payment.reversed.v1', () => {
    expect(PAYMENT_REVERSED).toBe('receivables.payment.reversed.v1');
  });
});
