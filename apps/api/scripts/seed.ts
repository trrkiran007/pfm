/**
 * `pnpm db:seed` — demo data (NFR-19, docs/iterations/I1.md, I4.md Seed). Idempotent. The data and its rules live in
 * seed-core.ts, which the seed test also runs against a throwaway database.
 *
 * DEVELOPMENT CREDENTIALS ONLY — every account uses DEV_PASSWORD (seed-core.ts) on the reserved .test domain.
 */
import { FakeInvitationSender, FakeOtpSender } from '@propsquare/infrastructure-identity';
import { createLogger, createPool, loadEnv } from '@propsquare/platform';
import { buildServices } from '../src/composition/build';
import { seedDemo } from './seed-core';

function assertLocalTarget(): void {
  const env = process.env.NODE_ENV;
  if (env !== 'development' && env !== 'test')
    throw new Error('refusing to seed: NODE_ENV must be development or test');
  for (const name of ['DATABASE_URL', 'DATABASE_MIGRATOR_URL']) {
    const url = process.env[name];
    if (url && !['localhost', '127.0.0.1', '::1', '[::1]'].includes(new URL(url).hostname)) {
      throw new Error(`refusing to seed: ${name} is not a local database`);
    }
  }
}

async function main() {
  assertLocalTarget();
  const env = loadEnv({
    ...process.env,
    DATABASE_URL: process.env.DATABASE_URL ?? 'postgres://ps_app:ps_app_local@localhost:55432/propsquare',
    REDIS_URL: process.env.REDIS_URL ?? 'redis://localhost:56379',
  });
  const migratorUrl =
    process.env.DATABASE_MIGRATOR_URL ?? 'postgres://ps_migrator:ps_migrator_local@localhost:55432/propsquare';
  const logger = createLogger({ service: 'seed', version: '0', level: 'warn' });
  const otp = new FakeOtpSender();
  const invites = new FakeInvitationSender();
  const built = await buildServices({ env, logger, otpSender: otp, invitationSender: invites });
  const migrator = createPool({ connectionString: migratorUrl, max: 1 });

  try {
    const ids = await seedDemo({
      services: built.services,
      pool: built.pool,
      otp,
      invites,
      migrate: (text, params) => migrator.query(text, params),
    });
    process.stdout.write(
      [
        'Seed complete (development only).',
        `  tenant   Demo Estates ${ids.tenantId}`,
        `  property Green Meadows ${ids.greenId}`,
        `  property Meadows Club  ${ids.clubId}`,
        '  users    see seed-core.ts (development accounts on the .test domain)',
        '  password see DEV_PASSWORD in apps/api/scripts/seed-core.ts',
        '',
      ].join('\n'),
    );
  } finally {
    await migrator.end();
    await built.pool.end();
  }
}

main().catch((e: unknown) => {
  process.stderr.write(`seed failed: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
