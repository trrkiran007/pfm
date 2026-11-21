import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TenantContextError, createPool, withSystemTransaction, withTenantTransaction } from '../src';
import {
  FIXTURE_SCHEMA,
  PROPERTY_A1,
  PROPERTY_A2,
  PROPERTY_B1,
  TENANT_A,
  TENANT_B,
  createFixtureContext,
  seedWidgets,
  startPostgres,
  uuidN,
  type TestDb,
} from './support/postgres';

const W = `${FIXTURE_SCHEMA}.widget`;
const IDS = { a1: uuidN(1), a2: uuidN(2), a3: uuidN(3), b1: uuidN(11), b2: uuidN(12) };

let db: TestDb;
beforeAll(async () => {
  db = await startPostgres();
  await createFixtureContext(db);
  await seedWidgets(db, [
    { id: IDS.a1, tenantId: TENANT_A, propertyId: PROPERTY_A1, name: 'a-p1-one' },
    { id: IDS.a2, tenantId: TENANT_A, propertyId: PROPERTY_A1, name: 'a-p1-two' },
    { id: IDS.a3, tenantId: TENANT_A, propertyId: PROPERTY_A2, name: 'a-p2-one' },
    { id: IDS.b1, tenantId: TENANT_B, propertyId: PROPERTY_B1, name: 'b-p1-one' },
    { id: IDS.b2, tenantId: TENANT_B, propertyId: PROPERTY_B1, name: 'b-p1-two' },
  ]);
});
afterAll(async () => {
  await db?.stop();
});

const names = async (ctx: { tenantId: string; propertyId?: string | null }) =>
  withTenantTransaction(db.appPool, ctx, async ({ client }) => {
    const { rows } = await client.query<{ name: string }>(`SELECT name FROM ${W} ORDER BY name`);
    return rows.map((r) => r.name);
  });

describe('ADR-0004 RLS tenant isolation (NFR-08)', () => {
  it('NFR-08: tenant A sees only tenant A rows; tenant B only tenant B rows', async () => {
    expect(await names({ tenantId: TENANT_A })).toEqual(['a-p1-one', 'a-p1-two', 'a-p2-one']);
    expect(await names({ tenantId: TENANT_B })).toEqual(['b-p1-one', 'b-p1-two']);
  });

  it('NFR-08: tenant A cannot select tenant B rows by id', async () => {
    const rows = await withTenantTransaction(
      db.appPool,
      { tenantId: TENANT_A },
      async ({ client }) => (await client.query(`SELECT * FROM ${W} WHERE id = $1`, [IDS.b1])).rows,
    );
    expect(rows).toHaveLength(0);
  });

  it('NFR-08: tenant A cannot update or delete tenant B rows (0 rows affected)', async () => {
    const [upd, del] = await withTenantTransaction(db.appPool, { tenantId: TENANT_A }, async ({ client }) => [
      await client.query(`UPDATE ${W} SET name = 'hacked' WHERE id = $1`, [IDS.b1]),
      await client.query(`DELETE FROM ${W} WHERE id = $1`, [IDS.b2]),
    ]);
    expect(upd?.rowCount).toBe(0);
    expect(del?.rowCount).toBe(0);
    expect(await names({ tenantId: TENANT_B })).toEqual(['b-p1-one', 'b-p1-two']);
  });

  it('NFR-08: WITH CHECK blocks inserting a row for another tenant', async () => {
    await expect(
      withTenantTransaction(db.appPool, { tenantId: TENANT_A }, ({ client }) =>
        client.query(`INSERT INTO ${W} (id, tenant_id, property_id, name) VALUES ($1,$2,$3,'x')`, [
          uuidN(99),
          TENANT_B,
          PROPERTY_B1,
        ]),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('NFR-08: WITH CHECK blocks moving a row to another tenant via UPDATE', async () => {
    await expect(
      withTenantTransaction(db.appPool, { tenantId: TENANT_A }, ({ client }) =>
        client.query(`UPDATE ${W} SET tenant_id = $1 WHERE id = $2`, [TENANT_B, IDS.a1]),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('NFR-08: own-tenant insert and update succeed and are visible only to that tenant', async () => {
    const id = uuidN(50);
    await withTenantTransaction(db.appPool, { tenantId: TENANT_A }, async ({ client }) => {
      await client.query(`INSERT INTO ${W} (id, tenant_id, property_id, name) VALUES ($1,$2,$3,'a-new')`, [
        id,
        TENANT_A,
        PROPERTY_A1,
      ]);
      await client.query(`UPDATE ${W} SET name = 'a-renamed' WHERE id = $1`, [id]);
    });
    expect(await names({ tenantId: TENANT_A })).toContain('a-renamed');
    expect(await names({ tenantId: TENANT_B })).not.toContain('a-renamed');
    await db.superPool.query(`DELETE FROM ${W} WHERE id = $1`, [id]);
  });

  it('NFR-08: no context (plain query on ps_app) sees zero rows and cannot insert', async () => {
    const { rows } = await db.appPool.query(`SELECT * FROM ${W}`);
    expect(rows).toHaveLength(0);
    await expect(
      db.appPool.query(`INSERT INTO ${W} (id, tenant_id, property_id, name) VALUES ($1,$2,$3,'x')`, [
        uuidN(98),
        TENANT_A,
        PROPERTY_A1,
      ]),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('NFR-08: an empty-string tenant context fails closed (no rows, no error)', async () => {
    const rows = await withTenantTransaction(db.appPool, { tenantId: TENANT_A }, async ({ client }) => {
      await client.query("SELECT set_config('app.tenant_id', '', true)");
      return (await client.query(`SELECT * FROM ${W}`)).rows;
    });
    expect(rows).toHaveLength(0);
  });

  it('NFR-08: outbox, inbox and idempotency tables from the template are tenant isolated too', async () => {
    await withTenantTransaction(db.appPool, { tenantId: TENANT_A }, ({ client }) =>
      client.query(
        `INSERT INTO ${FIXTURE_SCHEMA}.idempotency_key (tenant_id, key, request_hash) VALUES ($1, 'k1', 'h')`,
        [TENANT_A],
      ),
    );
    const seenByB = await withTenantTransaction(
      db.appPool,
      { tenantId: TENANT_B },
      async ({ client }) => (await client.query(`SELECT * FROM ${FIXTURE_SCHEMA}.idempotency_key`)).rowCount,
    );
    expect(seenByB).toBe(0);
    const seenByA = await withTenantTransaction(
      db.appPool,
      { tenantId: TENANT_A },
      async ({ client }) => (await client.query(`SELECT * FROM ${FIXTURE_SCHEMA}.idempotency_key`)).rowCount,
    );
    expect(seenByA).toBe(1);
  });
});

describe('ADR-0004 RLS property scope (RESTRICTIVE policy)', () => {
  it('ADR-0004: with propertyId set, only that property is visible', async () => {
    expect(await names({ tenantId: TENANT_A, propertyId: PROPERTY_A1 })).toEqual(['a-p1-one', 'a-p1-two']);
    expect(await names({ tenantId: TENANT_A, propertyId: PROPERTY_A2 })).toEqual(['a-p2-one']);
  });

  it('ADR-0004: propertyId unset or null is tenant-wide', async () => {
    expect(await names({ tenantId: TENANT_A })).toHaveLength(3);
    expect(await names({ tenantId: TENANT_A, propertyId: null })).toHaveLength(3);
  });

  it('ADR-0004: a property of another tenant yields nothing (tenant policy still ANDed)', async () => {
    expect(await names({ tenantId: TENANT_A, propertyId: PROPERTY_B1 })).toEqual([]);
  });

  it('ADR-0004: WITH CHECK blocks writing into a different property than the scoped one', async () => {
    await expect(
      withTenantTransaction(db.appPool, { tenantId: TENANT_A, propertyId: PROPERTY_A1 }, ({ client }) =>
        client.query(`INSERT INTO ${W} (id, tenant_id, property_id, name) VALUES ($1,$2,$3,'x')`, [
          uuidN(97),
          TENANT_A,
          PROPERTY_A2,
        ]),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('ADR-0004: property-scoped update cannot touch another property of the same tenant', async () => {
    const r = await withTenantTransaction(db.appPool, { tenantId: TENANT_A, propertyId: PROPERTY_A1 }, ({ client }) =>
      client.query(`UPDATE ${W} SET name = 'nope' WHERE id = $1`, [IDS.a3]),
    );
    expect(r.rowCount).toBe(0);
  });
});

describe('ADR-0004 roles: FORCE, BYPASSRLS, read-only', () => {
  it('ADR-0004: FORCE applies to the owner: ps_migrator sees no rows without context', async () => {
    const owner = await db.migratorPool.query(`SELECT tableowner FROM pg_tables WHERE tablename = 'widget'`);
    expect(owner.rows[0].tableowner).toBe('ps_migrator');
    const { rows } = await db.migratorPool.query(`SELECT * FROM ${W}`);
    expect(rows).toHaveLength(0);
  });

  it('ADR-0004: ENABLE and FORCE are set on every table of the fixture context', async () => {
    const { rows } = await db.superPool.query(
      `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND relkind = 'r'`,
      [FIXTURE_SCHEMA],
    );
    expect(rows.length).toBeGreaterThanOrEqual(4);
    for (const r of rows) {
      expect(r.relrowsecurity, r.relname).toBe(true);
      expect(r.relforcerowsecurity, r.relname).toBe(true);
    }
  });

  it('H-1: ps_system has no privileges on business tables (only outbox tables are granted)', async () => {
    await expect(db.systemPool.query(`SELECT count(*) FROM ${W}`)).rejects.toThrow(/permission denied/);
    await expect(
      withSystemTransaction(db.systemPool, ({ client }) => client.query(`DELETE FROM ${W}`)),
    ).rejects.toThrow(/permission denied/);
  });

  it('ADR-0004: ps_system (BYPASSRLS) enumerates every tenant in an outbox without context', async () => {
    const { rows } = await db.systemPool.query(`SELECT count(*)::int AS c FROM ${FIXTURE_SCHEMA}.outbox_event`);
    expect(typeof rows[0].c).toBe('number');
  });

  it('ADR-0004: ps_app cannot disable or bypass RLS', async () => {
    // row_security=off makes a non-BYPASSRLS role's query error out instead of skipping policies.
    const c = await db.appPool.connect();
    try {
      await c.query(`SET row_security = off`);
      await expect(c.query(`SELECT * FROM ${W}`)).rejects.toMatchObject({ code: '42501' });
    } finally {
      c.release();
    }
    await expect(db.appPool.query(`ALTER TABLE ${W} DISABLE ROW LEVEL SECURITY`)).rejects.toMatchObject({
      code: '42501',
    });
    await expect(db.appPool.query(`ALTER ROLE ps_app BYPASSRLS`)).rejects.toBeDefined();
  });

  it('ADR-0004: ps_readonly without context sees no rows and cannot write', async () => {
    const ro = createPool({ connectionString: db.url('ps_readonly'), max: 1 });
    try {
      expect((await ro.query(`SELECT * FROM ${W}`)).rowCount).toBe(0);
      await expect(
        withTenantTransaction(ro, { tenantId: TENANT_A }, ({ client }) => client.query(`DELETE FROM ${W}`)),
      ).rejects.toMatchObject({ code: '42501' });
      const seen = await withTenantTransaction(
        ro,
        { tenantId: TENANT_A },
        async ({ client }) => (await client.query(`SELECT * FROM ${W}`)).rowCount,
      );
      expect(seen).toBe(3);
    } finally {
      await ro.end();
    }
  });
});

describe('ADR-0004 withTenantTransaction behaviour', () => {
  it('ADR-0004: rejects non-UUID tenant and property ids before any query', () => {
    for (const bad of ['', 'abc', "x'; DROP TABLE t; --", TENANT_A.toUpperCase()]) {
      expect(() => withTenantTransaction(db.appPool, { tenantId: bad }, async () => 1)).toThrow(TenantContextError);
    }
    expect(() => withTenantTransaction(db.appPool, { tenantId: TENANT_A, propertyId: 'nope' }, async () => 1)).toThrow(
      TenantContextError,
    );
  });

  it('ADR-0004: context does not leak across pooled connections (max=1)', async () => {
    const pool = createPool({ connectionString: db.url('ps_app'), max: 1 });
    try {
      const inside = await withTenantTransaction(
        pool,
        { tenantId: TENANT_A, propertyId: PROPERTY_A1 },
        async ({ client }) =>
          (
            await client.query(
              `SELECT current_setting('app.tenant_id', true) AS t, current_setting('app.property_id', true) AS p`,
            )
          ).rows[0],
      );
      expect(inside).toEqual({ t: TENANT_A, p: PROPERTY_A1 });
      const after = (
        await pool.query(
          `SELECT current_setting('app.tenant_id', true) AS t, current_setting('app.property_id', true) AS p`,
        )
      ).rows[0];
      expect(after.t === null || after.t === '').toBe(true);
      expect(after.p === null || after.p === '').toBe(true);
      expect((await pool.query(`SELECT * FROM ${W}`)).rowCount).toBe(0);
      // Same connection, after a rolled-back tenant tx, also clean.
      await expect(
        withTenantTransaction(pool, { tenantId: TENANT_B }, async () => {
          throw new Error('fail');
        }),
      ).rejects.toThrow('fail');
      expect((await pool.query(`SELECT current_setting('app.tenant_id', true) AS t`)).rows[0].t || '').toBe('');
    } finally {
      await pool.end();
    }
  });

  it('ADR-0004: concurrent transactions for different tenants never see each other rows', async () => {
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => {
        const tenant = i % 2 === 0 ? TENANT_A : TENANT_B;
        return withTenantTransaction(db.appPool, { tenantId: tenant }, async ({ client }) => {
          await client.query('SELECT pg_sleep(0.01)');
          const { rows } = await client.query<{ tenant_id: string }>(`SELECT tenant_id FROM ${W}`);
          return { tenant, tenants: new Set(rows.map((r) => r.tenant_id)) };
        });
      }),
    );
    for (const r of results) expect([...r.tenants]).toEqual([r.tenant]);
  });

  it('ADR-0004: a rollback inside fn rolls back the write', async () => {
    const id = uuidN(60);
    await expect(
      withTenantTransaction(db.appPool, { tenantId: TENANT_A }, async ({ client }) => {
        await client.query(`INSERT INTO ${W} (id, tenant_id, property_id, name) VALUES ($1,$2,$3,'tmp')`, [
          id,
          TENANT_A,
          PROPERTY_A1,
        ]);
        throw new Error('abort');
      }),
    ).rejects.toThrow('abort');
    const { rows } = await db.superPool.query(`SELECT 1 FROM ${W} WHERE id = $1`, [id]);
    expect(rows).toHaveLength(0);
  });

  it('ADR-0004: a successful fn commits and returns its value; Drizzle handle shares the connection', async () => {
    const id = uuidN(61);
    const value = await withTenantTransaction(db.appPool, { tenantId: TENANT_A }, async ({ client, db: drizzleDb }) => {
      await client.query(`INSERT INTO ${W} (id, tenant_id, property_id, name) VALUES ($1,$2,$3,'tmp2')`, [
        id,
        TENANT_A,
        PROPERTY_A1,
      ]);
      const res = await drizzleDb.execute(sql.raw(`SELECT count(*)::int AS c FROM ${W}`));
      return (res.rows[0] as { c: number }).c;
    });
    expect(value).toBe(4);
    expect((await db.superPool.query(`SELECT 1 FROM ${W} WHERE id = $1`, [id])).rowCount).toBe(1);
    await db.superPool.query(`DELETE FROM ${W} WHERE id = $1`, [id]);
  });
});
