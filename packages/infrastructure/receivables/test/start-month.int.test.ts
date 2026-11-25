import { withRequestTransaction } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { allocateSeriesNumber } from '../src/allocation';
import { startDb, type TestDb } from './support/db';
import { makeWorld, registration, value, type TestWorld } from './support/world';

/**
 * M3 / OQ-68 / BR-MNY-05 against real PostgreSQL: a new start month moves the unused series to the years it gives.
 * Every year is read back from the table. 15 February 2027 is in 2026 with an April start and in 2027 with a January one.
 */
let db: TestDb;
beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const FEBRUARY = '2027-02-15T12:00:00';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const setMonth = (w: TestWorld, property: string, month: number, version: number) =>
  w.svc.settings.update(w.admin, property, { financialYearStartMonth: month }, version, w.meta);
const years = async (w: TestWorld, property: string) =>
  (await w.stored(property)).map((r) => [r.series, r.financial_year, r.prefix]);
const auditOf = async (property: string, action: string) =>
  (
    await db.superPool.query<{
      entity_id: string;
      actor_user_id: string;
      before: Record<string, unknown>;
      after: Record<string, unknown>;
    }>(`SELECT entity_id, actor_user_id, before, after FROM audit.audit_log WHERE property_id = $1 AND action = $2`, [
      property,
      action,
    ])
  ).rows;

describe('ADM-04 / OQ-68 a new start month re-keys the unused series in PostgreSQL', () => {
  it('BR-MNY-05: financial_year is written and read back, and the row version moves', async () => {
    const w = makeWorld(db, FEBRUARY);
    const p = w.property();
    value(await w.create(p));
    expect(await years(w, p)).toEqual([
      ['invoice', 2026, 'INV'],
      ['opening', 2026, 'OPN'],
    ]);
    value(await setMonth(w, p, 1, 1));
    expect(await years(w, p)).toEqual([
      ['invoice', 2027, 'INV'],
      ['opening', 2027, 'OPN'],
    ]);
    expect((await w.stored(p)).map((r) => r.version)).toEqual([2, 2]);
  });

  it('ADM-01: each moved series is audited with its year before and after, by the acting user', async () => {
    const w = makeWorld(db, FEBRUARY);
    const p = w.property();
    value(await w.create(p));
    value(await setMonth(w, p, 1, 1));
    const audited = await auditOf(p, 'receivables.number_series.rekeyed');
    expect(audited.map((r) => r.entity_id).sort()).toEqual((await w.stored(p)).map((r) => r.id).sort());
    for (const r of audited) {
      expect(r.actor_user_id).toBe(w.admin.userId);
      expect(r.before).toEqual({ financialYear: 2026 });
      expect(r.after).toEqual({ financialYear: 2027 });
    }
  });

  it('OQ-84: several open years keep their order and their prefixes without a collision, in both directions', async () => {
    const w = makeWorld(db, FEBRUARY);
    const p = w.property();
    const entity = value(await w.create(p)).body;
    const next = value(await w.open(p, entity.id, 'invoice', 2027)).body;
    value(await w.svc.series.update(w.admin, p, next.id, { prefix: 'NXT' }, next.version, w.meta));

    value(await setMonth(w, p, 1, 1));
    expect(await years(w, p)).toEqual([
      ['invoice', 2027, 'INV'],
      ['invoice', 2028, 'NXT'],
      ['opening', 2027, 'OPN'],
    ]);
    value(await setMonth(w, p, 4, 2));
    expect(await years(w, p)).toEqual([
      ['invoice', 2026, 'INV'],
      ['invoice', 2027, 'NXT'],
      ['opening', 2026, 'OPN'],
    ]);
  });

  it('OQ-66: a series of a past year keeps its distance from the current one', async () => {
    const w = makeWorld(db, '2025-05-10T12:00:00');
    const p = w.property();
    value(await w.create(p));
    w.setTime(FEBRUARY);
    value(await setMonth(w, p, 1, 1));
    expect((await years(w, p)).map((r) => r[1])).toEqual([2026, 2026]);
  });

  it('OQ-67: a scheduled change of entity moves by its own date, beside the entity in force', async () => {
    const w = makeWorld(db, '2027-03-31T12:00:00');
    const p = w.property();
    const first = value(await w.create(p, { taxRegistration: registration() })).body;
    const change = value(
      await w.create(p, {
        taxRegistration: registration(),
        replacesEntityId: first.id,
        replacesVersion: first.version,
      }),
    ).body;
    value(await setMonth(w, p, 1, 1));
    const rows = await w.stored(p);
    expect(rows.filter((r) => r.collecting_entity_id === first.id).map((r) => r.financial_year)).toEqual([2027, 2027]);
    expect(rows.filter((r) => r.collecting_entity_id === change.id).map((r) => r.financial_year)).toEqual([2027, 2027]);
  });

  it('OQ-69: a prefix clash is 409 CONFLICT on prefix and rolls the whole settings change back', async () => {
    const w = makeWorld(db, FEBRUARY);
    const tax = registration();
    const p = w.property();
    const q = w.property();
    const ep = value(await w.create(p, { taxRegistration: tax })).body;
    const eq = value(await w.create(q, { taxRegistration: tax })).body;
    const pNext = value(await w.open(p, ep.id, 'invoice', 2027)).body;
    value(await w.svc.series.update(w.admin, p, pNext.id, { prefix: 'NXT' }, pNext.version, w.meta));
    const qNext = value(await w.open(q, eq.id, 'invoice', 2027)).body;
    value(await w.svc.series.update(w.admin, q, qNext.id, { prefix: 'INV' }, qNext.version, w.meta));
    const before = await w.stored(p);

    // With a January start the series of 2026 (INV) becomes 2027, where the other property holds INV.
    const r = await w.svc.settings.update(w.admin, p, { financialYearStartMonth: 1, cycle: 'yearly' }, 1, w.meta);
    expect(!r.ok && r.error).toMatchObject({ code: 'CONFLICT', details: [{ field: 'prefix' }] });
    expect(await w.stored(p)).toEqual(before);
    const { rows } = await db.superPool.query(
      `SELECT financial_year_start_month, cycle, version FROM receivables.property_billing WHERE property_id = $1`,
      [p],
    );
    expect(rows).toEqual([{ financial_year_start_month: 4, cycle: 'monthly', version: 1 }]);
    expect(await auditOf(p, 'receivables.billing_settings.updated')).toEqual([]);
    expect(await auditOf(p, 'receivables.number_series.rekeyed')).toEqual([]);
  });

  it('OQ-84: a clash that only a carried prefix causes, which no index can see, rolls the change back too', async () => {
    const w = makeWorld(db, '2025-05-10T12:00:00');
    const tax = registration();
    // Q holds INV in 2025 only and ends on 2 December 2026, so it would carry INV into 2026 and not into 2027.
    const q = w.property();
    const first = value(await w.create(q, { taxRegistration: tax })).body;
    w.setTime('2026-12-01T12:00:00');
    value(
      await w.create(q, {
        taxRegistration: registration(),
        replacesEntityId: first.id,
        replacesVersion: first.version,
      }),
    );
    w.setTime(FEBRUARY);
    const p = w.property();
    value(await setMonth(w, p, 1, 1));
    value(await w.create(p, { taxRegistration: tax }));
    expect(await years(w, p)).toEqual([
      ['invoice', 2027, 'INV'],
      ['opening', 2027, 'OPN'],
    ]);

    const r = await setMonth(w, p, 4, 2);
    expect(!r.ok && r.error).toMatchObject({ code: 'CONFLICT', details: [{ field: 'prefix' }] });
    expect((await years(w, p)).map((x) => x[1])).toEqual([2027, 2027]);
  });

  it('OQ-68 @concurrency: a start-month change waits for the first number being taken, then is NUMBER_SERIES_IN_USE', async () => {
    const w = makeWorld(db, FEBRUARY);
    const p = w.property();
    value(await w.create(p));
    const invoice = (await w.stored(p)).find((r) => r.series === 'invoice')!;
    let taken: () => void = () => undefined;
    const locked = new Promise<void>((resolve) => {
      taken = resolve;
    });
    const holder = withRequestTransaction(db.appPool, { tenantId: w.tenant, propertyId: p }, async ({ client }) => {
      await allocateSeriesNumber(client, { tenantId: w.tenant, propertyId: p, seriesId: invoice.id, now: new Date() });
      taken();
      await sleep(400);
    });
    await locked;
    const r = await setMonth(w, p, 1, 1);
    await holder;
    expect(!r.ok && r.error.code).toBe('NUMBER_SERIES_IN_USE');
    expect((await w.stored(p)).map((x) => x.financial_year)).toEqual([2026, 2026]);
  });
});
