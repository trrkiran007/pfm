import { UuidV7Generator } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startDb, type TestDb } from './support/db';

/** Database-enforced rules of the registry (BRD: "enforced by a database constraint"). Runs as the owner. */
let db: TestDb;
const ids = new UuidV7Generator();

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

interface Fixture {
  readonly tenant: string;
  readonly property: string;
  readonly flatType: string;
  readonly parkType: string;
  readonly node: string;
}

async function fixture(): Promise<Fixture> {
  const f: Fixture = {
    tenant: ids.next(),
    property: ids.next(),
    flatType: ids.next(),
    parkType: ids.next(),
    node: ids.next(),
  };
  const q = db.superPool;
  await q.query(
    `INSERT INTO property_registry.unit_type (id, tenant_id, property_id, name, kind, version) VALUES ($1,$2,$3,'Flat','flat',1), ($4,$2,$3,'Parking','parking',1)`,
    [f.flatType, f.tenant, f.property, f.parkType],
  );
  await q.query(
    `INSERT INTO property_registry.structure_node (id, tenant_id, property_id, parent_id, level, name, kind, path, version)
     VALUES ($1,$2,$3,NULL,1,'Tower A','other',$4,1)`,
    [f.node, f.tenant, f.property, `/${f.node}/`],
  );
  return f;
}

async function unit(f: Fixture, code: string, typeId = f.flatType, propertyId = f.property): Promise<string> {
  const id = ids.next();
  await db.superPool.query(
    `INSERT INTO property_registry.unit (id, tenant_id, property_id, code, unit_type_id, status, version) VALUES ($1,$2,$3,$4,$5,'vacant',1)`,
    [id, f.tenant, propertyId, code, typeId],
  );
  return id;
}

async function space(f: Fixture, code: string): Promise<string> {
  const id = await unit(f, code, f.parkType);
  await db.superPool.query(
    `INSERT INTO property_registry.parking_space (unit_id, tenant_id, property_id, location_node_id, covered, vehicle, ev, accessible, tandem, status, version)
     VALUES ($1,$2,$3,$4,true,'car',false,false,false,'assignable',1)`,
    [id, f.tenant, f.property, f.node],
  );
  return id;
}

const code = (e: unknown) => (e as { code?: string }).code;

describe('BR-PRK-01 one active allotment per space (database constraint)', () => {
  it('BR-PRK-01: a second active allotment of one space is refused; after release a new one is allowed', async () => {
    const f = await fixture();
    const s = await space(f, 'P-1');
    const flat1 = await unit(f, 'F-1');
    const flat2 = await unit(f, 'F-2');
    const first = ids.next();
    await db.superPool.query(
      `INSERT INTO property_registry.parking_allotment (id, tenant_id, property_id, space_unit_id, unit_id, source, allotted_at, version)
       VALUES ($1,$2,$3,$4,$5,'manual',now(),1)`,
      [first, f.tenant, f.property, s, flat1],
    );
    const dup = db.superPool.query(
      `INSERT INTO property_registry.parking_allotment (id, tenant_id, property_id, space_unit_id, unit_id, source, allotted_at, version)
       VALUES ($1,$2,$3,$4,$5,'manual',now(),1)`,
      [ids.next(), f.tenant, f.property, s, flat2],
    );
    await expect(dup).rejects.toMatchObject({ code: '23505' });
    await db.superPool.query(
      `UPDATE property_registry.parking_allotment SET released_at = now(), release_reason = 'Sold' WHERE id = $1`,
      [first],
    );
    await db.superPool.query(
      `INSERT INTO property_registry.parking_allotment (id, tenant_id, property_id, space_unit_id, unit_id, source, allotted_at, version)
       VALUES ($1,$2,$3,$4,$5,'manual',now(),1)`,
      [ids.next(), f.tenant, f.property, s, flat2],
    );
  });
});

describe('PRP-05 unit codes unique per property, case-insensitively (database index)', () => {
  it('PRP-05: A-1 and a-1 in one property collide; the same code in another property does not', async () => {
    const f = await fixture();
    await unit(f, 'A-1');
    await expect(unit(f, 'a-1')).rejects.toMatchObject({ code: '23505' });
    const other = ids.next();
    await db.superPool.query(
      `INSERT INTO property_registry.unit_type (id, tenant_id, property_id, name, kind, version) VALUES ($1,$2,$3,'Flat','flat',1)`,
      [ids.next(), f.tenant, other],
    );
    const typeOther = (
      await db.superPool.query(`SELECT id FROM property_registry.unit_type WHERE property_id = $1`, [other])
    ).rows[0]?.id as string;
    await expect(unit(f, 'a-1', typeOther, other)).resolves.toEqual(expect.any(String));
  });
});

describe('PRP-09 / PRP-02 / PRP-02 PRK-03 CHECK constraints', () => {
  it('PRP-09: a structure level above six is refused', async () => {
    const f = await fixture();
    const bad = db.superPool.query(
      `INSERT INTO property_registry.structure_node (id, tenant_id, property_id, parent_id, level, name, kind, path, version)
       VALUES ($1,$2,$3,NULL,7,'Too deep','other','/x/',1)`,
      [ids.next(), f.tenant, f.property],
    );
    await expect(bad).rejects.toMatchObject({ code: '23514' });
  });

  it('PRP-02: an area without a unit of measure is refused; custom attributes above ten keys are refused', async () => {
    const f = await fixture();
    const id = ids.next();
    const noUom = db.superPool.query(
      `INSERT INTO property_registry.unit (id, tenant_id, property_id, code, unit_type_id, status, area_x100, version) VALUES ($1,$2,$3,'AREA-1',$4,'vacant',90000,1)`,
      [id, f.tenant, f.property, f.flatType],
    );
    await expect(noUom).rejects.toMatchObject({ code: '23514' });
    const many = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`k${i}`, i]));
    const tooMany = db.superPool.query(
      `INSERT INTO property_registry.unit (id, tenant_id, property_id, code, unit_type_id, status, custom_attributes, version) VALUES ($1,$2,$3,'ATTR-1',$4,'vacant',$5,1)`,
      [ids.next(), f.tenant, f.property, f.flatType, JSON.stringify(many)],
    );
    await expect(tooMany).rejects.toMatchObject({ code: '23514' });
  });

  it('PRK-03: a locked space must carry a lock reason', async () => {
    const f = await fixture();
    const id = await unit(f, 'LK-1', f.parkType);
    const bad = db.superPool.query(
      `INSERT INTO property_registry.parking_space (unit_id, tenant_id, property_id, location_node_id, covered, vehicle, ev, accessible, tandem, status, version)
       VALUES ($1,$2,$3,$4,true,'car',false,false,false,'locked',1)`,
      [id, f.tenant, f.property, f.node],
    );
    expect(code(await bad.catch((e: unknown) => e))).toBe('23514');
  });
});

describe('BR-PRK-07 a confirmed draw run is immutable (trigger)', () => {
  it('BR-PRK-07: a previewed run can be confirmed once; a confirmed run cannot change or be deleted', async () => {
    const f = await fixture();
    const run = ids.next();
    await db.superPool.query(
      `INSERT INTO property_registry.parking_allotment_run (id, tenant_id, property_id, status, algorithm, seed, rules, snapshot, result, version)
       VALUES ($1,$2,$3,'previewed','draw-v1',42,'{}','{}','{}',1)`,
      [run, f.tenant, f.property],
    );
    await db.superPool.query(
      `UPDATE property_registry.parking_allotment_run SET status = 'confirmed', confirmed_at = now() WHERE id = $1`,
      [run],
    );
    await expect(
      db.superPool.query(
        `UPDATE property_registry.parking_allotment_run SET result = '{"changed":true}' WHERE id = $1`,
        [run],
      ),
    ).rejects.toThrow(/immutable/);
    await expect(
      db.superPool.query(`DELETE FROM property_registry.parking_allotment_run WHERE id = $1`, [run]),
    ).rejects.toThrow(/immutable/);
  });
});

describe('BR-PRK-07 a confirmed draw run is immutable in every column (trigger) and the runtime role cannot delete runs', () => {
  it('BR-PRK-07: Given a confirmed run, When any stored part (seed, rules, snapshot, result, status, confirmed_at) is updated, Then each update is refused and the row is unchanged', async () => {
    const f = await fixture();
    const run = ids.next();
    await db.superPool.query(
      `INSERT INTO property_registry.parking_allotment_run (id, tenant_id, property_id, status, algorithm, seed, rules, snapshot, result, version)
       VALUES ($1,$2,$3,'previewed','draw-v1',42,'{"r":1}','{"s":1}','{"x":1}',1)`,
      [run, f.tenant, f.property],
    );
    // A previewed run may still be recomputed (it is not final) ...
    await db.superPool.query(`UPDATE property_registry.parking_allotment_run SET result = '{"x":2}' WHERE id = $1`, [
      run,
    ]);
    await db.superPool.query(
      `UPDATE property_registry.parking_allotment_run SET status = 'confirmed', confirmed_at = now() WHERE id = $1`,
      [run],
    );
    const before = (
      await db.superPool.query(`SELECT * FROM property_registry.parking_allotment_run WHERE id = $1`, [run])
    ).rows[0];
    for (const set of [
      `seed = 43`,
      `rules = '{"r":2}'`,
      `snapshot = '{"s":2}'`,
      `result = '{"x":3}'`,
      `status = 'previewed'`,
      `confirmed_at = NULL`,
      `algorithm = 'draw-v2'`,
      `version = 99`,
    ]) {
      await expect(
        db.superPool.query(`UPDATE property_registry.parking_allotment_run SET ${set} WHERE id = $1`, [run]),
        set,
      ).rejects.toSatisfy((e) => code(e) === '23514' && /immutable/.test((e as Error).message));
    }
    const after = (
      await db.superPool.query(`SELECT * FROM property_registry.parking_allotment_run WHERE id = $1`, [run])
    ).rows[0];
    expect(after).toEqual(before);
    // The runtime role has no DELETE on runs at all, confirmed or not.
    await expect(
      db.appPool.query(`DELETE FROM property_registry.parking_allotment_run WHERE id = $1`, [run]),
    ).rejects.toSatisfy((e) => code(e) === '42501');
  });
});

describe('M4 / BR-ACC-01 references stay inside one property (composite foreign keys)', () => {
  it('M4 / BR-ACC-01: a unit of one property cannot reference a structure node of another property of the same tenant (23503)', async () => {
    const f = await fixture();
    const other = ids.next();
    const otherType = ids.next();
    await db.superPool.query(
      `INSERT INTO property_registry.unit_type (id, tenant_id, property_id, name, kind, version) VALUES ($1,$2,$3,'Flat','flat',1)`,
      [otherType, f.tenant, other],
    );
    const cross = db.superPool.query(
      `INSERT INTO property_registry.unit (id, tenant_id, property_id, code, unit_type_id, structure_node_id, status, version) VALUES ($1,$2,$3,'X-1',$4,$5,'vacant',1)`,
      [ids.next(), f.tenant, other, otherType, f.node],
    );
    await expect(cross).rejects.toMatchObject({ code: '23503' });
  });

  it('M4 / BR-ACC-01: a unit cannot reference a unit type of another property (23503); a consistent reference is accepted', async () => {
    const f = await fixture();
    const other = ids.next();
    const otherNode = ids.next();
    await db.superPool.query(
      `INSERT INTO property_registry.structure_node (id, tenant_id, property_id, parent_id, level, name, kind, path, version)
       VALUES ($1,$2,$3,NULL,1,'Other','other',$4,1)`,
      [otherNode, f.tenant, other, `/${otherNode}/`],
    );
    const cross = db.superPool.query(
      `INSERT INTO property_registry.unit (id, tenant_id, property_id, code, unit_type_id, structure_node_id, status, version) VALUES ($1,$2,$3,'X-2',$4,$5,'vacant',1)`,
      [ids.next(), f.tenant, other, f.flatType, otherNode],
    );
    await expect(cross).rejects.toMatchObject({ code: '23503' });
    await expect(unit(f, 'OK-1')).resolves.toEqual(expect.any(String));
  });
});

describe('M1 / PRK-02 a tandem pair key: at most two spaces share it per property, and a key needs tandem', () => {
  it('M1 / PRK-02: a third space with the same pair key is refused by the database; a key without tandem is refused', async () => {
    const f = await fixture();
    const a = await space(f, 'PK-1');
    const b = await space(f, 'PK-2');
    const c = await space(f, 'PK-3');
    await db.superPool.query(
      `UPDATE property_registry.parking_space SET tandem = true, tandem_pair_key = 'PAIR-A' WHERE unit_id = $1`,
      [a],
    );
    await db.superPool.query(
      `UPDATE property_registry.parking_space SET tandem = true, tandem_pair_key = 'PAIR-A' WHERE unit_id = $1`,
      [b],
    );
    const third = db.superPool.query(
      `UPDATE property_registry.parking_space SET tandem = true, tandem_pair_key = 'PAIR-A' WHERE unit_id = $1`,
      [c],
    );
    await expect(third).rejects.toSatisfy((e) => code(e) === '23514' && /pair key/.test((e as Error).message));
    const noTandem = db.superPool.query(
      `UPDATE property_registry.parking_space SET tandem_pair_key = 'PAIR-B' WHERE unit_id = $1`,
      [c],
    );
    await expect(noTandem).rejects.toMatchObject({ code: '23514' });
  });
});
