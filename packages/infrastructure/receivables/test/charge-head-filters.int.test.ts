import { UuidV7Generator } from '@propsquare/platform';
import { drizzle } from 'drizzle-orm/node-postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DrizzleChargeHeadRepository } from '../src/catalogue-repositories';
import { startDb, type TestDb } from './support/db';

/**
 * I6 slice 1 fix (AMN-04, OQ-208, NFR-08, ADR-0004, F7): the charge-head repository scopes every read to its tenant and
 * property by its own filters, independently of row-level security. The reads run on the superuser connection, which
 * bypasses RLS, so only the repository's filters stand between a caller and another tenant's or property's heads.
 * `getMany` reads only the named ids (one batched query) and answers live heads only.
 */
let db: TestDb;
const ids = new UuidV7Generator();
const UUID = () => ids.next() as string;

const TENANT = UUID();
const OTHER_TENANT = UUID();
const PROPERTY = UUID();
const OTHER_PROPERTY = UUID();
const HEAD = UUID();
const SECOND = UUID();
const DELETED = UUID();
const FOREIGN = UUID();
const OTHER_TENANT_HEAD = UUID();

async function insertHead(id: string, tenantId: string, propertyId: string, priority: number, deleted = false) {
  await db.superPool.query(
    `INSERT INTO receivables.charge_head (id, tenant_id, property_id, name, tax_rate_bp, hsn_sac, allocation_priority, version, deleted_at)
     VALUES ($1, $2, $3, $4, 1800, '999652', $5, 1, $6)`,
    [id, tenantId, propertyId, `Head ${priority}`, priority, deleted ? new Date('2026-11-01T00:00:00Z') : null],
  );
}

/** The repository over the superuser connection: no RLS context is set and none would apply. */
async function asSuperuser<T>(
  tenantId: string,
  propertyId: string,
  fn: (r: DrizzleChargeHeadRepository) => Promise<T>,
): Promise<T> {
  const client = await db.superPool.connect();
  try {
    return await fn(new DrizzleChargeHeadRepository(drizzle(client), tenantId, propertyId));
  } finally {
    client.release();
  }
}

beforeAll(async () => {
  db = await startDb();
  await insertHead(HEAD, TENANT, PROPERTY, 1);
  await insertHead(SECOND, TENANT, PROPERTY, 2);
  await insertHead(DELETED, TENANT, PROPERTY, 3, true);
  await insertHead(FOREIGN, TENANT, OTHER_PROPERTY, 1);
  await insertHead(OTHER_TENANT_HEAD, OTHER_TENANT, PROPERTY, 1);
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const ALL = [HEAD, SECOND, DELETED, FOREIGN, OTHER_TENANT_HEAD];

describe('AMN-04 / OQ-208 / F7 charge-head reads are scoped by the repository itself (RLS bypassed)', () => {
  it('NFR-08: the superuser connection sees every row, so RLS cannot be what filters the reads below', async () => {
    const { rows } = await db.superPool.query<{ n: string }>(
      'SELECT count(*)::text AS n FROM receivables.charge_head WHERE id = ANY($1)',
      [ALL],
    );
    expect(rows[0]?.n).toBe('5');
  });

  it('F7: getMany answers only the live heads of the tenant and property among the named ids', async () => {
    const got = await asSuperuser(TENANT, PROPERTY, (r) => r.getMany(ALL));
    expect(got.map((h) => h.id).sort()).toEqual([HEAD, SECOND].sort());
    expect(await asSuperuser(TENANT, PROPERTY, (r) => r.getMany([SECOND]))).toEqual([
      expect.objectContaining({
        id: SECOND,
        tenantId: TENANT,
        propertyId: PROPERTY,
        taxRateBp: 1800,
        hsnSac: '999652',
      }),
    ]);
    expect(await asSuperuser(TENANT, PROPERTY, (r) => r.getMany([]))).toEqual([]);
  });

  it('NFR-08 / F7: another property or another tenant reads none of these heads through getMany, get or listLive', async () => {
    expect(
      (await asSuperuser(TENANT, OTHER_PROPERTY, (r) => r.getMany([HEAD, SECOND, OTHER_TENANT_HEAD]))).length,
    ).toBe(0);
    expect((await asSuperuser(OTHER_TENANT, OTHER_PROPERTY, (r) => r.getMany(ALL))).length).toBe(0);
    expect(await asSuperuser(TENANT, OTHER_PROPERTY, (r) => r.get(HEAD))).toBeNull();
    expect(await asSuperuser(OTHER_TENANT, PROPERTY, (r) => r.get(HEAD))).toBeNull();
    expect((await asSuperuser(TENANT, PROPERTY, (r) => r.listLive())).map((h) => h.id)).toEqual([HEAD, SECOND]);
    expect((await asSuperuser(TENANT, OTHER_PROPERTY, (r) => r.listLive())).map((h) => h.id)).toEqual([FOREIGN]);
    expect((await asSuperuser(OTHER_TENANT, PROPERTY, (r) => r.listLive())).map((h) => h.id)).toEqual([
      OTHER_TENANT_HEAD,
    ]);
  });

  it('F7: a deleted head is not read by get or getMany', async () => {
    expect(await asSuperuser(TENANT, PROPERTY, (r) => r.get(DELETED))).toBeNull();
    expect(await asSuperuser(TENANT, PROPERTY, (r) => r.getMany([DELETED]))).toEqual([]);
  });
});
