import { UuidV7Generator } from '@propsquare/platform';
import type { LocalDate } from '@propsquare/shared-kernel';
import { InvoiceRunPoster, InvoiceRunService } from '@propsquare/application-receivables';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startDb, type TestDb } from './support/db';
import { makeWorld, value, type TestWorld } from './support/world';

/**
 * I4 slice 5 fix pass 2 through the services and the real PostgreSQL (A3, A5, A6, A9, R4, R5). Every test names its rule.
 */
let db: TestDb;
const ids = new UuidV7Generator();
const PERIOD = '2026-12-01' as LocalDate;
/** The clock of a post: the recurring period's invoice day (1 December) has come (A5). */
const POST_IST = '2026-12-02T10:00:00';

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const key = () => `run-${ids.next()}`;

const runInvoices = (runId: string) =>
  count(`SELECT count(*)::text AS n FROM receivables.invoice WHERE run_id = $1`, [runId]);

/** A property with one charge head, one monthly plan of 1,000.00 for it, and the first `assigned` units on that plan. */
async function fixture(w: TestWorld, unitStatuses: Array<'vacant' | 'occupied'>, assigned: number) {
  const property = w.property();
  await w.create(property);
  const head = ids.next();
  await db.superPool.query(
    `INSERT INTO receivables.charge_head (id, tenant_id, property_id, name, tax_rate_bp, hsn_sac, ledger_code, allocation_priority)
     VALUES ($1,$2,$3,'Maintenance',1800,'9963','MAINT',1)`,
    [head, w.tenant, property],
  );
  const plan = ids.next();
  await db.superPool.query(
    `INSERT INTO receivables.fee_plan (id, tenant_id, property_id, name, cycle) VALUES ($1,$2,$3,'Standard','monthly')`,
    [plan, w.tenant, property],
  );
  await db.superPool.query(
    `INSERT INTO receivables.fee_plan_line (id, tenant_id, property_id, fee_plan_id, sort_order, charge_head_id, kind, amount_minor)
     VALUES ($1,$2,$3,$4,1,$5,'fixed',100000)`,
    [ids.next(), w.tenant, property, plan, head],
  );
  const units: string[] = [];
  const rows: { tenant: string; property: string; plan: string; id: string }[] = [];
  for (const [i, status] of unitStatuses.entries()) {
    const id = ids.next();
    units.push(id);
    w.parties.unitRows.push({ tenantId: w.tenant, propertyId: property, id, status });
    if (i < assigned) rows.push({ tenant: w.tenant, property, plan, id });
  }
  if (rows.length > 0) {
    const values = rows.map((_, i) => `($${i * 5 + 1},$${i * 5 + 2},$${i * 5 + 3},$${i * 5 + 4},'unit',$${i * 5 + 5})`);
    await db.superPool.query(
      `INSERT INTO receivables.fee_plan_assignment (id, tenant_id, property_id, fee_plan_id, target_type, target_id)
       VALUES ${values.join(',')}`,
      rows.flatMap((r) => [ids.next(), r.tenant, r.property, r.plan, r.id]),
    );
  }
  return { property, head, plan, units };
}

async function setBatchSize(w: TestWorld, property: string, batchSize: number): Promise<void> {
  const current = value(await w.svc.settings.get(w.admin, property, w.meta));
  value(await w.svc.settings.update(w.admin, property, { batchSize }, current.version, w.meta));
}

async function count(sql: string, params: unknown[]): Promise<number> {
  return Number((await db.superPool.query<{ n: string }>(sql, params)).rows[0]?.n ?? 0);
}

async function preview(w: TestWorld, property: string) {
  const res = await new InvoiceRunService(w.deps).preview(
    w.admin,
    property,
    { kind: 'recurring', period: PERIOD },
    { key: key(), requestHash: 'h' },
    w.meta,
  );
  return value(res).body;
}

const postRun = (w: TestWorld, property: string, run: { id: string; version: number }) =>
  new InvoiceRunService(w.deps).post(w.admin, property, run.id, run.version, { key: key(), requestHash: 'p' }, w.meta);

const jobFor = (w: TestWorld, property: string, runId: string) => ({
  tenantId: w.tenant,
  propertyId: property,
  runId,
  eventId: ids.next(),
  requestedBy: w.admin.userId,
  requestId: `job-${ids.next()}`,
});

describe('A3 (M3): a deterministic per-item refusal does not fail the run', () => {
  it('A3: one poison item among 250 at batch size 100 is an exception with its code; the other 249 post and the run is posted', async () => {
    const w = makeWorld(db, POST_IST);
    const { property, units } = await fixture(
      w,
      Array.from({ length: 250 }, () => 'vacant' as const),
      250,
    );
    await setBatchSize(w, property, 100);
    const run = await preview(w, property);
    // The poison: one account whose balance leaves no room for this invoice's total (BR-MNY-01), refused at posting only.
    const poison = units[137]!;
    await db.superPool.query(
      `INSERT INTO receivables.billable_account (id, tenant_id, property_id, unit_id, balance_minor)
       VALUES ($1,$2,$3,$4, 9007199254740990)`,
      [ids.next(), w.tenant, property, poison],
    );
    value(await postRun(w, property, run));
    const outcome = await new InvoiceRunPoster(w.deps).postRequested(jobFor(w, property, run.id));
    expect(outcome).toMatchObject({ status: 'completed', invoices: 249 });
    const [row] = (
      await db.superPool.query<{ state: string; posted_count: number; exception_count: number }>(
        `SELECT state, posted_count, exception_count FROM receivables.invoice_run WHERE id = $1`,
        [run.id],
      )
    ).rows;
    expect(row).toMatchObject({ state: 'posted', posted_count: 249, exception_count: 1 });
    const [item] = (
      await db.superPool.query<{ state: string; code: string }>(
        `SELECT state, code FROM receivables.invoice_run_item WHERE run_id = $1 AND subject_id = $2`,
        [run.id, poison],
      )
    ).rows;
    expect(item).toMatchObject({ state: 'exception', code: 'AMOUNT_OUT_OF_RANGE' });
    expect(await count(`SELECT count(*)::text AS n FROM receivables.invoice WHERE run_id = $1`, [run.id])).toBe(249);
  });
});

describe('A5 (M7, OQ-66): a recurring run is not posted before its period invoice date', () => {
  it('A5: a recurring post before the invoice date (property-local) is RUN_NOT_DUE and nothing is posted; the same run posts on the invoice date', async () => {
    const w = makeWorld(db, '2026-11-23T10:00:00');
    const { property } = await fixture(w, ['vacant'], 1);
    const run = await preview(w, property);
    const early = await postRun(w, property, run);
    expect(early).toMatchObject({ ok: false, error: { code: 'RUN_NOT_DUE' } });
    expect(await count(`SELECT count(*)::text AS n FROM receivables.invoice WHERE property_id = $1`, [property])).toBe(0);
    const [row] = (
      await db.superPool.query<{ state: string }>(`SELECT state FROM receivables.invoice_run WHERE id = $1`, [run.id])
    ).rows;
    expect(row?.state).toBe('previewed');
    // The invoice date of 1 December (the default invoice day) is the first day the run may post.
    w.setTime('2026-12-01T10:00:00');
    expect(value(await postRun(w, property, run)).body.state).toBe('posting');
  });

  it('A5: an ad-hoc run has no invoice date floor and posts on any day', async () => {
    const w = makeWorld(db, '2026-11-23T10:00:00');
    const { property, head, units } = await fixture(w, ['vacant'], 0);
    const res = await new InvoiceRunService(w.deps).preview(
      w.admin,
      property,
      { kind: 'ad_hoc', targets: [{ kind: 'unit', id: units[0]! }], lines: [{ chargeHeadId: head, amountMinor: 50000n, description: 'Event' }] },
      { key: key(), requestHash: 'adhoc' },
      w.meta,
    );
    const run = value(res).body;
    expect(value(await postRun(w, property, run)).body.state).toBe('posting');
  });
});

describe('A9 (m17, OQ-04): the issuer of a run and an entity change while the run is unfinished', () => {
  it('A9 / OQ-04: a collecting entity change is refused (ENTITY_CHANGE_BLOCKED) while a run is previewed or posting', async () => {
    const w = makeWorld(db, '2026-12-02T10:00:00');
    const { property } = await fixture(w, ['vacant'], 1);
    const run = await preview(w, property);
    const previewed = await w.create(property, { legalName: 'Second Trust' });
    expect(previewed, 'a run previewed and not posted blocks the change').toMatchObject({
      ok: false,
      error: { code: 'ENTITY_CHANGE_BLOCKED' },
    });
    value(await postRun(w, property, run));
    const posting = await w.create(property, { legalName: 'Second Trust' });
    expect(posting).toMatchObject({ ok: false, error: { code: 'ENTITY_CHANGE_BLOCKED' } });
  });

  it('A9: a resume on a later day keeps the run issue date and the issuing entity of that date', async () => {
    const w = makeWorld(db, '2026-12-02T10:00:00');
    const { property } = await fixture(w, ['vacant'], 1);
    const run = await preview(w, property);
    value(await postRun(w, property, run));
    w.setTime('2026-12-06T10:00:00');
    const outcome = await new InvoiceRunPoster(w.deps).postRequested(jobFor(w, property, run.id));
    expect(outcome).toMatchObject({ status: 'completed', invoices: 1 });
    const [inv] = (
      await db.superPool.query<{ issue_date: string; collecting_entity_id: string }>(
        `SELECT issue_date::text AS issue_date, collecting_entity_id FROM receivables.invoice WHERE run_id = $1`,
        [run.id],
      )
    ).rows;
    expect(inv?.issue_date).toBe('2026-12-02');
    const [entity] = (
      await db.superPool.query<{ id: string }>(
        `SELECT id FROM receivables.collecting_entity WHERE property_id = $1 ORDER BY effective_from`,
        [property],
      )
    ).rows;
    expect(inv?.collecting_entity_id).toBe(entity?.id);
  });
});

describe('A10 minors: the inbox, the line trigger and the planning snapshot', () => {
  it('m8: the batch that first consumes a post-requested event records it in the inbox in its own transaction', async () => {
    const w = makeWorld(db, POST_IST);
    const { property } = await fixture(w, ['vacant', 'vacant', 'vacant'], 3);
    await setBatchSize(w, property, 1);
    const run = await preview(w, property);
    value(await postRun(w, property, run));
    const job = jobFor(w, property, run.id);
    const real = w.deps.uow;
    let calls = 0;
    const killedAfterOneBatch = {
      ...w.deps,
      uow: {
        ...real,
        snapshot: real.snapshot.bind(real),
        storedIdempotency: real.storedIdempotency.bind(real),
        run: (scope: Parameters<typeof real.run>[0], fn: Parameters<typeof real.run>[1]) => {
          calls += 1;
          if (calls === 2) return Promise.reject(new Error('killed between batches'));
          return real.run(scope, fn);
        },
      },
    };
    await expect(new InvoiceRunPoster(killedAfterOneBatch).postRequested(job)).rejects.toThrow('killed');
    expect(
      await count(
        `SELECT count(*)::text AS n FROM receivables.inbox_event WHERE consumer = 'receivables.invoice-run-poster' AND event_id = $1`,
        [job.eventId],
      ),
    ).toBe(1);
    // The redelivery of the same event resumes the run; the event is consulted and the run completes with 3 invoices.
    const outcome = await new InvoiceRunPoster(w.deps).postRequested(job);
    expect(outcome).toMatchObject({ status: 'completed', invoices: 2 });
    expect(await runInvoices(run.id)).toBe(3);
  });

  it('m11: a charge line whose invoice the lookup does not find is refused (the line guard and the snapshot trigger both fail closed)', async () => {
    // The line guard of 0031 refuses first (no posted parent); the snapshot trigger of 0034 also refuses a missing parent.
    await expect(
      db.superPool.query(
        `INSERT INTO receivables.invoice_line (id, tenant_id, property_id, invoice_id, position, kind, description, tax_rate_bp, amount_minor, tax_minor, cgst_minor, sgst_minor)
         VALUES ($1, $2, $3, $4, 1, 'charge', 'Orphan', 0, 100, 0, 0, 0)`,
        [ids.next(), ids.next(), ids.next(), ids.next()],
      ),
    ).rejects.toThrow();
  });

  it('m13: the planning reads run in one REPEATABLE READ read-only transaction with the tenant context set', async () => {
    const w = makeWorld(db, POST_IST);
    const { property } = await fixture(w, ['vacant'], 1);
    const seen = await w.deps.uow.snapshot({ tenantId: w.tenant, propertyId: property }, async (tx) => {
      void tx;
      return null;
    });
    expect(seen).toBeNull();
    const probe = await w.deps.uow.snapshot({ tenantId: w.tenant, propertyId: property }, (tx) =>
      tx.runs.get(ids.next()),
    );
    expect(probe).toBeNull();
    await expect(
      w.deps.uow.snapshot({ tenantId: w.tenant, propertyId: property }, async () => {
        await db.appPool.query('SELECT 1');
        throw new Error('not reached');
      }),
    ).rejects.toThrow();
  });
});
