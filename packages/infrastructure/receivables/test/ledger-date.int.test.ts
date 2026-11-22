import { UuidV7Generator, withTenantTransaction } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startDb, type TestDb } from './support/db';

/** D4 / BR-MNY-06: every ledger entry has a property-local business date, from the first row. */
let db: TestDb;
const ids = new UuidV7Generator();
beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

async function account() {
  const [tenant, property, id] = [ids.next(), ids.next(), ids.next()];
  await db.superPool.query(
    `INSERT INTO receivables.billable_account (id, tenant_id, property_id, unit_id) VALUES ($1,$2,$3,$4)`,
    [id, tenant, property, ids.next()],
  );
  return { tenant, property, id };
}

describe('BR-MNY-06 the business date of a ledger entry', () => {
  it('BR-MNY-06: ledger_entry.business_date is a NOT NULL date without a default (never the UTC day of the database)', async () => {
    const { rows } = await db.superPool.query(
      `SELECT data_type, is_nullable, column_default FROM information_schema.columns
        WHERE table_schema = 'receivables' AND table_name = 'ledger_entry' AND column_name = 'business_date'`,
    );
    expect(rows).toEqual([{ data_type: 'date', is_nullable: 'NO', column_default: null }]);
  });

  it('BR-MNY-06: the runtime role cannot write an entry without one', async () => {
    const a = await account();
    await expect(
      withTenantTransaction(db.appPool, { tenantId: a.tenant, propertyId: a.property }, ({ client }) =>
        client.query(
          `INSERT INTO receivables.ledger_entry (id, tenant_id, property_id, account_id, seq, entry_type, balance_delta,
             advance_delta, balance_after, advance_after, ref_type, ref_id)
           VALUES ($1,$2,$3,$4,1,'opening_due',5,0,5,0,'opening',$5)`,
          [ids.next(), a.tenant, a.property, a.id, ids.next()],
        ),
      ),
    ).rejects.toMatchObject({ code: '23502', column: 'business_date' });
  });

  it('BR-MNY-06: the property-local date is kept as given, whatever the UTC instant', async () => {
    const a = await account();
    const id = ids.next();
    await withTenantTransaction(db.appPool, { tenantId: a.tenant, propertyId: a.property }, ({ client }) =>
      client.query(
        `INSERT INTO receivables.ledger_entry (id, tenant_id, property_id, account_id, seq, business_date, entry_type,
           balance_delta, advance_delta, balance_after, advance_after, ref_type, ref_id, created_at)
         VALUES ($1,$2,$3,$4,1,'2027-04-01','opening_due',5,0,5,0,'opening',$5,'2027-03-31T18:35:00Z')`,
        [id, a.tenant, a.property, a.id, ids.next()],
      ),
    );
    const { rows } = await db.superPool.query(
      `SELECT business_date::text AS d FROM receivables.ledger_entry WHERE id = $1`,
      [id],
    );
    expect(rows).toEqual([{ d: '2027-04-01' }]);
  });
});
