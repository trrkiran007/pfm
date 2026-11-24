import { InvoiceRunPoster } from '@propsquare/application-receivables';
import { InvoiceReconciliation, InvoiceRunScheduler } from '@propsquare/application-receivables/system-entry';
import { UuidV7Generator } from '@propsquare/platform';
import { FixedClock } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startWorkerDb, type WorkerDb } from './support/db';
import { fakeParties, flat, receivablesDepsFor, seedBilling, type FakeProperty } from './support/receivables';

/**
 * I4 slice 6 (M1, BR-MNY-05, R-01): a number series persists its configured start (start_number, migration 0035). The
 * reconciliation checks gaps from that start, reports a gap as one range finding, and alerts once per series per check.
 * Real PostgreSQL; a series is configured before its first use, and a gap is made by the owner in the test only.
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

/** A property with `units` flats, auto-posted on the invoice day; its series is configured to start at `start` first. */
async function setUpSeries(start: number, units: number) {
  const tenantId = ids.next();
  const propertyId = ids.next();
  const unitIds = Array.from({ length: units }, () => ids.next());
  const property: FakeProperty = {
    tenantId,
    propertyId,
    timezone: 'Asia/Kolkata',
    units: unitIds.map((u) => flat(u, ids.next(), TYPE)),
  };
  await seedBilling(db, { tenantId, propertyId, invoiceDay: 1, runMode: 'auto_post', units: unitIds });
  await db.superPool.query(
    `UPDATE receivables.number_series SET start_number = $2, next_number = $2 WHERE property_id = $1`,
    [propertyId, start],
  );
  const clock = new FixedClock(KOLKATA_FIRST);
  const deps = receivablesDepsFor(db, clock, fakeParties([property]));
  await new InvoiceRunScheduler(deps).runTenant(tenantId, 'req-m1-post');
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
  return { tenantId, propertyId, deps, clock };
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
      `SELECT kind, subject_kind, expected, actual FROM receivables.reconciliation_finding WHERE property_id = $1
        ORDER BY kind, expected`,
      [propertyId],
    )
  ).rows as { kind: string; subject_kind: string; expected: string; actual: string }[];

function reconcile(deps: Awaited<ReturnType<typeof setUpSeries>>['deps'], clock: FixedClock, alerts: Alert[]) {
  return new InvoiceReconciliation({
    uow: deps.uow,
    ids: deps.ids,
    clock,
    properties: deps.properties,
    alerts: { alert: (name, attrs) => alerts.push({ name, attrs }) },
  });
}

describe('M1 (BR-MNY-05, R-01) number series start', () => {
  it('M1: Given a series configured to start at 50 and not used, When the reconciliation runs, Then there is no finding and no alert', async () => {
    const tenantId = ids.next();
    const propertyId = ids.next();
    const unitIds = [ids.next(), ids.next()];
    const property: FakeProperty = {
      tenantId,
      propertyId,
      timezone: 'Asia/Kolkata',
      units: unitIds.map((u) => flat(u, ids.next(), TYPE)),
    };
    await seedBilling(db, { tenantId, propertyId, invoiceDay: 1, runMode: 'auto_post', units: unitIds });
    await db.superPool.query(
      `UPDATE receivables.number_series SET start_number = 50, next_number = 50 WHERE property_id = $1`,
      [propertyId],
    );
    const clock = new FixedClock(KOLKATA_FIRST);
    const deps = receivablesDepsFor(db, clock, fakeParties([property]));
    const alerts: Alert[] = [];
    const checks = await reconcile(deps, clock, alerts).checkTenant(tenantId, 'req-m1-unused');
    expect(checks).toEqual([{ propertyId, findings: 0 }]);
    expect(await findingsOf(propertyId)).toEqual([]);
    expect(alerts).toEqual([]);
  });

  it('M1: Given numbers 50 to 52 issued from a series starting at 50, When the reconciliation runs, Then there is no finding', async () => {
    const { tenantId, propertyId, deps, clock } = await setUpSeries(50, 3);
    const numbers = await db.superPool.query(
      `SELECT sequence_no FROM receivables.invoice WHERE property_id = $1 ORDER BY sequence_no`,
      [propertyId],
    );
    expect(numbers.rows.map((r) => r.sequence_no)).toEqual([50, 51, 52]);
    const alerts: Alert[] = [];
    await reconcile(deps, clock, alerts).checkTenant(tenantId, 'req-m1-used');
    expect(await findingsOf(propertyId)).toEqual([]);
    expect(alerts).toEqual([]);
  });

  it('M1: Given 52 used and 51 missing from a series starting at 50, When the reconciliation runs, Then one series_gap finding names 51 and one alert is raised', async () => {
    const { tenantId, propertyId, deps, clock } = await setUpSeries(50, 3);
    await tamper(`UPDATE receivables.invoice SET sequence_no = 53 WHERE property_id = $1 AND sequence_no = 52`, [
      propertyId,
    ]);
    await tamper(`UPDATE receivables.number_series SET next_number = 54 WHERE property_id = $1`, [propertyId]);
    const alerts: Alert[] = [];
    await reconcile(deps, clock, alerts).checkTenant(tenantId, 'req-m1-gap');
    expect(await findingsOf(propertyId)).toEqual([
      { kind: 'series_gap', subject_kind: 'number_series', expected: '52', actual: 'absent' },
    ]);
    expect(alerts.map((a) => a.name)).toEqual(['receivables_number_series_gap']);
  });

  it('M1: Given two gaps in one series, When the reconciliation runs, Then two findings are written and exactly one alert is raised for the series', async () => {
    const { tenantId, propertyId, deps, clock } = await setUpSeries(50, 4);
    await tamper(`UPDATE receivables.invoice SET sequence_no = 55 WHERE property_id = $1 AND sequence_no = 51`, [
      propertyId,
    ]);
    await tamper(`UPDATE receivables.number_series SET next_number = 56 WHERE property_id = $1`, [propertyId]);
    const alerts: Alert[] = [];
    await reconcile(deps, clock, alerts).checkTenant(tenantId, 'req-m1-two');
    expect(await findingsOf(propertyId)).toEqual([
      { kind: 'series_gap', subject_kind: 'number_series', expected: '51', actual: 'absent' },
      { kind: 'series_gap', subject_kind: 'number_series', expected: '54', actual: 'absent' },
    ]);
    expect(alerts.filter((a) => a.name === 'receivables_number_series_gap')).toHaveLength(1);
  });

  it('m4 (R-01, NFR-13): Given a finding of the day, When the check repeats the same day, Then the alert is raised again for the day and no second finding is written', async () => {
    const { tenantId, propertyId, deps, clock } = await setUpSeries(50, 3);
    await tamper(`UPDATE receivables.invoice SET sequence_no = 53 WHERE property_id = $1 AND sequence_no = 52`, [
      propertyId,
    ]);
    await tamper(`UPDATE receivables.number_series SET next_number = 54 WHERE property_id = $1`, [propertyId]);
    const first: Alert[] = [];
    await reconcile(deps, clock, first).checkTenant(tenantId, 'req-m4-a');
    const second: Alert[] = [];
    await reconcile(deps, clock, second).checkTenant(tenantId, 'req-m4-b');
    expect(await findingsOf(propertyId)).toHaveLength(1);
    expect(second.map((a) => a.name)).toEqual(first.map((a) => a.name));
    expect(second).toHaveLength(1);
  });
});
