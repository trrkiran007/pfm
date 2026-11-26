import type { Actor, Grant, LocalDate } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import {
  allocationInvoiceOf,
  PaymentService,
  paymentView,
  rolesOnProperty,
  type ReceiptTokenIssuer,
  type RecordOfflinePaymentInput,
} from './payments';
import type { InvoiceLineRow, InvoiceRow, PaymentRow } from './ports';
import { FakeReceivables, META, OTHER_PROPERTY, PROPERTY, TENANT } from './testing';

/**
 * I5 slice 2 application (PAY-04, PAY-06, BR-PAY-04, BR-PAY-06, BR-PAY-07, BR-ACC-01, OQ-07, OQ-105, OQ-106, OQ-114, ADR-0008):
 * the refusals the payment use cases decide before any transaction opens, and the pure mappings the posting transaction uses.
 * The posting itself is proved over PostgreSQL (packages/infrastructure/receivables/test and apps/api/test).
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
const tokens: ReceiptTokenIssuer = {
  issue: async () => ({ hmac: Uint8Array.of(1, 2, 3), hmacKeyVersion: 1, sealed: Uint8Array.of(4), sealKeyVersion: 1 }),
};
const facts = { consumerFacts: async () => ({ memberId: null, activeUnitIds: new Set<string>() }) };

const input = (over: Partial<RecordOfflinePaymentInput> = {}): RecordOfflinePaymentInput => ({
  accountId: ACCOUNT,
  mode: 'cash',
  amountMinor: 50_000n,
  paymentDate: '2026-11-20' as LocalDate,
  reference: null,
  bankName: null,
  allocations: null,
  ...over,
});
const idem = { key: 'k-payment-0001', requestHash: 'h1' };

function service() {
  const fake = new FakeReceivables();
  return { fake, svc: new PaymentService(fake.deps(), tokens, facts) };
}

describe('PAY-04 / BR-ACC-01 who may record an offline payment', () => {
  it('BR-ACC-01: a consumer may not record an offline payment (FORBIDDEN, no transaction)', async () => {
    const { fake, svc } = service();
    const r = await svc.recordOffline(on('CONSUMER'), PROPERTY, input(), idem, META);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('FORBIDDEN');
    expect(fake.txRuns).toBe(0);
  });

  it('BR-ACC-01: an auditor may not record an offline payment (FORBIDDEN, no transaction)', async () => {
    const { fake, svc } = service();
    const r = await svc.recordOffline(on('AUDITOR'), PROPERTY, input(), idem, META);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('FORBIDDEN');
    expect(fake.txRuns).toBe(0);
  });

  it('OQ-105: front desk may not record a mode other than cash (FORBIDDEN, no transaction)', async () => {
    for (const mode of ['bank_transfer', 'upi', 'demand_draft'] as const) {
      const { fake, svc } = service();
      const r = await svc.recordOffline(on('FRONT_DESK'), PROPERTY, input({ mode }), idem, META);
      expect(r.ok, mode).toBe(false);
      if (!r.ok) expect(r.error.code, mode).toBe('FORBIDDEN');
      expect(fake.txRuns, mode).toBe(0);
    }
  });

  it('BR-ACC-01: a role of another property only is NOT_FOUND (audited), never FORBIDDEN', async () => {
    const { fake, svc } = service();
    const other = actor([{ role: 'ACCOUNTANT', propertyId: OTHER_PROPERTY }]);
    const r = await svc.recordOffline(other, PROPERTY, input(), idem, META);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('NOT_FOUND');
    expect(fake.denials.length).toBe(1);
  });

  it('BR-PAY-06: a payment dated in the property-local future is refused (VALIDATION_FAILED, no transaction)', async () => {
    const { fake, svc } = service();
    // The fake clock reads 2026-11-22 10:00 UTC, 15:30 in Asia/Kolkata.
    const r = await svc.recordOffline(
      on('ACCOUNTANT'),
      PROPERTY,
      input({ paymentDate: '2026-11-23' as LocalDate }),
      idem,
      META,
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('VALIDATION_FAILED');
    expect(fake.txRuns).toBe(0);
  });

  it('BR-MNY-01: an amount of zero, a negative amount or one above 2^53-1 paise is refused before any transaction', async () => {
    for (const amountMinor of [0n, -1n, 9_007_199_254_740_992n]) {
      const { fake, svc } = service();
      const r = await svc.recordOffline(on('ACCOUNTANT'), PROPERTY, input({ amountMinor }), idem, META);
      expect(r.ok, String(amountMinor)).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('VALIDATION_FAILED');
      expect(fake.txRuns).toBe(0);
    }
  });

  it('PAY-06: a manual allocation naming an invoice twice, or summing above the payment, is refused before any transaction', async () => {
    const inv = '0195f3a0-0000-7000-8000-0000000000e1';
    for (const allocations of [
      [
        { invoiceId: inv, amountMinor: 10n },
        { invoiceId: inv, amountMinor: 10n },
      ],
      [{ invoiceId: inv, amountMinor: 50_001n }],
      [{ invoiceId: inv, amountMinor: 0n }],
    ]) {
      const { fake, svc } = service();
      const r = await svc.recordOffline(on('ACCOUNTANT'), PROPERTY, input({ allocations }), idem, META);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('VALIDATION_FAILED');
      expect(fake.txRuns).toBe(0);
    }
  });
});

describe('BR-PAY-06 / BR-PAY-07 / OQ-07 decisions', () => {
  it('BR-ACC-01: a consumer, an auditor and front desk may not confirm or reject (FORBIDDEN, no transaction)', async () => {
    for (const role of ['CONSUMER', 'AUDITOR', 'FRONT_DESK'] as const) {
      const { fake, svc } = service();
      const c = await svc.confirm(on(role), PROPERTY, PAYMENT, { version: 1 }, idem, META);
      expect(c.ok, role).toBe(false);
      if (!c.ok) expect(c.error.code, role).toBe('FORBIDDEN');
      const r = await svc.reject(on(role), PROPERTY, PAYMENT, { version: 1, reason: 'Not received' }, META);
      expect(r.ok, role).toBe(false);
      if (!r.ok) expect(r.error.code, role).toBe('FORBIDDEN');
      expect(fake.txRuns, role).toBe(0);
    }
  });

  it('OQ-07: a rejection without a reason, or with more than 500 characters, is refused (VALIDATION_FAILED, no transaction)', async () => {
    for (const reason of ['', '   ', 'x'.repeat(501)]) {
      const { fake, svc } = service();
      const r = await svc.reject(on('ACCOUNTANT'), PROPERTY, PAYMENT, { version: 1, reason }, META);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('VALIDATION_FAILED');
      expect(fake.txRuns).toBe(0);
    }
  });
});

describe('BR-ACC-01 reads', () => {
  it('BR-ACC-01: front desk may not list payments (no payment read in the matrix)', async () => {
    const { svc } = service();
    const r = await svc.list(on('FRONT_DESK'), PROPERTY, { limit: 10 }, {}, META);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('FORBIDDEN');
  });
});

describe('slice 1 note: every role the user holds on the property counts', () => {
  it('OQ-106: the roles on a property are every covering grant: a tenant-wide admin and the property roles', () => {
    const a = actor([
      { role: 'TENANT_ADMIN', propertyId: null },
      { role: 'ACCOUNTANT', propertyId: PROPERTY },
      { role: 'PROPERTY_MANAGER', propertyId: OTHER_PROPERTY },
    ]);
    expect(rolesOnProperty(a, TENANT, PROPERTY).sort()).toEqual(['ACCOUNTANT', 'TENANT_ADMIN']);
    expect(rolesOnProperty(a, TENANT, OTHER_PROPERTY).sort()).toEqual(['PROPERTY_MANAGER', 'TENANT_ADMIN']);
  });
});

describe('OQ-114 / BR-PAY-04 the allocation view of an open invoice', () => {
  const invoice = {
    id: 'inv-1',
    financialYear: 2026,
    sequenceNo: 42,
    dueDate: '2026-12-15',
    totalMinor: 118_000n,
    amountPaidMinor: 10_000n,
  } as unknown as InvoiceRow;
  const line = (over: Partial<InvoiceLineRow>): InvoiceLineRow =>
    ({
      id: 'l',
      invoiceId: 'inv-1',
      position: 1,
      kind: 'charge',
      description: 'x',
      hsnSac: null,
      taxRateBp: 1800n,
      amountMinor: 0n,
      taxMinor: 0n,
      cgstMinor: 0n,
      sgstMinor: 0n,
      ...over,
    }) as InvoiceLineRow;

  it('OQ-114: lines carry amount plus tax, the charge-head priority, and a round-off line has no priority', () => {
    const view = allocationInvoiceOf(invoice, [
      line({ id: 'l1', position: 1, amountMinor: 50_000n, taxMinor: 9_000n, allocationPriority: 2 }),
      line({ id: 'l2', position: 2, amountMinor: 50_000n, taxMinor: 9_000n, allocationPriority: null }),
      line({ id: 'l3', position: 3, kind: 'round_off', amountMinor: 0n, taxMinor: 0n, taxRateBp: 0n }),
    ]);
    expect(view).toEqual({
      invoiceId: 'inv-1',
      numberOrder: 2026_000_042,
      dueDate: '2026-12-15',
      totalMinor: 118_000n,
      settledMinor: 10_000n,
      lines: [
        { lineId: 'l1', kind: 'charge', position: 1, priority: 2, amountMinor: 59_000n },
        { lineId: 'l2', kind: 'charge', position: 2, priority: null, amountMinor: 59_000n },
        { lineId: 'l3', kind: 'round_off', position: 3, priority: null, amountMinor: 0n },
      ],
    });
  });
});

describe('ADR-0008 the payment view', () => {
  it('ADR-0008: a payment view carries ids, paise and states; never a verification token or an HMAC', () => {
    const row = {
      id: PAYMENT,
      accountId: ACCOUNT,
      collectingEntityId: '0195f3a0-0000-7000-8000-0000000000f1',
      channel: 'offline',
      mode: 'cash',
      state: 'success',
      amountMinor: 50_000n,
      paymentDate: '2026-11-20',
      reference: null,
      bankName: null,
      recordedBy: USER,
      cashLimitMinor: 2_000_000n,
      backdateLimitDays: 30,
      manualAllocation: null,
      postedAt: new Date('2026-11-22T10:00:00Z'),
      createdAt: new Date('2026-11-22T10:00:00Z'),
      version: 1,
    } as unknown as PaymentRow;
    const view = paymentView(row, { allocations: [], approvals: [], receipt: null });
    expect(view).toMatchObject({ id: PAYMENT, amountMinor: 50_000, state: 'success', currency: 'INR' });
    expect(JSON.stringify(view)).not.toMatch(/token|hmac/i);
  });
});
