import { createPropertyRegistryQueries } from '@propsquare/application-property-registry';
import { UuidV7Generator } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgPropertyRegistryUnitOfWork } from '../src/unit-of-work';
import { startDb, type TestDb } from './support/db';

/**
 * I4 slice 4 (BIL-03): the published unit-type lookup of the registry answers only the types of the named property of
 * the named tenant, read through the runtime role (RLS on), and ignores ids it does not hold.
 */
let db: TestDb;
const ids = new UuidV7Generator();

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const queries = () =>
  createPropertyRegistryQueries(
    new PgPropertyRegistryUnitOfWork({
      pool: db.appPool,
      kek: Buffer.alloc(32, 7),
      ids,
      clock: { now: () => new Date() },
    }),
  );

async function types() {
  const tenant = ids.next();
  const property = ids.next();
  const otherProperty = ids.next();
  const flat = ids.next();
  const villa = ids.next();
  await db.superPool.query(
    `INSERT INTO property_registry.unit_type (id, tenant_id, property_id, name, kind, version)
     VALUES ($1, $2, $3, 'Flat', 'flat', 1), ($4, $2, $5, 'Villa', 'other', 1)`,
    [flat, tenant, property, villa, otherProperty],
  );
  return { tenant, property, otherProperty, flat, villa };
}

describe('BIL-03 the published unit-type lookup (property-registry)', () => {
  it('BIL-03: a type of the named property is answered with its name', async () => {
    const t = await types();
    const got = await queries().getUnitTypes(t.tenant, t.property, [t.flat]);
    expect(got).toEqual([{ id: t.flat, name: 'Flat' }]);
  });

  it('BIL-03 / BR-ACC-01: another property of the same tenant does not hold the type', async () => {
    const t = await types();
    expect(await queries().getUnitTypes(t.tenant, t.otherProperty, [t.flat])).toEqual([]);
  });

  it('BR-ACC-01: another tenant does not see the type, even under the same property id', async () => {
    const t = await types();
    expect(await queries().getUnitTypes(ids.next(), t.property, [t.flat])).toEqual([]);
  });

  it('BIL-03: an unknown id is absent from the answer; an empty id list asks nothing', async () => {
    const t = await types();
    expect(await queries().getUnitTypes(t.tenant, t.property, [ids.next(), t.flat])).toEqual([
      { id: t.flat, name: 'Flat' },
    ]);
    expect(await queries().getUnitTypes(t.tenant, t.property, [])).toEqual([]);
  });
});
