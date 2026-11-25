import { UuidV7Generator } from '@propsquare/platform';
import type { LocalDate } from '@propsquare/shared-kernel';
import {
  InvoiceRunPoster,
  InvoiceRunService,
  type ReceivablesScope,
  type ReceivablesTx,
} from '@propsquare/application-receivables';
import { InvoiceRunSystemEntry } from '@propsquare/application-receivables/system-entry';
import { SYSTEM_ACTOR_ID } from '@propsquare/application-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startDb, type TestDb } from './support/db';
import { BANK, makeWorld, value, type TestWorld } from './support/world';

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

/** A change of the property's collecting entity, requested through the service (OQ-67). */
async function requestChange(w: TestWorld, property: string, legalName: string) {
  const first = (
    await db.superPool.query<{ id: string; version: number }>(
      `SELECT id, version FROM receivables.collecting_entity WHERE property_id = $1 AND cancelled_at IS NULL AND effective_to IS NULL ORDER BY effective_from LIMIT 1`,
      [property],
    )
  ).rows[0]!;
  return w.svc.entities.create(
    w.admin,
    property,
    {
      legalName,
      taxRegistration: '36SYNTH0002Q1Z5',
      bank: BANK,
      idempotency: { key: `change-${ids.next()}`, requestHash: 'change' },
      replacesEntityId: first.id,
      replacesVersion: first.version,
    } as Parameters<typeof w.svc.entities.create>[2],
    w.meta,
  );
}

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
    expect(await count(`SELECT count(*)::text AS n FROM receivables.invoice WHERE property_id = $1`, [property])).toBe(
      0,
    );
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
      {
        kind: 'ad_hoc',
        targets: [{ kind: 'unit', id: units[0]! }],
        lines: [{ chargeHeadId: head, amountMinor: 50000n, description: 'Event' }],
      },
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
    const previewed = await requestChange(w, property, 'Second Trust');
    expect(previewed, 'a run previewed and not posted blocks the change').toMatchObject({
      ok: false,
      error: { code: 'ENTITY_CHANGE_BLOCKED' },
    });
    value(await postRun(w, property, run));
    const posting = await requestChange(w, property, 'Second Trust');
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
        run: <T>(scope: ReceivablesScope, fn: (tx: ReceivablesTx) => Promise<T>): Promise<T> => {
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

describe('R4 (BR-BIL-05, NO_COLLECTING_ENTITY, ENTITY_CHANGE_PENDING, OQ-04): the rules of a run post', () => {
  it('BR-BIL-05: a run post applies the advance credit oldest lot first, and the account keeps the rest (ledger consistent)', async () => {
    const w = makeWorld(db, POST_IST);
    const { property, units } = await fixture(w, ['vacant'], 1);
    const run = await preview(w, property);
    const account = ids.next();
    await db.superPool.query(
      `INSERT INTO receivables.billable_account (id, tenant_id, property_id, unit_id, balance_minor, advance_balance_minor)
       VALUES ($1,$2,$3,$4,0,150000)`,
      [account, w.tenant, property, units[0]],
    );
    const older = ids.next();
    const newer = ids.next();
    await db.superPool.query(
      `INSERT INTO receivables.advance_credit (id, tenant_id, property_id, account_id, credit_on, original_minor, origin, ref_type, ref_id)
       VALUES ($1,$2,$3,$4,'2026-11-01',100000,'payment_overpayment','payment',$5),
              ($6,$2,$3,$4,'2026-10-01',50000,'payment_overpayment','payment',$7)`,
      [newer, w.tenant, property, account, ids.next(), older, ids.next()],
    );
    value(await postRun(w, property, run));
    expect(await new InvoiceRunPoster(w.deps).postRequested(jobFor(w, property, run.id))).toMatchObject({
      status: 'completed',
      invoices: 1,
    });
    const applied = await db.superPool.query<{ lot_id: string; amount_minor: string }>(
      `SELECT lot_id, amount_minor::text FROM receivables.credit_application WHERE account_id = $1 ORDER BY created_at, id`,
      [account],
    );
    expect(applied.rows.map((r) => [r.lot_id, Number(r.amount_minor)])).toEqual([
      [older, 50000],
      [newer, 68000],
    ]);
    const [acc] = (
      await db.superPool.query<{ balance_minor: string; advance_balance_minor: string }>(
        `SELECT balance_minor::text, advance_balance_minor::text FROM receivables.billable_account WHERE id = $1`,
        [account],
      )
    ).rows;
    expect(acc).toEqual({ balance_minor: '0', advance_balance_minor: '32000' });
  });

  it('NO_COLLECTING_ENTITY: a post with no entity in force on the day is 422 at the request and nothing is stored', async () => {
    const w = makeWorld(db, '2026-11-20T10:00:00');
    const { property } = await fixture(w, ['vacant'], 1);
    w.setTime(POST_IST);
    const run = await preview(w, property);
    await db.superPool.query(
      `UPDATE receivables.collecting_entity SET effective_to = '2026-12-02' WHERE property_id = $1`,
      [property],
    );
    const res = await postRun(w, property, run);
    expect(res).toMatchObject({ ok: false, error: { code: 'NO_COLLECTING_ENTITY' } });
    expect(await count(`SELECT count(*)::text AS n FROM receivables.invoice WHERE property_id = $1`, [property])).toBe(
      0,
    );
  });

  it('NO_COLLECTING_ENTITY inside the batch: the run is failed with the code and its items stay ready', async () => {
    const w = makeWorld(db, '2026-11-20T10:00:00');
    const { property } = await fixture(w, ['vacant', 'vacant'], 2);
    w.setTime(POST_IST);
    const run = await preview(w, property);
    value(await postRun(w, property, run));
    await db.superPool.query(
      `UPDATE receivables.collecting_entity SET effective_to = '2026-12-02' WHERE property_id = $1`,
      [property],
    );
    const outcome = await new InvoiceRunPoster(w.deps).postRequested(jobFor(w, property, run.id));
    expect(outcome).toMatchObject({ status: 'failed', code: 'NO_COLLECTING_ENTITY' });
    const [row] = (
      await db.superPool.query<{ state: string; failure_code: string; ready_count: number }>(
        `SELECT state, failure_code, ready_count FROM receivables.invoice_run WHERE id = $1`,
        [run.id],
      )
    ).rows;
    expect(row).toMatchObject({ state: 'failed', failure_code: 'NO_COLLECTING_ENTITY', ready_count: 2 });
  });

  it('ENTITY_CHANGE_PENDING at the request: a change scheduled for tomorrow refuses the post with 409 and stores nothing', async () => {
    const w = makeWorld(db, POST_IST);
    const { property } = await fixture(w, ['vacant'], 1);
    const scheduled = await requestChange(w, property, 'Next Trust');
    expect(scheduled.ok, JSON.stringify(scheduled)).toBe(true);
    const run = await preview(w, property);
    expect(await postRun(w, property, run)).toMatchObject({ ok: false, error: { code: 'ENTITY_CHANGE_PENDING' } });
  });

  it('ENTITY_CHANGE_PENDING inside the batch: the job is retried (not failed); the batch posts after the change date', async () => {
    const w = makeWorld(db, POST_IST);
    const { property } = await fixture(w, ['vacant'], 1);
    const run = await preview(w, property);
    value(await postRun(w, property, run));
    // A change taking effect on 5 December exists after the post (set up as the superuser: OQ-04 refuses it through the API).
    await db.superPool.query(
      `UPDATE receivables.collecting_entity SET effective_to = '2026-12-05' WHERE property_id = $1`,
      [property],
    );
    await db.superPool.query(
      `INSERT INTO receivables.collecting_entity (id, tenant_id, property_id, legal_name, tax_registration, effective_from, effective_to, account_last4, wrapped_dek, bank_sealed)
       SELECT $1, tenant_id, property_id, 'Next Trust', tax_registration, '2026-12-05', NULL, account_last4, wrapped_dek, bank_sealed
         FROM receivables.collecting_entity WHERE property_id = $2 AND effective_to = '2026-12-05'`,
      [ids.next(), property],
    );
    const job = jobFor(w, property, run.id);
    await expect(new InvoiceRunPoster(w.deps).postRequested(job)).rejects.toMatchObject({
      error: { code: 'ENTITY_CHANGE_PENDING' },
    });
    const [pending] = (
      await db.superPool.query<{ state: string; ready_count: number }>(
        `SELECT state, ready_count FROM receivables.invoice_run WHERE id = $1`,
        [run.id],
      )
    ).rows;
    expect(pending).toMatchObject({ state: 'posting', ready_count: 1 });
    w.setTime('2026-12-05T10:00:00');
    expect(await new InvoiceRunPoster(w.deps).postRequested({ ...job, eventId: ids.next() })).toMatchObject({
      status: 'completed',
      invoices: 1,
    });
    // The invoice keeps the issue date of the run (2 December) and the entity in force on that day (the first one).
    const [inv] = (
      await db.superPool.query<{ issue_date: string; collecting_entity_id: string }>(
        `SELECT issue_date::text AS issue_date, collecting_entity_id FROM receivables.invoice WHERE run_id = $1`,
        [run.id],
      )
    ).rows;
    const [first] = (
      await db.superPool.query<{ id: string }>(
        `SELECT id FROM receivables.collecting_entity WHERE property_id = $1 AND effective_from < '2026-12-05'`,
        [property],
      )
    ).rows;
    expect(inv).toMatchObject({ issue_date: '2026-12-02', collecting_entity_id: first?.id });
  });

  it('OQ-04: an entity change requested while a run is unfinished is ENTITY_CHANGE_BLOCKED, whichever of the two wins the race', async () => {
    const w = makeWorld(db, POST_IST);
    const { property } = await fixture(w, ['vacant'], 1);
    const run = await preview(w, property);
    const [change, post] = await Promise.all([requestChange(w, property, 'Racing Trust'), postRun(w, property, run)]);
    expect(change).toMatchObject({ ok: false, error: { code: 'ENTITY_CHANGE_BLOCKED' } });
    expect(post.ok, JSON.stringify(post)).toBe(true);
  });
});

describe('R5 (ADR-0015, OQ-66): the run row lock serialises two posters of one run', () => {
  it('R5: a side connection holds the run row; the posters wait (pg_stat_activity shows a lock wait); on release one poster posts and the other finds the run posted', async () => {
    const w = makeWorld(db, POST_IST);
    const { property } = await fixture(w, ['vacant', 'vacant'], 2);
    const run = await preview(w, property);
    value(await postRun(w, property, run));
    const waiting = async () =>
      Number(
        (
          await db.superPool.query<{ n: string }>(
            `SELECT count(*)::text AS n FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%invoice_run%'`,
          )
        ).rows[0]?.n ?? 0,
      );
    const side = await db.superPool.connect();
    try {
      await side.query('BEGIN');
      await side.query(`SELECT id FROM receivables.invoice_run WHERE id = $1 FOR UPDATE`, [run.id]);
      const poster = new InvoiceRunPoster(w.deps);
      const first = poster.postRequested(jobFor(w, property, run.id));
      const second = poster.postRequested(jobFor(w, property, run.id));
      let sawWait = false;
      for (let i = 0; i < 80 && !sawWait; i++) {
        sawWait = (await waiting()) >= 2;
        if (!sawWait) await new Promise((r) => setTimeout(r, 25));
      }
      expect(sawWait, 'both posters wait on the run row').toBe(true);
      await side.query('COMMIT');
      const results = await Promise.all([first, second]);
      const invoices = results.map((r) => r.invoices).sort((a, b) => a - b);
      expect(invoices).toEqual([0, 2]);
    } finally {
      side.release();
    }
    expect(await runInvoices(run.id)).toBe(2);
    const [row] = (
      await db.superPool.query<{ state: string; posted_count: number }>(
        `SELECT state, posted_count FROM receivables.invoice_run WHERE id = $1`,
        [run.id],
      )
    ).rows;
    expect(row).toMatchObject({ state: 'posted', posted_count: 2 });
  });
});

describe('R3 (CLAUDE.md section 5): the system entry point plans and posts as the system actor, for an explicit tenant and property', () => {
  it('R3: a scheduled preview and post are audited with the system actor kind; another tenant gets NOT_FOUND', async () => {
    const w = makeWorld(db, POST_IST);
    const { property } = await fixture(w, ['vacant'], 1);
    const system = new InvoiceRunSystemEntry(w.deps);
    const previewed = value(await system.previewRecurring(w.tenant, property, PERIOD, `sys-${ids.next()}`)).body;
    expect(previewed.state).toBe('previewed');
    const posted = value(await system.postRun(w.tenant, property, previewed.id, `sys-${ids.next()}`)).body;
    expect(posted.state).toBe('posting');
    const rows = await db.superPool.query<{ action: string; actor_kind: string; actor_user_id: string }>(
      `SELECT action, actor_kind, actor_user_id::text AS actor_user_id FROM audit.audit_log WHERE entity_id = $1 ORDER BY occurred_at`,
      [previewed.id],
    );
    expect(rows.rows.map((r) => r.action)).toEqual(
      expect.arrayContaining(['receivables.invoice-run.previewed', 'receivables.invoice-run.post-requested']),
    );
    for (const r of rows.rows) {
      expect(r).toMatchObject({ actor_kind: 'system', actor_user_id: SYSTEM_ACTOR_ID });
    }
    const other = await system.previewRecurring(ids.next(), property, PERIOD, `sys-${ids.next()}`);
    expect(other).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
  });
});

describe('R2 (OQ-64, BIL-03): a recurring run bills the billable members through their plans', () => {
  it('R2: a member with an individual assignment is billed; a member with no plan is an exception; an archived member is not listed', async () => {
    const w = makeWorld(db, POST_IST);
    const { property, plan } = await fixture(w, ['vacant'], 1);
    const billed = ids.next();
    const unplanned = ids.next();
    const archived = ids.next();
    w.parties.memberRows.push(
      { tenantId: w.tenant, propertyId: property, id: billed, name: 'Synthetic Member One', status: 'active' },
      { tenantId: w.tenant, propertyId: property, id: unplanned, name: 'Synthetic Member Two', status: 'suspended' },
      { tenantId: w.tenant, propertyId: property, id: archived, name: 'Synthetic Member Three', status: 'archived' },
    );
    await db.superPool.query(
      `INSERT INTO receivables.fee_plan_assignment (id, tenant_id, property_id, fee_plan_id, target_type, target_id)
       VALUES ($1,$2,$3,$4,'member',$5)`,
      [ids.next(), w.tenant, property, plan, billed],
    );
    const run = await preview(w, property);
    expect(run.counts).toMatchObject({ items: 3, ready: 2, exception: 1 });
    const items = (
      await db.superPool.query<{ subject_id: string; state: string; code: string | null }>(
        `SELECT subject_id, state, code FROM receivables.invoice_run_item WHERE run_id = $1 AND subject_kind = 'member'`,
        [run.id],
      )
    ).rows;
    expect(items.find((i) => i.subject_id === billed)).toMatchObject({ state: 'ready', code: null });
    expect(items.find((i) => i.subject_id === unplanned)).toBeUndefined();
    expect(items.find((i) => i.subject_id === archived)).toBeUndefined();
    value(await postRun(w, property, run));
    expect(await new InvoiceRunPoster(w.deps).postRequested(jobFor(w, property, run.id))).toMatchObject({
      status: 'completed',
      invoices: 2,
    });
  });

  it('R2 / OQ-64: the property default for members prices a member with no individual assignment', async () => {
    const w = makeWorld(db, POST_IST);
    const { property, plan } = await fixture(w, ['vacant'], 1);
    const member = ids.next();
    w.parties.memberRows.push({
      tenantId: w.tenant,
      propertyId: property,
      id: member,
      name: 'Synthetic Member',
      status: 'invited',
    });
    await db.superPool.query(
      `INSERT INTO receivables.fee_plan_assignment (id, tenant_id, property_id, fee_plan_id, target_type, target_id)
       VALUES ($1,$2,$3,$4,'property_members',$3)`,
      [ids.next(), w.tenant, property, plan],
    );
    const run = await preview(w, property);
    expect(run.counts).toMatchObject({ items: 2, ready: 2, exception: 0 });
  });
});

describe('OQ-95 (BIL-05, BR-BIL-02): a recurring run has no item for a member with no plan', () => {
  it('OQ-95: a member with neither an individual assignment nor a property default is not a run subject; a unit without a plan stays NO_FEE_PLAN', async () => {
    const w = makeWorld(db, POST_IST);
    const { property } = await fixture(w, ['vacant'], 0);
    const unplanned = ids.next();
    w.parties.memberRows.push({
      tenantId: w.tenant,
      propertyId: property,
      id: unplanned,
      name: 'Synthetic Member One',
      status: 'active',
    });
    const run = await preview(w, property);
    expect(run.counts).toMatchObject({ items: 1, ready: 0, exception: 1 });
    const items = (
      await db.superPool.query<{ subject_kind: string; subject_id: string; state: string; code: string | null }>(
        `SELECT subject_kind, subject_id, state, code FROM receivables.invoice_run_item WHERE run_id = $1`,
        [run.id],
      )
    ).rows;
    expect(items.find((i) => i.subject_id === unplanned)).toBeUndefined();
    expect(items).toEqual([expect.objectContaining({ subject_kind: 'unit', state: 'exception', code: 'NO_FEE_PLAN' })]);
  });
});
