import { StatementService } from '@propsquare/application-receivables';
import { UuidV7Generator } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeWorld, value, type TestWorld } from './support/world';
import { startDb, type TestDb } from './support/db';

/**
 * I4 slice 7 statement (BIL-13, BR-MNY-04, BR-MNY-06): the statement of one account is its ledger between two
 * property-local dates, with a running balance that equals the ledger recomputation on every row. Each test seeds its own
 * tenant and property (ADR-0004); the statement is read through the production service over the runtime role.
 */
let db: TestDb;
const ids = new UuidV7Generator();
const DAY_1 = '2026-11-23T10:00:00';
const LINE = { description: 'Maintenance charge', hsnSac: '998713', taxRateBp: 1800, amountMinor: 100_000 };

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

let keySeq = 0;
const key = () => `stmt-${ids.next()}-${++keySeq}`;

async function readyProperty(w: TestWorld): Promise<string> {
  const property = w.property();
  value(await w.create(property));
  return property;
}

function addUnit(w: TestWorld, property: string, code: string): string {
  const id = ids.next();
  w.parties.unitRows.push({ tenantId: w.tenant, propertyId: property, id, status: 'occupied', code });
  return id;
}

function post(w: TestWorld, property: string, unitId: string) {
  const k = key();
  return w.svc.invoices.create(
    w.admin,
    property,
    { target: { unitId }, lines: [{ ...LINE }] },
    { key: k, requestHash: `h-${k}` },
    w.meta,
  );
}

async function accountOf(property: string, unitId: string): Promise<string> {
  const { rows } = await db.superPool.query<{ id: string }>(
    `SELECT id FROM receivables.billable_account WHERE property_id = $1 AND unit_id = $2`,
    [property, unitId],
  );
  return rows[0]!.id;
}

/** The ledger rows of an account as the superuser reads them (the balance deltas, in sequence order). */
async function ledgerOf(accountId: string): Promise<{ balanceDelta: bigint; balanceAfter: bigint }[]> {
  const { rows } = await db.superPool.query<{ balance_delta: bigint; balance_after: bigint }>(
    `SELECT balance_delta, balance_after FROM receivables.ledger_entry WHERE account_id = $1 ORDER BY seq`,
    [accountId],
  );
  return rows.map((r) => ({ balanceDelta: r.balance_delta, balanceAfter: r.balance_after }));
}

const statementOf = (w: TestWorld, property: string, accountId: string, from: string, to: string) =>
  new StatementService(w.deps).get(w.admin, property, accountId, { from, to }, w.meta);

describe('BIL-13 / BR-MNY-04 a statement is the ledger of an account between two property-local dates', () => {
  it('BR-MNY-04: every running balance equals the ledger recomputation, and the closing equals the account balance', async () => {
    const w = makeWorld(db, DAY_1);
    const property = await readyProperty(w);
    const unit = addUnit(w, property, 'A-101');
    value(await post(w, property, unit));
    w.setTime('2026-11-25T10:00:00');
    value(await post(w, property, unit));
    const accountId = await accountOf(property, unit);

    const st = value(await statementOf(w, property, accountId, '2026-11-01', '2026-11-30'));
    expect(st.opening).toEqual({ balanceMinor: 0, advanceMinor: 0 });
    expect(st.lines.map((l) => l.runningBalanceMinor)).toEqual([118_000, 236_000]);
    expect(st.closing).toEqual({ balanceMinor: 236_000, advanceMinor: 0 });

    // BR-MNY-04: the recomputation from the deltas of the ledger equals each running balance and each stored balance after.
    const ledger = await ledgerOf(accountId);
    let recomputed = 0n;
    const expected = ledger.map((row) => {
      recomputed += row.balanceDelta;
      expect(row.balanceAfter).toBe(recomputed);
      return Number(recomputed);
    });
    expect(st.lines.map((l) => l.runningBalanceMinor)).toEqual(expected.slice(0, st.lines.length));
  });

  it('BIL-13: the opening is the position before `from`; a row dated before the range is not a line', async () => {
    const w = makeWorld(db, DAY_1);
    const property = await readyProperty(w);
    const unit = addUnit(w, property, 'A-102');
    value(await post(w, property, unit));
    w.setTime('2026-11-25T10:00:00');
    value(await post(w, property, unit));
    const accountId = await accountOf(property, unit);

    const st = value(await statementOf(w, property, accountId, '2026-11-24', '2026-11-30'));
    expect(st.opening).toEqual({ balanceMinor: 118_000, advanceMinor: 0 });
    expect(st.lines).toHaveLength(1);
    expect(st.lines[0]).toMatchObject({ entryType: 'invoice_posted', runningBalanceMinor: 236_000 });
    expect(st.closing).toEqual({ balanceMinor: 236_000, advanceMinor: 0 });
  });

  it('BR-MNY-06: the property-local date decides the period, not the UTC day of the posting', async () => {
    const w = makeWorld(db, DAY_1);
    const property = await readyProperty(w);
    const unit = addUnit(w, property, 'A-103');
    // 00:30 on 24 November in India is 19:00 on 23 November in UTC.
    w.setTime('2026-11-24T00:30:00');
    value(await post(w, property, unit));
    const accountId = await accountOf(property, unit);

    const onUtcDay = value(await statementOf(w, property, accountId, '2026-11-23', '2026-11-23'));
    expect(onUtcDay.lines).toHaveLength(0);
    const onLocalDay = value(await statementOf(w, property, accountId, '2026-11-24', '2026-11-24'));
    expect(onLocalDay.lines).toHaveLength(1);
  });

  it('BIL-10 / BIL-13: a cancelled invoice leaves a reversing row, and the statement closes at the cancelled balance', async () => {
    const w = makeWorld(db, DAY_1);
    const property = await readyProperty(w);
    const unit = addUnit(w, property, 'A-104');
    const r = value(await post(w, property, unit));
    value(
      await w.svc.invoices.cancel(
        w.admin,
        property,
        r.body.id,
        { reason: 'Raised in error', version: 1 },
        { key: key(), requestHash: 'c' },
        w.meta,
      ),
    );
    const accountId = await accountOf(property, unit);
    const st = value(await statementOf(w, property, accountId, '2026-11-01', '2026-11-30'));
    expect(st.lines.map((l) => l.entryType)).toEqual(['invoice_posted', 'invoice_cancelled']);
    expect(st.lines.map((l) => l.runningBalanceMinor)).toEqual([118_000, 0]);
    expect(st.closing).toEqual({ balanceMinor: 0, advanceMinor: 0 });
  });

  it('BIL-13: a range that starts after it ends is refused with VALIDATION_FAILED', async () => {
    const w = makeWorld(db, DAY_1);
    const property = await readyProperty(w);
    const unit = addUnit(w, property, 'A-105');
    value(await post(w, property, unit));
    const accountId = await accountOf(property, unit);
    const out = await statementOf(w, property, accountId, '2026-11-30', '2026-11-01');
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.error.code).toBe('VALIDATION_FAILED');
  });

  it('BIL-13: a range of 366 days is served and a range of 367 days is refused with VALIDATION_FAILED', async () => {
    const w = makeWorld(db, DAY_1);
    const property = await readyProperty(w);
    const unit = addUnit(w, property, 'A-106');
    value(await post(w, property, unit));
    const accountId = await accountOf(property, unit);
    value(await statementOf(w, property, accountId, '2026-01-01', '2026-12-31'));
    // 1 January 2026 to 1 January 2027 both ends inclusive is 366 days; one more day is refused.
    const out = await statementOf(w, property, accountId, '2026-01-01', '2027-01-02');
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.error.code).toBe('VALIDATION_FAILED');
  });
});
