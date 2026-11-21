// `pnpm db:seed`: demo data (NFR-19). The demo tenant "Demo Estates" with "Green Meadows" and
// "Meadows Club" is created once the tenancy tables exist (I1). In I0 this only checks connectivity.
import pg from 'pg';

const url = process.env.DATABASE_MIGRATOR_URL ?? 'postgres://ps_migrator:ps_migrator_local@localhost:55432/propsquare';

async function main() {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const { rows } = await client.query<{ count: string }>('SELECT count(*)::text AS count FROM ps_migrations.applied');
    console.log(`connected; ${rows[0]?.count ?? 0} migration(s) applied; no seed data until I1`);
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
