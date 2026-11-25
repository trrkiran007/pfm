import { UuidV7Generator } from '@propsquare/platform';
import type { LocalDate } from '@propsquare/shared-kernel';
import { InvoiceRunPoster, InvoiceRunService, type ReceivablesDeps } from '@propsquare/application-receivables';
import { PgAccountRepository } from '../src/invoice-repositories';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startDb, type TestDb } from './support/db';
import { makeWorld, value, type TestWorld } from './support/world';

/**
 * I4 slice 5 through the application services and the real PostgreSQL (BIL-05, BR-BIL-01, OQ-66, NFR-02, BR-MNY-05,
 * OQ-72). The preview writes nothing financial; the post re-reads the planning facts (PREVIEW_STALE); the poster posts the
 * batches one transaction each, resumes after a crash between batches and inside one, tolerates duplicate jobs, and refuses
 * another tenant's job and another property's run (ADR-0006, NFR-08).
 */
let db: TestDb;
const ids = new UuidV7Generator();
// A5 (OQ-66): a recurring run posts on or after its period's invoice date; the period of PERIOD is invoiced on 1 December.
const IST = '2026-12-02T10:00:00';
const PERIOD = '2026-12-01' as LocalDate;

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const key = () => `run-${ids.next()}`;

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
  for (const [i, status] of unitStatuses.entries()) {
    const id = ids.next();
    units.push(id);
    w.parties.unitRows.push({ tenantId: w.tenant, propertyId: property, id, status });
    if (i < assigned)
      await db.superPool.query(
        `INSERT INTO receivables.fee_plan_assignment (id, tenant_id, property_id, fee_plan_id, target_type, target_id)
         VALUES ($1,$2,$3,$4,'unit',$5)`,
        [ids.next(), w.tenant, property, plan, id],
      );
  }
  return { property, head, plan, units };
}

/** BIL-04 / NFR-02: the batch size of the property's settings, set through the settings service (version-checked). */
async function setBatchSize(w: TestWorld, property: string, batchSize: number): Promise<void> {
  const current = value(await w.svc.settings.get(w.admin, property, w.meta));
  value(await w.svc.settings.update(w.admin, property, { batchSize }, current.version, w.meta));
}

async function count(sql: string, params: unknown[]): Promise<number> {
  return Number((await db.superPool.query<{ n: string }>(sql, params)).rows[0]?.n ?? 0);
}

/** The financial rows of a property: every row a post writes (invoices, ledger rows, accounts). */
const financial = (property: string) =>
  Promise.all([
    count(`SELECT count(*)::text AS n FROM receivables.invoice WHERE property_id = $1`, [property]),
    count(`SELECT count(*)::text AS n FROM receivables.ledger_entry WHERE property_id = $1`, [property]),
    count(`SELECT count(*)::text AS n FROM receivables.billable_account WHERE property_id = $1`, [property]),
  ]);

const runInvoices = (runId: string) =>
  count(`SELECT count(*)::text AS n FROM receivables.invoice WHERE run_id = $1`, [runId]);

async function preview(w: TestWorld, property: string, deps: ReceivablesDeps = w.deps) {
  const res = await new InvoiceRunService(deps).preview(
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

/** The deps with the uow wrapped: `before` refuses before a transaction opens; `inside` rolls back what it wrote. */
function flakyDeps(
  w: TestWorld,
  plan: { readonly killAt: number; readonly where: 'before' | 'inside' },
): ReceivablesDeps {
  let calls = 0;
  const real = w.deps.uow;
  return {
    ...w.deps,
    uow: {
      ...real,
      snapshot: real.snapshot.bind(real),
      storedIdempotency: real.storedIdempotency.bind(real),
      run: (scope, fn) => {
        calls += 1;
        const armed = calls === plan.killAt;
        if (armed && plan.where === 'before') return Promise.reject(new Error('killed between batches'));
        return real.run(scope, async (tx) => {
          const result = await fn(tx);
          if (armed && plan.where === 'inside') throw new Error('killed inside a batch');
          return result;
        });
      },
    },
  };
}

/** A live recurring invoice of an account for the period, under another plan: written as the superuser (OQ-72 backstop). */
async function seedOverlappingInvoice(w: TestWorld, property: string, unitId: string): Promise<void> {
  const account = ids.next();
  await db.superPool.query(
    `INSERT INTO receivables.billable_account (id, tenant_id, property_id, unit_id) VALUES ($1,$2,$3,$4)`,
    [account, w.tenant, property, unitId],
  );
  const series = (
    await db.superPool.query<{ id: string; collecting_entity_id: string }>(
      `SELECT id, collecting_entity_id FROM receivables.number_series WHERE property_id = $1 AND series = 'invoice' ORDER BY financial_year LIMIT 1`,
      [property],
    )
  ).rows[0]!;
  const other = ids.next();
  await db.superPool.query(
    `INSERT INTO receivables.fee_plan (id, tenant_id, property_id, name, cycle) VALUES ($1,$2,$3,'Reassigned','monthly')`,
    [other, w.tenant, property],
  );
  const entity = (
    await db.superPool.query<{ legal_name: string }>(
      `SELECT legal_name FROM receivables.collecting_entity WHERE id = $1`,
      [series.collecting_entity_id],
    )
  ).rows[0]!;
  await db.superPool.query(
    `INSERT INTO receivables.invoice (id, tenant_id, property_id, account_id, number_series_id, sequence_no, number, financial_year,
       collecting_entity_id, entity_legal_name, source, status, issue_date, due_date, subtotal_minor, tax_minor, round_off_minor,
       total_minor, amount_paid_minor, previous_balance_minor, fee_plan_id, period_start, period_end)
     VALUES ($1,$2,$3,$4,$5,999,'INV/2627/000999',2026,$6,$7,'recurring','posted','2026-12-01','2026-12-16',
       100000,18000,0,118000,0,0,$8,'2026-12-01','2026-12-31')`,
    [ids.next(), w.tenant, property, account, series.id, series.collecting_entity_id, entity.legal_name, other],
  );
}

describe('BIL-05 preview through the services', () => {
  it('BIL-05 sample: 3 units, 1 without a plan, give 2 ready items and 1 exception; nothing financial is written', async () => {
    const w = makeWorld(db, IST);
    const { property } = await fixture(w, ['vacant', 'vacant', 'vacant'], 2);
    const before = await financial(property);
    const run = await preview(w, property);
    expect(run.counts).toMatchObject({ items: 3, ready: 2, exception: 1, skipped: 0 });
    expect(await financial(property)).toEqual(before);
  });

  it('BR-BIL-01 / OQ-03: a second live recurring run for the same period is refused (RUN_EXISTS)', async () => {
    const w = makeWorld(db, IST);
    const { property } = await fixture(w, ['vacant'], 1);
    await preview(w, property);
    const again = await new InvoiceRunService(w.deps).preview(
      w.admin,
      property,
      { kind: 'recurring', period: PERIOD },
      { key: key(), requestHash: 'h' },
      w.meta,
    );
    expect(again).toMatchObject({ ok: false, error: { code: 'RUN_EXISTS' } });
  });

  it('BIL-05 / OQ-66: a plan change after the preview is PREVIEW_STALE and the run stays previewed', async () => {
    const w = makeWorld(db, IST);
    const { property, plan } = await fixture(w, ['vacant'], 1);
    const run = await preview(w, property);
    await db.superPool.query(`UPDATE receivables.fee_plan SET version = version + 1 WHERE id = $1`, [plan]);
    await db.superPool.query(`UPDATE receivables.fee_plan_line SET amount_minor = 120000 WHERE fee_plan_id = $1`, [
      plan,
    ]);
    const res = await postRun(w, property, run);
    expect(res).toMatchObject({ ok: false, error: { code: 'PREVIEW_STALE' } });
    const [row] = (
      await db.superPool.query<{ state: string }>(`SELECT state FROM receivables.invoice_run WHERE id = $1`, [run.id])
    ).rows;
    expect(row?.state).toBe('previewed');
  });
});

describe('BIL-05 batched post, resume and the re-run rules', () => {
  it('BIL-05 / BR-MNY-05: the post posts every ready unit in batches of the stored size, with gapless sequence numbers', async () => {
    const w = makeWorld(db, IST);
    const { property } = await fixture(w, ['vacant', 'vacant', 'occupied'], 3);
    await setBatchSize(w, property, 1);
    const run = await preview(w, property);
    expect(value(await postRun(w, property, run)).body.state).toBe('posting');
    const outcome = await new InvoiceRunPoster(w.deps).postRequested(jobFor(w, property, run.id));
    expect(outcome).toMatchObject({ status: 'completed', invoices: 3 });
    const numbers = await db.superPool.query<{ sequence_no: number }>(
      `SELECT sequence_no FROM receivables.invoice WHERE run_id = $1 ORDER BY sequence_no`,
      [run.id],
    );
    expect(numbers.rows.map((r) => r.sequence_no)).toEqual([1, 2, 3]);
    const [row] = (
      await db.superPool.query<{ state: string; posted_count: number }>(
        `SELECT state, posted_count FROM receivables.invoice_run WHERE id = $1`,
        [run.id],
      )
    ).rows;
    expect(row).toMatchObject({ state: 'posted', posted_count: 3 });
  });

  it('BR-BIL-01: a re-run after a plan reassignment creates 0 invoices: the account already holds the period under another plan (OQ-72)', async () => {
    const w = makeWorld(db, IST);
    const { property, units } = await fixture(w, ['vacant'], 1);
    const run = await preview(w, property);
    await seedOverlappingInvoice(w, property, units[0]!);
    const before = await runInvoices(run.id);
    value(await postRun(w, property, run));
    const outcome = await new InvoiceRunPoster(w.deps).postRequested(jobFor(w, property, run.id));
    expect(outcome).toMatchObject({ status: 'completed', invoices: 0, skipped: 1 });
    expect(await runInvoices(run.id)).toBe(before);
    const [item] = (
      await db.superPool.query<{ state: string; code: string }>(
        `SELECT state, code FROM receivables.invoice_run_item WHERE run_id = $1`,
        [run.id],
      )
    ).rows;
    expect(item).toMatchObject({ state: 'skipped', code: 'ALREADY_INVOICED' });
  });

  it('BR-BIL-01: a duplicate post job is harmless: the second delivery of a completed run posts nothing', async () => {
    const w = makeWorld(db, IST);
    const { property } = await fixture(w, ['vacant', 'vacant'], 2);
    const run = await preview(w, property);
    value(await postRun(w, property, run));
    const poster = new InvoiceRunPoster(w.deps);
    const job = jobFor(w, property, run.id);
    await poster.postRequested(job);
    const again = await poster.postRequested({ ...job, eventId: ids.next() });
    expect(again.status).toBe('completed');
    expect(await runInvoices(run.id)).toBe(2);
  });

  it('crash-resume: the processor killed between batches resumes from the unposted items, with no duplicate and no gap', async () => {
    const w = makeWorld(db, IST);
    const { property } = await fixture(w, ['vacant', 'vacant', 'vacant'], 3);
    await setBatchSize(w, property, 1);
    const run = await preview(w, property);
    value(await postRun(w, property, run));
    const job = jobFor(w, property, run.id);
    // Batch 1 is call 1 and commits; call 2 (batch 2) is refused before its transaction opens.
    await expect(new InvoiceRunPoster(flakyDeps(w, { killAt: 2, where: 'before' })).postRequested(job)).rejects.toThrow(
      /killed/,
    );
    expect(await runInvoices(run.id)).toBe(1);
    const resumed = await new InvoiceRunPoster(w.deps).postRequested({ ...job, eventId: ids.next() });
    expect(resumed.status).toBe('completed');
    const numbers = await db.superPool.query<{ sequence_no: number }>(
      `SELECT sequence_no FROM receivables.invoice WHERE run_id = $1 ORDER BY sequence_no`,
      [run.id],
    );
    expect(numbers.rows.map((r) => r.sequence_no)).toEqual([1, 2, 3]);
  });

  it('crash-resume: a batch killed inside its transaction rolls back and leaves no invoice, and the resume posts it once', async () => {
    const w = makeWorld(db, IST);
    const { property } = await fixture(w, ['vacant', 'vacant'], 2);
    await setBatchSize(w, property, 1);
    const run = await preview(w, property);
    value(await postRun(w, property, run));
    const job = jobFor(w, property, run.id);
    await expect(new InvoiceRunPoster(flakyDeps(w, { killAt: 2, where: 'inside' })).postRequested(job)).rejects.toThrow(
      /inside a batch/,
    );
    expect(await runInvoices(run.id)).toBe(1);
    expect(
      await count(
        `SELECT count(*)::text AS n FROM receivables.invoice_run_item WHERE run_id = $1 AND state = 'ready'`,
        [run.id],
      ),
    ).toBe(1);
    await new InvoiceRunPoster(w.deps).postRequested({ ...job, eventId: ids.next() });
    expect(await runInvoices(run.id)).toBe(2);
  });
});

describe('@concurrency invoice runs (NFR-02, BR-MNY-05)', () => {
  it('@concurrency: 20 parallel posts of one run give one accepted post and 19 refusals with INVALID_STATE; one set of invoices', async () => {
    const w = makeWorld(db, IST);
    const { property } = await fixture(w, ['vacant', 'vacant'], 2);
    const run = await preview(w, property);
    const service = new InvoiceRunService(w.deps);
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        service.post(w.admin, property, run.id, run.version, { key: key(), requestHash: 'p' }, w.meta),
      ),
    );
    expect(results.filter((r) => r.ok).length).toBe(1);
    expect(results.filter((r) => !r.ok).every((r) => !r.ok && r.error.code === 'INVALID_STATE')).toBe(true);
    await new InvoiceRunPoster(w.deps).postRequested(jobFor(w, property, run.id));
    expect(await runInvoices(run.id)).toBe(2);
  });

  it('@concurrency: two replicas of the poster resume one run: complete, no duplicate invoice, no gap', async () => {
    const w = makeWorld(db, IST);
    const { property } = await fixture(w, ['vacant', 'vacant', 'vacant'], 3);
    await setBatchSize(w, property, 1);
    const run = await preview(w, property);
    value(await postRun(w, property, run));
    const job = jobFor(w, property, run.id);
    await Promise.all([
      new InvoiceRunPoster(w.deps).postRequested({ ...job, eventId: ids.next() }),
      new InvoiceRunPoster(w.deps).postRequested({ ...job, eventId: ids.next() }),
    ]);
    const numbers = await db.superPool.query<{ sequence_no: number }>(
      `SELECT sequence_no FROM receivables.invoice WHERE run_id = $1 ORDER BY sequence_no`,
      [run.id],
    );
    expect(numbers.rows.map((r) => r.sequence_no)).toEqual([1, 2, 3]);
  });
});

describe('@concurrency pool pressure and lock order (NFR-02, ADR-0015)', () => {
  it('@concurrency: more requests than pool connections all complete', async () => {
    const w = makeWorld(db, IST);
    const fixtures = await Promise.all(Array.from({ length: 30 }, () => fixture(w, ['vacant'], 1)));
    const runs = await Promise.all(
      fixtures.map((f) =>
        new InvoiceRunService(w.deps).preview(
          w.admin,
          f.property,
          { kind: 'recurring', period: PERIOD },
          { key: key(), requestHash: 'h' },
          w.meta,
        ),
      ),
    );
    expect(runs.every((r) => r.ok)).toBe(true);
  });

  it('@concurrency: two runs over the same accounts post at the same time with no deadlock recorded', async () => {
    const w = makeWorld(db, IST);
    const { property } = await fixture(w, ['vacant', 'vacant', 'vacant'], 3);
    const first = await preview(w, property);
    const second = value(
      await new InvoiceRunService(w.deps).preview(
        w.admin,
        property,
        { kind: 'recurring', period: '2027-01-01' as LocalDate },
        { key: key(), requestHash: 'h' },
        w.meta,
      ),
    ).body;
    const deadlocks = async () =>
      Number(
        (
          await db.superPool.query<{ d: string }>(
            `SELECT deadlocks::text AS d FROM pg_stat_database WHERE datname = current_database()`,
          )
        ).rows[0]?.d ?? 0,
      );
    const before = await deadlocks();
    // A5: the January period is invoiced on 1 January; the clock is on or after it for both posts.
    w.setTime('2027-01-02T10:00:00');
    value(await postRun(w, property, first));
    value(await postRun(w, property, second));
    const poster = new InvoiceRunPoster(w.deps);
    await Promise.all([
      poster.postRequested(jobFor(w, property, first.id)),
      poster.postRequested(jobFor(w, property, second.id)),
    ]);
    expect(await deadlocks()).toBe(before);
    expect(await runInvoices(first.id)).toBe(3);
    expect(await runInvoices(second.id)).toBe(3);
  });
});

describe('@isolation worker jobs (NFR-08, ADR-0004)', () => {
  it('@isolation: a job for another tenant cannot read or post this run', async () => {
    const w = makeWorld(db, IST);
    const other = makeWorld(db, IST);
    const { property } = await fixture(w, ['vacant'], 1);
    const run = await preview(w, property);
    value(await postRun(w, property, run));
    const outcome = await new InvoiceRunPoster(other.deps).postRequested(jobFor(w, property, run.id));
    expect(outcome.status).toBe('not_found');
    expect(await runInvoices(run.id)).toBe(0);
  });

  it('@isolation: a job that names another property of the same tenant is refused: the processor checks the run property', async () => {
    const w = makeWorld(db, IST);
    const { property } = await fixture(w, ['vacant'], 1);
    const second = await fixture(w, ['vacant'], 1);
    const run = await preview(w, property);
    value(await postRun(w, property, run));
    const outcome = await new InvoiceRunPoster(w.deps).postRequested(jobFor(w, second.property, run.id));
    expect(outcome.status).toBe('not_found');
    expect(await runInvoices(run.id)).toBe(0);
  });
});

describe('NFR-02 bounded reads and batched writes', () => {
  it('NFR-02 / CLAUDE.md section 4: a preview of 200 units issues a bounded number of published-query calls', async () => {
    const w = makeWorld(db, IST);
    const { property } = await fixture(
      w,
      Array.from({ length: 200 }, () => 'vacant' as const),
      200,
    );
    const calls: Record<string, number> = {};
    const real = w.deps.parties;
    const counted = new Proxy(real, {
      get: (target, prop, receiver) => {
        const value = Reflect.get(target, prop, receiver);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          calls[String(prop)] = (calls[String(prop)] ?? 0) + 1;
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    const run = await preview(w, property, { ...w.deps, parties: counted });
    expect(run.counts.ready).toBe(200);
    const total = Object.values(calls).reduce((a, b) => a + b, 0);
    // Four batched reads per run (units, billable members, and from A6 the primary occupants and the parking
    // allotments, owner ruling O1 2026-11-24), each at most once whatever the unit count.
    expect(total).toBeLessThanOrEqual(4);
    expect(calls['allUnits']).toBe(1);
    expect(calls['billableMembers'] ?? 0).toBeLessThanOrEqual(1);
    expect(calls['primaryOccupants'] ?? 0).toBeLessThanOrEqual(1);
    expect(calls['parkingAllotments'] ?? 0).toBeLessThanOrEqual(1);
  });

  it('CLAUDE.md section 4 (carried): batched account creation issues one statement per party kind, not one per account', async () => {
    const w = makeWorld(db, IST);
    const property = w.property();
    await w.create(property);
    const units = Array.from({ length: 200 }, () => ids.next());
    const client = await db.appPool.connect();
    let statements = 0;
    const counting = {
      query: (...args: unknown[]) => {
        statements += 1;
        return (client.query as (...a: unknown[]) => Promise<unknown>).apply(client, args);
      },
    } as unknown as typeof client;
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.tenant_id', $1, true), set_config('app.property_id', $2, true)`, [
        w.tenant,
        property,
      ]);
      const repo = new PgAccountRepository(counting, ids, w.tenant, property, null);
      const locked = await repo.lockParties(units.map((id) => ({ kind: 'unit' as const, id })));
      expect(locked).toHaveLength(200);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
    // One insert for the units, one select that locks them: the statement count does not grow with the batch.
    expect(statements).toBeLessThanOrEqual(2);
  });
});
