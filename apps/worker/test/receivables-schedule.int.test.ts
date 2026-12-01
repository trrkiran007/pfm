import { InvoiceRunPoster, InvoiceRunService } from '@propsquare/application-receivables';
import {
  InvoiceReconciliation,
  InvoiceRunScheduler,
  InvoiceRunSlotError,
  RUN_REFUSED_ALERT,
} from '@propsquare/application-receivables/system-entry';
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
 * I4 slice 6 (BIL-06, BR-BIL-01, BR-BIL-03, OQ-66, OQ-63, OQ-81, OQ-88, NFR-08): the scheduler's tenant slot and its
 * per-property runs, against the real receivables database. The clock is simulated (CLAUDE.md section 13).
 * Every test names its requirement.
 */
let db: WorkerDb;
const ids = new UuidV7Generator();
const TYPE = ids.next();

beforeAll(async () => {
  db = await startWorkerDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

/** 2026-12-01 00:30 in Asia/Kolkata is 2026-11-30 19:00 UTC: the UTC day is still the 30th. */
const KOLKATA_FIRST = new Date('2026-11-30T19:00:00Z');

interface Tenant {
  readonly id: string;
  readonly property: string;
  readonly units: string[];
}

function newTenant(): Tenant {
  return { id: ids.next(), property: ids.next(), units: [ids.next(), ids.next()] };
}

/** A property of a tenant with two flats, billing seeded with the invoice day and run mode. */
async function setUp(
  t: Tenant,
  opts: {
    timezone?: string;
    invoiceDay?: number;
    runMode?: 'wait_for_approval' | 'auto_post';
    archived?: boolean;
  } = {},
  clock = new FixedClock(KOLKATA_FIRST),
) {
  const property: FakeProperty = {
    tenantId: t.id,
    propertyId: t.property,
    timezone: opts.timezone ?? 'Asia/Kolkata',
    archived: opts.archived,
    units: t.units.map((u) => flat(u, ids.next(), TYPE)),
  };
  const seeded = await seedBilling(db, {
    tenantId: t.id,
    propertyId: t.property,
    invoiceDay: opts.invoiceDay ?? 1,
    runMode: opts.runMode ?? 'wait_for_approval',
    units: t.units,
    setUpAt: clock.now(),
  });
  const fakes = fakeParties([property]);
  return { clock, deps: receivablesDepsFor(db, clock, fakes), fakes, property, entityId: seeded.entityId };
}

/** The staff actor of a tenant (TENANT_ADMIN): the one who previews, discards or posts a run by hand. */
function staffOf(t: Tenant): Actor {
  return {
    userId: ids.next(),
    sessionId: ids.next(),
    isPlatformAdmin: false,
    activeTenantId: t.id,
    activePropertyId: t.property,
    grants: [{ role: 'TENANT_ADMIN', tenantId: t.id, propertyId: null }],
  };
}

/**
 * OQ-67: a change of collecting entity requested today that takes effect on `from`. The current entity ends the day
 * before; the new one has the series of its year (as its creation opens it), with its own prefix.
 */
async function scheduleEntityChange(t: Tenant, oldEntityId: string, from: string): Promise<string> {
  const newEntityId = ids.next();
  await db.superPool.query(`UPDATE receivables.collecting_entity SET effective_to = $2 WHERE id = $1`, [
    oldEntityId,
    from,
  ]);
  await db.superPool.query(
    `INSERT INTO receivables.collecting_entity (id, tenant_id, property_id, legal_name, tax_registration, effective_from,
       account_last4, wrapped_dek, bank_sealed)
     VALUES ($1,$2,$3,'Worker Trust Two',NULL,$4,'5678','\\x00','\\x00')`,
    [newEntityId, t.id, t.property, from],
  );
  await db.superPool.query(
    `INSERT INTO receivables.number_series (id, tenant_id, property_id, collecting_entity_id, series, financial_year, prefix,
       next_number)
     VALUES ($1,$2,$3,$4,'invoice',2026,'NEW',1)`,
    [ids.next(), t.id, t.property, newEntityId],
  );
  return newEntityId;
}

/** The posted invoices of a property with their issuing entity, series and issue date (ids and dates only). */
const invoicesOf = async (propertyId: string) =>
  (
    await db.superPool.query(
      `SELECT i.collecting_entity_id AS entity, n.financial_year AS fy, i.sequence_no, i.issue_date::text AS issue_date
         FROM receivables.invoice i JOIN receivables.number_series n ON n.id = i.number_series_id
        WHERE i.property_id = $1 ORDER BY n.financial_year, i.sequence_no`,
      [propertyId],
    )
  ).rows as { entity: string; fy: number; sequence_no: number; issue_date: string }[];

/** An alert sink that keeps what it was given (the name and the ids and codes only). */
function alertSink() {
  const alerts: { name: string; attrs: Record<string, string | number> }[] = [];
  return {
    alerts,
    sink: { alert: (name: string, attrs: Record<string, string | number>) => alerts.push({ name, attrs }) },
  };
}

const DAY = 24 * 3_600_000;

const runsOf = async (propertyId: string) =>
  (
    await db.superPool.query(
      `SELECT id, state, period_start::text AS period_start, issue_date::text AS issue_date, version
         FROM receivables.invoice_run WHERE property_id = $1 ORDER BY created_at, id`,
      [propertyId],
    )
  ).rows as { id: string; state: string; period_start: string; issue_date: string | null; version: number }[];

const outboxOf = async (type: string, propertyId: string) =>
  (
    await db.superPool.query(
      `SELECT id, tenant_id, property_id, aggregate_id, payload FROM receivables.outbox_event
        WHERE type = $1 AND property_id = $2 ORDER BY occurred_at, id`,
      [type, propertyId],
    )
  ).rows as {
    id: string;
    tenant_id: string;
    property_id: string;
    aggregate_id: string;
    payload: Record<string, unknown>;
  }[];

/** Delivers the post requests of a property as the relay and the worker's handler would (the poster is the worker's). */
async function drainPosts(deps: ReturnType<typeof receivablesDepsFor>, propertyId: string): Promise<void> {
  const poster = new InvoiceRunPoster({
    uow: deps.uow,
    ids: deps.ids,
    clock: deps.clock,
    properties: deps.properties,
    parties: { members: async () => [] },
  });
  for (const row of await outboxOf('receivables.invoice-run.post-requested.v1', propertyId)) {
    await poster.postRequested({
      tenantId: row.tenant_id,
      propertyId: row.property_id,
      runId: row.aggregate_id,
      eventId: row.id,
      requestedBy: (row.payload as { requestedBy: string }).requestedBy,
      requestId: row.id,
    });
  }
}

describe('BIL-06 isolation of the slot (M3)', () => {
  it('M2 (OQ-66, BIL-05): Given a system run awaiting approval whose planning changed, and the property switched to auto-post, When the slot runs, Then the stale run is discarded by the system, the period is previewed again and posted, and the slot does not fail', async () => {
    const t = newTenant();
    const { deps } = await setUp(t, { runMode: 'wait_for_approval' });
    const scheduler = new InvoiceRunScheduler(deps);
    await scheduler.runTenant(t.id, 'req-m2-a');
    const [first] = await runsOf(t.property);
    await db.superPool.query(
      `UPDATE receivables.fee_plan_line SET amount_minor = amount_minor + 100 WHERE property_id = $1`,
      [t.property],
    );
    await db.superPool.query(`UPDATE receivables.property_billing SET run_mode = 'auto_post' WHERE property_id = $1`, [
      t.property,
    ]);
    const outcomes = await scheduler.runTenant(t.id, 'req-m2-b');
    expect(outcomes.map((o) => o.outcome)).toEqual(['posting']);
    await drainPosts(deps, t.property);
    const after = await runsOf(t.property);
    expect(after.map((r) => r.state).sort()).toEqual(['discarded', 'posted']);
    expect(after.find((r) => r.id === first!.id)!.state).toBe('discarded');
    await expectLedgerMatchesCache(db, [t.property]);
  });

  it('M3: Given three properties of one tenant and the first one throws, When the slot runs, Then the other two are processed and the slot fails with ids only', async () => {
    const t = newTenant();
    const props = [ids.next(), ids.next(), ids.next()];
    const fakesList: FakeProperty[] = [];
    for (const propertyId of props) {
      const units = [ids.next(), ids.next()];
      fakesList.push({
        tenantId: t.id,
        propertyId,
        timezone: 'Asia/Kolkata',
        units: units.map((u) => flat(u, ids.next(), TYPE)),
      });
      await seedBilling(db, {
        tenantId: t.id,
        propertyId,
        invoiceDay: 1,
        runMode: 'wait_for_approval',
        units,
        prefix: `P${fakesList.length}`,
      });
    }
    const clock = new FixedClock(KOLKATA_FIRST);
    const deps = receivablesDepsFor(db, clock, fakeParties(fakesList));
    const broken = props[0]!;
    const isolated = {
      ...deps,
      properties: {
        find: async (tid: string, pid: string) => {
          if (pid === broken) throw new Error('directory unavailable');
          return deps.properties.find(tid, pid);
        },
      },
    };
    const err = await new InvoiceRunScheduler(isolated).runTenant(t.id, 'req-m3').then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err).not.toBeNull();
    expect(err!.message).toContain(broken);
    expect(err!.message).not.toContain('directory unavailable');
    expect(await runsOf(props[1]!)).toHaveLength(1);
    expect(await runsOf(props[2]!)).toHaveLength(1);
    expect(await runsOf(broken)).toHaveLength(0);
  });
});

describe('BIL-06 scheduled recurring runs (I4 slice 6)', () => {
  it('O2 (OQ-90): Given an auto-post property whose period run was previewed by staff, When the slot runs on the invoice day, Then the staff run is not posted and the slot counts it as handled', async () => {
    const t = newTenant();
    const { deps } = await setUp(t, { runMode: 'auto_post' });
    const staff: Actor = {
      userId: ids.next(),
      sessionId: ids.next(),
      isPlatformAdmin: false,
      activeTenantId: t.id,
      activePropertyId: t.property,
      grants: [{ role: 'TENANT_ADMIN', tenantId: t.id, propertyId: null }],
    };
    const previewed = await new InvoiceRunService(deps).preview(
      staff,
      t.property,
      { kind: 'recurring', period: '2026-12-01' },
      { key: ids.next(), requestHash: ids.next() },
      { requestId: 'o2-staff', ip: null, userAgent: null },
    );
    expect(previewed.ok, JSON.stringify(previewed)).toBe(true);
    const outcomes = await new InvoiceRunScheduler(deps).runTenant(t.id, 'req-o2');
    expect(outcomes.map((o) => o.outcome)).toEqual(['existing']);
    expect((await runsOf(t.property)).map((r) => r.state)).toEqual(['previewed']);
    expect(await outboxOf('receivables.invoice-run.post-requested.v1', t.property)).toHaveLength(0);
  });

  it('BIL-06: Given invoice day 1 in Asia/Kolkata and wait for approval, When the tenant slot runs on the invoice day, Then one run awaits approval and one awaiting-approval event is written', async () => {
    const t = newTenant();
    const { deps } = await setUp(t);
    const scheduler = new InvoiceRunScheduler(deps);
    await scheduler.runTenant(t.id, 'req-bil06-a');
    const runs = await runsOf(t.property);
    expect(runs.map((r) => r.state)).toEqual(['awaiting_approval']);
    expect(runs[0]!.period_start).toBe('2026-12-01');
    const events = await outboxOf('receivables.invoice-run.awaiting-approval.v1', t.property);
    expect(events).toHaveLength(1);
    expect(events[0]!.payload).toEqual({
      runId: runs[0]!.id,
      kind: 'recurring',
      periodStart: '2026-12-01',
      periodEnd: '2026-12-31',
    });
  });

  it('BIL-06: Given a run awaiting approval, When the slot runs again the same day and a second replica runs it at the same time, Then still one run and one event', async () => {
    const t = newTenant();
    const { deps } = await setUp(t);
    const scheduler = new InvoiceRunScheduler(deps);
    await Promise.all([scheduler.runTenant(t.id, 'req-a'), scheduler.runTenant(t.id, 'req-b')]);
    await scheduler.runTenant(t.id, 'req-c');
    expect(await runsOf(t.property)).toHaveLength(1);
    expect(await outboxOf('receivables.invoice-run.awaiting-approval.v1', t.property)).toHaveLength(1);
  });

  it('BIL-06 / O1 (OQ-89): Given one instant on the UTC day before the invoice day, When Kolkata is configured before its invoice day and Los Angeles before November, Then the Kolkata property is due for December and the Los Angeles property is not', async () => {
    const k = newTenant();
    const la = newTenant();
    const kolkata = await setUp(k);
    const laClock = new FixedClock(KOLKATA_FIRST);
    const laProperty: FakeProperty = {
      tenantId: la.id,
      propertyId: la.property,
      timezone: 'America/Los_Angeles',
      units: la.units.map((u) => flat(u, ids.next(), TYPE)),
    };
    await seedBilling(db, {
      tenantId: la.id,
      propertyId: la.property,
      invoiceDay: 1,
      runMode: 'wait_for_approval',
      units: la.units,
      setUpAt: new Date('2026-10-15T12:00:00Z'),
    });
    const both = fakeParties([kolkata.property, laProperty]);
    const deps = receivablesDepsFor(db, laClock, both);
    const scheduler = new InvoiceRunScheduler(deps);
    await scheduler.runTenant(k.id, 'req-k');
    await scheduler.runTenant(la.id, 'req-la');
    const kolkataRuns = await runsOf(k.property);
    expect(kolkataRuns).toHaveLength(1);
    expect(kolkataRuns[0]!.period_start).toBe('2026-12-01');
    // O1 (OQ-89): Los Angeles is still in November on this instant, so its November period is the catch-up, never December.
    const laRuns = await runsOf(la.property);
    expect(laRuns.some((r) => r.period_start === '2026-12-01')).toBe(false);
    expect(laRuns.map((r) => r.period_start)).toEqual(['2026-11-01']);
  });

  it('BIL-06 / O1 (OQ-89): Given a Los Angeles property configured before November that already has its November run, When the slot runs on the same instant, Then no new run is written', async () => {
    const la = newTenant();
    const laClock = new FixedClock(KOLKATA_FIRST);
    const laProperty: FakeProperty = {
      tenantId: la.id,
      propertyId: la.property,
      timezone: 'America/Los_Angeles',
      units: la.units.map((u) => flat(u, ids.next(), TYPE)),
    };
    await seedBilling(db, {
      tenantId: la.id,
      propertyId: la.property,
      invoiceDay: 1,
      runMode: 'wait_for_approval',
      units: la.units,
      setUpAt: new Date('2026-10-15T12:00:00Z'),
    });
    const deps = receivablesDepsFor(db, laClock, fakeParties([laProperty]));
    const previewed = await new InvoiceRunService(deps).preview(
      staffOf(la),
      la.property,
      { kind: 'recurring', period: '2026-11-01' },
      { key: ids.next(), requestHash: ids.next() },
      { requestId: 'o1-la-staff', ip: null, userAgent: null },
    );
    expect(previewed.ok, JSON.stringify(previewed)).toBe(true);
    const outcomes = await new InvoiceRunScheduler(deps).runTenant(la.id, 'req-la-nov');
    expect(outcomes.map((o) => o.outcome)).toEqual(['existing']);
    expect((await runsOf(la.property)).map((r) => r.period_start)).toEqual(['2026-11-01']);
  });
  it('BIL-06: Given auto-post on the invoice day, When the slot runs, Then the run is posted through the poster with the invoice day as issue date and no approval wait', async () => {
    const t = newTenant();
    const { deps } = await setUp(t, { runMode: 'auto_post' });
    await new InvoiceRunScheduler(deps).runTenant(t.id, 'req-auto');
    expect((await runsOf(t.property)).map((r) => r.state)).toEqual(['posting']);
    await drainPosts(deps, t.property);
    const runs = await runsOf(t.property);
    expect(runs.map((r) => r.state)).toEqual(['posted']);
    expect(runs[0]!.issue_date).toBe('2026-12-01');
    const invoices = await db.superPool.query(
      `SELECT issue_date::text AS d, sequence_no FROM receivables.invoice WHERE property_id = $1 ORDER BY sequence_no`,
      [t.property],
    );
    expect(invoices.rows).toEqual([
      { d: '2026-12-01', sequence_no: 1 },
      { d: '2026-12-01', sequence_no: 2 },
    ]);
    await expectLedgerMatchesCache(db, [t.property]);
  });

  it('BIL-06: Given a run already posted for the period, When the slot runs again, Then no run is written (the second fire creates nothing)', async () => {
    const t = newTenant();
    const { deps } = await setUp(t, { runMode: 'auto_post' });
    const scheduler = new InvoiceRunScheduler(deps);
    await scheduler.runTenant(t.id, 'req-1');
    await drainPosts(deps, t.property);
    await scheduler.runTenant(t.id, 'req-2');
    expect(await runsOf(t.property)).toHaveLength(1);
  });

  it('BIL-06: Given invoice day 28 and February 2027, When the slot runs on 27 February, Then nothing is due, and on 28 February the February run is due', async () => {
    const t = newTenant();
    const clock = new FixedClock(new Date('2027-02-27T06:00:00Z'));
    const { deps } = await setUp(t, { invoiceDay: 28 }, clock);
    const scheduler = new InvoiceRunScheduler(deps);
    await scheduler.runTenant(t.id, 'req-27');
    expect(await runsOf(t.property)).toHaveLength(0);
    clock.advanceMs(24 * 3_600_000);
    await scheduler.runTenant(t.id, 'req-28');
    expect((await runsOf(t.property)).map((r) => r.period_start)).toEqual(['2027-02-01']);
  });

  it('BIL-06: Given the first of April, When the slot runs for a property whose financial year starts in April, Then the run is the first period of the new financial year', async () => {
    const t = newTenant();
    const clock = new FixedClock(new Date('2027-03-31T18:30:00Z')); // 2027-04-01 00:00 in Asia/Kolkata
    const { deps } = await setUp(t, {}, clock);
    await new InvoiceRunScheduler(deps).runTenant(t.id, 'req-fy');
    expect((await runsOf(t.property)).map((r) => r.period_start)).toEqual(['2027-04-01']);
  });

  it('BIL-06 (@isolation): Given two tenants with due properties, When tenant A runs its slot, Then tenant B is neither read into a run nor written', async () => {
    const a = newTenant();
    const b = newTenant();
    const clock = new FixedClock(KOLKATA_FIRST);
    const pa = await setUp(a, {}, clock);
    const pb = await setUp(b, {}, clock);
    const deps = receivablesDepsFor(db, clock, fakeParties([pa.property, pb.property]));
    await new InvoiceRunScheduler(deps).runTenant(a.id, 'req-iso');
    expect(await runsOf(a.property)).toHaveLength(1);
    expect(await runsOf(b.property)).toHaveLength(0);
    expect(await outboxOf('receivables.invoice-run.awaiting-approval.v1', b.property)).toHaveLength(0);
  });

  it('BIL-06 (@isolation): Given tenant A, When its job names a property of tenant B, Then the property is refused and nothing is written', async () => {
    const a = newTenant();
    const b = newTenant();
    const clock = new FixedClock(KOLKATA_FIRST);
    const pa = await setUp(a, {}, clock);
    const pb = await setUp(b, {}, clock);
    const deps = receivablesDepsFor(db, clock, fakeParties([pa.property, pb.property]));
    const outcome = await new InvoiceRunScheduler(deps).runProperty(a.id, b.property, 'req-x');
    expect(outcome.outcome).toBe('refused');
    expect(await runsOf(b.property)).toHaveLength(0);
  });

  it('BIL-06: Given an archived property, When its slot runs, Then no run is written (ORG-07)', async () => {
    const t = newTenant();
    const { deps } = await setUp(t, { archived: true });
    await new InvoiceRunScheduler(deps).runTenant(t.id, 'req-arch');
    expect(await runsOf(t.property)).toHaveLength(0);
  });

  it('BIL-05 (stale posting sweep): Given a run stuck in posting for longer than the interval, When the sweeper runs, Then its post request is re-emitted and the run stays posting', async () => {
    const t = newTenant();
    const clock = new FixedClock(KOLKATA_FIRST);
    const { deps } = await setUp(t, { runMode: 'auto_post' }, clock);
    await new InvoiceRunScheduler(deps).runTenant(t.id, 'req-stuck');
    await db.superPool.query(
      `UPDATE receivables.invoice_run SET updated_at = $2::timestamptz - interval '2 hours' WHERE property_id = $1`,
      [t.property, clock.now()],
    );
    const before = (await outboxOf('receivables.invoice-run.post-requested.v1', t.property)).length;
    const swept = await new InvoiceRunScheduler(deps).sweepStalePosting(t.id, 3_600_000, 'req-sweep');
    expect(swept).toHaveLength(1);
    expect((await outboxOf('receivables.invoice-run.post-requested.v1', t.property)).length).toBe(before + 1);
    expect((await runsOf(t.property)).map((r) => r.state)).toEqual(['posting']);
  });

  it('BIL-06: Given a run awaiting approval, When a user posts it on the invoice day, Then the existing post path accepts it and the post request is written', async () => {
    const t = newTenant();
    const { deps } = await setUp(t);
    await new InvoiceRunScheduler(deps).runTenant(t.id, 'req-appr');
    const [run] = await runsOf(t.property);
    const actor = {
      userId: ids.next(),
      sessionId: ids.next(),
      isPlatformAdmin: false,
      activeTenantId: t.id,
      activePropertyId: t.property,
      grants: [{ role: 'TENANT_ADMIN' as const, tenantId: t.id, propertyId: null }],
    };
    const result = await new InvoiceRunService(deps).post(
      actor,
      t.property,
      run!.id,
      run!.version,
      { key: `approve-${run!.id}`, requestHash: 'approve' },
      { requestId: 'req-approve', ip: null, userAgent: null },
    );
    expect(result.ok).toBe(true);
    expect((await runsOf(t.property))[0]!.state).toBe('posting');
    expect(await outboxOf('receivables.invoice-run.post-requested.v1', t.property)).toHaveLength(1);
  });
});

describe('m2 (BR-BIL-01, OQ-66): a discarded run is never answered again in place of a new plan', () => {
  it('m2: Given the scheduler planned the invoice day and staff discarded that run, When the slot runs again the same day, Then a new run is planned and the discarded run stays discarded', async () => {
    const t = newTenant();
    const { deps } = await setUp(t, {}, new FixedClock(KOLKATA_FIRST));
    const scheduler = new InvoiceRunScheduler(deps);
    await scheduler.runTenant(t.id, 'req-m2-a');
    const [first] = await runsOf(t.property);
    const discarded = await new InvoiceRunService(deps).discard(staffOf(t), t.property, first!.id, first!.version, {
      requestId: 'm2-discard',
      ip: null,
      userAgent: null,
    });
    expect(discarded.ok, JSON.stringify(discarded)).toBe(true);
    const outcomes = await scheduler.runTenant(t.id, 'req-m2-b');
    expect(outcomes.map((o) => o.outcome)).toEqual(['awaiting_approval']);
    expect((await runsOf(t.property)).map((r) => r.state)).toEqual(['discarded', 'awaiting_approval']);
  });
});

describe('O1 (OQ-89) catch-up: a period whose invoice day passed after billing was configured', () => {
  it('O1 (OQ-89): Given billing configured before the invoice day and the invoice day passed with no run, When a later slot of the period runs, Then the period run is planned and posted with the posting day as issue date (OQ-66)', async () => {
    const t = newTenant();
    const clock = new FixedClock(new Date('2026-11-20T06:00:00Z'));
    const { deps } = await setUp(t, { runMode: 'auto_post' }, clock);
    clock.advanceMs(13 * DAY); // 3 December 2026 in Asia/Kolkata, two days after the invoice day
    await new InvoiceRunScheduler(deps).runTenant(t.id, 'req-o1-a');
    await drainPosts(deps, t.property);
    const runs = await runsOf(t.property);
    expect(runs.map((r) => [r.period_start, r.state])).toEqual([['2026-12-01', 'posted']]);
    expect(runs[0]!.issue_date).toBe('2026-12-03');
    expect((await invoicesOf(t.property)).map((i) => i.issue_date)).toEqual(['2026-12-03', '2026-12-03']);
    await expectLedgerMatchesCache(db, [t.property]);
  });

  it('O1 (OQ-89): Given billing configured before the invoice day and a run of the period awaiting approval, When the slot runs on later days of the period, Then no second run is written and the slot reports it awaiting', async () => {
    const t = newTenant();
    const clock = new FixedClock(new Date('2026-11-20T06:00:00Z'));
    const { deps } = await setUp(t, {}, clock);
    const scheduler = new InvoiceRunScheduler(deps);
    clock.advanceMs(11 * DAY);
    await scheduler.runTenant(t.id, 'req-o1-b1');
    clock.advanceMs(3 * DAY);
    const outcomes = await scheduler.runTenant(t.id, 'req-o1-b2');
    expect(outcomes.map((o) => o.outcome)).toEqual(['awaiting_approval']);
    expect(await runsOf(t.property)).toHaveLength(1);
  });

  it('O1 (OQ-89): Given billing configured mid-period, When the slots run through that period, Then no run is written for it, and the next period is planned on its own invoice day', async () => {
    const t = newTenant();
    const clock = new FixedClock(new Date('2026-12-15T06:00:00Z'));
    const { deps } = await setUp(t, { runMode: 'auto_post' }, clock);
    const scheduler = new InvoiceRunScheduler(deps);
    clock.advanceMs(DAY);
    await scheduler.runTenant(t.id, 'req-o1-c1');
    expect(await runsOf(t.property)).toHaveLength(0);
    clock.advanceMs(15 * DAY + 13 * 3_600_000); // 1 January 2027 00:30 in Asia/Kolkata
    await scheduler.runTenant(t.id, 'req-o1-c2');
    await drainPosts(deps, t.property);
    const runs = await runsOf(t.property);
    expect(runs.map((r) => [r.period_start, r.state, r.issue_date])).toEqual([['2027-01-01', 'posted', '2027-01-01']]);
  });

  it('O1 (OQ-89, m2): Given a run of the period discarded by staff, When the slot runs on a later day of the period, Then the period is planned again (a staff discard is not handled)', async () => {
    const t = newTenant();
    const clock = new FixedClock(new Date('2026-11-20T06:00:00Z'));
    const { deps } = await setUp(t, {}, clock);
    const scheduler = new InvoiceRunScheduler(deps);
    clock.advanceMs(11 * DAY);
    await scheduler.runTenant(t.id, 'req-o1-d1');
    const [first] = await runsOf(t.property);
    const discarded = await new InvoiceRunService(deps).discard(staffOf(t), t.property, first!.id, first!.version, {
      requestId: 'o1-discard',
      ip: null,
      userAgent: null,
    });
    expect(discarded.ok, JSON.stringify(discarded)).toBe(true);
    clock.advanceMs(DAY);
    const outcomes = await scheduler.runTenant(t.id, 'req-o1-d2');
    expect(outcomes.map((o) => o.outcome)).toEqual(['awaiting_approval']);
    expect((await runsOf(t.property)).map((r) => r.state)).toEqual(['discarded', 'awaiting_approval']);
  });
});

describe('O1 (OQ-89) refusals: an alert per property, and the retryable slot failure', () => {
  it('O1 (OQ-89): Given two properties of one tenant and the first refused for a retryable code, When the slot runs, Then one alert names that property and code, the slot fails after the second property ran', async () => {
    const t = newTenant();
    const clock = new FixedClock(KOLKATA_FIRST);
    const first = await setUp(t, { runMode: 'auto_post' }, clock);
    const second = ids.next();
    const secondUnits = [ids.next(), ids.next()];
    await seedBilling(db, {
      tenantId: t.id,
      propertyId: second,
      invoiceDay: 1,
      runMode: 'auto_post',
      units: secondUnits,
      prefix: 'P2',
    });
    await scheduleEntityChange(t, first.entityId, '2026-12-02');
    const secondFake: FakeProperty = {
      tenantId: t.id,
      propertyId: second,
      timezone: 'Asia/Kolkata',
      units: secondUnits.map((u) => flat(u, ids.next(), TYPE)),
    };
    const deps = receivablesDepsFor(db, clock, fakeParties([first.property, secondFake]));
    const { alerts, sink } = alertSink();
    const err = await new InvoiceRunScheduler(deps, sink).runTenant(t.id, 'req-o1-e').then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(InvoiceRunSlotError);
    expect((err as InvoiceRunSlotError).failures).toEqual([{ propertyId: t.property, code: 'ENTITY_CHANGE_PENDING' }]);
    expect(alerts).toEqual([
      {
        name: RUN_REFUSED_ALERT,
        attrs: { tenantId: t.id, propertyId: t.property, code: 'ENTITY_CHANGE_PENDING' },
      },
    ]);
    expect((await runsOf(t.property)).map((r) => r.state)).toEqual(['previewed']);
    expect((await runsOf(second)).map((r) => r.state)).toEqual(['posting']);
  });

  it('O1 (OQ-89): Given a property with no collecting entity in force, When the slot runs, Then the refusal alerts with its code and the slot does not fail (not retryable)', async () => {
    const t = newTenant();
    const clock = new FixedClock(KOLKATA_FIRST);
    const { deps, entityId } = await setUp(t, { runMode: 'auto_post' }, clock);
    await db.superPool.query(`UPDATE receivables.collecting_entity SET effective_to = '2026-11-30' WHERE id = $1`, [
      entityId,
    ]);
    const { alerts, sink } = alertSink();
    await expect(new InvoiceRunScheduler(deps, sink).runTenant(t.id, 'req-o1-f')).resolves.toBeDefined();
    expect(alerts).toEqual([
      {
        name: RUN_REFUSED_ALERT,
        attrs: { tenantId: t.id, propertyId: t.property, code: 'NO_COLLECTING_ENTITY' },
      },
    ]);
  });
});

describe('M5 (OQ-67) an entity change that takes effect tomorrow', () => {
  it('M5 (auto-post): Given a change requested today effective tomorrow, When today auto-posts, Then the post is refused ENTITY_CHANGE_PENDING and the run stays previewed; tomorrow the catch-up slot posts it with the new entity on its series, issue date tomorrow', async () => {
    const t = newTenant();
    const clock = new FixedClock(KOLKATA_FIRST);
    const { deps, entityId } = await setUp(t, { runMode: 'auto_post' }, clock);
    const newEntity = await scheduleEntityChange(t, entityId, '2026-12-02');
    const { alerts, sink } = alertSink();
    const scheduler = new InvoiceRunScheduler(deps, sink);
    await scheduler.runTenant(t.id, 'req-m5-a').catch((e: unknown) => expect(e).toBeInstanceOf(InvoiceRunSlotError));
    expect((await runsOf(t.property)).map((r) => r.state)).toEqual(['previewed']);
    expect(alerts.map((a) => a.attrs.code)).toEqual(['ENTITY_CHANGE_PENDING']);
    clock.advanceMs(DAY);
    await scheduler.runTenant(t.id, 'req-m5-b');
    await drainPosts(deps, t.property);
    const runs = await runsOf(t.property);
    expect(runs.map((r) => [r.state, r.issue_date])).toEqual([['posted', '2026-12-02']]);
    const invoices = await invoicesOf(t.property);
    expect(invoices.map((i) => [i.entity, i.issue_date])).toEqual([
      [newEntity, '2026-12-02'],
      [newEntity, '2026-12-02'],
    ]);
    expect(invoices.map((i) => i.sequence_no)).toEqual([1, 2]);
    await expectLedgerMatchesCache(db, [t.property]);
  });

  it('M5 (wait): Given the same change, When staff post today, Then the post is refused ENTITY_CHANGE_PENDING and the run awaits; a post tomorrow issues with the new entity', async () => {
    const t = newTenant();
    const clock = new FixedClock(KOLKATA_FIRST);
    const { deps, entityId } = await setUp(t, {}, clock);
    const scheduler = new InvoiceRunScheduler(deps);
    await scheduler.runTenant(t.id, 'req-m5-w1');
    const newEntity = await scheduleEntityChange(t, entityId, '2026-12-02');
    const [run] = await runsOf(t.property);
    const meta = { requestId: 'm5-w', ip: null, userAgent: null };
    const refused = await new InvoiceRunService(deps).post(
      staffOf(t),
      t.property,
      run!.id,
      run!.version,
      { key: ids.next(), requestHash: 'm5-today' },
      meta,
    );
    expect(!refused.ok && refused.error.code).toBe('ENTITY_CHANGE_PENDING');
    expect((await runsOf(t.property))[0]!.state).toBe('awaiting_approval');
    clock.advanceMs(DAY);
    const posted = await new InvoiceRunService(deps).post(
      staffOf(t),
      t.property,
      run!.id,
      run!.version,
      { key: ids.next(), requestHash: 'm5-tomorrow' },
      meta,
    );
    expect(posted.ok, JSON.stringify(posted)).toBe(true);
    await drainPosts(deps, t.property);
    const invoices = await invoicesOf(t.property);
    expect(invoices.map((i) => [i.entity, i.issue_date])).toEqual([
      [newEntity, '2026-12-02'],
      [newEntity, '2026-12-02'],
    ]);
  });

  it('M5: Given a run posted on the invoice day, When a change is requested the next day effective the day after, Then its invoices keep the old entity', async () => {
    const t = newTenant();
    const clock = new FixedClock(KOLKATA_FIRST);
    const { deps, entityId } = await setUp(t, { runMode: 'auto_post' }, clock);
    await new InvoiceRunScheduler(deps).runTenant(t.id, 'req-m5-old');
    await drainPosts(deps, t.property);
    clock.advanceMs(DAY);
    await scheduleEntityChange(t, entityId, '2026-12-03');
    const invoices = await invoicesOf(t.property);
    expect(invoices.map((i) => i.entity)).toEqual([entityId, entityId]);
  });
});

describe('M6 (BR-MNY-05, BR-MNY-04) financial year rollover across scheduled runs', () => {
  it('M6: Given auto-post on 1 March and on 1 April, Then the March numbers are contiguous in the old series, April opens the new year series from 1, and the reconciliation is clean', async () => {
    const t = newTenant();
    const clock = new FixedClock(new Date('2027-02-28T18:30:00Z')); // 1 March 2027 00:00 in Asia/Kolkata
    const { deps } = await setUp(t, { runMode: 'auto_post' }, clock);
    const scheduler = new InvoiceRunScheduler(deps);
    await scheduler.runTenant(t.id, 'req-m6-mar');
    await drainPosts(deps, t.property);
    clock.advanceMs(31 * DAY); // 1 April 2027 00:00 in Asia/Kolkata
    await scheduler.runTenant(t.id, 'req-m6-apr');
    await drainPosts(deps, t.property);
    const invoices = await invoicesOf(t.property);
    expect(invoices.map((i) => [i.fy, i.sequence_no, i.issue_date])).toEqual([
      [2026, 1, '2027-03-01'],
      [2026, 2, '2027-03-01'],
      [2027, 1, '2027-04-01'],
      [2027, 2, '2027-04-01'],
    ]);
    const series = await db.superPool.query(
      `SELECT financial_year, next_number FROM receivables.number_series WHERE property_id = $1 ORDER BY financial_year`,
      [t.property],
    );
    expect(series.rows).toEqual([
      { financial_year: 2026, next_number: 3 },
      { financial_year: 2027, next_number: 3 },
    ]);
    const { alerts, sink } = alertSink();
    const checks = await new InvoiceReconciliation({
      uow: deps.uow,
      ids: deps.ids,
      clock,
      properties: deps.properties,
      alerts: sink,
    }).checkTenant(t.id, 'req-m6-rec');
    expect(checks).toEqual([{ propertyId: t.property, findings: 0 }]);
    expect(alerts).toEqual([]);
    await expectLedgerMatchesCache(db, [t.property]);
  });
});
