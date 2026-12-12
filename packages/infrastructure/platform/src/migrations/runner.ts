import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';

const FILE_RE = /^(\d{4})_[a-z0-9_]+\.sql$/;
/** Arbitrary constant key so only one runner migrates at a time. */
const LOCK_KEY = 4_200_042;

export interface MigrationFile {
  readonly name: string;
  readonly sql: string;
  readonly checksum: string;
}

export function readMigrations(dir: string): MigrationFile[] {
  const names = readdirSync(dir)
    .filter((n) => n.endsWith('.sql'))
    .sort();
  for (const n of names)
    if (!FILE_RE.test(n)) throw new Error(`migration file name must match NNNN_snake_case.sql: ${n}`);
  const seen = new Set<string>();
  return names.map((name) => {
    const prefix = name.slice(0, 4);
    if (seen.has(prefix)) throw new Error(`duplicate migration number ${prefix}`);
    seen.add(prefix);
    const sql = readFileSync(join(dir, name), 'utf8');
    return { name, sql, checksum: createHash('sha256').update(sql).digest('hex') };
  });
}

/**
 * Apply forward-only SQL migrations as `ps_migrator` (ADR-0004). Each file runs in its own
 * transaction. An applied file whose checksum changed is an error: merged migrations are never edited.
 * Returns the names applied in this run.
 */
export async function runMigrations(opts: {
  connectionString: string;
  dir: string;
  log?: (msg: string) => void;
  /**
   * I7 slice 4 fix (R29 M22): apply the stream only through this migration number (for example '0123'), so a test can write data
   * as it existed then and apply the rest afterwards. Absent: every file.
   */
  through?: string;
}): Promise<string[]> {
  const log = opts.log ?? (() => undefined);
  const through = opts.through;
  const files = readMigrations(opts.dir).filter((f) => through === undefined || f.name.slice(0, 4) <= through);
  const client = new pg.Client({ connectionString: opts.connectionString, application_name: 'propsquare-migrator' });
  await client.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
    await client.query(`CREATE SCHEMA IF NOT EXISTS ps_migrations`);
    await client.query(`CREATE TABLE IF NOT EXISTS ps_migrations.applied (
      name text PRIMARY KEY,
      checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const { rows } = await client.query<{ name: string; checksum: string }>(
      'SELECT name, checksum FROM ps_migrations.applied',
    );
    const applied = new Map(rows.map((r) => [r.name, r.checksum]));
    for (const name of applied.keys()) {
      if (!files.some((f) => f.name === name)) throw new Error(`applied migration ${name} is missing from ${opts.dir}`);
    }
    const ran: string[] = [];
    for (const file of files) {
      const prior = applied.get(file.name);
      if (prior) {
        if (prior !== file.checksum) throw new Error(`checksum mismatch for applied migration ${file.name}`);
        continue;
      }
      await client.query('BEGIN');
      try {
        await client.query(file.sql);
        await client.query('INSERT INTO ps_migrations.applied (name, checksum) VALUES ($1, $2)', [
          file.name,
          file.checksum,
        ]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw new Error(`migration ${file.name} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      log(`applied ${file.name}`);
      ran.push(file.name);
    }
    return ran;
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => undefined);
    await client.end();
  }
}

/** Default location of the single ordered migration stream. */
export const defaultMigrationsDir = (repoRoot: string): string => join(repoRoot, 'infra', 'db', 'migrations');
