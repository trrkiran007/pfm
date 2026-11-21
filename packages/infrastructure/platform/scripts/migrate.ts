// `pnpm db:migrate`: apply infra/db/migrations as ps_migrator (LOCAL by default).
import { join } from 'node:path';
import { defaultMigrationsDir, runMigrations } from '../src/migrations/runner';

const url = process.env.DATABASE_MIGRATOR_URL ?? 'postgres://ps_migrator:ps_migrator_local@localhost:55432/propsquare';
const repoRoot = join(__dirname, '..', '..', '..', '..');

runMigrations({ connectionString: url, dir: defaultMigrationsDir(repoRoot), log: (m) => console.log(m) })
  .then((ran) => console.log(ran.length ? `${ran.length} migration(s) applied` : 'database is up to date'))
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
