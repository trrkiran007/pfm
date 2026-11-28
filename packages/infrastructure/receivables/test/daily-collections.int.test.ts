import {
  DailyCollectionsService,
  PaymentService,
  PaymentSettingsService,
  type DailyCollectionsDto,
  type RecordOfflinePaymentInput,
} from '@propsquare/application-receivables';
import { UuidV7Generator } from '@propsquare/platform';
import type { Actor, LocalDate } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ReceiptTokenVault } from '../src/receipt-tokens';
import { startDb, type TestDb } from './support/db';
import { makeWorld, RECEIVABLES_KEY, value, type TestWorld } from './support/world';

/**
 * I5 slice 7 over PostgreSQL as ps_app with RLS (PAY-10, OQ-99, ADR-0008 A1, OQ-116, RCT-02, BR-MNY-06, NFR-08; ADR-0011,
 * ADR-0015 addenda E and F): the day's collection facts are read in one statement under the transaction's tenant and
 * property; the summary of the production use cases equals the payment rows per mode and collector and the ledger rows of
 * the day; reversals and bounces are negative lines on the day they posted; a pending payment is shown apart; the day is the
 * IST day (00:00:00 and 23:59:59); another tenant's scope reads nothing. The receipt number filter is exact, combined with
 * the other filters, and finds nothing in another property. Synthetic data only.
 */
let db: TestDb;
const ids = new UuidV7Generator();
const D = '2026-11-23' as LocalDate;
const D1 = '2026-11-24' as LocalDate;
const LINE = { description: 'Maintenance charge', hsnSac: '998713', taxRateBp: 1800, amountMinor: 100_000 };

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const vault = new ReceiptTokenVault(RECEIVABLES_KEY);
const noFacts = { consumerFacts: async () => ({ memberId: null, activeUnitIds: new Set<string>() }) };
let keySeq = 0;
const idem = () => {
  const k = `dc-${ids.next()}-${++keySeq}`;
  return { key: k, requestHash: `h-${k}` };
};

interface Fixture {
  readonly w: TestWorld;
  readonly property: string;
  readonly account: string;
  readonly svc: PaymentService;
  readonly daily: DailyCollectionsService;
  readonly accountant: Actor;
  readonly frontDesk: Actor;
  readonly pm: Actor;
  readonly nameCalls: string[][];
}

async function rows<T extends Record<string, unknown>>(text: string, params: unknown[] = []) {
  return (await db.superPool.query(text, params)).rows as T[];
}

async function fixture(opts: { credit?: boolean; at?: string } = {}): Promise<Fixture> {
  const w = makeWorld(db, opts.at ?? `${D}T09:00:00`);
  const property = w.property();
  value(await w.create(property));
  const unit = ids.next();
  w.parties.unitRows.push({ tenantId: w.tenant, propertyId: property, id: unit, status: 'vacant', code: 'DC-101' });
  if (opts.credit !== undefined) {
    const settings = new PaymentSettingsService(w.deps);
    const current = value(await settings.get(w.admin, property, w.meta));
    value(await settings.update(w.admin, property, { creditOnReceipt: opts.credit }, current.version, w.meta));
  }
  for (let i = 0; i < 3; i++) {
    const k = idem();
    value(await w.svc.invoices.create(w.admin, property, { target: { unitId: unit }, lines: [LINE] }, k, w.meta));
  }
  const [acct] = await rows<{ id: string }>(
    `SELECT id FROM receivables.billable_account WHERE property_id = $1 AND unit_id = $2`,
    [property, unit],
  );
  const accountant = w.actor('ACCOUNTANT', property);
  const frontDesk = w.actor('FRONT_DESK', property);
  const pm = w.actor('PROPERTY_MANAGER', property);
  const nameCalls: string[][] = [];
  const names = new Map([
    [accountant.userId, 'Synthetic Accountant'],
    [frontDesk.userId, 'Synthetic Front Desk'],
  ]);
  return {
    w,
    property,
    account: acct!.id,
    svc: new PaymentService(w.deps, vault, noFacts),
    daily: new DailyCollectionsService(w.deps, {
      collectorNames: async (_tenant, userIds) => {
        nameCalls.push([...userIds]);
        return new Map(userIds.filter((u) => names.has(u)).map((u) => [u, names.get(u)!] as const));
      },
    }),
    accountant,
    frontDesk,
    pm,
    nameCalls,
  };
}

const offline = (f: Fixture, over: Partial<RecordOfflinePaymentInput> = {}): RecordOfflinePaymentInput => ({
  accountId: f.account,
  mode: 'cash',
  amountMinor: 50_000n,
  paymentDate: D,
  reference: null,
  bankName: null,
  allocations: null,
  ...over,
});
const record = async (f: Fixture, by: Actor, over: Partial<RecordOfflinePaymentInput> = {}) =>
  value(await f.svc.recordOffline(by, f.property, offline(f, over), idem(), f.w.meta)).body;
const cheque = (f: Fixture, by: Actor, amountMinor: bigint, n: string) =>
  record(f, by, {
    mode: 'cheque',
    amountMinor,
    bankName: 'Synthetic Test Bank',
    chequeNumber: n,
    chequeDate: D,
  });
const summary = async (f: Fixture, date?: LocalDate, by: Actor = f.accountant): Promise<DailyCollectionsDto> =>
  value(await f.daily.summary(by, f.property, date ? { date } : {}, f.w.meta));

const modeOf = (s: DailyCollectionsDto, mode: string) => s.byMode.find((m) => m.mode === mode)!;
const cellOf = (s: DailyCollectionsDto, mode: string, userId: string | null) =>
  s.cells.find((c) => c.mode === mode && c.collector.userId === userId);

/** Recomputed from the payment and receipt rows by the stated rule, as the superuser (no RLS), keyed mode|collector. */
async function fromPaymentRows(property: string, date: LocalDate) {
  const collected = await rows<{ k: string; n: string; s: string }>(
    `SELECT p.mode || '|' || CASE WHEN p.channel = 'online' THEN 'gateway' ELSE coalesce(p.recorded_by::text, '-') END AS k,
            count(*)::text AS n, sum(p.amount_minor)::text AS s
       FROM receivables.payment p JOIN receivables.receipt r ON r.payment_id = p.id
      WHERE p.property_id = $1 AND r.issue_date = $2::date GROUP BY 1 ORDER BY 1`,
    [property, date],
  );
  const reversed = await rows<{ k: string; n: string; s: string }>(
    `SELECT p.mode || '|' || CASE WHEN p.channel = 'online' THEN 'gateway' ELSE coalesce(p.recorded_by::text, '-') END AS k,
            count(*)::text AS n, (-sum(p.amount_minor))::text AS s
       FROM receivables.payment p JOIN receivables.receipt r ON r.payment_id = p.id
      WHERE p.property_id = $1 AND (r.cancelled_at AT TIME ZONE 'Asia/Kolkata')::date = $2::date GROUP BY 1 ORDER BY 1`,
    [property, date],
  );
  return { collected, reversed };
}

/** Recomputed from the ledger rows dated that day (the posting day, ADR-0015 E), joined to their payment for mode and collector. */
async function fromLedger(property: string, date: LocalDate) {
  const of = (types: string[]) =>
    rows<{ k: string; s: string }>(
      `SELECT p.mode || '|' || CASE WHEN p.channel = 'online' THEN 'gateway' ELSE coalesce(p.recorded_by::text, '-') END AS k,
              sum(l.advance_delta - l.balance_delta)::text AS s
         FROM receivables.ledger_entry l JOIN receivables.payment p ON p.id = l.ref_id AND l.ref_type = 'payment'
        WHERE l.property_id = $1 AND l.business_date = $2::date AND l.entry_type = ANY($3::text[]) GROUP BY 1 ORDER BY 1`,
      [property, date, types],
    );
  return {
    collected: await of(['payment_received', 'allocation_cleared']),
    reversed: await of(['payment_reversed', 'cheque_bounced']),
  };
}

const cellsAs = (s: DailyCollectionsDto, part: 'collected' | 'reversed') =>
  s.cells
    .filter((c) => c[part].count > 0)
    .map((c) => ({
      k: `${c.mode}|${c.collector.kind === 'gateway' ? 'gateway' : (c.collector.userId ?? '-')}`,
      n: String(c[part].count),
      s: String(c[part].amountMinor),
    }))
    .sort((a, b) => (a.k < b.k ? -1 : 1));

describe('PAY-10 the daily collection summary over PostgreSQL', () => {
  it('PAY-10: a handover day with cash, UPI, bank transfer and cheques from two collectors, a pending and a rejected payment; the next day a reversal and a bounce', async () => {
    const f = await fixture({ credit: true });
    // Day D, 10:00 IST.
    f.w.setTime(`${D}T10:00:00`);
    const cashA = await record(f, f.accountant, { amountMinor: 50_000n });
    const upiA = await record(f, f.accountant, { mode: 'upi', amountMinor: 30_000n, reference: 'UPI-DC-1' });
    const bankA = await record(f, f.accountant, {
      mode: 'bank_transfer',
      amountMinor: 20_000n,
      reference: 'NEFT-DC-1',
    });
    const cashF = await record(f, f.frontDesk, { amountMinor: 25_000n });
    const chequeA = await cheque(f, f.accountant, 40_000n, '100001');
    // BR-PAY-07: front-desk cash above the limit waits for an accountant; another waits and is rejected.
    const bigCash = await record(f, f.frontDesk, { amountMinor: 2_500_000n });
    const rejected = await record(f, f.frontDesk, { amountMinor: 2_100_000n });
    value(
      await f.svc.reject(
        f.accountant,
        f.property,
        rejected.id,
        { version: rejected.version, reason: 'Not received' },
        f.w.meta,
      ),
    );
    expect(bigCash.state).toBe('pending_confirmation');

    const day = await summary(f, D);
    expect(day).toMatchObject({ propertyId: f.property, date: D, timezone: 'Asia/Kolkata', currency: 'INR' });
    expect(day.totals).toEqual({
      collected: { count: 5, amountMinor: 165_000 },
      reversed: { count: 0, amountMinor: 0 },
      netMinor: 165_000,
      pending: { count: 1, amountMinor: 2_500_000 },
    });
    expect(modeOf(day, 'cash').collected).toEqual({ count: 2, amountMinor: 75_000 });
    expect(modeOf(day, 'cheque').collected).toEqual({ count: 1, amountMinor: 40_000 });
    expect(modeOf(day, 'upi').collected).toEqual({ count: 1, amountMinor: 30_000 });
    expect(modeOf(day, 'bank_transfer').collected).toEqual({ count: 1, amountMinor: 20_000 });
    expect(cellOf(day, 'cash', f.frontDesk.userId)).toMatchObject({
      collector: { kind: 'staff', userId: f.frontDesk.userId, displayName: 'Synthetic Front Desk' },
      collected: { count: 1, amountMinor: 25_000 },
      pending: { count: 1, amountMinor: 2_500_000 },
      netMinor: 25_000,
    });
    expect(day.pending).toEqual([
      {
        paymentId: bigCash.id,
        mode: 'cash',
        collector: { kind: 'staff', userId: f.frontDesk.userId, displayName: 'Synthetic Front Desk' },
        amountMinor: 2_500_000,
      },
    ]);
    expect(JSON.stringify(day)).not.toContain(rejected.id);
    // One batched name read for the day's two collectors.
    expect(f.nameCalls.at(-1)?.sort()).toEqual([f.accountant.userId, f.frontDesk.userId].sort());

    // Day D+1: the bank transfer is reversed and the cheque bounces; the first day keeps its figures.
    f.w.setTime(`${D1}T11:00:00`);
    const req = value(
      await f.svc.requestReversal(f.accountant, f.property, bankA.id, { reason: 'Recorded twice' }, idem(), f.w.meta),
    ).body.reversalRequests.find((r) => r.state === 'pending')!;
    value(await f.svc.approveReversal(f.pm, f.property, bankA.id, req.id, { version: req.version }, idem(), f.w.meta));
    const dep = value(
      await f.svc.chequeStatus(
        f.accountant,
        f.property,
        chequeA.id,
        { version: chequeA.version, status: 'deposited', date: D1 },
        idem(),
        f.w.meta,
      ),
    ).body;
    value(
      await f.svc.chequeStatus(
        f.accountant,
        f.property,
        chequeA.id,
        { version: dep.version, status: 'bounced', date: D1, reason: 'Funds insufficient' },
        idem(),
        f.w.meta,
      ),
    );
    const next = await summary(f, D1);
    expect(next.totals).toEqual({
      collected: { count: 0, amountMinor: 0 },
      reversed: { count: 2, amountMinor: -60_000 },
      netMinor: -60_000,
      pending: { count: 0, amountMinor: 0 },
    });
    expect(next.reversals).toEqual(
      [
        {
          paymentId: bankA.id,
          mode: 'bank_transfer',
          collector: { kind: 'staff', userId: f.accountant.userId, displayName: 'Synthetic Accountant' },
          cause: 'payment_reversed',
          amountMinor: -20_000,
        },
        {
          paymentId: chequeA.id,
          mode: 'cheque',
          collector: { kind: 'staff', userId: f.accountant.userId, displayName: 'Synthetic Accountant' },
          cause: 'cheque_bounced',
          amountMinor: -40_000,
        },
      ].sort((a, b) => (a.paymentId < b.paymentId ? -1 : 1)),
    );
    // Never by editing the original day.
    expect((await summary(f, D)).totals).toEqual(day.totals);
    expect([cashA, upiA, cashF].every((p) => p.state === 'success')).toBe(true);
  });

  it('PAY-10: totals equal the payment rows per mode and collector, and the ledger rows of the day', async () => {
    const f = await fixture({ credit: true });
    f.w.setTime(`${D}T10:00:00`);
    await record(f, f.accountant, { amountMinor: 11_000n });
    await record(f, f.accountant, { mode: 'upi', amountMinor: 12_000n, reference: 'UPI-R-1' });
    await record(f, f.frontDesk, { amountMinor: 13_000n });
    const toReverse = await record(f, f.accountant, {
      mode: 'demand_draft',
      amountMinor: 14_000n,
      reference: 'DD-R-1',
    });
    const toBounce = await cheque(f, f.accountant, 15_000n, '200001');
    f.w.setTime(`${D1}T12:00:00`);
    await record(f, f.frontDesk, { amountMinor: 16_000n });
    const req = value(
      await f.svc.requestReversal(f.accountant, f.property, toReverse.id, { reason: 'Wrong flat' }, idem(), f.w.meta),
    ).body.reversalRequests.find((r) => r.state === 'pending')!;
    value(
      await f.svc.approveReversal(f.pm, f.property, toReverse.id, req.id, { version: req.version }, idem(), f.w.meta),
    );
    const dep = value(
      await f.svc.chequeStatus(
        f.accountant,
        f.property,
        toBounce.id,
        { version: toBounce.version, status: 'deposited', date: D1 },
        idem(),
        f.w.meta,
      ),
    ).body;
    value(
      await f.svc.chequeStatus(
        f.accountant,
        f.property,
        toBounce.id,
        { version: dep.version, status: 'bounced', date: D1, reason: 'Signature differs' },
        idem(),
        f.w.meta,
      ),
    );
    for (const date of [D, D1]) {
      const s = await summary(f, date);
      const rowsOf = await fromPaymentRows(f.property, date);
      const ledger = await fromLedger(f.property, date);
      expect(cellsAs(s, 'collected'), `${date} collected = payment rows`).toEqual(rowsOf.collected);
      expect(cellsAs(s, 'reversed'), `${date} reversed = payment rows`).toEqual(rowsOf.reversed);
      // The ledger has no count; with credit on receipt on, every payment's money took effect on its receipt's day.
      expect(
        cellsAs(s, 'collected').map(({ k, s: x }) => ({ k, s: x })),
        `${date} collected = ledger`,
      ).toEqual(ledger.collected);
      expect(
        cellsAs(s, 'reversed').map(({ k, s: x }) => ({ k, s: x })),
        `${date} reversed = ledger`,
      ).toEqual(ledger.reversed);
      const sum = (xs: { s: string }[]) => xs.reduce((t, x) => t + BigInt(x.s), 0n);
      expect(BigInt(s.totals.collected.amountMinor)).toBe(sum(rowsOf.collected));
      expect(BigInt(s.totals.reversed.amountMinor)).toBe(sum(rowsOf.reversed));
    }
  });

  it('BR-PAY-05 / OQ-05: with credit on receipt off a cheque counts on the day it was received; its money reaches the ledger at clearance', async () => {
    const f = await fixture({ credit: false });
    f.w.setTime(`${D}T10:00:00`);
    const chq = await cheque(f, f.accountant, 35_000n, '300001');
    expect(modeOf(await summary(f, D), 'cheque').collected).toEqual({ count: 1, amountMinor: 35_000 });
    expect((await fromLedger(f.property, D)).collected).toEqual([]);
    f.w.setTime(`${D1}T10:00:00`);
    const dep = value(
      await f.svc.chequeStatus(
        f.accountant,
        f.property,
        chq.id,
        { version: chq.version, status: 'deposited', date: D1 },
        idem(),
        f.w.meta,
      ),
    ).body;
    value(
      await f.svc.chequeStatus(
        f.accountant,
        f.property,
        chq.id,
        { version: dep.version, status: 'cleared', date: D1 },
        idem(),
        f.w.meta,
      ),
    );
    // Clearance is not a second collection, and the received day is unchanged.
    expect((await summary(f, D1)).totals.collected.count).toBe(0);
    expect(modeOf(await summary(f, D), 'cheque').collected).toEqual({ count: 1, amountMinor: 35_000 });
    expect((await fromLedger(f.property, D1)).collected).toEqual([{ k: `cheque|${f.accountant.userId}`, s: '35000' }]);
  });

  it('BR-MNY-06: a payment posted at 23:59:59 IST counts on that day and one at 00:00:00 IST on the next; a pending one likewise', async () => {
    const f = await fixture({ at: `${D}T08:00:00` });
    f.w.setTime(`${D}T23:59:59`);
    const late = await record(f, f.accountant, { amountMinor: 1_000n });
    const latePending = await record(f, f.frontDesk, { amountMinor: 2_100_000n });
    f.w.setTime(`${D1}T00:00:00`);
    const early = await record(f, f.accountant, { amountMinor: 2_000n });
    const earlyPending = await record(f, f.frontDesk, { amountMinor: 2_200_000n });
    const day = await summary(f, D);
    const next = await summary(f, D1);
    expect(day.totals.collected).toEqual({ count: 1, amountMinor: 1_000 });
    expect(day.pending.map((p) => p.paymentId)).toEqual([latePending.id]);
    expect(next.totals.collected).toEqual({ count: 1, amountMinor: 2_000 });
    expect(next.pending.map((p) => p.paymentId)).toEqual([earlyPending.id]);
    expect([late.state, early.state]).toEqual(['success', 'success']);
    // The UTC day of 00:00 IST is the previous one: the property day decides, never the database day.
    const [utc] = await rows<{ d: string }>(
      `SELECT (created_at AT TIME ZONE 'UTC')::date::text AS d FROM receivables.payment WHERE id = $1`,
      [early.id],
    );
    expect(utc!.d).toBe(D);
  });

  it('BR-MNY-06: without a date the summary is of today in the property time zone', async () => {
    const f = await fixture({ at: `${D1}T00:30:00` });
    await record(f, f.accountant, { amountMinor: 3_000n, paymentDate: D1 });
    const s = await summary(f);
    expect(s.date).toBe(D1);
    expect(s.totals.collected.amountMinor).toBe(3_000);
  });

  it('PAY-10: an empty day answers zeros and reads no names', async () => {
    const f = await fixture();
    const s = await summary(f, '2026-10-01' as LocalDate);
    expect(s.totals.netMinor).toBe(0);
    expect(s.byMode).toHaveLength(6);
    expect(s.cells).toEqual([]);
    expect(f.nameCalls).toEqual([]);
  });

  it('NFR-08 @isolation: the reader under another tenant or property scope reads none of the day', async () => {
    const f = await fixture();
    f.w.setTime(`${D}T10:00:00`);
    await record(f, f.accountant, { amountMinor: 4_000n });
    const other = makeWorld(db, `${D}T10:00:00`);
    const otherProperty = other.property();
    const foreign = await other.deps.uow.run({ tenantId: other.tenant, propertyId: f.property, userId: null }, (tx) =>
      tx.collections.dayFacts(D, 'Asia/Kolkata'),
    );
    expect(foreign).toEqual([]);
    const sibling = await f.w.deps.uow.run({ tenantId: f.w.tenant, propertyId: otherProperty, userId: null }, (tx) =>
      tx.collections.dayFacts(D, 'Asia/Kolkata'),
    );
    expect(sibling).toEqual([]);
    const own = await f.w.deps.uow.run({ tenantId: f.w.tenant, propertyId: f.property, userId: null }, (tx) =>
      tx.collections.dayFacts(D, 'Asia/Kolkata'),
    );
    expect(own).toHaveLength(1);
    expect(own[0]).toMatchObject({ channel: 'offline', mode: 'cash', state: 'success', amountMinor: 4_000n });
  });
});

describe('ADR-0008 A1 / OQ-116 / RCT-02 the receipt number filter over PostgreSQL', () => {
  it('ADR-0008 A1: the exact display number finds that receipt only, combined with the state filter; another property finds nothing', async () => {
    const f = await fixture();
    f.w.setTime(`${D}T10:00:00`);
    const one = await record(f, f.accountant, { amountMinor: 5_000n });
    await record(f, f.accountant, { amountMinor: 6_000n });
    const number = one.receipt!.number;
    const list = (filter: Record<string, unknown>, property = f.property, by: Actor = f.accountant) =>
      f.svc.listReceipts(by, property, { limit: 50 }, filter, f.w.meta);
    const hit = value(await list({ number }));
    expect(hit.items.map((r) => r.id)).toEqual([one.receipt!.id]);
    expect(value(await list({ number, state: 'issued' })).items).toHaveLength(1);
    expect(value(await list({ number, state: 'cancelled' })).items).toEqual([]);
    expect(value(await list({ number: number.replace(/\d{6}$/, '999999') })).items).toEqual([]);
    // Another tenant's property, with its own receipt of the same number: each finds only its own.
    const g = await fixture();
    g.w.setTime(`${D}T10:00:00`);
    const theirs = await record(g, g.accountant, { amountMinor: 7_000n });
    expect(theirs.receipt!.number).toBe(number);
    const own = value(await g.svc.listReceipts(g.accountant, g.property, { limit: 50 }, { number }, g.w.meta));
    expect(own.items.map((r) => r.id)).toEqual([theirs.receipt!.id]);
    expect(value(await list({ number })).items.map((r) => r.id)).toEqual([one.receipt!.id]);
  });
});
