import { CreditService, InvoiceRunPoster, InvoiceService, OpeningService } from '@propsquare/application-receivables';
import { InvoiceReconciliation, InvoiceRunScheduler } from '@propsquare/application-receivables/system-entry';
import { UuidV7Generator } from '@propsquare/platform';
import { FixedClock, type Actor } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startWorkerDb, type WorkerDb } from './support/db';
import {
  expectLedgerMatchesCache,
  fakeParties,
  flat,
  receivablesDepsFor,
  seedBilling,
  type FakeProperty,
} from './support/receivables';

/**
 * Independent contract-tester probes, I4 slice 6 (R-01, BR-MNY-03, BR-MNY-04, BR-MNY-05, NFR-13, CLAUDE.md section 7):
 * the reconciliation of a property whose ledger was written by every real path (opening import, ad-hoc posting, credit
 * application and reversal, cancellation, a scheduled run) finds nothing; each finding kind fires on its own tamper and
 * nothing is corrected; the read-only role cannot see findings.
 */
let db: WorkerDb;
const ids = new UuidV7Generator();
const TYPE = ids.next();
const DAY = new Date('2026-11-30T19:00:00Z'); // 2026-12-01 00:30 IST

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

const admin = (tenantId: string, propertyId: string): Actor => ({
  userId: ids.next(),
  sessionId: ids.next(),
  isPlatformAdmin: false,
  activeTenantId: tenantId,
  activePropertyId: propertyId,
  grants: [{ role: 'TENANT_ADMIN', tenantId, propertyId: null }],
});
const meta = { requestId: 'qa-s6', ip: null, userAgent: null };
const idem = () => ({ key: ids.next(), requestHash: ids.next() });

async function property(opts: { runMode?: 'wait_for_approval' | 'auto_post'; units?: number } = {}) {
  const tenantId = ids.next();
  const propertyId = ids.next();
  const units = Array.from({ length: opts.units ?? 4 }, () => ids.next());
  const fp: FakeProperty = {
    tenantId,
    propertyId,
    timezone: 'Asia/Kolkata',
    units: units.map((u) => flat(u, ids.next(), TYPE)),
  };
  // Only the first unit has a fee plan, so a scheduled run bills one account and the others stay ad hoc.
  const seeded = await seedBilling(db, {
    tenantId,
    propertyId,
    invoiceDay: 1,
    runMode: opts.runMode ?? 'auto_post',
    units: [units[0]!],
  });
  await db.superPool.query(
    `INSERT INTO receivables.number_series (id, tenant_id, property_id, collecting_entity_id, series, financial_year, prefix, next_number)
     VALUES ($1,$2,$3,$4,'opening',2026,'OPN',1)`,
    [ids.next(), tenantId, propertyId, seeded.entityId],
  );
  const clock = new FixedClock(DAY);
  const deps = receivablesDepsFor(db, clock, fakeParties([fp]));
  return { tenantId, propertyId, units, deps, clock, actor: admin(tenantId, propertyId) };
}
type Prop = Awaited<ReturnType<typeof property>>;

const reconciler = (p: Prop, alerts: Alert[]) =>
  new InvoiceReconciliation({
    uow: p.deps.uow,
    ids: p.deps.ids,
    clock: p.clock,
    properties: p.deps.properties,
    alerts: { alert: (name, attrs) => alerts.push({ name, attrs }) },
  });

const findings = async (propertyId: string) =>
  (
    await db.superPool.query(
      `SELECT kind, subject_kind, expected, actual FROM receivables.reconciliation_finding WHERE property_id = $1 ORDER BY kind`,
      [propertyId],
    )
  ).rows as { kind: string; expected: string; actual: string }[];

async function drainPosts(p: Prop): Promise<void> {
  const poster = new InvoiceRunPoster({
    uow: p.deps.uow,
    ids: p.deps.ids,
    clock: p.clock,
    properties: p.deps.properties,
    parties: { members: async () => [] },
  });
  const rows = (
    await db.superPool.query(
      `SELECT id, tenant_id, property_id, aggregate_id, payload FROM receivables.outbox_event
        WHERE type = 'receivables.invoice-run.post-requested.v1' AND property_id = $1`,
      [p.propertyId],
    )
  ).rows;
  for (const r of rows)
    await poster.postRequested({
      tenantId: r.tenant_id,
      propertyId: r.property_id,
      runId: r.aggregate_id,
      eventId: r.id,
      requestedBy: r.payload.requestedBy,
      requestId: r.id,
    });
}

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

const csv = (rows: string[][]) =>
  ['kind,unitId,memberId,amountMinor,date', ...rows.map((r) => r.join(','))].join('\r\n') + '\r\n';

describe('R-01 no false positive after every real ledger path (BR-MNY-04, BR-MNY-05)', () => {
  it('R-01: Given opening import, ad-hoc posting with credit applied, a credit reversal, a cancellation and a scheduled run, When the reconciliation runs, Then there is no finding and no alert', async () => {
    const p = await property();
    const [u1, u2, u3] = p.units as [string, string, string];
    // Opening import: an advance lot on u1 and u3 and an opening due on u2.
    const imp = await new OpeningService(p.deps).importFile(
      p.actor,
      p.propertyId,
      csv([
        ['advance', u1, '', '30000', '2026-04-01'],
        ['advance', u3, '', '10000', '2026-04-02'],
        ['due', u2, '', '5000', '2026-04-03'],
      ]),
      { dryRun: false },
      { fileHash: 'a'.repeat(64), idem: idem() },
      meta,
    );
    expect(imp.ok, JSON.stringify(imp)).toBe(true);
    const invoices = new InvoiceService(p.deps);
    const adHoc = (unit: string, amountMinor: number) => ({
      target: { unitId: unit },
      lines: [{ description: 'Levy', hsnSac: null, taxRateBp: 0, amountMinor }],
    });
    // u1: credit covers the whole invoice (paid); u3: credit covers part (partially paid); u2: unpaid, then cancelled.
    const a = await invoices.create(p.actor, p.propertyId, adHoc(u1, 20000), idem(), meta);
    const b = await invoices.create(p.actor, p.propertyId, adHoc(u3, 25000), idem(), meta);
    const c = await invoices.create(p.actor, p.propertyId, adHoc(p.units[3]!, 7000), idem(), meta);
    for (const r of [a, b, c]) expect(r.ok, JSON.stringify(r)).toBe(true);
    const cancelled = await invoices.cancel(
      p.actor,
      p.propertyId,
      (c as { value: { body: { id: string; version: number } } }).value.body.id,
      { reason: 'duplicate', version: (c as { value: { body: { version: number } } }).value.body.version },
      idem(),
      meta,
    );
    expect(cancelled.ok, JSON.stringify(cancelled)).toBe(true);
    // Reverse the credit application of the paid invoice (OQ-62).
    const app = (
      await db.superPool.query(
        `SELECT id FROM receivables.credit_application WHERE property_id = $1 AND reverses_id IS NULL AND invoice_id = $2`,
        [p.propertyId, (a as { value: { body: { id: string } } }).value.body.id],
      )
    ).rows[0] as { id: string };
    const rev = await new CreditService(p.deps).reverse(
      p.actor,
      p.propertyId,
      app.id,
      { reason: 'wrong flat' },
      idem(),
      meta,
    );
    expect(rev.ok, JSON.stringify(rev)).toBe(true);
    // A scheduled auto-post run on the invoice day (u1 has the plan).
    await new InvoiceRunScheduler(p.deps).runTenant(p.tenantId, 'qa-s6-run');
    await drainPosts(p);
    const alerts: Alert[] = [];
    await reconciler(p, alerts).checkTenant(p.tenantId, 'qa-s6');
    expect(await findings(p.propertyId)).toEqual([]);
    expect(alerts).toEqual([]);
    await expectLedgerMatchesCache(db, [p.propertyId]);
  });
});

describe('R-01 each finding kind fires on its own tamper and nothing is corrected', () => {
  async function posted() {
    const p = await property();
    await new InvoiceRunScheduler(p.deps).runTenant(p.tenantId, 'qa-s6-run');
    await drainPosts(p);
    return p;
  }

  it('R-01: Given a cached advance balance that differs from its ledger, When the reconciliation runs, Then one advance_mismatch and the mismatch alert, and the cache is untouched', async () => {
    const p = await posted();
    await tamper(`UPDATE receivables.billable_account SET advance_balance_minor = 9 WHERE property_id = $1`, [
      p.propertyId,
    ]);
    const alerts: Alert[] = [];
    await reconciler(p, alerts).checkTenant(p.tenantId, 'qa-s6');
    const f = await findings(p.propertyId);
    expect(f.map((x) => x.kind)).toEqual(['advance_mismatch']);
    expect(f[0]).toMatchObject({ expected: '0', actual: '9' });
    expect(alerts.map((a) => a.name)).toEqual(['receivables_reconciliation_mismatch']);
    const { rows } = await db.superPool.query(
      `SELECT advance_balance_minor::text AS a FROM receivables.billable_account WHERE property_id = $1`,
      [p.propertyId],
    );
    expect(rows[0].a).toBe('9');
  });

  it('R-01: Given an invoice amount_paid with no credit application, When the reconciliation runs, Then one amount_paid_mismatch', async () => {
    const p = await posted();
    await tamper(`UPDATE receivables.invoice SET amount_paid_minor = 1 WHERE property_id = $1`, [p.propertyId]);
    await reconciler(p, []).checkTenant(p.tenantId, 'qa-s6');
    expect((await findings(p.propertyId)).map((x) => x.kind)).toEqual(['amount_paid_mismatch']);
  });

  it('R-01: Given a posted run whose stored total differs from its invoices, When the reconciliation runs, Then one run_total_mismatch', async () => {
    const p = await posted();
    await tamper(
      `UPDATE receivables.invoice_run SET posted_total_minor = posted_total_minor + 100 WHERE property_id = $1 AND state = 'posted'`,
      [p.propertyId],
    );
    await reconciler(p, []).checkTenant(p.tenantId, 'qa-s6');
    expect((await findings(p.propertyId)).map((x) => x.kind)).toEqual(['run_total_mismatch']);
  });

  it('R-01: Given a ledger row deleted from an account (a gap in its sequence), When the reconciliation runs, Then the account is reported (BR-MNY-04)', async () => {
    const p = await posted();
    await tamper(`DELETE FROM receivables.ledger_entry WHERE property_id = $1`, [p.propertyId]);
    await reconciler(p, []).checkTenant(p.tenantId, 'qa-s6');
    expect((await findings(p.propertyId)).map((x) => x.kind)).toContain('balance_mismatch');
  });
});

describe('R-01 / NFR-08 the findings are not readable by the read-only or system role', () => {
  it('R-01: Given a finding, When ps_readonly reads the findings table, Then the read is refused', async () => {
    const client = await db.superPool.connect();
    let code: string | null = null;
    try {
      await client.query(`SET ROLE ps_readonly`);
      try {
        await client.query(`SELECT 1 FROM receivables.reconciliation_finding LIMIT 1`);
      } catch (e) {
        code = (e as { code?: string }).code ?? 'unknown';
      }
    } finally {
      await client.query(`RESET ROLE`).catch(() => undefined);
      client.release();
    }
    expect(code).toBe('42501');
  });
});

describe('ADM-01 audit of the actor-less writes of slice 6', () => {
  it('ADM-01: Given a scheduled run, When it previews and posts, Then every audit row of the property is of the system kind, never a user', async () => {
    const p = await property();
    await new InvoiceRunScheduler(p.deps).runTenant(p.tenantId, 'qa-audit');
    await drainPosts(p);
    const { rows } = await db.superPool.query(
      `SELECT DISTINCT actor_kind FROM audit.audit_log WHERE property_id = $1 AND action LIKE 'receivables.%'`,
      [p.propertyId],
    );
    expect(rows.map((r) => r.actor_kind)).toEqual(['system']);
  });

  // QA-DEFECT (red on purpose): CLAUDE.md section 11 and 16, ADM-01: every write is audited. The finding insert writes no audit row.
  it('ADM-01 / CLAUDE.md section 11 (audit event for every write and financial event): Given a reconciliation that writes a finding, When the check completes, Then an audit row of the system kind names the finding', async () => {
    const p = await property();
    await new InvoiceRunScheduler(p.deps).runTenant(p.tenantId, 'qa-audit');
    await drainPosts(p);
    await tamper(`UPDATE receivables.billable_account SET balance_minor = balance_minor + 1 WHERE property_id = $1`, [
      p.propertyId,
    ]);
    await reconciler(p, []).checkTenant(p.tenantId, 'qa-audit');
    const finding = (
      await db.superPool.query(`SELECT id FROM receivables.reconciliation_finding WHERE property_id = $1`, [
        p.propertyId,
      ])
    ).rows;
    expect(finding).toHaveLength(1);
    const audit = await db.superPool.query(
      `SELECT actor_kind FROM audit.audit_log WHERE property_id = $1 AND entity_id = $2`,
      [p.propertyId, finding[0].id],
    );
    expect(audit.rows.map((r) => r.actor_kind)).toEqual(['system']);
  });
});
