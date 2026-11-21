import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { join, resolve } from 'node:path';
import pg from 'pg';
import { createPool, runMigrations, withSystemTransaction, type Pool } from '../../src';

export const REPO_ROOT = resolve(__dirname, '../../../../..');
export const MIGRATIONS_DIR = join(REPO_ROOT, 'infra', 'db', 'migrations');
const ROLES_SQL = join(REPO_ROOT, 'infra', 'docker', 'postgres', 'init', '01-roles.sql');
const TEMPLATE_SQL = join(REPO_ROOT, 'packages', 'infrastructure', 'platform', 'sql', 'context-tables.template.sql');

export const FIXTURE_SCHEMA = 'fixture_ctx';

/** Synthetic fixture ids (lower-case UUIDs). */
export const TENANT_A = '0193a1c2-7b4e-7c1d-9f00-00000000000a';
export const TENANT_B = '0193a1c2-7b4e-7c1d-9f00-00000000000b';
export const PROPERTY_A1 = '0193a1c2-7b4e-7c1d-9f00-0000000000a1';
export const PROPERTY_A2 = '0193a1c2-7b4e-7c1d-9f00-0000000000a2';
export const PROPERTY_B1 = '0193a1c2-7b4e-7c1d-9f00-0000000000b1';

export interface TestDb {
  readonly container: StartedPostgreSqlContainer;
  /** Connection string for a role against the `propsquare` database. */
  url(role: 'ps_app' | 'ps_system' | 'ps_migrator' | 'ps_readonly'): string;
  readonly appPool: Pool;
  readonly systemPool: Pool;
  readonly migratorPool: Pool;
  /** Superuser pool (container bootstrap user). */
  readonly superPool: Pool;
  /** Open an extra pool for a role (closed automatically on stop). */
  pool(role: 'ps_app' | 'ps_system' | 'ps_migrator', max?: number): Pool;
  stop(): Promise<void>;
}

const PASSWORDS = {
  ps_app: 'ps_app_local',
  ps_system: 'ps_system_local',
  ps_migrator: 'ps_migrator_local',
  ps_readonly: 'ps_readonly_local',
} as const;

/**
 * Start a throwaway PostgreSQL 16 (random host port), bootstrap the ADR-0004 roles, apply the real
 * migrations as ps_migrator, and hand back pools per role.
 */
export async function startPostgres(opts: { migrate?: boolean } = {}): Promise<TestDb> {
  const container = await new PostgreSqlContainer('postgres:16-alpine')
    .withDatabase('propsquare')
    .withCopyFilesToContainer([{ source: ROLES_SQL, target: '/docker-entrypoint-initdb.d/01-roles.sql' }])
    .start();

  const host = container.getHost();
  const port = container.getPort();
  const url = (role: keyof typeof PASSWORDS) => `postgres://${role}:${PASSWORDS[role]}@${host}:${port}/propsquare`;
  const superUrl = container.getConnectionUri();

  const pools: Pool[] = [];
  const open = (connectionString: string, max = 5): Pool => {
    const p = createPool({ connectionString, max, applicationName: 'propsquare-test' });
    pools.push(p);
    return p;
  };

  if (opts.migrate !== false) {
    await runMigrations({ connectionString: url('ps_migrator'), dir: MIGRATIONS_DIR });
  }

  return {
    container,
    url,
    appPool: open(url('ps_app')),
    systemPool: open(url('ps_system')),
    migratorPool: open(url('ps_migrator')),
    superPool: open(superUrl),
    pool: (role, max) => open(url(role), max),
    async stop() {
      await Promise.all(pools.map((p) => p.end().catch(() => undefined)));
      await container.stop();
    },
  };
}

/**
 * Apply the context-tables template for `schema` plus one fixture business table `widget`
 * (tenant_id, property_id, ENABLE+FORCE RLS, tenant policy and RESTRICTIVE property policy), as ps_migrator.
 */
export async function createFixtureContext(db: TestDb, schema = FIXTURE_SCHEMA): Promise<void> {
  const { readFileSync } = await import('node:fs');
  const template = readFileSync(TEMPLATE_SQL, 'utf8').replaceAll('__schema__', schema);
  const client = new pg.Client({ connectionString: db.url('ps_migrator') });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query(template);
    await client.query(`
      CREATE TABLE ${schema}.widget (
        id          uuid PRIMARY KEY,
        tenant_id   uuid NOT NULL,
        property_id uuid NOT NULL,
        name        text NOT NULL
      );
      ALTER TABLE ${schema}.widget ENABLE ROW LEVEL SECURITY;
      ALTER TABLE ${schema}.widget FORCE ROW LEVEL SECURITY;
      CREATE POLICY tenant_isolation ON ${schema}.widget
        USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());
      CREATE POLICY property_scope ON ${schema}.widget AS RESTRICTIVE
        USING (platform.current_property_id() IS NULL OR property_id = platform.current_property_id())
        WITH CHECK (platform.current_property_id() IS NULL OR property_id = platform.current_property_id());
    `);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}

/** Seed rows as the superuser so fixtures depend neither on the policies nor on the role grants under test. */
export async function seedWidgets(
  db: TestDb,
  rows: ReadonlyArray<{ id: string; tenantId: string; propertyId: string; name: string }>,
  schema = FIXTURE_SCHEMA,
): Promise<void> {
  await withSystemTransaction(db.superPool, async ({ client }) => {
    for (const r of rows) {
      await client.query(`INSERT INTO ${schema}.widget (id, tenant_id, property_id, name) VALUES ($1,$2,$3,$4)`, [
        r.id,
        r.tenantId,
        r.propertyId,
        r.name,
      ]);
    }
  });
}

/** Deterministic synthetic uuid for index n (valid lower-case v7-shaped). */
export const uuidN = (n: number): string => `0193a1c2-7b4e-7c1d-9f00-${n.toString(16).padStart(12, '0')}`;
