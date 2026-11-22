import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startDb, type TestDb } from './support/db';
import { makeWorld, registration, value, type TestWorld } from './support/world';

/**
 * A2 / OQ-83 + OQ-84 against real PostgreSQL: a prefix is also taken where an entity live in the year will carry it
 * forward, so every roll-over (an open, or the first posting with the same prefix) meets no clash.
 */
let db: TestDb;
beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const MARCH = '2027-03-25T12:00:00';
const APRIL = '2027-04-05T12:00:00';
const LAST_DAY = '2027-03-31T12:00:00';

const prefixes = async (w: TestWorld, property: string) =>
  (await w.stored(property)).filter((r) => r.retired_at === null).map((r) => [r.series, r.financial_year, r.prefix]);
const seriesOf = async (w: TestWorld, property: string, kind: 'invoice' | 'opening', year: number) =>
  (await w.stored(property)).find((r) => r.series === kind && r.financial_year === year && r.retired_at === null)!;
const setPrefix = async (w: TestWorld, property: string, kind: 'invoice' | 'opening', year: number, prefix: string) => {
  const row = await seriesOf(w, property, kind, year);
  return w.svc.series.update(w.admin, property, row.id, { prefix }, row.version, w.meta);
};
const isPrefixConflict = { code: 'CONFLICT', details: [{ field: 'prefix' }] };

describe('OQ-83 / OQ-84 a simulated roll-over over two properties', () => {
  it('OQ-84: the April property skips the prefixes the March property carries, and both open their years', async () => {
    const w = makeWorld(db, MARCH);
    const tax = registration();
    const [p, q] = [w.property(), w.property()];
    const ep = value(await w.create(p, { taxRegistration: tax })).body;
    w.setTime(APRIL);
    const eq = value(await w.create(q, { taxRegistration: tax })).body;
    expect(await prefixes(w, q)).toEqual([
      ['invoice', 2027, 'INV2'],
      ['opening', 2027, 'OPN2'],
    ]);
    expect(value(await w.open(p, ep.id, 'invoice', 2027)).body.prefix).toBe('INV');
    expect(value(await w.open(p, ep.id, 'opening', 2027)).body.prefix).toBe('OPN');
    w.setTime('2028-04-05T12:00:00');
    expect(value(await w.open(q, eq.id, 'invoice', 2028)).body.prefix).toBe('INV2');
    expect(value(await w.open(p, ep.id, 'invoice', 2028)).body.prefix).toBe('INV');
  });

  it('OQ-83: entities without a registration share the tenant-wide carry check', async () => {
    const w = makeWorld(db, MARCH);
    value(await w.create(w.property()));
    w.setTime(APRIL);
    const q = w.property();
    value(await w.create(q));
    expect((await prefixes(w, q)).map((r) => r[2])).toEqual(['INV2', 'OPN2']);
  });

  it('OQ-83: a typed prefix that another will carry is 409 on prefix and writes nothing', async () => {
    const w = makeWorld(db, MARCH);
    const tax = registration();
    value(await w.create(w.property(), { taxRegistration: tax }));
    w.setTime(APRIL);
    const q = w.property();
    const r = await w.create(q, { taxRegistration: tax, invoicePrefix: 'INV', openingPrefix: 'QQQ' });
    expect(!r.ok && r.error).toMatchObject(isPrefixConflict);
    expect(await w.stored(q)).toEqual([]);
  });

  it('OQ-69: a series PATCH to a prefix another will carry is 409 and changes nothing', async () => {
    const w = makeWorld(db, MARCH);
    const tax = registration();
    value(await w.create(w.property(), { taxRegistration: tax }));
    w.setTime(APRIL);
    const q = w.property();
    value(await w.create(q, { taxRegistration: tax, invoicePrefix: 'QQ1', openingPrefix: 'QQ2' }));
    const before = await w.stored(q);
    const r = await setPrefix(w, q, 'invoice', 2027, 'INV');
    expect(!r.ok && r.error).toMatchObject(isPrefixConflict);
    expect(await w.stored(q)).toEqual(before);
  });

  it('OQ-69: an entity PATCH to a registration under which another will carry the prefix is 409 and changes nothing', async () => {
    const w = makeWorld(db, MARCH);
    const tax = registration();
    value(await w.create(w.property(), { taxRegistration: tax }));
    w.setTime(APRIL);
    const q = w.property();
    const other = registration();
    const eq = value(await w.create(q, { taxRegistration: other })).body;
    const before = await w.stored(q);
    const r = await w.svc.entities.update(w.admin, q, eq.id, { taxRegistration: tax }, eq.version, w.meta);
    expect(!r.ok && r.error).toMatchObject(isPrefixConflict);
    expect(await w.stored(q)).toEqual(before);
    const { rows } = await db.superPool.query(
      `SELECT tax_registration, version FROM receivables.collecting_entity WHERE id = $1`,
      [eq.id],
    );
    expect(rows).toEqual([{ tax_registration: other, version: 1 }]);
  });

  it('OQ-83: a default also skips a prefix that another already holds in the next year', async () => {
    const w = makeWorld(db, MARCH);
    const tax = registration();
    const p = w.property();
    const ep = value(await w.create(p, { taxRegistration: tax })).body;
    value(await w.open(p, ep.id, 'invoice', 2027));
    value(await setPrefix(w, p, 'invoice', 2027, 'INV2'));
    const q = w.property();
    value(await w.create(q, { taxRegistration: tax }));
    expect(await prefixes(w, q)).toEqual([
      ['invoice', 2026, 'INV3'],
      ['opening', 2026, 'OPN2'],
    ]);
  });

  it('OQ-69: a prefix of this year that would be carried onto one held next year is 409, and the reverse', async () => {
    const w = makeWorld(db, MARCH);
    const tax = registration();
    const [p, q] = [w.property(), w.property()];
    const ep = value(await w.create(p, { taxRegistration: tax })).body;
    value(await w.create(q, { taxRegistration: tax }));
    value(await w.open(p, ep.id, 'invoice', 2027));
    const reverse = await setPrefix(w, p, 'invoice', 2027, 'INV2');
    expect(!reverse.ok && reverse.error).toMatchObject(isPrefixConflict);
    value(await setPrefix(w, p, 'invoice', 2027, 'NXT'));
    const forward = await setPrefix(w, q, 'invoice', 2026, 'NXT');
    expect(!forward.ok && forward.error).toMatchObject(isPrefixConflict);
  });

  it('OQ-69: the opening series of next year cannot take the invoice prefix that will be carried into it', async () => {
    const w = makeWorld(db, MARCH);
    const p = w.property();
    const e = value(await w.create(p, { taxRegistration: registration() })).body;
    value(await w.open(p, e.id, 'opening', 2027));
    const r = await setPrefix(w, p, 'opening', 2027, 'INV');
    expect(!r.ok && r.error).toMatchObject(isPrefixConflict);
  });

  it('OQ-67: while a change can be cancelled its predecessor still holds the prefix it would carry; afterwards it is free', async () => {
    const w = makeWorld(db, LAST_DAY);
    const tax = registration();
    const [p, q] = [w.property(), w.property()];
    const first = value(await w.create(p, { taxRegistration: tax })).body;
    const eq = value(await w.create(q, { taxRegistration: tax })).body;
    value(
      await w.create(p, {
        taxRegistration: registration(),
        replacesEntityId: first.id,
        replacesVersion: first.version,
      }),
    );
    value(await w.open(q, eq.id, 'invoice', 2027));
    const pending = await setPrefix(w, q, 'invoice', 2027, 'INV');
    expect(!pending.ok && pending.error).toMatchObject(isPrefixConflict);
    w.setTime('2027-04-03T12:00:00');
    value(await setPrefix(w, q, 'invoice', 2027, 'INV'));
  });

  it('BR-RWA-02: a successor from the first day of a year takes the default, and a cancellation still lets the predecessor open that year', async () => {
    const w = makeWorld(db, LAST_DAY);
    const tax = registration();
    const p = w.property();
    const first = value(await w.create(p, { taxRegistration: tax })).body;
    const change = value(
      await w.create(p, { taxRegistration: tax, replacesEntityId: first.id, replacesVersion: first.version }),
    ).body;
    expect(await prefixes(w, p)).toEqual([
      ['invoice', 2026, 'INV'],
      ['invoice', 2027, 'INV'],
      ['opening', 2026, 'OPN'],
      ['opening', 2027, 'OPN'],
    ]);
    value(await w.svc.entities.cancelChange(w.admin, p, change.id, change.version, w.meta));
    expect(value(await w.open(p, first.id, 'invoice', 2027)).body.prefix).toBe('INV');
  });

  it('@isolation OQ-69 / NFR-08: what one tenant will carry is not taken in another', async () => {
    const tax = registration();
    const one = makeWorld(db, MARCH);
    value(await one.create(one.property(), { taxRegistration: tax }));
    const two = makeWorld(db, APRIL);
    const q = two.property();
    value(await two.create(q, { taxRegistration: tax }));
    expect((await prefixes(two, q)).map((r) => r[2])).toEqual(['INV', 'OPN']);
  });

  it('OQ-69 @concurrency: two properties racing for one prefix across two years: exactly one wins', async () => {
    for (let round = 0; round < 5; round++) {
      const w = makeWorld(db, MARCH);
      const tax = registration();
      const [p, q] = [w.property(), w.property()];
      const ep = value(await w.create(p, { taxRegistration: tax })).body;
      value(await w.create(q, { taxRegistration: tax }));
      value(await w.open(p, ep.id, 'invoice', 2027));
      const results = await Promise.all([
        setPrefix(w, p, 'invoice', 2027, 'RACE'),
        setPrefix(w, q, 'invoice', 2026, 'RACE'),
      ]);
      expect(results.filter((r) => r.ok)).toHaveLength(1);
      expect(results.flatMap((r) => (r.ok ? [] : [r.error.code]))).toEqual(['CONFLICT']);
    }
  });
});
