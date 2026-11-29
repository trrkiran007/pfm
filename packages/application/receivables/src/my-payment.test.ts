import type { Actor, Grant, LocalDate } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { consumerMaySeePayment, PaymentService, type ReceiptTokenIssuer } from './payments';
import type { AccountRow, PaymentRow, ReceiptRow, ReceivablesDeps, ReceivablesTx } from './ports';
import { FakeReceivables, META, OTHER_PROPERTY, PROPERTY, TENANT } from './testing';

/**
 * I6 slice 0 application (OQ-183, PAY-01, BR-ACC-01, BR-ACC-02, API-08): the consumer's one payment, `GET /me/payments/{id}`, for
 * the checkout return page. Ownership is decided as the `/me/payments` list decides it (the account of the payment is the
 * consumer's member account or a unit they occupy now); a payment the list could not show is not found, except an online
 * payment of the consumer's own account in any state (the server state after a dismissed checkout). Every refusal is a 404
 * with one denial row (BR-ACC-01). The transaction's reads are stubbed; the queries are proved over PostgreSQL in apps/api/test.
 */
const USER = '0195f3a0-0000-7000-8000-0000000000a1';
const UNIT = '0195f3a0-0000-7000-8000-0000000000b1';
const OTHER_UNIT = '0195f3a0-0000-7000-8000-0000000000b2';
const ACCOUNT = '0195f3a0-0000-7000-8000-0000000000c1';
const OTHER_ACCOUNT = '0195f3a0-0000-7000-8000-0000000000c2';
const PAYMENT = '0195f3a0-0000-7000-8000-0000000000d1';
const RECEIPT = '0195f3a0-0000-7000-8000-0000000000e1';

const actor = (grants: Pick<Grant, 'role' | 'propertyId'>[]): Actor => ({
  userId: USER,
  sessionId: '0195f3a0-0000-7000-8000-0000000000a2',
  isPlatformAdmin: false,
  activeTenantId: TENANT,
  activePropertyId: PROPERTY,
  grants: grants.map((g) => ({ ...g, tenantId: TENANT })),
});
const consumer = actor([{ role: 'CONSUMER', propertyId: PROPERTY }]);
const tokens: ReceiptTokenIssuer = {
  issue: async () => ({ hmac: Uint8Array.of(1), hmacKeyVersion: 1, sealed: Uint8Array.of(2), sealKeyVersion: 1 }),
};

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
    amountMinor: 50_000n,
    paymentDate: '2026-11-20' as LocalDate,
    reference: 'CASH-SYNTH-1',
    bankName: null,
    instrumentUploadKey: null,
    recordedBy: '0195f3a0-0000-7000-8000-0000000000a9',
    cashLimitMinor: 2_000_000n,
    backdateLimitDays: 30,
    manualAllocation: null,
    gatewayOrderId: null,
    gatewayPaymentId: null,
    postedAt: new Date('2026-11-20T10:00:00Z'),
    createdAt: new Date('2026-11-20T10:00:00Z'),
    version: 1,
    ...over,
  }) as PaymentRow;
const online = (state: PaymentRow['state'], posted: boolean) =>
  paymentRow({
    channel: 'online',
    mode: 'online',
    state,
    reference: null,
    recordedBy: null,
    cashLimitMinor: null,
    backdateLimitDays: null,
    gatewayCredentialId: '0195f3a0-0000-7000-8000-0000000000f2',
    gatewayOrderId: 'order_SYNTH0000001',
    gatewayPaymentId: posted ? 'pay_SYNTH0000001' : null,
    purpose: 'invoices',
    openedBy: 'consumer',
    postedAt: posted ? new Date('2026-11-20T10:00:00Z') : null,
  });
const receiptRow = { id: RECEIPT, number: 'RCT/2627/000001', state: 'issued' } as unknown as ReceiptRow;

function harness(stored: PaymentRow | null, opts: { units?: string[]; receipt?: ReceiptRow | null } = {}) {
  const fake = new FakeReceivables();
  const base = fake.deps();
  const accounts: Record<string, AccountRow> = {
    [ACCOUNT]: { id: ACCOUNT, propertyId: PROPERTY, unitId: UNIT, memberId: null } as unknown as AccountRow,
    [OTHER_ACCOUNT]: {
      id: OTHER_ACCOUNT,
      propertyId: PROPERTY,
      unitId: OTHER_UNIT,
      memberId: null,
    } as unknown as AccountRow,
  };
  const reads = { payments: 0 };
  const deps: ReceivablesDeps = {
    ...base,
    uow: {
      ...base.uow,
      run: (scope, fn) =>
        base.uow.run(scope, (tx) =>
          fn({
            ...tx,
            accounts: { ...tx.accounts, get: async (id: string) => accounts[id] ?? null },
            payments: {
              get: async (id: string) => {
                reads.payments += 1;
                return stored && stored.id === id ? stored : null;
              },
              allocationsOf: async () => new Map(),
            },
            receipts: {
              ofPayments: async () =>
                new Map(stored && opts.receipt !== null ? [[stored.id, opts.receipt ?? receiptRow]] : []),
            },
          } as unknown as ReceivablesTx),
        ),
    } as ReceivablesDeps['uow'],
  };
  const facts = {
    consumerFacts: async () => ({ memberId: null, activeUnitIds: new Set<string>(opts.units ?? [UNIT]) }),
  };
  return { fake, reads, svc: new PaymentService(deps, tokens, facts) };
}

describe('OQ-183 GET /me/payments/{paymentId}: the consumer reads one of their own payments', () => {
  it('OQ-183 / BR-ACC-02: a posted payment of the unit the consumer occupies is answered in the consumer shape (no recorder, approvals, limits or gateway ids)', async () => {
    const { fake, svc } = harness(paymentRow());
    const r = await svc.myPayment(consumer, PROPERTY, PAYMENT, META);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toEqual({
      id: PAYMENT,
      propertyId: PROPERTY,
      accountId: ACCOUNT,
      mode: 'cash',
      state: 'success',
      amountMinor: 50_000,
      currency: 'INR',
      paymentDate: '2026-11-20',
      allocations: [],
      receipt: { id: RECEIPT, number: 'RCT/2627/000001', state: 'issued' },
    });
    expect(JSON.stringify(r.value)).not.toMatch(/recordedBy|approval|cashLimit|gateway|order_|pay_|CASH-SYNTH/);
    expect(fake.denials).toHaveLength(0);
  });

  it('OQ-183: an online payment of the consumer’s own account that is not posted yet (a dismissed checkout) is answered with its state', async () => {
    for (const state of ['initiated', 'failed'] as const) {
      const { fake, svc } = harness(online(state, false), { receipt: null });
      const r = await svc.myPayment(consumer, PROPERTY, PAYMENT, META);
      expect(r.ok, state).toBe(true);
      if (r.ok) expect([r.value.state, r.value.mode, r.value.receipt], state).toEqual([state, 'online', null]);
      expect(fake.denials, state).toHaveLength(0);
    }
  });

  it('BR-ACC-01: another unit’s payment, an unknown payment and an offline payment not yet posted are each NOT_FOUND with one denial row', async () => {
    const cases: [string, PaymentRow | null][] = [
      ['another unit', paymentRow({ accountId: OTHER_ACCOUNT })],
      ['unknown', null],
      ['pending offline', paymentRow({ state: 'pending_confirmation', postedAt: null })],
      ['rejected offline', paymentRow({ state: 'rejected', postedAt: null })],
    ];
    for (const [label, stored] of cases) {
      const { fake, svc } = harness(stored, { receipt: null });
      const r = await svc.myPayment(consumer, PROPERTY, PAYMENT, META);
      expect(r.ok, label).toBe(false);
      if (!r.ok) expect(r.error.code, label).toBe('NOT_FOUND');
      expect(fake.denials, label).toHaveLength(1);
    }
  });

  it('BR-ACC-02: a unit the consumer no longer occupies is NOT_FOUND with one denial row', async () => {
    const { fake, svc } = harness(paymentRow(), { units: [] });
    const r = await svc.myPayment(consumer, PROPERTY, PAYMENT, META);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('NOT_FOUND');
    expect(fake.denials).toHaveLength(1);
  });

  it('BR-ACC-02: staff hold no own-scope payment under /me: an accountant naming a unit’s payment is NOT_FOUND with one denial row, as the list shows them nothing', async () => {
    const { fake, svc } = harness(paymentRow(), { units: [] });
    const r = await svc.myPayment(actor([{ role: 'ACCOUNTANT', propertyId: PROPERTY }]), PROPERTY, PAYMENT, META);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('NOT_FOUND');
    expect(fake.denials).toHaveLength(1);
  });

  it('BR-ACC-01: a consumer of another property only is NOT_FOUND with one denial row and opens no transaction', async () => {
    const { fake, reads, svc } = harness(paymentRow());
    const r = await svc.myPayment(actor([{ role: 'CONSUMER', propertyId: OTHER_PROPERTY }]), PROPERTY, PAYMENT, META);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('NOT_FOUND');
    expect(fake.denials).toHaveLength(1);
    expect(fake.txRuns).toBe(0);
    expect(reads.payments).toBe(0);
  });
});

describe('OQ-183 which of the consumer’s payments the single read shows', () => {
  it('OQ-183: every posted payment (the list’s rule) and every online payment; never an offline payment before it posts', () => {
    const posted = new Date('2026-11-20T10:00:00Z');
    expect(consumerMaySeePayment({ channel: 'offline', postedAt: posted })).toBe(true);
    expect(consumerMaySeePayment({ channel: 'online', postedAt: posted })).toBe(true);
    expect(consumerMaySeePayment({ channel: 'online', postedAt: null })).toBe(true);
    expect(consumerMaySeePayment({ channel: 'offline', postedAt: null })).toBe(false);
  });
});
