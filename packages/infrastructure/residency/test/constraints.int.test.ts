import { UuidV7Generator } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startDb, type TestDb } from './support/db';

/** Database-enforced residency rules (MEM-03, MEM-01, MEM-04, BR-ACC-04, RLS). Runs as the owner and as ps_app. */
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
  readonly unit: string;
  readonly member: string;
}

async function fixture(): Promise<Fixture> {
  const f: Fixture = { tenant: ids.next(), property: ids.next(), unit: ids.next(), member: ids.next() };
  await db.superPool.query(
    `INSERT INTO residency.member (id, tenant_id, property_id, name, mobile, email, preferred_language, member_no, status, version)
     VALUES ($1, $2, $3, 'Fixture Member', $4, NULL, 'en', NULL, 'invited', 1)`,
    [
      f.member,
      f.tenant,
      f.property,
      `+9199${Math.floor(Math.random() * 1e8)
        .toString()
        .padStart(8, '0')}`,
    ],
  );
  return f;
}

const insertOccupancy = (
  f: Fixture,
  o: { member?: string; start: string; end?: string | null; primary: boolean; type?: string; unit?: string },
) =>
  db.superPool.query(
    `INSERT INTO residency.occupancy (id, tenant_id, property_id, unit_id, member_id, type, start_date, end_date, is_primary, version)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 1)`,
    [
      ids.next(),
      f.tenant,
      f.property,
      o.unit ?? f.unit,
      o.member ?? f.member,
      o.type ?? 'owner',
      o.start,
      o.end ?? null,
      o.primary,
    ],
  );

const code = (e: unknown) => (e as { code?: string }).code;

describe('MEM-03 exactly one primary billing contact per unit at any date', () => {
  it('MEM-03: two overlapping primaries on one unit are refused by the exclusion constraint (23P01)', async () => {
    const f = await fixture();
    await insertOccupancy(f, { start: '2026-01-01', end: '2026-06-01', primary: true });
    await expect(insertOccupancy(f, { start: '2026-03-01', primary: true })).rejects.toSatisfy(
      (e) => code(e) === '23P01',
    );
  });

  it('MEM-03: periods are half-open, so a primary may start on the day the previous one ends', async () => {
    const f = await fixture();
    await insertOccupancy(f, { start: '2026-01-01', end: '2026-06-01', primary: true });
    await expect(insertOccupancy(f, { start: '2026-06-01', primary: true })).resolves.toBeDefined();
  });

  it('MEM-03: non-primary occupancies may overlap freely (co-residents, family)', async () => {
    const f = await fixture();
    await insertOccupancy(f, { start: '2026-01-01', primary: true });
    await expect(
      insertOccupancy(f, { start: '2026-01-01', primary: false, type: 'tenant_occupant' }),
    ).resolves.toBeDefined();
    await expect(insertOccupancy(f, { start: '2026-01-01', primary: false, type: 'family' })).resolves.toBeDefined();
  });

  it('MEM-03: different units may each have a primary over the same period', async () => {
    const f = await fixture();
    await insertOccupancy(f, { start: '2026-01-01', primary: true });
    await expect(insertOccupancy(f, { start: '2026-01-01', primary: true, unit: ids.next() })).resolves.toBeDefined();
  });

  it('MEM-02: a family member can never be the primary billing contact (23514)', async () => {
    const f = await fixture();
    await expect(insertOccupancy(f, { start: '2026-01-01', primary: true, type: 'family' })).rejects.toSatisfy(
      (e) => code(e) === '23514',
    );
  });

  it('MEM-02: an occupancy must end after it starts (23514)', async () => {
    const f = await fixture();
    await expect(insertOccupancy(f, { start: '2026-02-01', end: '2026-02-01', primary: false })).rejects.toSatisfy(
      (e) => code(e) === '23514',
    );
  });
});

describe('MEM-01 / MEM-04 per-property uniqueness of contacts and member numbers', () => {
  it('MEM-01: a mobile belongs to one member per property (23505), but may repeat across properties', async () => {
    const f = await fixture();
    const mobile = '+919933000111';
    const insert = (property: string) =>
      db.superPool.query(
        `INSERT INTO residency.member (id, tenant_id, property_id, name, mobile, preferred_language, status, version)
         VALUES ($1, $2, $3, 'Dup', $4, 'en', 'invited', 1)`,
        [ids.next(), f.tenant, property, mobile],
      );
    await insert(f.property);
    await expect(insert(f.property)).rejects.toSatisfy((e) => code(e) === '23505');
    await expect(insert(ids.next())).resolves.toBeDefined();
  });

  it('MEM-04: a member number is unique within a property (23505)', async () => {
    const f = await fixture();
    const insert = (no: string) =>
      db.superPool.query(
        `INSERT INTO residency.member (id, tenant_id, property_id, name, mobile, preferred_language, member_no, status, version)
         VALUES ($1, $2, $3, 'No', $4, 'en', $5, 'invited', 1)`,
        [
          ids.next(),
          f.tenant,
          f.property,
          `+9188${Math.floor(Math.random() * 1e8)
            .toString()
            .padStart(8, '0')}`,
          no,
        ],
      );
    await insert('M000900');
    await expect(insert('M000900')).rejects.toSatisfy((e) => code(e) === '23505');
  });

  it('MEM-01: a member needs a mobile or an email (23514)', async () => {
    const f = await fixture();
    await expect(
      db.superPool.query(
        `INSERT INTO residency.member (id, tenant_id, property_id, name, preferred_language, status, version)
         VALUES ($1, $2, $3, 'No Contact', 'en', 'invited', 1)`,
        [ids.next(), f.tenant, f.property],
      ),
    ).rejects.toSatisfy((e) => code(e) === '23514');
  });
});

describe('BR-ACC-04 members and occupancies are archived, never deleted', () => {
  it('BR-ACC-04: the runtime role cannot DELETE members, occupancies, join requests or family invitations', async () => {
    for (const table of ['member', 'occupancy', 'join_request', 'family_invitation']) {
      await expect(db.appPool.query(`DELETE FROM residency.${table}`), table).rejects.toSatisfy(
        (e) => code(e) === '42501',
      );
    }
  });
});

describe('RLS: the join-code lookup is not readable by the runtime role', () => {
  it('IAM-04 / ADR-0004: ps_app sees no join-code lookup rows, only the definer function answers', async () => {
    const direct = await db.appPool.query(`SELECT count(*)::int AS n FROM residency.join_code_lookup`);
    expect(direct.rows[0].n).toBe(0);
    const fn = await db.appPool.query(`SELECT * FROM residency.resolve_join_code('ABCDEFGH23')`);
    expect(fn.rows).toEqual([]);
  });
});
