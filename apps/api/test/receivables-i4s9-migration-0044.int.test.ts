import { mkdirSync, copyFileSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPool, runMigrations, type Pool } from '@propsquare/platform';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR, REPO_ROOT } from './support/db';

/**
 * I4 slice 9 (R2): 0044 applies forward on a database already migrated through 0043, and the run item reason CHECK it
 * replaces lists the two parking codes. The database is a fresh PostgreSQL 16 with the ADR-0004 roles; the migrations up to
 * 0043 are applied first (from a copy of the stream without 0044), then the real stream, as a deployment would.
 */
const ROLES_SQL = join(REPO_ROOT, 'infra', 'docker', 'postgres', 'init', '01-roles.sql');
const PASSWORDS = { ps_migrator: 'ps_migrator_local' } as const;

let container: StartedPostgreSqlContainer;
let url: string;
let pool: Pool;

beforeAll(async () => {
  container = await new PostgreSqlContainer('postgres:16-alpine')
    .withDatabase('propsquare')
    .withCopyFilesToContainer([{ source: ROLES_SQL, target: '/docker-entrypoint-initdb.d/01-roles.sql' }])
    .start();
  url = `postgres://ps_migrator:${PASSWORDS.ps_migrator}@${container.getHost()}:${container.getPort()}/propsquare`;
  pool = createPool({
    connectionString: container.getConnectionUri(),
    max: 2,
    applicationName: 'propsquare-migration-test',
  });
  pool.on('error', () => undefined);
}, 300_000);
afterAll(async () => {
  await pool?.end().catch(() => undefined);
  await container?.stop().catch(() => undefined);
});

describe('R2 0044 applies forward on a database at 0043', () => {
  it('R2: 0001 to 0043 apply, then the stream with 0044 applies only 0044, and the reason CHECK lists the parking codes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ps-migrations-to-0043-'));
    for (const name of readdirSync(MIGRATIONS_DIR).filter((n) => n.endsWith('.sql') && !n.startsWith('0044_'))) {
      copyFileSync(join(MIGRATIONS_DIR, name), join(dir, name));
    }
    const first = await runMigrations({ connectionString: url, dir });
    expect(first).toContain('0043_receivables_unit_invoice_list_limit.sql');
    expect(first).not.toContain('0044_receivables_parking_billing.sql');

    const second = await runMigrations({ connectionString: url, dir: MIGRATIONS_DIR });
    expect(second).toEqual(['0044_receivables_parking_billing.sql']);

    const { rows } = await pool.query<{ def: string }>(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'invoice_run_item_code_known'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.def).toContain("'PARKING_FLAG_OFF'");
    expect(rows[0]?.def).toContain("'PARKING_NOT_CONFIGURED'");
    expect(rows[0]?.def).toContain("'AMOUNT_OUT_OF_RANGE'");
  }, 300_000);
});
