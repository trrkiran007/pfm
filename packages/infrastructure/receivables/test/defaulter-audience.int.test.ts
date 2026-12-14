import {
  createAnnouncementAudienceQueries,
  postInvoices,
  type PostingContext,
  type PostingDraft,
} from '@propsquare/application-receivables';
import type { LocalDate } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgReceivablesUnitOfWork } from '../src/unit-of-work';
import { AUDIT_KEY, makeWorld, value, type TestWorld } from './support/world';
import { startDb, type TestDb } from './support/db';

/**
 * I7 slice 7 (COM-04, OQ-327, BR-BIL-06; I7.md "Contexts and published interfaces") and its fix pass (owner ruling R48):
 * Receivables' published defaulters audience against a real PostgreSQL. The property's billable accounts with an open invoice
 * (posted or partially paid, numbered, not deleted) due on or before the property day minus the minimum days, each with its party
 * (unit or member), ascending by account, keyset-paged; one unlocked statement under the caller's tenant and property (RLS).
 * A15 (R48): the read answered bill-to member ids before; the same cases now answer the accounts. Synthetic data only.
 */
let db: TestDb;
const log: string[] = [];

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

type Method = (...args: unknown[]) => unknown;
function recordingPool<T extends object>(pool: T): T {
  const wrapClient = (client: object): object =>
    new Proxy(client, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target);
        if (prop === 'query' && typeof v === 'function')
          return (...args: unknown[]) => {
            const first = args[0];
            log.push(typeof first === 'string' ? first : String((first as { text?: unknown }).text ?? ''));
            return (v as Method).apply(target, args);
          };
        return typeof v === 'function' ? (v as Method).bind(target) : v;
      },
    });
  return new Proxy(pool, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target);
      if (prop === 'connect' && typeof v === 'function')
        return async (...args: unknown[]) => wrapClient((await (v as Method).apply(target, args)) as object);
      return typeof v === 'function' ? (v as Method).bind(target) : v;
    },
  });
}

function world(): TestWorld {
  const w = makeWorld(db, '2026-10-01T10:00:00');
  Object.assign(w.deps, {
    uow: new PgReceivablesUnitOfWork({
      pool: recordingPool(db.appPool),
      kek: AUDIT_KEY,
      ids: w.deps.ids,
      clock: w.deps.clock,
    }),
  });
  return w;
}

/** A property with one invoice per entry, each a unit's, billed to the member named, due on the date named. */
async function seed(w: TestWorld, dues: readonly { dueDate: string; memberId: string }[]) {
  const property = w.property();
  value(await w.create(property));
  const drafts: PostingDraft[] = dues.map((d) => {
    const unitId = w.deps.ids.next();
    w.parties.unitRows.push({ tenantId: w.tenant, propertyId: property, id: unitId, status: 'occupied' });
    return {
      party: { kind: 'unit' as const, id: unitId },
      lines: [{ description: 'Maintenance', hsnSac: null, taxRateBp: 0n, amountMinor: 1_250_000n }],
      billTo: { memberId: d.memberId, name: 'Synthetic Resident' },
      dueDate: d.dueDate as LocalDate,
    };
  });
  const ctx: PostingContext = {
    tenantId: w.tenant,
    propertyId: property,
    timezone: 'Asia/Kolkata',
    actor: w.admin,
    meta: w.meta,
    ids: w.deps.ids,
    clock: w.deps.clock,
  };
  await w.deps.uow.run({ tenantId: w.tenant, propertyId: property, userId: w.admin.userId }, (tx) =>
    postInvoices(tx, ctx, drafts),
  );
  const { rows } = await db.superPool.query<{
    id: string;
    bill_to_member_id: string;
    account_id: string;
    unit_id: string;
    due_date: string;
  }>(
    `SELECT i.id::text, i.bill_to_member_id::text, i.account_id::text, a.unit_id::text,
            to_char(i.due_date, 'YYYY-MM-DD') AS due_date
       FROM receivables.invoice i JOIN receivables.billable_account a ON a.id = i.account_id
      WHERE i.tenant_id = $1 AND i.property_id = $2 ORDER BY i.due_date, i.id`,
    [w.tenant, property],
  );
  return { property, invoices: rows };
}

const settle = (id: string, how: 'paid' | 'partially_paid' | 'cancelled') =>
  db.superPool.query(
    how === 'cancelled'
      ? `UPDATE receivables.invoice SET status = 'cancelled', cancelled_at = now(), cancel_reason = 'synthetic' WHERE id = $1`
      : `UPDATE receivables.invoice SET status = $2, amount_paid_minor = CASE WHEN $2 = 'paid' THEN total_minor ELSE 250000 END WHERE id = $1`,
    how === 'cancelled' ? [id] : [id, how],
  );

describe('COM-04 / OQ-327 / R48 DefaulterAudienceQuery.defaulterAccounts against PostgreSQL', () => {
  it('BR-BIL-06: at the boundary of the minimum days; paid and cancelled never; partially paid yes; each account once with its party; one unlocked statement', async () => {
    const w = world();
    const ids = Array.from({ length: 5 }, () => w.deps.ids.next()).sort();
    const [m1, m2, m3, m4, m5] = ids as unknown as [string, string, string, string, string];
    const { property, invoices } = await seed(w, [
      { dueDate: '2026-12-04', memberId: m1 }, // 10 days overdue on 14-12
      { dueDate: '2026-11-01', memberId: m1 }, // another unit billed to the same member: its own account
      { dueDate: '2026-12-05', memberId: m2 }, // 9 days
      { dueDate: '2026-12-01', memberId: m3 }, // paid
      { dueDate: '2026-12-01', memberId: m4 }, // cancelled
      { dueDate: '2026-12-03', memberId: m5 }, // partially paid, 11 days
    ]);
    const of = (m: string) => invoices.find((i) => i.bill_to_member_id === m)!;
    const acc = (due: string) => invoices.find((i) => i.due_date === due)!;
    await settle(of(m3).id, 'paid');
    await settle(of(m4).id, 'cancelled');
    await settle(of(m5).id, 'partially_paid');
    // One member account (exactly one party): its member is answered instead of a unit.
    await db.superPool.query(`UPDATE receivables.billable_account SET unit_id = NULL, member_id = $2 WHERE id = $1`, [
      of(m2).account_id,
      m2,
    ]);
    const q = createAnnouncementAudienceQueries(w.deps.uow);
    const ask = (minDaysOverdue: number, after: string | null = null, limit = 100) =>
      q.defaulterAccounts({
        tenantId: w.tenant,
        propertyId: property,
        today: '2026-12-14',
        minDaysOverdue,
        after,
        limit,
      });
    const ref = (i: { account_id: string; unit_id: string }) => ({
      accountId: i.account_id,
      unitId: i.unit_id,
      memberId: null,
    });
    const byId = <T extends { accountId: string }>(xs: T[]) =>
      [...xs].sort((x, y) => (x.accountId < y.accountId ? -1 : 1));
    log.length = 0;
    expect(await ask(10)).toEqual({
      items: byId([ref(acc('2026-12-04')), ref(acc('2026-11-01')), ref(of(m5))]),
      next: null,
    });
    const reads = log.filter((s) => /receivables\.invoice\b/.test(s));
    expect(reads).toHaveLength(1);
    expect(reads.some((s) => /FOR UPDATE/.test(s))).toBe(false);
    expect((await ask(9)).items).toEqual(
      byId([
        ref(acc('2026-12-04')),
        ref(acc('2026-11-01')),
        { accountId: of(m2).account_id, unitId: null, memberId: m2 },
        ref(of(m5)),
      ]),
    );
    expect((await ask(12)).items).toEqual([ref(acc('2026-11-01'))]);
    const p1 = await ask(1, null, 2);
    expect(p1.items).toHaveLength(2);
    const p2 = await ask(1, p1.next, 2);
    expect([...p1.items, ...p2.items].map((x) => x.accountId)).toEqual((await ask(1)).items.map((x) => x.accountId));
    expect(p2.next).toBeNull();
  });

  it('NFR-08 @isolation: another property of the tenant, and another tenant, never answer each other’s defaulters', async () => {
    const a = world();
    const b = world();
    const one = await seed(a, [{ dueDate: '2026-11-01', memberId: a.deps.ids.next() }]);
    const two = await seed(a, [{ dueDate: '2026-11-01', memberId: a.deps.ids.next() }]);
    const other = await seed(b, [{ dueDate: '2026-11-01', memberId: b.deps.ids.next() }]);
    const q = createAnnouncementAudienceQueries(a.deps.uow);
    const ask = (propertyId: string) =>
      q.defaulterAccounts({
        tenantId: a.tenant,
        propertyId,
        today: '2026-12-14',
        minDaysOverdue: 1,
        after: null,
        limit: 10,
      });
    expect((await ask(one.property)).items.map((x) => x.accountId)).toEqual([one.invoices[0]!.account_id]);
    expect((await ask(two.property)).items.map((x) => x.accountId)).toEqual([two.invoices[0]!.account_id]);
    expect((await ask(other.property)).items).toEqual([]);
  });
});
