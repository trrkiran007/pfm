import { defaultPriceTable, type PriceTable } from '@propsquare/domain-bookings';
import { UuidV7Generator, withTenantTransaction } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DrizzlePriceRepository } from '../src/repositories';
import { startDb, type TestDb } from './support/db';

/**
 * I6 slice 1 infrastructure (AMN-04, OQ-208, migration 0091): the price rule's receivables charge head is stored on the
 * standard row (a cross-context UUID with no foreign key, CLAUDE.md section 5) and read back; a rule without one reads
 * null; the head lives only on the standard row; the migration is additive, so a row written as I3 wrote it stays valid.
 * As ps_app with RLS forced.
 */
let db: TestDb;
const ids = new UuidV7Generator();

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

async function seedAmenity(tenant: string, property: string): Promise<string> {
  const amenity = ids.next();
  await db.superPool.query(
    `INSERT INTO bookings.amenity (id, tenant_id, property_id, name, category, capacity, status, mode, approval_mode,
                                   slot_minutes, buffer_minutes, eligibility, limits, version)
     VALUES ($1,$2,$3,$4,'Hall',1,'active','exclusive','auto_confirm',60,0,'{}'::jsonb,'{}'::jsonb,1)`,
    [amenity, tenant, property, `Hall ${amenity}`],
  );
  return amenity;
}

const paid = (chargeHeadId: string | null): PriceTable => ({
  basis: 'per_slot',
  standardMinor: 150_000n,
  depositMinor: 500_000n,
  weekendMinor: 170_000n,
  peak: { weekdays: [5, 6], fromMinute: 18 * 60, toMinute: 22 * 60, amountMinor: 200_000n },
  currency: 'INR',
  chargeHeadId,
});

describe('AMN-04 / OQ-208 the price rule stores its charge head (migration 0091)', () => {
  it('AMN-04: a paid rule with a charge head is stored on the standard row and read back with it', async () => {
    const tenantId = ids.next();
    const propertyId = ids.next();
    const amenityId = await seedAmenity(tenantId, propertyId);
    const head = ids.next();
    const read = await withTenantTransaction(db.appPool, { tenantId, propertyId }, async (tx) => {
      const repo = new DrizzlePriceRepository(tx.db, tenantId, propertyId, null, ids);
      await repo.replace(amenityId, paid(head));
      return repo.get(amenityId);
    });
    expect(read).toEqual(paid(head));
    const rows = await db.superPool.query<{ kind: string; charge_head_id: string | null }>(
      'SELECT kind, charge_head_id FROM bookings.amenity_price_rule WHERE amenity_id = $1 ORDER BY kind',
      [amenityId],
    );
    expect(rows.rows).toEqual([
      { kind: 'peak', charge_head_id: null },
      { kind: 'standard', charge_head_id: head },
      { kind: 'weekend', charge_head_id: null },
    ]);
  });

  it('AMN-04: a rule without a head reads chargeHeadId null, and replacing a rule replaces its head', async () => {
    const tenantId = ids.next();
    const propertyId = ids.next();
    const amenityId = await seedAmenity(tenantId, propertyId);
    const head = ids.next();
    const reads = await withTenantTransaction(db.appPool, { tenantId, propertyId }, async (tx) => {
      const repo = new DrizzlePriceRepository(tx.db, tenantId, propertyId, null, ids);
      await repo.replace(amenityId, paid(head));
      await repo.replace(amenityId, defaultPriceTable());
      return repo.get(amenityId);
    });
    expect(reads).toEqual(defaultPriceTable());
    expect(reads?.chargeHeadId).toBeNull();
  });

  it('OQ-208: the head is a cross-context UUID with no foreign key: an id unknown to this schema is stored as given', async () => {
    const fk = await db.superPool.query(
      `SELECT count(*)::int AS n FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage k ON k.constraint_name = tc.constraint_name
        WHERE tc.table_schema = 'bookings' AND tc.table_name = 'amenity_price_rule'
          AND tc.constraint_type = 'FOREIGN KEY' AND k.column_name = 'charge_head_id'`,
    );
    expect(fk.rows[0]).toEqual({ n: 0 });
    const col = await db.superPool.query(
      `SELECT data_type, is_nullable FROM information_schema.columns
        WHERE table_schema = 'bookings' AND table_name = 'amenity_price_rule' AND column_name = 'charge_head_id'`,
    );
    expect(col.rows).toEqual([{ data_type: 'uuid', is_nullable: 'YES' }]);
  });

  it('OQ-208: only the standard row may carry a head (a weekend or peak row with one is refused by the database)', async () => {
    const tenantId = ids.next();
    const propertyId = ids.next();
    const amenityId = await seedAmenity(tenantId, propertyId);
    await expect(
      db.superPool.query(
        `INSERT INTO bookings.amenity_price_rule (id, tenant_id, property_id, amenity_id, kind, basis, amount_minor, charge_head_id, version)
         VALUES ($1,$2,$3,$4,'weekend','per_slot',100,$5,1)`,
        [ids.next(), tenantId, propertyId, amenityId, ids.next()],
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('AMN-04: a paid row written as I3 wrote it (no head) stays valid after the migration (additive)', async () => {
    const tenantId = ids.next();
    const propertyId = ids.next();
    const amenityId = await seedAmenity(tenantId, propertyId);
    await db.superPool.query(
      `INSERT INTO bookings.amenity_price_rule (id, tenant_id, property_id, amenity_id, kind, basis, amount_minor, version)
       VALUES ($1,$2,$3,$4,'standard','per_slot',50000,1)`,
      [ids.next(), tenantId, propertyId, amenityId],
    );
    const read = await withTenantTransaction(db.appPool, { tenantId, propertyId }, async (tx) =>
      new DrizzlePriceRepository(tx.db, tenantId, propertyId, null, ids).get(amenityId),
    );
    expect(read).toMatchObject({ basis: 'per_slot', standardMinor: 50_000n, chargeHeadId: null });
  });

  it("NFR-08 @isolation: the head of another tenant's rule is never read (RLS forced)", async () => {
    const tenantId = ids.next();
    const propertyId = ids.next();
    const amenityId = await seedAmenity(tenantId, propertyId);
    await withTenantTransaction(db.appPool, { tenantId, propertyId }, async (tx) =>
      new DrizzlePriceRepository(tx.db, tenantId, propertyId, null, ids).replace(amenityId, paid(ids.next())),
    );
    const other = ids.next();
    const read = await withTenantTransaction(db.appPool, { tenantId: other, propertyId }, async (tx) =>
      new DrizzlePriceRepository(tx.db, other, propertyId, null, ids).get(amenityId),
    );
    expect(read).toBeNull();
  });
});
