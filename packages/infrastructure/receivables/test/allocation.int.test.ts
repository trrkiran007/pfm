import { UuidV7Generator, withRequestTransaction } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { allocateSeriesNumber } from '../src/allocation';
import { startDb, type TestDb } from './support/db';

/** BR-MNY-05 / ADR-0007: gapless numbers from a row-locked series, assigned inside the posting transaction. */
let db: TestDb;
const ids = new UuidV7Generator();

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

async function seedSeries(nextNumber = 1): Promise<{ tenant: string; property: string; series: string }> {
  const tenant = ids.next();
  const property = ids.next();
  const entity = ids.next();
  const series = ids.next();
  await db.superPool.query(
    `INSERT INTO receivables.collecting_entity (id, tenant_id, property_id, legal_name, effective_from, account_last4, wrapped_dek, bank_sealed)
     VALUES ($1,$2,$3,'Entity','2024-04-01','1234','\\x00','\\x00')`,
    [entity, tenant, property],
  );
  await db.superPool.query(
    `INSERT INTO receivables.number_series (id, tenant_id, property_id, collecting_entity_id, series, financial_year, prefix, next_number)
     VALUES ($1,$2,$3,$4,'invoice',2026,'INV',$5)`,
    [series, tenant, property, entity, nextNumber],
  );
  return { tenant, property, series };
}

const alloc = (s: { tenant: string; property: string; series: string }, fail = false) =>
  withRequestTransaction(db.appPool, { tenantId: s.tenant, propertyId: s.property }, async ({ client }) => {
    const n = await allocateSeriesNumber(client, {
      tenantId: s.tenant,
      propertyId: s.property,
      seriesId: s.series,
      now: new Date(),
    });
    if (fail) throw new Error('rolled back on purpose');
    return n;
  });

describe('BR-MNY-05 gapless allocation (row lock, never a sequence)', () => {
  it('BR-MNY-05 @concurrency: 50 parallel allocations on one series give 1 to 50, no gap, no duplicate, with 8 connections', async () => {
    const s = await seedSeries();
    const results = await Promise.all(Array.from({ length: 50 }, () => alloc(s)));
    const sequences = results.map((r) => r.sequence).sort((a, b) => a - b);
    expect(sequences).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
    const { rows } = await db.superPool.query(
      'SELECT next_number, first_used_at FROM receivables.number_series WHERE id = $1',
      [s.series],
    );
    expect(rows[0]?.next_number).toBe(51);
    expect(rows[0]?.first_used_at).not.toBeNull();
  });

  it('BR-MNY-05 @concurrency: with injected rollbacks the committed numbers stay consecutive', async () => {
    const s = await seedSeries();
    const outcomes = await Promise.allSettled(Array.from({ length: 50 }, (_, i) => alloc(s, i % 2 === 1)));
    const committed = outcomes
      .filter(
        (o): o is PromiseFulfilledResult<{ sequence: number; prefix: string; financialYear: number }> =>
          o.status === 'fulfilled',
      )
      .map((o) => o.value.sequence)
      .sort((a, b) => a - b);
    expect(committed).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
    const { rows } = await db.superPool.query('SELECT next_number FROM receivables.number_series WHERE id = $1', [
      s.series,
    ]);
    expect(rows[0]?.next_number).toBe(26);
  });

  it('BR-MNY-05: the allocation returns the prefix and the financial year of the series', async () => {
    const s = await seedSeries(7);
    const n = await alloc(s);
    expect(n).toEqual({ sequence: 7, prefix: 'INV', financialYear: 2026 });
  });

  it('BR-MNY-05: a series of another property is not found under the property context (RLS)', async () => {
    const s = await seedSeries();
    await expect(
      withRequestTransaction(db.appPool, { tenantId: s.tenant, propertyId: ids.next() }, ({ client }) =>
        allocateSeriesNumber(client, {
          tenantId: s.tenant,
          propertyId: ids.next(),
          seriesId: s.series,
          now: new Date(),
        }),
      ),
    ).rejects.toThrow(/not found/);
  });

  // D3: the statements name the tenant and the property themselves. The owner pool is not subject to RLS, so these
  // cases prove the predicates, not the policies. A missing, retired or foreign series is one domain error.
  const nextNumberOf = async (series: string) =>
    (
      await db.superPool.query<{ next_number: number }>(
        'SELECT next_number FROM receivables.number_series WHERE id = $1',
        [series],
      )
    ).rows[0]?.next_number;
  const notFound = (p: Promise<unknown>) => expect(p).rejects.toMatchObject({ code: 'NOT_FOUND' });

  it('D3: a missing series is NOT_FOUND and no number is taken', async () => {
    const s = await seedSeries();
    await notFound(
      withRequestTransaction(db.appPool, { tenantId: s.tenant, propertyId: s.property }, ({ client }) =>
        allocateSeriesNumber(client, {
          tenantId: s.tenant,
          propertyId: s.property,
          seriesId: ids.next(),
          now: new Date(),
        }),
      ),
    );
    expect(await nextNumberOf(s.series)).toBe(1);
  });

  it('D3: a retired series is NOT_FOUND and its number does not move', async () => {
    const s = await seedSeries();
    await db.superPool.query('UPDATE receivables.number_series SET retired_at = now() WHERE id = $1', [s.series]);
    await notFound(alloc(s));
    expect(await nextNumberOf(s.series)).toBe(1);
  });

  it('D3: a series of another tenant is NOT_FOUND even when the property id matches (predicate, not RLS)', async () => {
    const s = await seedSeries(5);
    const foreign = ids.next();
    await notFound(
      withRequestTransaction(db.superPool, { tenantId: foreign, propertyId: s.property }, ({ client }) =>
        allocateSeriesNumber(client, {
          tenantId: foreign,
          propertyId: s.property,
          seriesId: s.series,
          now: new Date(),
        }),
      ),
    );
    expect(await nextNumberOf(s.series)).toBe(5);
  });

  it('D3: a series of another property of the same tenant is NOT_FOUND (predicate, not RLS)', async () => {
    const s = await seedSeries(5);
    const other = ids.next();
    await notFound(
      withRequestTransaction(db.superPool, { tenantId: s.tenant, propertyId: other }, ({ client }) =>
        allocateSeriesNumber(client, { tenantId: s.tenant, propertyId: other, seriesId: s.series, now: new Date() }),
      ),
    );
    expect(await nextNumberOf(s.series)).toBe(5);
  });

  it('BR-MNY-05: receivables defines no database sequence (the number is never taken from one)', async () => {
    const { rows } = await db.superPool.query(
      `SELECT count(*)::int AS n FROM pg_class WHERE relkind = 'S' AND relnamespace = 'receivables'::regnamespace`,
    );
    expect(rows[0]?.n).toBe(0);
  });
});
