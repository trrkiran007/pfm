import {
  createDuesReminderQueries,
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
 * I7 slice 6 (COM-03, BR-COM-03, OQ-337; I7.md "Contexts and published interfaces"): Receivables' published dues reminder reads
 * against a real PostgreSQL. `openInvoicesDueOn` answers the open invoices (posted or partially paid, opening included) of the
 * property due on the given dates in one unlocked statement on the open-invoice due-date index of migration 0134; `forInvoices`
 * answers the settlement state of each invoice now. Both under the caller's tenant and property (RLS). Synthetic data only.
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
  const w = makeWorld(db, '2027-01-10T10:00:00');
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

/** A property with its collecting entity and `n` invoices, each a unit's, billed to a member, due on the given dates. */
async function seed(w: TestWorld, dues: readonly (string | { dueDate: string; source: 'opening' })[]) {
  const property = w.property();
  value(await w.create(property));
  const drafts: PostingDraft[] = dues.map((d) => {
    const unitId = w.deps.ids.next();
    w.parties.unitRows.push({ tenantId: w.tenant, propertyId: property, id: unitId, status: 'occupied' });
    const due = typeof d === 'string' ? { dueDate: d as LocalDate } : { ...d, dueDate: d.dueDate as LocalDate };
    return {
      party: { kind: 'unit' as const, id: unitId },
      lines: [{ description: 'Maintenance', hsnSac: null, taxRateBp: 0n, amountMinor: 1_250_000n }],
      billTo: { memberId: w.deps.ids.next(), name: 'Synthetic Resident' },
      ...due,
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
  // A posting never mixes opening and ad-hoc invoices in one batch.
  for (const batch of [drafts.filter((d) => d.source !== 'opening'), drafts.filter((d) => d.source === 'opening')])
    if (batch.length > 0)
      await w.deps.uow.run({ tenantId: w.tenant, propertyId: property, userId: w.admin.userId }, (tx) =>
        postInvoices(tx, ctx, batch),
      );
  const { rows } = await db.superPool.query<{
    id: string;
    account_id: string;
    bill_to_member_id: string;
    due_date: string;
    source: string;
  }>(
    `SELECT id::text, account_id::text, bill_to_member_id::text, to_char(due_date, 'YYYY-MM-DD') AS due_date, source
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

describe('COM-03 / OQ-337 DuesReminderQuery.openInvoicesDueOn against PostgreSQL', () => {
  it('COM-03: migration 0134 adds the open-invoice due-date index (posted or partially paid, not deleted)', async () => {
    const { rows } = await db.superPool.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes WHERE schemaname = 'receivables' AND indexname = 'invoice_open_by_due_date'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.indexdef).toMatch(/\(tenant_id, property_id, due_date\)/);
    expect(rows[0]!.indexdef).toMatch(/posted/);
    expect(rows[0]!.indexdef).toMatch(/partially_paid/);
    expect(rows[0]!.indexdef).toMatch(/deleted_at IS NULL/);
  });

  it('COM-03 / OQ-337 / R44 m4: the open invoices due on the dates (opening included), with bill-to member and unit (no account, no amount); paid, cancelled and other dates absent; one unlocked statement', async () => {
    const w = world();
    const { property, invoices } = await seed(w, [
      '2027-01-28',
      '2027-01-31',
      '2027-01-31',
      '2027-02-03',
      '2027-02-04',
      { dueDate: '2027-01-24', source: 'opening' },
    ]);
    const byDue = (d: string) => invoices.filter((i) => i.due_date === d);
    const [paid, partial] = byDue('2027-01-31');
    await settle(paid!.id, 'paid');
    await settle(partial!.id, 'partially_paid');
    await settle(byDue('2027-02-03')[0]!.id, 'cancelled');
    log.length = 0;
    const out = await createDuesReminderQueries(w.deps.uow).openInvoicesDueOn(w.tenant, property, [
      '2027-01-28',
      '2027-01-31',
      '2027-02-03',
      '2027-01-24',
      '2027-01-28',
    ]);
    const expected = [byDue('2027-01-24')[0]!, byDue('2027-01-28')[0]!, partial!];
    expect([...out].sort((a, b) => a.dueDate.localeCompare(b.dueDate))).toEqual(
      expected.map((i) => ({
        invoiceId: i.id,
        billToMemberId: i.bill_to_member_id,
        unitId: expect.any(String),
        dueDate: i.due_date,
      })),
    );
    expect(byDue('2027-01-24')[0]!.source).toBe('opening');
    const reads = log.filter((q) => /FROM receivables\.invoice\b/.test(q));
    expect(reads).toHaveLength(1);
    expect(reads.some((q) => /FOR UPDATE/.test(q))).toBe(false);
  });

  it('NFR-08 @isolation: another property of the tenant, and another tenant, never answer each other’s invoices', async () => {
    const a = world();
    const b = world();
    const one = await seed(a, ['2027-01-31']);
    const two = await seed(a, ['2027-01-31']);
    const other = await seed(b, ['2027-01-31']);
    const q = createDuesReminderQueries(a.deps.uow);
    expect((await q.openInvoicesDueOn(a.tenant, one.property, ['2027-01-31'])).map((i) => i.invoiceId)).toEqual([
      one.invoices[0]!.id,
    ]);
    expect(await q.openInvoicesDueOn(a.tenant, other.property, ['2027-01-31'])).toEqual([]);
    expect(await q.forInvoices(a.tenant, one.property, [two.invoices[0]!.id, other.invoices[0]!.id])).toEqual([]);
  });
});

describe('BR-COM-03 InvoiceReminderStatus.forInvoices against PostgreSQL', () => {
  it('BR-COM-03: the state of each invoice now (paid, partially paid, cancelled, posted); unknown ids are absent; one unlocked statement', async () => {
    const w = world();
    const { property, invoices } = await seed(w, ['2027-01-31', '2027-01-31', '2027-01-31', '2027-01-31']);
    const [p, pp, c, open] = invoices;
    await settle(p!.id, 'paid');
    await settle(pp!.id, 'partially_paid');
    await settle(c!.id, 'cancelled');
    log.length = 0;
    const states = await createDuesReminderQueries(w.deps.uow).forInvoices(w.tenant, property, [
      p!.id,
      pp!.id,
      c!.id,
      open!.id,
      w.deps.ids.next(),
    ]);
    expect(new Map(states.map((s) => [s.invoiceId, s.state]))).toEqual(
      new Map([
        [p!.id, 'paid'],
        [pp!.id, 'partially_paid'],
        [c!.id, 'cancelled'],
        [open!.id, 'posted'],
      ]),
    );
    const reads = log.filter((q) => /FROM receivables\.invoice\b/.test(q));
    expect(reads).toHaveLength(1);
    expect(reads.some((q) => /FOR UPDATE/.test(q))).toBe(false);
  });
});

describe('COM-03 / BR-BKG-06 migration 0136 the due-date index narrowed to numbered open invoices', () => {
  it('COM-03 / BR-BKG-06: migration 0136 re-creates invoice_open_by_due_date over (tenant, property, due date) for posted and partially paid rows that carry their number (0031 invoice_number_iff_posted), so the account standing read cannot take it from 0106', async () => {
    const { rows } = await db.superPool.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes WHERE schemaname = 'receivables' AND indexname = 'invoice_open_by_due_date'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.indexdef).toMatch(/\(tenant_id, property_id, due_date\)/);
    expect(rows[0]!.indexdef).toMatch(/number IS NOT NULL/);
    expect(rows[0]!.indexdef).toMatch(/deleted_at IS NULL/);
  });

  it('COM-03 / OQ-404 (R44): after ANALYZE, with sequential scans off, the reminder read as the repository issues it is answered by an index (no Seq Scan), whichever partial index the planner picks', async () => {
    const w = world();
    const { property } = await seed(w, ['2027-01-31']);
    log.length = 0;
    await createDuesReminderQueries(w.deps.uow).openInvoicesDueOn(w.tenant, property, ['2027-01-31']);
    const read = log.find((q) => /FROM receivables\.invoice\b/.test(q));
    expect(read).toBeDefined();
    await db.superPool.query('ANALYZE receivables.invoice');
    const client = await db.superPool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL enable_seqscan = off');
      const { rows } = await client.query<{ 'QUERY PLAN': string }>(`EXPLAIN ${read!}`, [
        w.tenant,
        property,
        ['2027-01-31', '2027-02-03'],
      ]);
      await client.query('ROLLBACK');
      const plan = rows.map((r) => r['QUERY PLAN']).join('\n');
      expect(plan).toMatch(/Index (Only )?Scan|Bitmap Index Scan/);
      expect(plan).not.toMatch(/Seq Scan/);
    } finally {
      client.release();
    }
  });

  it('COM-03 / R44: the 0031 constraint invoice_number_iff_posted, which 0136 relies on (an open invoice carries its number), exists on receivables.invoice', async () => {
    const rows = await db.superPool.query<{ def: string }>(
      `SELECT pg_get_constraintdef(c.oid) AS def FROM pg_constraint c
         JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = 'receivables' AND t.relname = 'invoice' AND c.conname = 'invoice_number_iff_posted' AND c.contype = 'c'`,
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]!.def).toMatch(/status = 'draft'.*= \(number IS NULL\)/);
  });
});
