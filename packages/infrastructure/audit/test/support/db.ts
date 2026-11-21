import { createPool, runMigrations, type Pool } from '@propsquare/platform';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { join, resolve } from 'node:path';

const REPO_ROOT = resolve(__dirname, '../../../../..');
const MIGRATIONS_DIR = join(REPO_ROOT, 'infra', 'db', 'migrations');
const ROLES_SQL = join(REPO_ROOT, 'infra', 'docker', 'postgres', 'init', '01-roles.sql');

const PASSWORDS = { ps_app: 'ps_app_local', ps_system: 'ps_system_local', ps_migrator: 'ps_migrator_local' } as const;

export interface AuditTestDb {
  readonly container: StartedPostgreSqlContainer;
  readonly appPool: Pool;
  readonly systemPool: Pool;
  /** Superuser: bypasses RLS; used for seeding forged rows and for assertions on what is stored. */
  readonly superPool: Pool;
  stop(): Promise<void>;
}

/** Throwaway PostgreSQL 16 with the ADR-0004 roles and the real migrations. */
export async function startAuditDb(): Promise<AuditTestDb> {
  const container = await new PostgreSqlContainer('postgres:16-alpine')
    .withDatabase('propsquare')
    .withCopyFilesToContainer([{ source: ROLES_SQL, target: '/docker-entrypoint-initdb.d/01-roles.sql' }])
    .start();
  const url = (role: keyof typeof PASSWORDS) =>
    `postgres://${role}:${PASSWORDS[role]}@${container.getHost()}:${container.getPort()}/propsquare`;
  await runMigrations({ connectionString: url('ps_migrator'), dir: MIGRATIONS_DIR });
  const pools: Pool[] = [];
  const open = (cs: string) => {
    const p = createPool({ connectionString: cs, max: 8, applicationName: 'propsquare-audit-test' });
    p.on('error', () => undefined);
    pools.push(p);
    return p;
  };
  return {
    container,
    appPool: open(url('ps_app')),
    systemPool: open(url('ps_system')),
    superPool: open(container.getConnectionUri()),
    async stop() {
      await Promise.all(pools.map((p) => p.end().catch(() => undefined)));
      await container.stop().catch(() => undefined);
    },
  };
}
