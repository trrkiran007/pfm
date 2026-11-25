import { withRequestTransaction } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DrizzlePrefixRepository } from '../src/repositories';
import { startDb, type TestDb } from './support/db';
import { makeWorld, registration, value } from './support/world';

/**
 * NFR-08 / ADR-0004 / OQ-69: the prefix check reads the tenant's holders of one registration. That read is the only
 * statement outside the property's RLS scope: it stays inside the tenant, and the scope is back before the next one.
 */
let db: TestDb;
beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

describe('@isolation NFR-08 the tenant-wide prefix read', () => {
  it('@isolation NFR-08: it sees the tenant and no other, and the property scope holds again afterwards', async () => {
    const tax = registration();
    const own = makeWorld(db, '2026-11-22T15:00:00');
    const foreign = makeWorld(db, '2026-11-22T15:00:00');
    const [p, q] = [own.property(), own.property()];
    value(await own.create(p, { taxRegistration: tax }));
    value(await own.create(q, { taxRegistration: tax }));
    const f = foreign.property();
    value(await foreign.create(f, { taxRegistration: tax }));

    await withRequestTransaction(db.appPool, { tenantId: own.tenant, propertyId: p }, async ({ client, db: tx }) => {
      const holders = await new DrizzlePrefixRepository(tx, own.tenant, p).lockHolders(tax);
      expect(holders.map((h) => h.propertyId).sort()).toEqual([p, q].sort());
      for (const table of ['collecting_entity', 'number_series', 'property_billing']) {
        const { rows } = await client.query<{ property_id: string }>(
          `SELECT DISTINCT property_id FROM receivables.${table}`,
        );
        expect(rows, table).toEqual([{ property_id: p }]);
      }
      await expect(
        client.query(`INSERT INTO receivables.property_billing (id, tenant_id, property_id) VALUES ($1,$2,$3)`, [
          own.deps.ids.next(),
          own.tenant,
          own.property(),
        ]),
      ).rejects.toMatchObject({ code: '42501' });
    }).catch((e: { code?: string }) => {
      // The refused insert aborts the transaction, so only its rollback may surface here.
      if (e.code !== '25P02') throw e;
    });
  });
});
