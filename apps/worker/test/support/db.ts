import { createPool, runMigrations, type Pool } from '@propsquare/platform';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { join, resolve } from 'node:path';

const REPO_ROOT = resolve(__dirname, '../../../..');
const MIGRATIONS_DIR = join(REPO_ROOT, 'infra', 'db', 'migrations');
const ROLES_SQL = join(REPO_ROOT, 'infra', 'docker', 'postgres', 'init', '01-roles.sql');

const PASSWORDS = { ps_app: 'ps_app_local', ps_migrator: 'ps_migrator_local', ps_system: 'ps_system_local' } as const;

export interface WorkerDb {
  readonly appPool: Pool;
  /** The connection string of ps_app (the runtime role), so a test can open a pool of its own size. */
  readonly appUrl: string;
  /** ps_system (BYPASSRLS, ADR-0004): only the grants the migrations give it. */
  readonly systemPool: Pool;
  /** Superuser: bypasses RLS, used to seed rows and to read back what the worker stored. */
  readonly superPool: Pool;
  stop(): Promise<void>;
}

/** Throwaway PostgreSQL 16 with the ADR-0004 roles and the real migrations (the worker runs as ps_app). */
export async function startWorkerDb(): Promise<WorkerDb> {
  const container: StartedPostgreSqlContainer = await new PostgreSqlContainer('postgres:16-alpine')
    .withDatabase('propsquare')
    .withCopyFilesToContainer([{ source: ROLES_SQL, target: '/docker-entrypoint-initdb.d/01-roles.sql' }])
    .start();
  const url = (role: keyof typeof PASSWORDS) =>
    `postgres://${role}:${PASSWORDS[role]}@${container.getHost()}:${container.getPort()}/propsquare`;
  await runMigrations({ connectionString: url('ps_migrator'), dir: MIGRATIONS_DIR });
  const pools: Pool[] = [];
  const open = (cs: string) => {
    const p = createPool({ connectionString: cs, max: 4, applicationName: 'propsquare-worker-test' });
    p.on('error', () => undefined);
    pools.push(p);
    return p;
  };
  return {
    appUrl: url('ps_app'),
    appPool: open(url('ps_app')),
    systemPool: open(url('ps_system')),
    superPool: open(container.getConnectionUri()),
    async stop() {
      await Promise.all(pools.map((p) => p.end().catch(() => undefined)));
      await container.stop().catch(() => undefined);
    },
  };
}
