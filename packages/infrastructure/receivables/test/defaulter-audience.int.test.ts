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
 * I7 slice 7 (COM-04, OQ-327, BR-BIL-06; I7.md "Contexts and published interfaces"): Receivables' published defaulters audience
 * against a real PostgreSQL. The bill-to members of the property's open invoices (posted or partially paid, numbered, not
 * deleted) due on or before the property day minus the minimum days, de-duplicated, ascending, keyset-paged; one unlocked
 * statement under the caller's tenant and property (RLS). Synthetic data only.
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
  const { rows } = await db.superPool.query<{ id: string; bill_to_member_id: string; due_date: string }>(
    `SELECT id::text, bill_to_member_id::text, to_char(due_date, 'YYYY-MM-DD') AS due_date
       FROM receivables.invoice WHERE tenant_id = $1 AND property_id = $2 ORDER BY due_date, id`,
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

describe('COM-04 / OQ-327 DefaulterAudienceQuery.defaulterMemberIds against PostgreSQL', () => {
  it('BR-BIL-06: at the boundary of the minimum days; paid and cancelled never; partially paid yes; each member once; one unlocked statement', async () => {
    const w = world();
    const ids = Array.from({ length: 5 }, () => w.deps.ids.next()).sort();
    const [m1, m2, m3, m4, m5] = ids as unknown as [string, string, string, string, string];
    const { property, invoices } = await seed(w, [
      { dueDate: '2026-12-04', memberId: m1 }, // 10 days overdue on 14-12
      { dueDate: '2026-11-01', memberId: m1 }, // the same member again
      { dueDate: '2026-12-05', memberId: m2 }, // 9 days
      { dueDate: '2026-12-01', memberId: m3 }, // paid
      { dueDate: '2026-12-01', memberId: m4 }, // cancelled
      { dueDate: '2026-12-03', memberId: m5 }, // partially paid, 11 days
    ]);
    const of = (m: string) => invoices.find((i) => i.bill_to_member_id === m)!.id;
    await settle(of(m3), 'paid');
    await settle(of(m4), 'cancelled');
    await settle(of(m5), 'partially_paid');
    const q = createAnnouncementAudienceQueries(w.deps.uow);
    const ask = (minDaysOverdue: number, after: string | null = null, limit = 100) =>
      q.defaulterMemberIds({
        tenantId: w.tenant,
        propertyId: property,
        today: '2026-12-14',
        minDaysOverdue,
        after,
        limit,
      });
    log.length = 0;
    expect(await ask(10)).toEqual({ items: [m1, m5].sort(), next: null });
    const reads = log.filter((s) => /FROM receivables\.invoice\b/.test(s));
    expect(reads).toHaveLength(1);
    expect(reads.some((s) => /FOR UPDATE/.test(s))).toBe(false);
    expect(await ask(9)).toEqual({ items: [m1, m2, m5].sort(), next: null });
    expect(await ask(12)).toEqual({ items: [m1], next: null });
    const p1 = await ask(1, null, 2);
    expect(p1.items).toHaveLength(2);
    const p2 = await ask(1, p1.next, 2);
    expect([...p1.items, ...p2.items]).toEqual([m1, m2, m5].sort());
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
      q.defaulterMemberIds({
        tenantId: a.tenant,
        propertyId,
        today: '2026-12-14',
        minDaysOverdue: 1,
        after: null,
        limit: 10,
      });
    expect((await ask(one.property)).items).toEqual([one.invoices[0]!.bill_to_member_id]);
    expect((await ask(two.property)).items).toEqual([two.invoices[0]!.bill_to_member_id]);
    expect((await ask(other.property)).items).toEqual([]);
  });
});
