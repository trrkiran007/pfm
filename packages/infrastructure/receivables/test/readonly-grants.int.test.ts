import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startDb, type TestDb } from './support/db';

/**
 * D5 / ADR-0004 / CLAUDE.md section 5: ps_readonly holds nothing in receivables until the rpt_* views exist (I8). The
 * default grant of 0001 gives it SELECT on every new table, so each migration revokes explicitly from its own tables.
 */
let db: TestDb;
beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const MIGRATIONS = resolve(__dirname, '../../../../infra/db/migrations');
const q = async (sql: string) => (await db.superPool.query(sql)).rows;

describe.each(['0029_receivables_foundation.sql', '0030_receivables_ledger.sql'])('ADR-0004 %s', (file) => {
  it('ADR-0004: it revokes ALL from ps_readonly on each table it creates, by name', () => {
    const sql = readFileSync(join(MIGRATIONS, file), 'utf8').replace(/--[^\n]*/g, '');
    const created = [...sql.matchAll(/CREATE TABLE (receivables\.\w+)/g)].map((m) => m[1]);
    expect(created.length).toBeGreaterThan(0);
    const revoked = [...sql.matchAll(/REVOKE ALL ON ((?:receivables\.\w+[,\s]+)+)FROM ps_readonly/g)].flatMap((m) =>
      m[1]!.split(/[,\s]+/).filter(Boolean),
    );
    expect(revoked.sort()).toEqual(created.sort());
  });
});

describe('ADR-0004 the catalogue: ps_readonly in receivables', () => {
  it('ADR-0004: no table privilege of any kind on any table', async () => {
    const tables = await q(
      `SELECT count(*)::int AS n FROM pg_class WHERE relnamespace = 'receivables'::regnamespace AND relkind IN ('r','p')`,
    );
    expect(tables[0].n).toBeGreaterThanOrEqual(10);
    expect(
      await q(
        `SELECT c.relname, p.priv FROM pg_class c
           CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) AS p(priv)
          WHERE c.relnamespace = 'receivables'::regnamespace AND c.relkind IN ('r','p','v','m','f')
            AND has_table_privilege('ps_readonly', c.oid, p.priv)`,
      ),
    ).toEqual([]);
  });

  it('ADR-0004: no column privilege of any kind on any table', async () => {
    expect(
      await q(
        `SELECT c.relname, a.attname, p.priv FROM pg_class c
           JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
           CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','REFERENCES']) AS p(priv)
          WHERE c.relnamespace = 'receivables'::regnamespace AND c.relkind IN ('r','p','v','m','f')
            AND has_column_privilege('ps_readonly', c.oid, a.attnum, p.priv)`,
      ),
    ).toEqual([]);
  });

  it('ADR-0004: no entry in any access list, whatever the privilege', async () => {
    expect(
      await q(
        `SELECT c.relname, x.privilege_type FROM pg_class c, aclexplode(c.relacl) x
          WHERE c.relnamespace = 'receivables'::regnamespace
            AND x.grantee IN (0, 'ps_readonly'::regrole)`,
      ),
    ).toEqual([]);
  });

  it('ADR-0004: neither USAGE nor CREATE on the schema', async () => {
    expect(
      await q(
        `SELECT p.priv FROM unnest(ARRAY['USAGE','CREATE']) AS p(priv)
          WHERE has_schema_privilege('ps_readonly', 'receivables', p.priv)`,
      ),
    ).toEqual([]);
  });
});
