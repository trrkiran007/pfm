import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readMigrations, runMigrations } from '../src';
import { MIGRATIONS_DIR, startPostgres, type TestDb } from './support/postgres';

let db: TestDb;
beforeAll(async () => {
  db = await startPostgres();
});
afterAll(async () => {
  await db?.stop();
});

describe('ADR-0004 migrations', () => {
  it('ADR-0004: 0001_platform applied as ps_migrator and recorded', async () => {
    const { rows } = await db.superPool.query('SELECT name, checksum FROM ps_migrations.applied ORDER BY name');
    expect(rows.map((r) => r.name)).toContain('0001_platform.sql');
    const files = readMigrations(MIGRATIONS_DIR);
    expect(rows.find((r) => r.name === '0001_platform.sql')?.checksum).toBe(files[0]?.checksum);
    const fn = await db.superPool.query(`SELECT proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'platform' ORDER BY proname`);
    expect(fn.rows.map((r) => r.proname)).toEqual(
      expect.arrayContaining(['current_property_id', 'current_tenant_id', 'current_scope', 'current_user_id']),
    );
  });

  it('ADR-0004: re-running applies nothing', async () => {
    const ran = await runMigrations({ connectionString: db.url('ps_migrator'), dir: MIGRATIONS_DIR });
    expect(ran).toEqual([]);
  });

  it('ADR-0004: an applied migration whose content changed is rejected (checksum)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ps-mig-'));
    cpSync(MIGRATIONS_DIR, dir, { recursive: true });
    const file = join(dir, '0001_platform.sql');
    writeFileSync(file, `${readFileSync(file, 'utf8')}\n-- edited after merge\n`);
    await expect(runMigrations({ connectionString: db.url('ps_migrator'), dir })).rejects.toThrow(
      /checksum mismatch for applied migration 0001_platform.sql/,
    );
  });

  it('ADR-0004: an applied migration missing from the directory is rejected', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ps-mig-empty-'));
    await expect(runMigrations({ connectionString: db.url('ps_migrator'), dir })).rejects.toThrow(/missing from/);
  });

  it('ADR-0004: a failing new migration rolls back and is not recorded', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ps-mig-bad-'));
    cpSync(MIGRATIONS_DIR, dir, { recursive: true });
    writeFileSync(join(dir, '9999_bad.sql'), 'CREATE SCHEMA half_done_schema; SELECT * FROM does_not_exist;');
    await expect(runMigrations({ connectionString: db.url('ps_migrator'), dir })).rejects.toThrow(
      /migration 9999_bad.sql failed/,
    );
    const t = await db.superPool.query(`SELECT 1 FROM pg_namespace WHERE nspname = 'half_done_schema'`);
    expect(t.rowCount).toBe(0);
    const a = await db.superPool.query(`SELECT 1 FROM ps_migrations.applied WHERE name = '9999_bad.sql'`);
    expect(a.rowCount).toBe(0);
  });

  it('ADR-0004: bad file names and duplicate numbers are rejected before touching the database', () => {
    const bad = mkdtempSync(join(tmpdir(), 'ps-mig-name-'));
    writeFileSync(join(bad, 'create-stuff.sql'), 'SELECT 1');
    expect(() => readMigrations(bad)).toThrow(/NNNN_snake_case/);
    const dup = mkdtempSync(join(tmpdir(), 'ps-mig-dup-'));
    writeFileSync(join(dup, '0001_a.sql'), 'SELECT 1');
    writeFileSync(join(dup, '0001_b.sql'), 'SELECT 1');
    expect(() => readMigrations(dup)).toThrow(/duplicate migration number 0001/);
  });

  it('BR-BKG-01: btree_gist exclusion constraint on tstzrange rejects overlapping bookings as ps_migrator', async () => {
    const ext = await db.superPool.query(`SELECT 1 FROM pg_extension WHERE extname = 'btree_gist'`);
    expect(ext.rowCount).toBe(1);
    await db.migratorPool.query(`
      CREATE SCHEMA excl_fixture;
      CREATE TABLE excl_fixture.excl_booking (
        id serial PRIMARY KEY,
        amenity_id uuid NOT NULL,
        slot tstzrange NOT NULL,
        status text NOT NULL,
        EXCLUDE USING gist (amenity_id WITH =, slot WITH &&) WHERE (status IN ('held','pending_approval','confirmed'))
      )`);
    const amenity = '0193a1c2-7b4e-7c1d-9f00-00000000aaaa';
    const ins = (range: string, status = 'confirmed') =>
      db.migratorPool.query(
        'INSERT INTO excl_fixture.excl_booking (amenity_id, slot, status) VALUES ($1, $2::tstzrange, $3)',
        [amenity, range, status],
      );
    await ins('[2026-04-01 10:00+00, 2026-04-01 11:00+00)');
    await expect(ins('[2026-04-01 10:30+00, 2026-04-01 11:30+00)')).rejects.toMatchObject({ code: '23P01' });
    await ins('[2026-04-01 11:00+00, 2026-04-01 12:00+00)'); // adjacent is fine
    await ins('[2026-04-01 10:30+00, 2026-04-01 11:30+00)', 'cancelled'); // excluded status
    await db.migratorPool.query('DROP SCHEMA excl_fixture CASCADE');
  });

  it('ADR-0004: runtime roles cannot create objects in public or run DDL', async () => {
    await expect(db.appPool.query('CREATE TABLE public.nope (id int)')).rejects.toMatchObject({ code: '42501' });
    await expect(db.systemPool.query('CREATE TABLE public.nope (id int)')).rejects.toMatchObject({ code: '42501' });
  });

  it('ADR-0004: role attributes match the documented model', async () => {
    const { rows } = await db.superPool.query(
      `SELECT rolname, rolbypassrls, rolsuper FROM pg_roles WHERE rolname LIKE 'ps\\_%' ORDER BY rolname`,
    );
    const by = Object.fromEntries(rows.map((r) => [r.rolname, r]));
    expect(by.ps_app.rolbypassrls).toBe(false);
    expect(by.ps_system.rolbypassrls).toBe(true);
    expect(by.ps_migrator.rolbypassrls).toBe(false);
    expect(by.ps_readonly.rolbypassrls).toBe(false);
    for (const r of rows) expect(r.rolsuper).toBe(false);
  });
});
