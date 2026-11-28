import type { CollectionPaymentFact } from '@propsquare/domain-receivables';
import type { Actor, Grant, LocalDate } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { NUMBER_LOOKUPS_PER_MINUTE } from './invoices';
import { DAILY_COLLECTIONS_PER_MINUTE, DailyCollectionsService } from './daily-collections';
import { PaymentService } from './payments';
import type { ReceiptFilter, ReceiptRow, ReceivablesDeps, ReceivablesTx, ReceivablesUnitOfWork } from './ports';
import { FakeReceivables, META, OTHER_PROPERTY, PROPERTY, TENANT } from './testing';

/**
 * I5 slice 7, application (PAY-10, OQ-99, ADR-0008 A1, OQ-116, RCT-02, BR-ACC-01, BR-MNY-06, NFR-07): the daily collection
 * summary reads the day's payment facts in one transaction under the property's scope, the date defaulting to today in the
 * property's time zone; the collectors' display names come from identity's published query in one batched call after the
 * transaction has closed; the permission is the BRD matrix row "Payments" read (tenant admin, property manager, accountant,
 * auditor; front desk holds only create there). The receipt number filter is the invoice one: staff read only, limited per
 * user, passed to the list as an exact match. The SQL behind the ports is proved over PostgreSQL (infrastructure and API).
 */
const USER = '0195f3a0-0000-7000-8000-0000000000a1';
const OTHER_STAFF = '0195f3a0-0000-7000-8000-0000000000a3';
const actor = (role: Grant['role'], propertyId: string | null = PROPERTY): Actor => ({
  userId: USER,
  sessionId: '0195f3a0-0000-7000-8000-0000000000a2',
  isPlatformAdmin: false,
  activeTenantId: TENANT,
  activePropertyId: propertyId,
  grants: [{ role, tenantId: TENANT, propertyId: role === 'TENANT_ADMIN' ? null : propertyId }],
});
const ist = (wall: string) => new Date(`${wall}+05:30`);
let serial = 0;
const pid = () => `0195f3a0-0000-7000-8000-${String(++serial).padStart(12, '0')}`;

const cash = (over: Partial<CollectionPaymentFact> = {}): CollectionPaymentFact => ({
  paymentId: pid(),
  channel: 'offline',
  mode: 'cash',
  state: 'success',
  amountMinor: 50_000n,
  recordedBy: USER,
  recordedAt: ist('2026-11-22T10:00:00'),
  receipt: { issueDate: '2026-11-22' as LocalDate, cancelledAt: null },
  ...over,
});

interface Calls {
  txOpen: boolean;
  runs: number;
  reads: { date: string; timeZone: string }[];
  names: { tenantId: string; userIds: string[]; txOpen: boolean }[];
  limiter: { key: string; limit: number; window: number }[];
  pages: ReceiptFilter[];
}

function world(opts: { facts?: CollectionPaymentFact[]; allowed?: boolean; now?: Date } = {}) {
  const fake = new FakeReceivables();
  const calls: Calls = { txOpen: false, runs: 0, reads: [], names: [], limiter: [], pages: [] };
  const tx = {
    collections: {
      dayFacts: async (date: string, timeZone: string) => {
        calls.reads.push({ date, timeZone });
        return opts.facts ?? [];
      },
    },
    receipts: {
      page: async (_request: unknown, filter: ReceiptFilter) => {
        calls.pages.push(filter);
        return { items: [] as ReceiptRow[], nextCursor: null };
      },
    },
  } as unknown as ReceivablesTx;
  const uow = {
    ...fake.uow,
    run: async <T>(_scope: unknown, fn: (t: ReceivablesTx) => Promise<T>): Promise<T> => {
      calls.runs += 1;
      calls.txOpen = true;
      try {
        return await fn(tx);
      } finally {
        calls.txOpen = false;
      }
    },
  } as unknown as ReceivablesUnitOfWork;
  const deps: ReceivablesDeps = {
    ...fake.deps(),
    uow,
    clock: { now: () => opts.now ?? new Date('2026-11-22T10:00:00Z') },
    numberLookups: {
      hit: async (key: string, limit: number, window: number) => {
        calls.limiter.push({ key, limit, window });
        return { allowed: opts.allowed ?? true };
      },
    },
  };
  const names = {
    collectorNames: async (tenantId: string, userIds: readonly string[]) => {
      calls.names.push({ tenantId, userIds: [...userIds], txOpen: calls.txOpen });
      return new Map(userIds.filter((u) => u === USER).map((u) => [u, 'Synthetic Accountant'] as const));
    },
  };
  const svc = new DailyCollectionsService(deps, names);
  const payments = new PaymentService(
    deps,
    { issue: async () => ({ hmac: Uint8Array.of(1), hmacKeyVersion: 1, sealed: Uint8Array.of(2), sealKeyVersion: 1 }) },
    { consumerFacts: async () => ({ memberId: null, activeUnitIds: new Set<string>() }) },
  );
  return { fake, calls, svc, payments };
}

describe('PAY-10 GET .../collections/daily (application)', () => {
  it('PAY-10: answers the day in integer minor units with the currency, the property time zone and the totals', async () => {
    const w = world({
      facts: [
        cash({ amountMinor: 10_000n }),
        cash({ mode: 'upi', recordedBy: OTHER_STAFF, amountMinor: 20_000n }),
        cash({ channel: 'online', mode: 'online', recordedBy: null, amountMinor: 30_000n }),
      ],
    });
    const r = await w.svc.summary(actor('ACCOUNTANT'), PROPERTY, { date: '2026-11-22' as LocalDate }, META);
    expect(r.ok, JSON.stringify(r)).toBe(true);
    if (!r.ok) return;
    expect(r.value).toMatchObject({
      propertyId: PROPERTY,
      date: '2026-11-22',
      timezone: 'Asia/Kolkata',
      currency: 'INR',
      totals: {
        collected: { count: 3, amountMinor: 60_000 },
        reversed: { count: 0, amountMinor: 0 },
        netMinor: 60_000,
        pending: { count: 0, amountMinor: 0 },
      },
    });
    expect(typeof r.value.totals.collected.amountMinor).toBe('number');
    expect(r.value.byMode.map((m) => m.mode)).toEqual([
      'cash',
      'cheque',
      'bank_transfer',
      'upi',
      'demand_draft',
      'online',
    ]);
    expect(r.value.cells).toHaveLength(3);
    expect(w.calls.reads).toEqual([{ date: '2026-11-22', timeZone: 'Asia/Kolkata' }]);
    expect(w.calls.runs).toBe(1);
  });

  it('PAY-10: collectors carry the user id and the display name read in one batched call after the transaction; the gateway has no user', async () => {
    const w = world({
      facts: [
        cash(),
        cash({ recordedBy: OTHER_STAFF }),
        cash({ recordedBy: OTHER_STAFF, mode: 'upi' }),
        cash({ channel: 'online', mode: 'online', recordedBy: USER }),
      ],
    });
    const r = await w.svc.summary(actor('PROPERTY_MANAGER'), PROPERTY, {}, META);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(w.calls.names).toEqual([{ tenantId: TENANT, userIds: [USER, OTHER_STAFF].sort(), txOpen: false }]);
    expect(r.value.byCollector.map((c) => c.collector)).toEqual(
      [
        { kind: 'staff', userId: USER, displayName: 'Synthetic Accountant' },
        { kind: 'staff', userId: OTHER_STAFF, displayName: null },
      ]
        .sort((a, b) => (a.userId < b.userId ? -1 : 1))
        .concat([{ kind: 'gateway', userId: null, displayName: null }] as never[]),
    );
    expect(r.value.cells.every((c) => 'displayName' in c.collector)).toBe(true);
  });

  it('PAY-10: no name read when nobody but the gateway collected', async () => {
    const w = world({ facts: [cash({ channel: 'online', mode: 'online', recordedBy: null })] });
    expect((await w.svc.summary(actor('AUDITOR'), PROPERTY, {}, META)).ok).toBe(true);
    expect(w.calls.names).toEqual([]);
  });

  it('BR-MNY-06: without a date the day is today in the property time zone (19:00 UTC is already tomorrow in IST)', async () => {
    const w = world({ now: new Date('2026-11-22T19:00:00Z') });
    const r = await w.svc.summary(actor('TENANT_ADMIN'), PROPERTY, {}, META);
    expect(r.ok && r.value.date).toBe('2026-11-23');
    expect(w.calls.reads).toEqual([{ date: '2026-11-23', timeZone: 'Asia/Kolkata' }]);
  });

  it('PAY-10 / BRD matrix "Payments": tenant admin, property manager, accountant and auditor read; front desk and consumer are FORBIDDEN before any read', async () => {
    for (const role of ['TENANT_ADMIN', 'PROPERTY_MANAGER', 'ACCOUNTANT', 'AUDITOR'] as const) {
      const w = world();
      expect((await w.svc.summary(actor(role), PROPERTY, {}, META)).ok, role).toBe(true);
    }
    for (const role of ['FRONT_DESK', 'CONSUMER'] as const) {
      const w = world();
      const r = await w.svc.summary(actor(role), PROPERTY, {}, META);
      expect(r.ok, role).toBe(false);
      if (!r.ok) expect(r.error.code, role).toBe('FORBIDDEN');
      expect(w.calls.runs, role).toBe(0);
      expect(w.calls.limiter, role).toEqual([]);
    }
  });

  it('BR-ACC-01: a property the actor is not granted is NOT_FOUND with one denial recorded and nothing read', async () => {
    const w = world();
    const r = await w.svc.summary(actor('ACCOUNTANT'), OTHER_PROPERTY, {}, META);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('NOT_FOUND');
    expect(w.fake.denials).toHaveLength(1);
    expect(w.fake.denials[0]).toMatchObject({ permission: 'payment:read' });
    expect(w.calls.runs).toBe(0);
  });

  it('NFR-07: the summary is limited per user and tenant; past the limit it is RATE_LIMITED and nothing is read', async () => {
    const w = world({ allowed: false });
    const r = await w.svc.summary(actor('ACCOUNTANT'), PROPERTY, {}, META);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('RATE_LIMITED');
      expect(r.error.details).toEqual([{ window: '1m', limit: DAILY_COLLECTIONS_PER_MINUTE }]);
    }
    expect(w.calls.limiter).toEqual([
      { key: `collections-daily:${TENANT}:${USER}`, limit: DAILY_COLLECTIONS_PER_MINUTE, window: 60 },
    ]);
    expect(w.calls.runs).toBe(0);
  });

  it('PAY-10: an inconsistent stored fact is never answered (a cancelled receipt of a payment in success)', async () => {
    const w = world({
      facts: [cash({ receipt: { issueDate: '2026-11-22' as LocalDate, cancelledAt: ist('2026-11-22T12:00:00') } })],
    });
    await expect(w.svc.summary(actor('ACCOUNTANT'), PROPERTY, {}, META)).rejects.toThrow(/INVALID_STATE|cancelled/);
  });
});

describe('ADR-0008 A1 / OQ-116 / RCT-02 the receipt number filter (application)', () => {
  it('ADR-0008 A1: the exact number is passed to the list with the other filters, after one limiter hit per user', async () => {
    const w = world();
    const r = await w.payments.listReceipts(
      actor('ACCOUNTANT'),
      PROPERTY,
      { limit: 10 },
      { number: 'RCT/2627/000001', state: 'issued' } as ReceiptFilter,
      META,
    );
    expect(r.ok).toBe(true);
    expect(w.calls.pages).toEqual([{ number: 'RCT/2627/000001', state: 'issued' }]);
    expect(w.calls.limiter).toEqual([{ key: `number:${USER}`, limit: NUMBER_LOOKUPS_PER_MINUTE, window: 60 }]);
  });

  it('ADR-0008 A1: without a number the list is not limited', async () => {
    const w = world();
    expect((await w.payments.listReceipts(actor('AUDITOR'), PROPERTY, { limit: 10 }, {}, META)).ok).toBe(true);
    expect(w.calls.limiter).toEqual([]);
  });

  it('ADR-0008 A1: past the limit the number search is RATE_LIMITED and nothing is read', async () => {
    const w = world({ allowed: false });
    const r = await w.payments.listReceipts(
      actor('FRONT_DESK'),
      PROPERTY,
      { limit: 10 },
      { number: 'RCT/2627/000001' } as ReceiptFilter,
      META,
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('RATE_LIMITED');
      expect(r.error.details).toEqual([{ window: '1m', limit: NUMBER_LOOKUPS_PER_MINUTE }]);
    }
    expect(w.calls.pages).toEqual([]);
  });

  it('ADR-0008 A1: a consumer (receipt read of their own only) never reaches the staff number search', async () => {
    const w = world();
    const r = await w.payments.listReceipts(
      actor('CONSUMER'),
      PROPERTY,
      { limit: 10 },
      { number: 'RCT/2627/000001' } as ReceiptFilter,
      META,
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('FORBIDDEN');
    expect(w.calls.limiter).toEqual([]);
    expect(w.calls.pages).toEqual([]);
  });
});
