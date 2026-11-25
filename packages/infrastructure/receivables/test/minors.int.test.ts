import { AppErrorCodes } from '@propsquare/application-kernel';
import { UuidV7Generator, withRequestTransaction, type PoolClient } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { allocateSeriesNumber } from '../src/allocation';
import { PgReceivablesUnitOfWork } from '../src/unit-of-work';
import { startDb, type TestDb } from './support/db';

/**
 * Minors of the I4 slice 1 fix pass that live in the database and the unit of work: m1 the prefix read is one function,
 * m4 the number-series guard, m5 TRUNCATE on the append-only tables, m6 one ledger entry per reference and type,
 * m8 a lock wait is a 409 CONFLICT, m12 first_used_at comes from the injected clock.
 */
let db: TestDb;
const ids = new UuidV7Generator();

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

interface Seed {
  tenant: string;
  property: string;
  entity: string;
}
/** An entity of the property; an earlier one (ended before the next starts) is added with `from` and `to` (no overlap, OQ-67). */
async function seedEntity(
  tenant: string,
  property: string,
  from = '2024-04-01',
  to: string | null = null,
): Promise<string> {
  const entity = ids.next();
  await db.superPool.query(
    `INSERT INTO receivables.collecting_entity (id, tenant_id, property_id, legal_name, effective_from, effective_to, account_last4, wrapped_dek, bank_sealed)
     VALUES ($1,$2,$3,'Entity',$4,$5,'1234','\\x00','\\x00')`,
    [entity, tenant, property, from, to],
  );
  return entity;
}
async function seedProperty(): Promise<Seed> {
  const tenant = ids.next();
  const property = ids.next();
  return { tenant, property, entity: await seedEntity(tenant, property) };
}
async function seedSeries(
  s: Seed,
  opts: { prefix?: string; year?: number; next?: number; registration?: string | null; entity?: string } = {},
): Promise<string> {
  const id = ids.next();
  await db.superPool.query(
    `INSERT INTO receivables.number_series (id, tenant_id, property_id, collecting_entity_id, series, financial_year, prefix, next_number, tax_registration)
     VALUES ($1,$2,$3,$4,'invoice',$5,$6,$7,$8)`,
    [
      id,
      s.tenant,
      s.property,
      opts.entity ?? s.entity,
      opts.year ?? 2026,
      opts.prefix ?? 'INV',
      opts.next ?? 1,
      opts.registration ?? null,
    ],
  );
  return id;
}
/** A series that has issued its first number (test setup only: the runtime does this in the allocation). */
const markUsed = (id: string) =>
  db.superPool.query(`UPDATE receivables.number_series SET first_used_at = now() WHERE id = $1`, [id]);

describe('BR-MNY-03 m5 the append-only tables cannot be truncated by any role', () => {
  it.each(['ledger_entry', 'advance_credit', 'credit_application'])(
    'BR-MNY-03: TRUNCATE receivables.%s is refused, statement level, for the owner too',
    async (table) => {
      // advance_credit is referenced by credit_application, so PostgreSQL refuses its TRUNCATE on the foreign key first.
      await expect(db.superPool.query(`TRUNCATE receivables.${table}`)).rejects.toThrow(
        table === 'advance_credit' ? /append-only|referenced in a foreign key/ : /append-only/,
      );
    },
  );
});

describe('ADM-04 / OQ-68 m4 the number series after its first use', () => {
  it('OQ-68: before the first use the prefix, year and next number may still be edited', async () => {
    const s = await seedProperty();
    const id = await seedSeries(s, { prefix: 'AAA', year: 2026, next: 5 });
    await db.superPool.query(
      `UPDATE receivables.number_series SET prefix = 'BBB', financial_year = 2027, next_number = 2 WHERE id = $1`,
      [id],
    );
    const { rows } = await db.superPool.query(
      'SELECT prefix, financial_year, next_number FROM receivables.number_series WHERE id = $1',
      [id],
    );
    expect(rows[0]).toEqual({ prefix: 'BBB', financial_year: 2027, next_number: 2 });
  });

  it.each([
    ['the prefix', `prefix = 'ZZZ'`],
    ['the financial year', `financial_year = 2030`],
    ['the collecting entity', `collecting_entity_id = $2`],
    ['the tax registration', `tax_registration = '29ABCDE1234F1Z5'`],
  ])('OQ-68: after the first use %s is fixed', async (_label, change) => {
    const s = await seedProperty();
    const other = await seedEntity(s.tenant, s.property, '2010-01-01', '2011-01-01');
    const id = await seedSeries(s, { prefix: 'AAA', year: 2026, registration: null });
    await markUsed(id);
    await expect(
      db.superPool.query(
        `UPDATE receivables.number_series SET ${change} WHERE id = $1`,
        change.includes('$2') ? [id, other] : [id],
      ),
    ).rejects.toThrow(/fixed after the first use/);
  });

  it('BR-MNY-05: after the first use next_number never goes back and first_used_at never clears', async () => {
    const s = await seedProperty();
    const id = await seedSeries(s, { next: 10 });
    await markUsed(id);
    await expect(
      db.superPool.query(`UPDATE receivables.number_series SET next_number = 9 WHERE id = $1`, [id]),
    ).rejects.toThrow(/never decreases/);
    await expect(
      db.superPool.query(`UPDATE receivables.number_series SET first_used_at = NULL WHERE id = $1`, [id]),
    ).rejects.toThrow(/never cleared/);
    await db.superPool.query(`UPDATE receivables.number_series SET next_number = 11 WHERE id = $1`, [id]);
    const { rows } = await db.superPool.query(
      'SELECT next_number, first_used_at FROM receivables.number_series WHERE id = $1',
      [id],
    );
    expect(rows[0]?.next_number).toBe(11);
    expect(rows[0]?.first_used_at).not.toBeNull();
  });
});

describe('BR-MNY-04 m6 one ledger entry per account, type and reference', () => {
  const account = async (s: Seed) => {
    const id = ids.next();
    await db.superPool.query(
      `INSERT INTO receivables.billable_account (id, tenant_id, property_id, unit_id) VALUES ($1,$2,$3,$4)`,
      [id, s.tenant, s.property, ids.next()],
    );
    return id;
  };
  const entry = (s: Seed, acc: string, seq: number, type: string, ref: string, delta = 100, after = delta) =>
    db.superPool.query(
      `INSERT INTO receivables.ledger_entry (id, tenant_id, property_id, account_id, seq, business_date, entry_type,
         balance_delta, advance_delta, balance_after, advance_after, ref_type, ref_id)
       VALUES ($1,$2,$3,$4,$5,'2026-04-01',$6,$7,0,$8,0,'invoice',$9)`,
      [ids.next(), s.tenant, s.property, acc, seq, type, delta, after, ref],
    );

  it('BR-MNY-04: a second entry of one type for one reference is refused (23505)', async () => {
    const s = await seedProperty();
    const acc = await account(s);
    const ref = ids.next();
    await entry(s, acc, 1, 'invoice_posted', ref);
    await expect(entry(s, acc, 2, 'invoice_posted', ref)).rejects.toMatchObject({ code: '23505' });
  });

  it('ADR-0015: a posting and its cancellation of one invoice are two entries that share the reference', async () => {
    const s = await seedProperty();
    const acc = await account(s);
    const ref = ids.next();
    await entry(s, acc, 1, 'invoice_posted', ref);
    await entry(s, acc, 2, 'invoice_cancelled', ref, -100, 0);
    const { rows } = await db.superPool.query(
      'SELECT count(*)::int AS n FROM receivables.ledger_entry WHERE ref_id = $1',
      [ref],
    );
    expect(rows[0]?.n).toBe(2);
  });
});

describe('OQ-69 / OQ-83 / OQ-84 m1 the tenant-wide prefix read is one function, scoped and restored', () => {
  const REG = '29ABCDE1234F1Z5';
  /** Tenant A with two properties under one registration, and tenant B with one: the function must see A only. */
  async function world() {
    const a = await seedProperty();
    const a2 = ids.next();
    const aEntity = await seedEntity(a.tenant, a2);
    const b = await seedProperty();
    await seedSeries(a, { prefix: 'AA1', registration: REG });
    await seedSeries({ ...a, property: a2, entity: aEntity }, { prefix: 'AA2', registration: REG });
    await seedSeries(b, { prefix: 'BB1', registration: REG });
    return { a, b };
  }
  const holdersAs = (tenant: string, property: string, sql: string, params: unknown[]) =>
    withRequestTransaction(db.appPool, { tenantId: tenant, propertyId: property }, async ({ client }) => {
      const { rows } = await client.query(sql, params);
      return rows as { prefix: string }[];
    });

  it('m1: the read sees every property of the tenant and no other tenant, as the application role', async () => {
    const { a, b } = await world();
    const rows = await holdersAs(
      a.tenant,
      a.property,
      'SELECT prefix FROM receivables.tenant_prefix_holders($1, $2) ORDER BY prefix',
      [a.tenant, REG],
    );
    expect(rows.map((r) => r.prefix)).toEqual(['AA1', 'AA2']);
    const fromB = await holdersAs(
      b.tenant,
      b.property,
      'SELECT prefix FROM receivables.tenant_prefix_holders($1, $2)',
      [a.tenant, REG],
    );
    expect(fromB).toEqual([]);
  });

  it('m1: the property setting is restored when the read succeeds', async () => {
    const { a } = await world();
    const client: PoolClient = await db.appPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.tenant_id', $1, true), set_config('app.property_id', $2, true)`, [
        a.tenant,
        a.property,
      ]);
      await client.query('SELECT * FROM receivables.tenant_prefix_holders($1, $2)', [a.tenant, REG]);
      const { rows } = await client.query(`SELECT current_setting('app.property_id', true) AS p`);
      expect(rows[0]?.p).toBe(a.property);
      await client.query('COMMIT');
    } finally {
      client.release();
    }
  });

  it('m1: the property setting is restored when the read fails (rolled back to its savepoint)', async () => {
    const { a } = await world();
    const client: PoolClient = await db.appPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.tenant_id', $1, true), set_config('app.property_id', $2, true)`, [
        a.tenant,
        a.property,
      ]);
      await client.query('SAVEPOINT read');
      await expect(
        client.query('SELECT * FROM receivables.tenant_prefix_holders($1, $2)', ['not-a-uuid', REG]),
      ).rejects.toThrow();
      await client.query('ROLLBACK TO SAVEPOINT read');
      const { rows } = await client.query(`SELECT current_setting('app.property_id', true) AS p`);
      expect(rows[0]?.p).toBe(a.property);
      await client.query('COMMIT');
    } finally {
      client.release();
    }
  });
});

describe('ADM-04 m8 a lock wait is a retryable 409, never a 500', () => {
  it('ADM-04 m8: a setup write that waits on a locked series row answers CONFLICT within the lock timeout', async () => {
    const s = await seedProperty();
    const series = await seedSeries(s);
    const holder: PoolClient = await db.superPool.connect();
    await holder.query('BEGIN');
    await holder.query('SELECT 1 FROM receivables.number_series WHERE id = $1 FOR UPDATE', [series]);
    const uow = new PgReceivablesUnitOfWork({
      pool: db.appPool,
      kek: Buffer.alloc(32, 3),
      ids,
      clock: { now: () => new Date('2026-11-23T04:30:00Z') },
    });
    const started = Date.now();
    try {
      await expect(
        uow.run({ tenantId: s.tenant, propertyId: s.property, userId: null }, (tx) =>
          tx.series.get(series, { forUpdate: true }),
        ),
      ).rejects.toMatchObject({ error: { code: AppErrorCodes.CONFLICT } });
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 60_000);
});

describe('OQ-68 m12 first_used_at comes from the injected clock', () => {
  it('OQ-68 m12: the first use is stamped with the clock of the caller, not the database clock', async () => {
    const s = await seedProperty();
    const series = await seedSeries(s);
    const at = new Date('2027-02-15T10:00:00.000Z');
    await withRequestTransaction(db.appPool, { tenantId: s.tenant, propertyId: s.property }, ({ client }) =>
      allocateSeriesNumber(client, { tenantId: s.tenant, propertyId: s.property, seriesId: series, now: at }),
    );
    const { rows } = await db.superPool.query<{ first_used_at: Date }>(
      'SELECT first_used_at FROM receivables.number_series WHERE id = $1',
      [series],
    );
    expect(rows[0]?.first_used_at.toISOString()).toBe(at.toISOString());
  });
});
