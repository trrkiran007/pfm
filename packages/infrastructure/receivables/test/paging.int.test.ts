import type { CollectingEntityRow } from '@propsquare/application-receivables';
import { UuidV7Generator, withTenantTransaction } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ReceivablesBankVault } from '../src/bank-vault';
import { DrizzleEntityRepository, DrizzleNumberSeriesRepository } from '../src/repositories';
import { startDb, type TestDb } from './support/db';
import { BANK, makeWorld, RECEIVABLES_KEY, value } from './support/world';

/**
 * A6 / API-08: a keyset page is read in the database (tenant and property, limit + 1) and only its rows are decrypted.
 */
let db: TestDb;
const ids = new UuidV7Generator();
beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

/** A property with `total` entities: one in force and the rest cancelled changes, each really sealed. */
async function populated(total: number) {
  const vault = new ReceivablesBankVault(RECEIVABLES_KEY);
  const opened: string[] = [];
  const w = makeWorld(db, '2026-11-22T15:00:00', {
    bank: {
      seal: (details, id) => vault.seal(details, id),
      open: (sealed, id) => {
        opened.push(id);
        return vault.open(sealed, id);
      },
    },
  });
  const property = w.property();
  const first = value(await w.create(property)).body.id;
  const scope = { tenantId: w.tenant, propertyId: property };
  await w.deps.uow.run(scope, async (tx) => {
    const row = (await tx.entities.get(first)) as CollectingEntityRow;
    for (let i = 1; i < total; i++) {
      const id = ids.next();
      await tx.entities.insert({ ...row, id, cancelledAt: new Date(), sealed: await vault.seal(BANK, id) });
    }
  });
  const { rows } = await db.superPool.query<{ id: string }>(
    `SELECT id FROM receivables.collecting_entity WHERE property_id = $1 ORDER BY id`,
    [property],
  );
  opened.length = 0;
  return { w, property, opened, all: rows.map((r) => r.id) };
}

describe('API-08 keyset pages of the receivables lists', () => {
  it('API-08 / OQ-85: pages follow the id, and only the returned page is decrypted', async () => {
    const { w, property, opened, all } = await populated(5);
    const seen: string[] = [];
    let cursor: string | undefined;
    for (const size of [2, 2, 1]) {
      opened.length = 0;
      const page = value(await w.svc.entities.page(w.admin, property, { limit: 2, cursor }, w.meta));
      expect(page.items).toHaveLength(size);
      expect(opened).toEqual(page.items.map((e) => e.id));
      seen.push(...page.items.map((e) => e.id));
      cursor = page.nextCursor ?? undefined;
    }
    expect(cursor).toBeUndefined();
    expect(seen).toEqual(all);
  });

  it('API-08: a full last page has no next cursor (limit + 1)', async () => {
    const { w, property } = await populated(4);
    const one = value(await w.svc.entities.page(w.admin, property, { limit: 2 }, w.meta));
    const two = value(await w.svc.entities.page(w.admin, property, { limit: 2, cursor: one.nextCursor! }, w.meta));
    expect(two.items).toHaveLength(2);
    expect(two.nextCursor).toBeNull();
  });

  it('API-08: an invalid cursor returns the first page and decrypts only it', async () => {
    const { w, property, opened, all } = await populated(3);
    const page = value(await w.svc.entities.page(w.admin, property, { limit: 1, cursor: 'not-a-cursor' }, w.meta));
    expect(page.items.map((e) => e.id)).toEqual([all[0]]);
    expect(opened).toEqual([all[0]]);
  });

  it('API-08: the series page follows the id', async () => {
    const { w, property } = await populated(1);
    const expected = (await w.stored(property)).map((r) => r.id).sort();
    const one = value(await w.svc.series.page(w.admin, property, { limit: 1 }, w.meta));
    const two = value(await w.svc.series.page(w.admin, property, { limit: 1, cursor: one.nextCursor! }, w.meta));
    expect([...one.items, ...two.items].map((r) => r.id)).toEqual(expected);
    expect(two.nextCursor).toBeNull();
  });

  it('@isolation NFR-08: the page filters tenant and property itself (superuser, where RLS does not help)', async () => {
    const own = await populated(2);
    const elsewhere = await populated(2);
    const ownSeries = (await own.w.stored(own.property)).map((r) => r.id).sort();
    await withTenantTransaction(db.superPool, { tenantId: own.w.tenant }, async (tx) => {
      const entities = new DrizzleEntityRepository(tx.db, own.w.tenant, own.property);
      expect((await entities.page({ limit: 50 })).items.map((r) => r.id)).toEqual(own.all);
      const series = new DrizzleNumberSeriesRepository(tx.db, own.w.tenant, own.property);
      expect((await series.page({ limit: 50 })).items.map((r) => r.id)).toEqual(ownSeries);
      // The other tenant's property, asked for under this tenant.
      const crossed = new DrizzleEntityRepository(tx.db, own.w.tenant, elsewhere.property);
      expect((await crossed.page({ limit: 50 })).items).toEqual([]);
      expect(await crossed.get(elsewhere.all[0]!)).toBeNull();
      const crossedSeries = new DrizzleNumberSeriesRepository(tx.db, own.w.tenant, elsewhere.property);
      expect((await crossedSeries.page({ limit: 50 })).items).toEqual([]);
      expect(await crossedSeries.listForProperty()).toEqual([]);
    });
  });
});
