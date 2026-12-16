import { createPool, runMigrations, type Pool } from '@propsquare/platform';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { join, resolve } from 'node:path';

const REPO_ROOT = resolve(__dirname, '../../../../..');
const MIGRATIONS_DIR = join(REPO_ROOT, 'infra', 'db', 'migrations');
const ROLES_SQL = join(REPO_ROOT, 'infra', 'docker', 'postgres', 'init', '01-roles.sql');

const PASSWORDS = { ps_app: 'ps_app_local', ps_system: 'ps_system_local', ps_migrator: 'ps_migrator_local' } as const;

export interface TestDb {
  readonly container: StartedPostgreSqlContainer;
  readonly appPool: Pool;
  readonly systemPool: Pool;
  /** Superuser: bypasses RLS; used for seeding forged rows and for assertions on what is stored. */
  readonly superPool: Pool;
  stop(): Promise<void>;
}

/** Throwaway PostgreSQL 16 with the ADR-0004 roles and the real migrations. */
export async function startDb(): Promise<TestDb> {
  return startDbAt(undefined);
}

/**
 * I7 slice 4 fix (R29 M22): a migration-on-existing-data harness, reusable by later slices. The database is migrated through the
 * given migration number only (for example '0123'); the test writes rows as they existed then, and `migrate()` applies the rest
 * (the names applied are answered), so a data migration is checked against data written before it.
 */
export async function startDbAt(
  through: string | undefined,
): Promise<TestDb & { readonly migrate: () => Promise<string[]> }> {
  const container = await new PostgreSqlContainer('postgres:16-alpine')
    .withDatabase('propsquare')
    .withCopyFilesToContainer([{ source: ROLES_SQL, target: '/docker-entrypoint-initdb.d/01-roles.sql' }])
    .start();
  const url = (role: keyof typeof PASSWORDS) =>
    `postgres://${role}:${PASSWORDS[role]}@${container.getHost()}:${container.getPort()}/propsquare`;
  const migrate = (upTo?: string) =>
    runMigrations({ connectionString: url('ps_migrator'), dir: MIGRATIONS_DIR, ...(upTo ? { through: upTo } : {}) });
  await migrate(through);
  const pools: Pool[] = [];
  const open = (cs: string) => {
    const p = createPool({ connectionString: cs, max: 8, applicationName: 'propsquare-infra-test' });
    p.on('error', () => undefined);
    pools.push(p);
    return p;
  };
  return {
    container,
    migrate: () => migrate(),
    appPool: open(url('ps_app')),
    systemPool: open(url('ps_system')),
    superPool: open(container.getConnectionUri()),
    async stop() {
      await Promise.all(pools.map((p) => p.end().catch(() => undefined)));
      await container.stop().catch(() => undefined);
    },
  };
}
