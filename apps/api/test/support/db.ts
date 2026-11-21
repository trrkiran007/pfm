import { createPool, runMigrations, type Pool } from '@propsquare/platform';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { join, resolve } from 'node:path';

export const REPO_ROOT = resolve(__dirname, '../../../..');
export const MIGRATIONS_DIR = join(REPO_ROOT, 'infra', 'db', 'migrations');
const ROLES_SQL = join(REPO_ROOT, 'infra', 'docker', 'postgres', 'init', '01-roles.sql');

const PASSWORDS = {
  ps_app: 'ps_app_local',
  ps_system: 'ps_system_local',
  ps_migrator: 'ps_migrator_local',
  ps_readonly: 'ps_readonly_local',
} as const;
export type DbRole = keyof typeof PASSWORDS;

export interface TestDb {
  readonly container: StartedPostgreSqlContainer;
  url(role: DbRole): string;
  readonly appPool: Pool;
  readonly systemPool: Pool;
  readonly migratorPool: Pool;
  /** Container superuser: bypasses RLS, used only to seed privileged rows and to assert on stored data. */
  readonly superPool: Pool;
  stop(): Promise<void>;
}

/**
 * Throwaway PostgreSQL 16 on a random port with the ADR-0004 roles and the real migrations applied
 * as ps_migrator. Pools per role; superuser pool for fixtures and assertions.
 */
export async function startDb(): Promise<TestDb> {
  const container = await new PostgreSqlContainer('postgres:16-alpine')
    .withDatabase('propsquare')
    .withCopyFilesToContainer([{ source: ROLES_SQL, target: '/docker-entrypoint-initdb.d/01-roles.sql' }])
    .start();
  const host = container.getHost();
  const port = container.getPort();
  const url = (role: DbRole) => `postgres://${role}:${PASSWORDS[role]}@${host}:${port}/propsquare`;
  await runMigrations({ connectionString: url('ps_migrator'), dir: MIGRATIONS_DIR });
  const pools: Pool[] = [];
  const open = (cs: string, max = 5) => {
    const p = createPool({ connectionString: cs, max, applicationName: 'propsquare-api-test' });
    p.on('error', () => undefined);
    pools.push(p);
    return p;
  };
  return {
    container,
    url,
    appPool: open(url('ps_app')),
    systemPool: open(url('ps_system')),
    migratorPool: open(url('ps_migrator')),
    superPool: open(container.getConnectionUri()),
    async stop() {
      await Promise.all(pools.map((p) => p.end().catch(() => undefined)));
      await container.stop().catch(() => undefined);
    },
  };
}
