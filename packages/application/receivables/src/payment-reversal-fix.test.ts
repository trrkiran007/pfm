import type { Actor, LocalDate } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { CollectingEntityService } from './collecting-entity-service';
import { enterReversalGate, postReversal } from './payment-reversal';
import type { PostingContext, PostingGate } from './posting';
import type { AccountRow, PaymentRow, ReceivablesTx, ReversalRequestRow } from './ports';
import { BANK, FakeReceivables, META, PROPERTY, TENANT, TODAY } from './testing';

/**
 * I5 slice 5 fix pass, application (OQ-155, OQ-67, OQ-04, PAY-07, RCT-06, BR-PAY-08, BR-MNY-03; ADR-0015 addendum E): a reversal
 * approval is a money write like any other. It enters the full posting gate (a pending collecting-entity change is
 * ENTITY_CHANGE_PENDING) and posts only under the entity the payment was recorded with (another entity in force is INVALID_STATE
 * entity_changed); a waiting reversal request blocks a change (ENTITY_CHANGE_BLOCKED, blocker reversal_pending). The receipt is
 * read and checked before any money moves (architect m4). The postings themselves are proved over PostgreSQL.
 */
const ADMIN: Actor = {
  userId: '0195f3a0-0000-7000-8000-0000000000a1',
  sessionId: '0195f3a0-0000-7000-8000-0000000000a2',
  isPlatformAdmin: false,
  activeTenantId: TENANT,
  activePropertyId: PROPERTY,
  grants: [{ role: 'TENANT_ADMIN', tenantId: TENANT, propertyId: null }],
};
const ACCOUNT = '0195f3a0-0000-7000-8000-0000000000c1';
const PAYMENT = '0195f3a0-0000-7000-8000-0000000000d1';

const paymentOf = (collectingEntityId: string): PaymentRow =>
  ({
    id: PAYMENT,
    tenantId: TENANT,
    propertyId: PROPERTY,
    accountId: ACCOUNT,
    collectingEntityId,
    channel: 'offline',
    mode: 'cash',
    state: 'success',
    amountMinor: 118_000n,
    paymentDate: TODAY,
    postedAt: new Date('2026-11-20T10:00:00Z'),
    createdAt: new Date('2026-11-20T10:00:00Z'),
    version: 1,
  }) as PaymentRow;

const scope = { tenantId: TENANT, propertyId: PROPERTY, userId: ADMIN.userId };
const gateCtx = (fake: FakeReceivables) => ({ timezone: 'Asia/Kolkata', clock: fake.deps().clock });

describe('OQ-155 the reversal approval enters the full posting gate', () => {
  it('OQ-155: with the payment’s own entity in force the gate is entered under it (today, the settings)', async () => {
    const fake = new FakeReceivables();
    const e1 = fake.seedEntity({ from: '2024-04-01' as LocalDate });
    const gate = await fake.deps().uow.run(scope, (tx) => enterReversalGate(tx, gateCtx(fake), paymentOf(e1.id)));
    expect([gate.entity.id, gate.today]).toEqual([e1.id, TODAY]);
  });

  it('OQ-155 / OQ-67: a collecting-entity change scheduled for tomorrow refuses the approval with ENTITY_CHANGE_PENDING', async () => {
    const fake = new FakeReceivables();
    const e1 = fake.seedEntity({ from: '2024-04-01' as LocalDate, to: '2026-11-23' as LocalDate });
    fake.seedEntity({ from: '2026-11-23' as LocalDate });
    await expect(
      fake.deps().uow.run(scope, (tx) => enterReversalGate(tx, gateCtx(fake), paymentOf(e1.id))),
    ).rejects.toMatchObject({ error: { code: 'ENTITY_CHANGE_PENDING' } });
  });

  it('OQ-155: once another entity is in force the approval is INVALID_STATE entity_changed', async () => {
    const fake = new FakeReceivables();
    const e1 = fake.seedEntity({ from: '2024-04-01' as LocalDate, to: TODAY });
    fake.seedEntity({ from: TODAY });
    await expect(
      fake.deps().uow.run(scope, (tx) => enterReversalGate(tx, gateCtx(fake), paymentOf(e1.id))),
    ).rejects.toMatchObject({ error: { code: 'INVALID_STATE', details: [{ reason: 'entity_changed' }] } });
  });
});

describe('OQ-155 / OQ-04 a waiting reversal request blocks a collecting-entity change', () => {
  it('OQ-155: a change is ENTITY_CHANGE_BLOCKED with the blocker reversal_pending, nothing written; none waiting, it is scheduled', async () => {
    const fake = new FakeReceivables();
    const old = fake.seedEntity({ from: '2024-04-01' as LocalDate });
    fake.state.pendingReversals = 1;
    const svc = new CollectingEntityService(fake.deps());
    const change = (key: string) =>
      svc.create(
        ADMIN,
        PROPERTY,
        {
          legalName: 'Successor Trust',
          taxRegistration: '29ABCDE1234F1Z5',
          bank: { ...BANK },
          replacesEntityId: old.id,
          replacesVersion: old.version,
          idempotency: { key, requestHash: `h-${key}` },
        },
        META,
      );
    const before = fake.state.writes;
    const blocked = await change('k-change-blocked');
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.error.code).toBe('ENTITY_CHANGE_BLOCKED');
      expect(blocked.error.details).toEqual([{ blockers: ['reversal_pending'] }]);
    }
    expect(fake.state.writes).toBe(before);
    fake.state.pendingReversals = 0;
    expect((await change('k-change-free')).ok).toBe(true);
  });
});

describe('architect m4 / BR-PAY-08 the receipt is read and checked before any money moves', () => {
  it('BR-PAY-08: a payment without a receipt is INVALID_STATE before any allocation, lot, credit, invoice or ledger is read or written', async () => {
    const fake = new FakeReceivables();
    const e1 = fake.seedEntity({ from: '2024-04-01' as LocalDate });
    const touched: string[] = [];
    const recording = <T extends object>(name: string): T =>
      new Proxy({} as T, {
        get: (_t, prop) => {
          if (prop === 'then') return undefined;
          return async () => {
            touched.push(`${name}.${String(prop)}`);
            return new Map();
          };
        },
      });
    const deps = fake.deps();
    const ctx: PostingContext = {
      tenantId: TENANT,
      propertyId: PROPERTY,
      timezone: 'Asia/Kolkata',
      actor: ADMIN,
      meta: META,
      ids: deps.ids,
      clock: deps.clock,
    };
    const request: ReversalRequestRow = {
      id: '0195f3a0-0000-7000-8000-0000000000d2',
      paymentId: PAYMENT,
      reason: 'Entered twice',
      requestedBy: '0195f3a0-0000-7000-8000-0000000000a9',
      requestedAt: new Date('2026-11-22T09:00:00Z'),
      decision: 'approved',
      decisionReason: null,
      decidedBy: ADMIN.userId,
      decidedAt: new Date('2026-11-22T10:00:00Z'),
      version: 2,
    };
    const account = { id: ACCOUNT, ledgerSeq: 2, balanceMinor: 0n, advanceBalanceMinor: 0n, version: 2 } as AccountRow;
    const outcome = await deps.uow
      .run(scope, async (tx) => {
        const gate: PostingGate = await enterReversalGate(tx, gateCtx(fake), paymentOf(e1.id));
        const stub: ReceivablesTx = {
          ...tx,
          payments: recording('payments'),
          credit: recording('credit'),
          invoices: recording('invoices'),
          ledger: recording('ledger'),
          accounts: recording('accounts'),
          receipts: {
            ...recording<ReceivablesTx['receipts']>('receipts'),
            ofPayments: async () => {
              touched.push('receipts.ofPayments');
              return new Map();
            },
          } as ReceivablesTx['receipts'],
        };
        return postReversal(stub, ctx, gate, paymentOf(e1.id), account, request);
      })
      .then(
        () => null,
        (e: unknown) => e as { error?: { code: string; message: string } },
      );
    expect(outcome?.error?.code).toBe('INVALID_STATE');
    expect(outcome?.error?.message).toContain('receipt');
    expect(touched).toEqual(['receipts.ofPayments']);
  });
});
