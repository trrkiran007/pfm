import { InvoiceRunPoster } from '@propsquare/application-receivables';
import { InvoiceReconciliation, InvoiceRunScheduler } from '@propsquare/application-receivables/system-entry';
import { UuidV7Generator } from '@propsquare/platform';
import { FixedClock } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startWorkerDb, type WorkerDb } from './support/db';
import { fakeParties, flat, receivablesDepsFor, seedBilling, type FakeProperty } from './support/receivables';

/**
 * I4 slice 6 (R-01, NFR-13, BR-MNY-04, BR-MNY-05): the nightly reconciliation. It recomputes every account from its ledger,
 * compares invoice settlements, checks each number series, and reconciles the run counters. A mismatch writes one finding
 * per check and raises the alert; nothing is corrected. Tampering is done as the owner in the test only (session replication
 * role off for the trigger-guarded rows), as an incident would leave it.
 */
let db: WorkerDb;
const ids = new UuidV7Generator();
const TYPE = ids.next();
const KOLKATA_FIRST = new Date('2026-11-30T19:00:00Z');

beforeAll(async () => {
  db = await startWorkerDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

interface Alert {
  readonly name: string;
  readonly attrs: Record<string, string | number>;
}

/** A tenant with one property, auto-posted on the invoice day: two flats, two invoices, one run. */
async function postedTenant() {
  const tenantId = ids.next();
  const propertyId = ids.next();
  const units = [ids.next(), ids.next()];
  const property: FakeProperty = {
    tenantId,
    propertyId,
    timezone: 'Asia/Kolkata',
    units: units.map((u) => flat(u, ids.next(), TYPE)),
  };
  await seedBilling(db, { tenantId, propertyId, invoiceDay: 1, runMode: 'auto_post', units });
  const clock = new FixedClock(KOLKATA_FIRST);
  const fakes = fakeParties([property]);
  const deps = receivablesDepsFor(db, clock, fakes);
  await new InvoiceRunScheduler(deps).runTenant(tenantId, 'req-recon-post');
  const poster = new InvoiceRunPoster({
    uow: deps.uow,
    ids: deps.ids,
    clock,
    properties: deps.properties,
    parties: { members: async () => [] },
  });
  const posts = (
    await db.superPool.query(
      `SELECT id, tenant_id, property_id, aggregate_id, payload FROM receivables.outbox_event
        WHERE type = 'receivables.invoice-run.post-requested.v1' AND property_id = $1`,
      [propertyId],
    )
  ).rows;
  for (const r of posts)
    await poster.postRequested({
      tenantId: r.tenant_id,
      propertyId: r.property_id,
      runId: r.aggregate_id,
      eventId: r.id,
      requestedBy: r.payload.requestedBy,
      requestId: r.id,
    });
  return { tenantId, propertyId, deps, fakes };
}

/** Runs the owner's tamper with the trigger guards off for this session only (an incident bypasses the application). */
async function tamper(sql: string, params: unknown[] = []): Promise<void> {
  const client = await db.superPool.connect();
  try {
    await client.query(`SET session_replication_role = replica`);
    await client.query(sql, params);
  } finally {
    await client.query(`SET session_replication_role = origin`).catch(() => undefined);
    client.release();
  }
}

const findingsOf = async (propertyId: string) =>
  (
    await db.superPool.query(
      `SELECT kind, subject_kind, expected, actual FROM receivables.reconciliation_finding WHERE property_id = $1 ORDER BY kind, subject_id`,
      [propertyId],
    )
  ).rows as { kind: string; subject_kind: string; expected: string; actual: string }[];

function reconciler(
  deps: ReturnType<typeof postedTenant> extends Promise<infer T> ? T['deps'] : never,
  alerts: Alert[],
  clock = new FixedClock(KOLKATA_FIRST),
) {
  return new InvoiceReconciliation({
    uow: deps.uow,
    ids: deps.ids,
    clock,
    properties: deps.properties,
    alerts: { alert: (name, attrs) => alerts.push({ name, attrs }) },
  });
}

describe('R-01 nightly reconciliation (NFR-13, BR-MNY-04, BR-MNY-05)', () => {
  it('R-01: Given a clean ledger and a clean run, When the reconciliation runs, Then no finding is written and no alert is raised', async () => {
    const t = await postedTenant();
    const alerts: Alert[] = [];
    await reconciler(t.deps, alerts).checkTenant(t.tenantId, 'req-clean');
    expect(await findingsOf(t.propertyId)).toEqual([]);
    expect(alerts).toEqual([]);
  });

  it('R-01: Given a cached account balance that differs from its ledger, When the reconciliation runs, Then one balance finding is written, the alert is raised, and the cache is not corrected', async () => {
    const t = await postedTenant();
    await tamper(
      `UPDATE receivables.billable_account SET balance_minor = balance_minor + 7 WHERE property_id = $1 AND id = (
      SELECT id FROM receivables.billable_account WHERE property_id = $1 ORDER BY id LIMIT 1)`,
      [t.propertyId],
    );
    const alerts: Alert[] = [];
    await reconciler(t.deps, alerts).checkTenant(t.tenantId, 'req-bal');
    const found = await findingsOf(t.propertyId);
    expect(found.filter((f) => f.kind === 'balance_mismatch')).toHaveLength(1);
    expect(alerts.map((a) => a.name)).toContain('receivables_reconciliation_mismatch');
    const { rows } = await db.superPool.query(
      `SELECT balance_minor, (SELECT coalesce(sum(balance_delta),0) FROM receivables.ledger_entry l WHERE l.account_id = a.id) AS dues
         FROM receivables.billable_account a WHERE property_id = $1 ORDER BY id LIMIT 1`,
      [t.propertyId],
    );
    expect(BigInt(rows[0].balance_minor)).not.toBe(BigInt(rows[0].dues));
  });

  it('R-01: Given a number series whose next number is wrong, When the reconciliation runs, Then one series finding names the expected next number', async () => {
    const t = await postedTenant();
    await tamper(`UPDATE receivables.number_series SET next_number = next_number + 1 WHERE property_id = $1`, [
      t.propertyId,
    ]);
    const alerts: Alert[] = [];
    await reconciler(t.deps, alerts).checkTenant(t.tenantId, 'req-series');
    const found = await findingsOf(t.propertyId);
    expect(found).toEqual([expect.objectContaining({ kind: 'series_next_number', subject_kind: 'number_series' })]);
    expect(alerts.map((a) => a.name)).toContain('receivables_number_series_gap');
  });

  it('R-01: Given a gap in the invoice sequence, When the reconciliation runs, Then one series_gap finding is written', async () => {
    const t = await postedTenant();
    await tamper(`UPDATE receivables.invoice SET sequence_no = 9 WHERE property_id = $1 AND sequence_no = 2`, [
      t.propertyId,
    ]);
    const alerts: Alert[] = [];
    await reconciler(t.deps, alerts).checkTenant(t.tenantId, 'req-gap');
    const found = await findingsOf(t.propertyId);
    expect(found.some((f) => f.kind === 'series_gap')).toBe(true);
    expect(alerts.map((a) => a.name)).toContain('receivables_number_series_gap');
  });

  it('R-01: Given a run whose posted count differs from its invoices, When the reconciliation runs, Then one run_count_mismatch finding is written', async () => {
    const t = await postedTenant();
    await tamper(`UPDATE receivables.invoice_run SET posted_count = posted_count + 1 WHERE property_id = $1`, [
      t.propertyId,
    ]);
    const alerts: Alert[] = [];
    await reconciler(t.deps, alerts).checkTenant(t.tenantId, 'req-run');
    expect((await findingsOf(t.propertyId)).filter((f) => f.kind === 'run_count_mismatch')).toHaveLength(1);
  });

  it('R-01: Given the same mismatch checked again the same day, When the reconciliation runs twice, Then the finding is written once', async () => {
    const t = await postedTenant();
    await tamper(
      `UPDATE receivables.billable_account SET advance_balance_minor = advance_balance_minor + 3 WHERE property_id = $1 AND id = (
      SELECT id FROM receivables.billable_account WHERE property_id = $1 ORDER BY id LIMIT 1)`,
      [t.propertyId],
    );
    const clock = new FixedClock(KOLKATA_FIRST);
    const alerts: Alert[] = [];
    await reconciler(t.deps, alerts, clock).checkTenant(t.tenantId, 'req-d1');
    await reconciler(t.deps, alerts, clock).checkTenant(t.tenantId, 'req-d2');
    expect((await findingsOf(t.propertyId)).filter((f) => f.kind === 'advance_mismatch')).toHaveLength(1);
  });

  it('R-01 (@isolation): Given tenant B has a mismatch, When tenant A is reconciled, Then no finding of B is read or written under A', async () => {
    const a = await postedTenant();
    const b = await postedTenant();
    await tamper(`UPDATE receivables.billable_account SET balance_minor = balance_minor + 1 WHERE property_id = $1`, [
      b.propertyId,
    ]);
    const alerts: Alert[] = [];
    const reports = await reconciler(a.deps, alerts).checkTenant(a.tenantId, 'req-iso');
    expect(reports.every((r) => r.propertyId !== b.propertyId)).toBe(true);
    expect(await findingsOf(b.propertyId)).toEqual([]);
    expect(await findingsOf(a.propertyId)).toEqual([]);
  });

  it('R-01: Given a finding raised, When its alert is recorded, Then the alert carries the kind and ids only (CLAUDE.md section 10)', async () => {
    const t = await postedTenant();
    await tamper(`UPDATE receivables.billable_account SET balance_minor = balance_minor + 2 WHERE property_id = $1`, [
      t.propertyId,
    ]);
    const alerts: Alert[] = [];
    await reconciler(t.deps, alerts).checkTenant(t.tenantId, 'req-pii');
    expect(alerts.length).toBeGreaterThan(0);
    for (const a of alerts) for (const v of Object.values(a.attrs)) expect(String(v)).not.toMatch(/@|INV\//);
  });
});

describe('m5 (R-01, BR-MNY-03): a reconciliation finding is append-only for the owner too, and never soft-deleted', () => {
  /** One finding row, written as the owner (the fixture of the guards). */
  async function oneFinding(): Promise<{ id: string; propertyId: string }> {
    const propertyId = ids.next();
    const id = ids.next();
    await db.superPool.query(
      `INSERT INTO receivables.reconciliation_finding (id, tenant_id, property_id, check_date, kind, subject_kind, subject_id, expected, actual)
       VALUES ($1, $2, $3, '2026-12-01', 'series_gap', 'number_series', $4, '51', 'absent')`,
      [id, ids.next(), propertyId, ids.next()],
    );
    return { id, propertyId };
  }

  it('m5: Given a finding, When the owner updates it, Then the append-only trigger refuses the change (not only the grant)', async () => {
    const f = await oneFinding();
    await expect(
      db.superPool.query(`UPDATE receivables.reconciliation_finding SET expected = 'changed' WHERE id = $1`, [f.id]),
    ).rejects.toThrow(/append-only/);
  });

  it('m5: Given findings, When the owner truncates the table, Then the statement-level trigger refuses it and the rows stay', async () => {
    const f = await oneFinding();
    await expect(db.superPool.query(`TRUNCATE receivables.reconciliation_finding`)).rejects.toThrow(/append-only/);
    const left = await db.superPool.query(
      `SELECT count(*)::int AS n FROM receivables.reconciliation_finding WHERE id = $1`,
      [f.id],
    );
    expect(left.rows[0].n).toBe(1);
  });

  it('m5: Given a finding, When it is written with a deleted_at, Then the CHECK refuses it (a finding is never soft-deleted)', async () => {
    await expect(
      db.superPool.query(
        `INSERT INTO receivables.reconciliation_finding (id, tenant_id, property_id, check_date, kind, subject_kind, subject_id, expected, actual, deleted_at)
         VALUES ($1, $2, $3, '2026-12-01', 'series_gap', 'number_series', $4, '51', 'absent', now())`,
        [ids.next(), ids.next(), ids.next(), ids.next()],
      ),
    ).rejects.toThrow(/reconciliation_finding_not_deleted|check constraint/);
  });
});
