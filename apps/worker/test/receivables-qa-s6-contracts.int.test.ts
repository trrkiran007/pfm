import {
  InvoiceRunPoster,
  InvoiceRunService,
  InvoiceService,
  ReceivablesNotifier,
} from '@propsquare/application-receivables';
import { InvoiceReconciliation, InvoiceRunScheduler } from '@propsquare/application-receivables/system-entry';
import { RECEIVABLES_EVENT_SCHEMAS, RUN_EVENT_SCHEMAS } from '@propsquare/contracts';
import type { NotificationRequest } from '@propsquare/application-kernel';
import { UuidV7Generator } from '@propsquare/platform';
import { FixedClock, type Actor } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startWorkerDb, type WorkerDb } from './support/db';
import {
  expectLedgerMatchesCache,
  fakeParties,
  flat,
  receivablesDepsFor,
  recordingRequests,
  seedBilling,
  type FakeProperty,
} from './support/receivables';

/**
 * Independent contract-tester probes, I4 slice 6 (BIL-06, BIL-05, R-01, OQ-12, NFR-08, BR-MNY-04, BR-MNY-05): event
 * contracts of the real outbox rows, the notifier under forged envelopes, scheduler edge cases and worker isolation under
 * forged payloads. Expectations come from CLAUDE.md sections 5, 7, 9, 10 and 13 and docs/iterations/I4.md.
 */
let db: WorkerDb;
const ids = new UuidV7Generator();
const TYPE = ids.next();
const IST_DEC_1 = new Date('2026-11-30T19:00:00Z');

beforeAll(async () => {
  db = await startWorkerDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const admin = (tenantId: string, propertyId: string): Actor => ({
  userId: ids.next(),
  sessionId: ids.next(),
  isPlatformAdmin: false,
  activeTenantId: tenantId,
  activePropertyId: propertyId,
  grants: [{ role: 'TENANT_ADMIN', tenantId, propertyId: null }],
});
const meta = { requestId: 'qa-s6', ip: null, userAgent: null };

interface Opts {
  runMode?: 'wait_for_approval' | 'auto_post';
  cycle?: string;
  at?: Date;
  tz?: string;
  planned?: boolean;
  archivedRef?: { archived: boolean };
  moduleOn?: boolean;
  invoiceDay?: number;
  occupant?: boolean;
}

async function setUp(o: Opts = {}) {
  const tenantId = ids.next();
  const propertyId = ids.next();
  const units = [ids.next(), ids.next()];
  const memberId = ids.next();
  const fp: FakeProperty = {
    tenantId,
    propertyId,
    timezone: o.tz ?? 'Asia/Kolkata',
    units: units.map((u) => flat(u, ids.next(), TYPE)),
    occupants: o.occupant ? { [units[0]!]: memberId } : undefined,
    members: o.occupant ? [{ id: memberId, name: 'Synthetic Member', status: 'active' }] : undefined,
  };
  await seedBilling(db, {
    tenantId,
    propertyId,
    invoiceDay: o.invoiceDay ?? 1,
    runMode: o.runMode ?? 'wait_for_approval',
    units: o.planned === false ? [] : units,
    setUpAt: o.at,
  });
  if (o.cycle)
    await db.superPool.query(`UPDATE receivables.property_billing SET cycle = $2 WHERE property_id = $1`, [
      propertyId,
      o.cycle,
    ]);
  const clock = new FixedClock(o.at ?? IST_DEC_1);
  const fakes = fakeParties([fp]);
  const deps = receivablesDepsFor(db, clock, fakes);
  if (o.archivedRef)
    (deps as { properties: unknown }).properties = {
      find: async () => ({ timezone: fp.timezone, archived: o.archivedRef!.archived }),
    };
  if (o.moduleOn === false) (deps as { modules: unknown }).modules = { isEnabled: async () => false };
  return { tenantId, propertyId, units, memberId, deps, clock, fakes, actor: admin(tenantId, propertyId) };
}
type Prop = Awaited<ReturnType<typeof setUp>>;

const rows = async (sql: string, params: unknown[]) => (await db.superPool.query(sql, params)).rows;
const runsOf = (propertyId: string) =>
  rows(
    `SELECT id, state, version, cycle, period_start::text AS ps, period_end::text AS pe, issue_date::text AS issue FROM receivables.invoice_run WHERE property_id = $1 ORDER BY created_at, id`,
    [propertyId],
  );
const outbox = (type: string, propertyId: string) =>
  rows(
    `SELECT id, tenant_id, property_id, aggregate_id, payload FROM receivables.outbox_event WHERE type = $1 AND property_id = $2 ORDER BY occurred_at, id`,
    [type, propertyId],
  );

const poster = (p: Prop, properties = p.deps.properties) =>
  new InvoiceRunPoster({
    uow: p.deps.uow,
    ids: p.deps.ids,
    clock: p.clock,
    properties,
    parties: { members: p.fakes.parties.members },
  });

async function drainPosts(p: Prop, properties = p.deps.properties): Promise<void> {
  for (const r of await outbox('receivables.invoice-run.post-requested.v1', p.propertyId))
    await poster(p, properties).postRequested({
      tenantId: r.tenant_id,
      propertyId: r.property_id,
      runId: r.aggregate_id,
      eventId: r.id,
      requestedBy: r.payload.requestedBy,
      requestId: r.id,
    });
}

const approve = (p: Prop, runId: string, version: number) =>
  new InvoiceRunService(p.deps).post(
    p.actor,
    p.propertyId,
    runId,
    version,
    { key: ids.next(), requestHash: ids.next() },
    meta,
  );

const parse = (type: string, payload: unknown) => {
  const schema =
    (RUN_EVENT_SCHEMAS as Record<string, { parse: (v: unknown) => unknown }>)[type] ??
    (RECEIVABLES_EVENT_SCHEMAS as Record<string, { parse: (v: unknown) => unknown }>)[type];
  expect(schema, type).toBeDefined();
  return schema!.parse(payload);
};

describe('BIL-06 / ADR-0006 event contracts of the real outbox rows', () => {
  it('BIL-06: Given a wait-mode run approved and posted, When its awaiting-approval, post-requested, posted and invoice-posted rows are parsed, Then each parses, names its aggregate and tenant, and carries ids, dates and digit strings only', async () => {
    const p = await setUp({ occupant: true });
    await new InvoiceRunScheduler(p.deps).runTenant(p.tenantId, 'qa');
    const [run] = await runsOf(p.propertyId);
    expect((await approve(p, run.id, run.version)).ok).toBe(true);
    await drainPosts(p);
    const types = [
      'receivables.invoice-run.awaiting-approval.v1',
      'receivables.invoice-run.post-requested.v1',
      'receivables.invoice-run.posted.v1',
      'receivables.invoice.posted.v1',
    ];
    for (const type of types) {
      const evs = await outbox(type, p.propertyId);
      expect(evs.length, type).toBeGreaterThan(0);
      for (const e of evs) {
        expect(e.tenant_id).toBe(p.tenantId);
        parse(type, e.payload);
        // CLAUDE.md section 10 and I4.md Events: no numbers, names, tax or bank identifiers; values are ids, ISO dates, digit strings.
        for (const [k, v] of Object.entries(e.payload as Record<string, unknown>)) {
          expect(k, type).not.toMatch(/name|number|email|mobile|phone|gstin|pan|bank|account(?!Id)/i);
          if (v !== null)
            expect(typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean', `${type}.${k}`).toBe(true);
        }
      }
    }
    expect((await outbox('receivables.invoice-run.awaiting-approval.v1', p.propertyId))[0]!.aggregate_id).toBe(run.id);
    expect((await outbox('receivables.invoice-run.posted.v1', p.propertyId))[0]!.aggregate_id).toBe(run.id);
  });

  it('BIL-05: Given a posting run whose property is archived, When the poster runs, Then the failed event is a real row that parses with a stable code and the run is failed', async () => {
    const flag = { archived: false };
    const p = await setUp({ runMode: 'auto_post', archivedRef: flag });
    await new InvoiceRunScheduler(p.deps).runTenant(p.tenantId, 'qa');
    flag.archived = true;
    await drainPosts(p);
    const failed = await outbox('receivables.invoice-run.failed.v1', p.propertyId);
    expect(failed).toHaveLength(1);
    expect(parse('receivables.invoice-run.failed.v1', failed[0]!.payload)).toMatchObject({
      failureCode: 'PROPERTY_ARCHIVED',
    });
    expect((await runsOf(p.propertyId))[0]!.state).toBe('failed');
  });
});

describe('BIL-06 notifier contract', () => {
  it('BIL-06 / CLAUDE.md section 10: Given a posted invoice of an occupied unit, When the notifier sends, Then the message names the stable template key, the member id and ids, dates and digit strings only (no name)', async () => {
    const p = await setUp({ runMode: 'auto_post', occupant: true });
    await new InvoiceRunScheduler(p.deps).runTenant(p.tenantId, 'qa');
    await drainPosts(p);
    // A15 (I7 slice 3, ADR-0018 M4 / OQ-342): the notifier writes a notice request to its outbox instead of calling a port.
    const sent: NotificationRequest[] = [];
    const notifier = new ReceivablesNotifier({ uow: recordingRequests(p.deps.uow, sent) });
    for (const e of await outbox('receivables.invoice.posted.v1', p.propertyId))
      await notifier.handleInvoicePosted({
        eventId: e.id,
        tenantId: e.tenant_id,
        propertyId: e.property_id,
        payload: { invoiceId: e.payload.invoiceId },
      });
    expect(sent).toHaveLength(1);
    const text = JSON.stringify(sent[0]);
    expect(text).not.toContain('Synthetic Member');
    expect(text).toContain('receivables.invoice.issued');
    expect(text).toContain(p.memberId);
  });

  it('NFR-08: Given an invoice.posted envelope of tenant A that names an invoice of tenant B, When the notifier handles it, Then nothing is sent and B is untouched', async () => {
    const a = await setUp({ runMode: 'auto_post', occupant: true });
    const b = await setUp({ runMode: 'auto_post', occupant: true });
    await new InvoiceRunScheduler(b.deps).runTenant(b.tenantId, 'qa');
    await drainPosts(b);
    const bEvent = (await outbox('receivables.invoice.posted.v1', b.propertyId))[0]!;
    const sent: NotificationRequest[] = [];
    const notifier = new ReceivablesNotifier({ uow: recordingRequests(a.deps.uow, sent) });
    for (const propertyId of [a.propertyId, b.propertyId]) {
      await notifier.handleInvoicePosted({
        eventId: ids.next(),
        tenantId: a.tenantId,
        propertyId,
        payload: { invoiceId: bEvent.payload.invoiceId },
      });
    }
    // A15 (OQ-342): a request carries no tenant of its own; the writer is A's unit of work, and nothing was written at all.
    expect(sent).toHaveLength(0);
  });
});

describe('BIL-06 scheduler edge cases (OQ-63, OQ-81, BR-MNY-06)', () => {
  it('BIL-06: Given a half-yearly cycle and an April financial year, When the slot runs on 1 October, Then one run covers October to March, and on 1 November nothing is due', async () => {
    const oct = await setUp({ cycle: 'half_yearly', at: new Date('2026-09-30T19:00:00Z') });
    await new InvoiceRunScheduler(oct.deps).runTenant(oct.tenantId, 'qa');
    expect(await runsOf(oct.propertyId)).toMatchObject([{ ps: '2026-10-01', pe: '2027-03-31' }]);
    const nov = await setUp({ cycle: 'half_yearly', at: new Date('2026-10-31T19:00:00Z') });
    await new InvoiceRunScheduler(nov.deps).runTenant(nov.tenantId, 'qa');
    expect(await runsOf(nov.propertyId)).toEqual([]);
  });

  it('BIL-06: Given a quarterly cycle, When the slot runs on 1 May and on 1 July, Then only 1 July creates a run (July to September)', async () => {
    const may = await setUp({ cycle: 'quarterly', at: new Date('2027-04-30T19:00:00Z') });
    await new InvoiceRunScheduler(may.deps).runTenant(may.tenantId, 'qa');
    expect(await runsOf(may.propertyId)).toEqual([]);
    const jul = await setUp({ cycle: 'quarterly', at: new Date('2027-06-30T19:00:00Z') });
    await new InvoiceRunScheduler(jul.deps).runTenant(jul.tenantId, 'qa');
    expect(await runsOf(jul.propertyId)).toMatchObject([{ ps: '2027-07-01', pe: '2027-09-30', cycle: 'quarterly' }]);
  });

  it('BIL-06: Given a yearly cycle, When the slot runs on 1 April, Then the run covers the whole financial year and the second fire creates nothing', async () => {
    const p = await setUp({ cycle: 'yearly', at: new Date('2027-03-31T19:00:00Z') });
    const s = new InvoiceRunScheduler(p.deps);
    await s.runTenant(p.tenantId, 'qa');
    await s.runTenant(p.tenantId, 'qa-2');
    expect(await runsOf(p.propertyId)).toMatchObject([{ ps: '2027-04-01', pe: '2028-03-31' }]);
  });

  it('BIL-06: Given invoice day 28 in a leap year, When the slot runs on 28 February 2028, Then the run period ends on 29 February', async () => {
    const p = await setUp({ invoiceDay: 28, at: new Date('2028-02-27T19:00:00Z') });
    await new InvoiceRunScheduler(p.deps).runTenant(p.tenantId, 'qa');
    expect(await runsOf(p.propertyId)).toMatchObject([{ ps: '2028-02-01', pe: '2028-02-29' }]);
  });

  it('BIL-06 / BR-MNY-05: Given auto-post on 1 April 2027 (a new financial year), When the run posts, Then the new year series numbers the invoices from 1 without gaps, the reconciliation finds nothing, and the ledger matches', async () => {
    const p = await setUp({ runMode: 'auto_post', at: new Date('2027-03-31T19:00:00Z') });
    await new InvoiceRunScheduler(p.deps).runTenant(p.tenantId, 'qa');
    await drainPosts(p);
    const nums = await rows(
      `SELECT n.financial_year, n.next_number, array_agg(i.sequence_no ORDER BY i.sequence_no) AS seqs
         FROM receivables.number_series n JOIN receivables.invoice i ON i.number_series_id = n.id
        WHERE n.property_id = $1 GROUP BY n.id`,
      [p.propertyId],
    );
    expect(nums).toHaveLength(1);
    expect(nums[0].financial_year).toBe(2027);
    expect(nums[0].seqs.map(Number)).toEqual([1, 2]);
    expect(Number(nums[0].next_number)).toBe(3);
    const alerts: string[] = [];
    await new InvoiceReconciliation({
      uow: p.deps.uow,
      ids: p.deps.ids,
      clock: p.clock,
      properties: p.deps.properties,
      alerts: { alert: (n) => alerts.push(n) },
    }).checkTenant(p.tenantId, 'qa');
    expect(alerts).toEqual([]);
    await expectLedgerMatchesCache(db, [p.propertyId]);
  });

  it('BIL-06: Given a property whose module is disabled, When the slot runs, Then no run and no outbox row is written for it', async () => {
    const p = await setUp({ moduleOn: false });
    await new InvoiceRunScheduler(p.deps).runTenant(p.tenantId, 'qa');
    expect(await runsOf(p.propertyId)).toEqual([]);
    expect(await outbox('receivables.invoice-run.awaiting-approval.v1', p.propertyId)).toEqual([]);
  });

  it('BIL-06: Given a property with no billing settings row, When its tenant slot runs, Then nothing is created for it', async () => {
    const tenantId = ids.next();
    const propertyId = ids.next();
    const fp: FakeProperty = {
      tenantId,
      propertyId,
      timezone: 'Asia/Kolkata',
      units: [flat(ids.next(), ids.next(), TYPE)],
    };
    const deps = receivablesDepsFor(db, new FixedClock(IST_DEC_1), fakeParties([fp]));
    await new InvoiceRunScheduler(deps).runTenant(tenantId, 'qa');
    expect(await runsOf(propertyId)).toEqual([]);
  });

  it('BIL-06 / BIL-05: Given a run stuck in posting, When the sweeper runs twice within the stale interval, Then the post request is re-emitted once (the first sweep is progress)', async () => {
    const p = await setUp({ runMode: 'auto_post' });
    await new InvoiceRunScheduler(p.deps).runTenant(p.tenantId, 'qa');
    await db.superPool.query(
      `UPDATE receivables.invoice_run SET updated_at = $2::timestamptz - interval '2 hours' WHERE property_id = $1`,
      [p.propertyId, p.clock.now()],
    );
    const s = new InvoiceRunScheduler(p.deps);
    const before = (await outbox('receivables.invoice-run.post-requested.v1', p.propertyId)).length;
    await s.sweepStalePosting(p.tenantId, 3_600_000, 'qa-1');
    await s.sweepStalePosting(p.tenantId, 3_600_000, 'qa-2');
    expect((await outbox('receivables.invoice-run.post-requested.v1', p.propertyId)).length).toBe(before + 1);
  });
});

describe('ADR-0006 event payloads carry only the keys their schema declares', () => {
  it('ADR-0006: Given the events of a scheduled auto-post run, When each payload is compared with its schema, Then no undeclared key travels (zod strips silently, so parse alone cannot see it) and invoice.posted names the recurring source', async () => {
    const p = await setUp({ runMode: 'auto_post', occupant: true });
    await new InvoiceRunScheduler(p.deps).runTenant(p.tenantId, 'qa');
    await drainPosts(p);
    for (const type of [
      'receivables.invoice-run.post-requested.v1',
      'receivables.invoice-run.posted.v1',
      'receivables.invoice.posted.v1',
    ]) {
      const schema = ((RUN_EVENT_SCHEMAS as Record<string, unknown>)[type] ??
        (RECEIVABLES_EVENT_SCHEMAS as Record<string, unknown>)[type]) as { shape: Record<string, unknown> };
      for (const e of await outbox(type, p.propertyId))
        expect(
          Object.keys(e.payload as object).filter((k) => !(k in schema.shape)),
          type,
        ).toEqual([]);
    }
    const posted = await outbox('receivables.invoice.posted.v1', p.propertyId);
    expect(posted.length).toBe(2);
    for (const e of posted) expect((e.payload as { source?: string }).source).toBe('recurring');
  });
});

describe('BR-BIL-01 / BR-MNY-05 (@concurrency) replicas of the scheduler and duplicate deliveries', () => {
  it('BR-BIL-01 / BR-MNY-05: Given three scheduler replicas in auto-post mode and the post request delivered twice at once, When everything settles, Then one run, one invoice per account, gapless numbers, one posted event, a clean reconciliation and a matching ledger', async () => {
    const p = await setUp({ runMode: 'auto_post' });
    await Promise.all([1, 2, 3].map((i) => new InvoiceRunScheduler(p.deps).runTenant(p.tenantId, `qa-${i}`)));
    await Promise.all([drainPosts(p), drainPosts(p)]);
    await drainPosts(p);
    expect(await runsOf(p.propertyId)).toMatchObject([{ state: 'posted' }]);
    const inv = await rows(`SELECT sequence_no FROM receivables.invoice WHERE property_id = $1 ORDER BY sequence_no`, [
      p.propertyId,
    ]);
    expect(inv.map((r) => Number(r.sequence_no))).toEqual([1, 2]);
    expect(await outbox('receivables.invoice-run.posted.v1', p.propertyId)).toHaveLength(1);
    expect(await outbox('receivables.invoice.posted.v1', p.propertyId)).toHaveLength(2);
    const alerts: string[] = [];
    await new InvoiceReconciliation({
      uow: p.deps.uow,
      ids: p.deps.ids,
      clock: p.clock,
      properties: p.deps.properties,
      alerts: { alert: (n) => alerts.push(n) },
    }).checkTenant(p.tenantId, 'qa');
    expect(alerts).toEqual([]);
    await expectLedgerMatchesCache(db, [p.propertyId]);
  });
});

describe('BIL-05 / R-01 a run with an exception item', () => {
  it('BIL-05 / R-01: Given a recurring auto-post run where one unit is blocked, When it posts, Then the ready unit is invoiced, the posted event counts the exception, the run counters reconcile, and the ledger matches', async () => {
    const p = await setUp({ runMode: 'auto_post' });
    // Units are read from the fake registry: flip the second to blocked.
    const blocked = p.units[1]!;
    const original = p.fakes.parties.allUnits;
    p.fakes.parties.allUnits = async (t, pr) =>
      (await original(t, pr)).map((u) => (u.id === blocked ? { ...u, status: 'blocked' as never } : u));
    const originalUnits = p.fakes.parties.units;
    p.fakes.parties.units = async (t, pr, ids2) =>
      (await originalUnits(t, pr, ids2)).map((u) => (u.id === blocked ? { ...u, status: 'blocked' as never } : u));
    await new InvoiceRunScheduler(p.deps).runTenant(p.tenantId, 'qa');
    await drainPosts(p);
    const [run] = await runsOf(p.propertyId);
    const posted = await outbox('receivables.invoice-run.posted.v1', p.propertyId);
    expect(run.state).toBe('posted');
    expect(posted[0]!.payload).toMatchObject({ postedCount: '1', skippedCount: '1' });
    const alerts: string[] = [];
    await new InvoiceReconciliation({
      uow: p.deps.uow,
      ids: p.deps.ids,
      clock: p.clock,
      properties: p.deps.properties,
      alerts: { alert: (n) => alerts.push(n) },
    }).checkTenant(p.tenantId, 'qa');
    expect(alerts).toEqual([]);
    await expectLedgerMatchesCache(db, [p.propertyId]);
  });
});

describe('BR-BIL-06 overdue boundary of a scheduled invoice, in the property timezone', () => {
  it('BR-BIL-06: Given an invoice posted by a scheduled run on 1 December (due 16 December, Asia/Kolkata), When it is read at 23:30 and at 00:30 local time, Then it is not overdue on the due date and is overdue from the next local day', async () => {
    const p = await setUp({ runMode: 'auto_post' });
    await new InvoiceRunScheduler(p.deps).runTenant(p.tenantId, 'qa');
    await drainPosts(p);
    const inv = (
      await rows(`SELECT id, due_date::text AS due FROM receivables.invoice WHERE property_id = $1 ORDER BY id`, [
        p.propertyId,
      ])
    )[0]!;
    expect(inv.due).toBe('2026-12-16');
    const read = async () => {
      const r = await new InvoiceService(p.deps).get(p.actor, p.propertyId, inv.id, false, meta);
      expect(r.ok).toBe(true);
      return (r as { value: { isOverdue: boolean } }).value.isOverdue;
    };
    p.clock.set(new Date('2026-12-16T18:00:00Z')); // 23:30 IST on the due date
    expect(await read()).toBe(false);
    p.clock.set(new Date('2026-12-16T19:00:00Z')); // 00:30 IST the next day
    expect(await read()).toBe(true);
  });
});

describe('NFR-08 worker isolation under forged payloads', () => {
  it('NFR-08 / BIL-05 (@isolation): Given a post request of tenant A that names a run of tenant B, When the poster handles it under either property, Then B keeps its run unposted and has no invoice', async () => {
    const a = await setUp({ runMode: 'auto_post' });
    const b = await setUp();
    await new InvoiceRunScheduler(b.deps).runTenant(b.tenantId, 'qa');
    const [bRun] = await runsOf(b.propertyId);
    for (const propertyId of [a.propertyId, b.propertyId]) {
      await poster(a)
        .postRequested({
          tenantId: a.tenantId,
          propertyId,
          runId: bRun.id,
          eventId: ids.next(),
          requestedBy: a.actor.userId,
          requestId: 'forged',
        })
        .catch(() => undefined);
    }
    expect((await runsOf(b.propertyId))[0]!.state).toBe('awaiting_approval');
    expect(await rows(`SELECT 1 FROM receivables.invoice WHERE property_id = $1`, [b.propertyId])).toEqual([]);
    expect(await rows(`SELECT 1 FROM receivables.invoice WHERE run_id = $1`, [bRun.id])).toEqual([]);
  });

  it('NFR-08 / BIL-05 (@isolation): Given tenant B has a run stuck in posting, When tenant A sweeps, Then B gets no post request and its run is untouched', async () => {
    const a = await setUp({ runMode: 'auto_post' });
    const b = await setUp({ runMode: 'auto_post' });
    await new InvoiceRunScheduler(b.deps).runTenant(b.tenantId, 'qa');
    await db.superPool.query(
      `UPDATE receivables.invoice_run SET updated_at = now() - interval '2 hours' WHERE property_id = $1`,
      [b.propertyId],
    );
    const before = (await outbox('receivables.invoice-run.post-requested.v1', b.propertyId)).length;
    expect(await new InvoiceRunScheduler(a.deps).sweepStalePosting(a.tenantId, 3_600_000, 'qa')).toEqual([]);
    expect((await outbox('receivables.invoice-run.post-requested.v1', b.propertyId)).length).toBe(before);
  });
});
