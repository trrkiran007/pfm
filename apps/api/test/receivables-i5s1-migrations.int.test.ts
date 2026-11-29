import { copyFileSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPool, runMigrations, type Pool } from '@propsquare/platform';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR, REPO_ROOT } from './support/db';

/**
 * I5 slice 1 (BR-PAY-06, BR-PAY-07, PAY-02, PAY-08, BR-PAY-09, BR-MNY-03): migrations 0045, 0046 and 0048 apply forward on a
 * database already migrated through 0044 (and the tenancy flags of 0047). The payment settings are columns of property_billing
 * with their BRD defaults and limits; the gateway credential is one live row per collecting entity, RLS-forced, never deleted
 * by the runtime role, which may update only the replacement columns (0048, review m4).
 */
const ROLES_SQL = join(REPO_ROOT, 'infra', 'docker', 'postgres', 'init', '01-roles.sql');
const PASSWORDS = { ps_migrator: 'ps_migrator_local' } as const;
const NEW = ['0045_', '0046_', '0048_', '0049_'];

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

describe('I5 slice 1 migrations 0045, 0046 and 0048 apply forward', () => {
  it('PAY-02: 0001 to 0044 apply, then the stream applies exactly 0045, 0046 and 0048', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ps-migrations-to-0044-'));
    for (const name of readdirSync(MIGRATIONS_DIR).filter(
      (n) => n.endsWith('.sql') && !NEW.some((p) => n.startsWith(p)),
    )) {
      copyFileSync(join(MIGRATIONS_DIR, name), join(dir, name));
    }
    const first = await runMigrations({ connectionString: url, dir });
    expect(first).toContain('0044_receivables_parking_billing.sql');
    expect(first.some((n) => NEW.some((p) => n.startsWith(p)))).toBe(false);

    const second = await runMigrations({ connectionString: url, dir: MIGRATIONS_DIR });
    expect(second).toEqual([
      '0045_receivables_payment_settings.sql',
      '0046_receivables_gateway_credential.sql',
      '0048_receivables_gateway_credential_guard.sql',
      '0049_receivables_gateway_credential_successor.sql',
    ]);
  }, 300_000);

  it('PAY-02 / BR-PAY-07 / OQ-103: the payment settings columns carry the BRD defaults and limits', async () => {
    const { rows } = await pool.query<{ column_name: string; column_default: string | null; is_nullable: string }>(
      `SELECT column_name, column_default, is_nullable FROM information_schema.columns
        WHERE table_schema = 'receivables' AND table_name = 'property_billing'`,
    );
    const col = (name: string) => rows.find((r) => r.column_name === name);
    expect(col('partial_payments_enabled')?.column_default).toBe('false');
    expect(col('partial_minimum_minor')?.is_nullable).toBe('YES');
    expect(col('credit_on_receipt')?.column_default).toBe('false');
    expect(col('front_desk_cash_limit_minor')?.column_default).toBe('2000000');
    expect(col('backdate_limit_days')?.column_default).toBe('30');
    expect(col('bounce_charge_head_id')?.is_nullable).toBe('YES');
    expect(col('bounce_charge_minor')?.is_nullable).toBe('YES');
  });

  it('OQ-103: a bounce charge head and amount are both set or both unset', async () => {
    const { rows } = await pool.query<{ def: string }>(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'property_billing_bounce_charge_pair'`,
    );
    expect(rows).toHaveLength(1);
  });

  it('PAY-08 / BR-PAY-09: gateway_credential has RLS enabled and forced, a live-only unique index per entity, no delete and no table-wide update for ps_app', async () => {
    const rls = await pool.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      `SELECT relrowsecurity, relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'receivables' AND c.relname = 'gateway_credential'`,
    );
    expect(rls.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    const idx = await pool.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes WHERE schemaname = 'receivables' AND indexname = 'gateway_credential_one_live'`,
    );
    expect(idx.rows[0]?.indexdef).toContain("WHERE (status = 'live'::text)");
    const priv = await pool.query<{ del: boolean; ins: boolean; upd: boolean }>(
      `SELECT has_table_privilege('ps_app', 'receivables.gateway_credential', 'DELETE') AS del,
              has_table_privilege('ps_app', 'receivables.gateway_credential', 'INSERT') AS ins,
              has_table_privilege('ps_app', 'receivables.gateway_credential', 'UPDATE') AS upd`,
    );
    expect(priv.rows[0]).toEqual({ del: false, ins: true, upd: false });
    // Review m4 (0048): ps_app updates only the columns a replacement writes; never the sealed columns or the key id.
    const cols = await pool.query<{ column_name: string; upd: boolean }>(
      `SELECT column_name, has_column_privilege('ps_app', 'receivables.gateway_credential', column_name, 'UPDATE') AS upd
         FROM information_schema.columns WHERE table_schema = 'receivables' AND table_name = 'gateway_credential'`,
    );
    const updatable = cols.rows
      .filter((r) => r.upd)
      .map((r) => r.column_name)
      .sort();
    expect(updatable).toEqual(['replaced_by', 'status', 'updated_at', 'updated_by', 'version']);
    for (const sealed of ['key_id', 'key_secret_sealed', 'webhook_secret_sealed', 'wrapped_dek', 'kek_version'])
      expect(cols.rows.find((r) => r.column_name === sealed)?.upd, sealed).toBe(false);
  });

  it('PAY-08: a replaced credential names its successor and a live credential names none', async () => {
    const { rows } = await pool.query<{ def: string }>(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'gateway_credential_replaced_shape'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.def).toContain("status = 'replaced'");
  });
});
