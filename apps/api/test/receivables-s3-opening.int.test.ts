import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { deadlocks, expectLedgerAndNumbering, newKey, postInvoice, sql } from './support/receivables-s2';
import {
  accountOf,
  financialCounts,
  importCsv,
  lotsOf,
  makeOpeningProperty,
  openingCsv,
  type OpeningFixture,
} from './support/receivables-s3';
import { buildWorld, createStaff, freshToken, type TenantWorld } from './support/world';

/**
 * I4 slice 3 opening balances (BIL-11, OQ-02, OQ-74, BR-PRK-08, OQ-64): a dry run writes nothing but its record, a commit
 * loads the valid rows and reports the others with row number, field and a stable code, one opening set per account,
 * and opening dues are numbered on the separate opening series with their original due date.
 */
let h: Harness;
let a: TenantWorld;
let b: TenantWorld;
let token: string;
const IST = '2026-11-23T10:00:00+05:30';

async function at(iso: string): Promise<void> {
  h.clock.advanceMs(Date.parse(iso) - h.clock.now().getTime());
  token = await freshToken(h, a.admin);
}

let P: OpeningFixture;
let Q: OpeningFixture;
beforeAll(async () => {
  h = await startHarness();
  const w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
  await at(IST);
  P = await makeOpeningProperty(h, token, 'Opening Main', [
    { code: 'A-1', status: 'vacant' },
    { code: 'A-2', status: 'occupied' },
    { code: 'A-3', status: 'blocked' },
    { code: 'PK-1', status: 'vacant', parking: true },
  ]);
  Q = await makeOpeningProperty(h, token, 'Opening Second', [{ code: 'B-1', status: 'vacant' }]);
}, 600_000);
afterAll(async () => {
  await h?.close();
});

const openingInvoices = (propertyId: string) =>
  sql<{
    number: string;
    due_date: string;
    issue_date: string;
    sequence_no: number;
    status: string;
    total_minor: string;
    source: string;
    tax_minor: string;
  }>(
    h,
    `SELECT number, due_date::text AS due_date, issue_date::text AS issue_date, sequence_no, status, total_minor::text AS total_minor,
            source, tax_minor::text AS tax_minor
       FROM receivables.invoice WHERE property_id = $1 AND source = 'opening' ORDER BY sequence_no`,
    [propertyId],
  );

describe('BIL-11 opening balances: dry run and commit (OQ-74)', () => {
  it('BIL-11: a dry run writes nothing but its import record, and reports the rows it would load', async () => {
    const before = await financialCounts(h, P.id);
    const res = await importCsv(h, token, P.id, openingCsv([['due', P.units['A-1']!, '', '25000', '2026-01-15']]), {
      dryRun: true,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({ mode: 'dry_run', rowCount: 1 });
    expect(res.body.rows).toEqual([expect.objectContaining({ row: 1, status: 'valid' })]);
    const after = await financialCounts(h, P.id);
    expect({ ...after, imports: undefined }).toEqual({ ...before, imports: undefined });
    expect(Number(after.imports) - Number(before.imports)).toBe(1);
    expect(await openingInvoices(P.id)).toEqual([]);
  });

  it('BIL-11: a mixed file loads the valid rows and reports each bad row with its row number, field and stable code', async () => {
    const res = await importCsv(
      h,
      token,
      P.id,
      openingCsv([
        ['due', P.units['A-2']!, '', '40000', '2026-01-15'],
        ['due', P.units['A-1']!, '', 'abc', '2026-01-15'],
        ['due', P.units['A-1']!, '', '100', '2026-02-30'],
        ['levy', P.units['A-1']!, '', '100', '2026-02-01'],
        ['due', '', '', '100', '2026-02-01'],
      ]),
      { idem: newKey(h) },
    );
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({
      mode: 'commit',
      rowCount: 5,
      loadedCount: 1,
      rejectedCount: 4,
      loadedTotalMinor: 40000,
    });
    const bad = (res.body.rows as Array<{ row: number; status: string; field?: string; code?: string }>).filter(
      (r) => r.status === 'rejected',
    );
    expect(bad).toEqual([
      expect.objectContaining({ row: 2, field: 'amountMinor', code: 'INVALID_VALUE' }),
      expect.objectContaining({ row: 3, field: 'date', code: 'INVALID_DATE' }),
      expect.objectContaining({ row: 4, field: 'kind', code: 'INVALID_KIND' }),
      expect.objectContaining({ row: 5, field: 'unitId', code: 'ONE_PARTY' }),
    ]);
    const loaded = await openingInvoices(P.id);
    expect(loaded.map((i) => i.total_minor)).toEqual(['40000']);
    await expectLedgerAndNumbering(h, [P.id], 'BIL-11 mixed file');
  });

  it('BIL-11: a file that is not CSV with the exact header is a 400 and writes nothing', async () => {
    const before = await financialCounts(h, P.id);
    const res = await importCsv(h, token, P.id, 'unit,amount\r\nA-1,100\r\n', { idem: newKey(h) });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
    expect(await financialCounts(h, P.id)).toEqual(before);
  });

  it('OQ-74: a second import touching an account with an active opening set is refused for that row', async () => {
    // L3 (I4 S3 fix2): self-contained. This test makes the active set it refuses in its own property (setup only).
    const P = await makeOpeningProperty(h, token, 'Opening Set Refused', [{ code: 'A-2', status: 'occupied' }]);
    const set = await importCsv(h, token, P.id, openingCsv([['due', P.units['A-2']!, '', '40000', '2026-01-15']]), {
      idem: newKey(h),
    });
    expect(set.status, JSON.stringify(set.body)).toBe(201);
    const res = await importCsv(h, token, P.id, openingCsv([['due', P.units['A-2']!, '', '5000', '2026-01-20']]), {
      idem: newKey(h),
    });
    expect(res.status).toBe(201);
    expect(res.body.rows).toEqual([
      expect.objectContaining({ row: 1, status: 'rejected', code: 'OPENING_SET_ACTIVE' }),
    ]);
    expect(res.body.loadedCount).toBe(0);
    await expectLedgerAndNumbering(h, [P.id], 'OQ-74 re-import refused');
  });

  it('OQ-74: an opening due on a blocked unit is accepted; on a parking space it is refused (BR-PRK-08)', async () => {
    // L3 (I4 S3 fix2): self-contained. The blocked unit and the parking space are made in this test's own property.
    const P = await makeOpeningProperty(h, token, 'Opening Blocked And Parking', [
      { code: 'A-3', status: 'blocked' },
      { code: 'PK-1', status: 'vacant', parking: true },
    ]);
    const res = await importCsv(
      h,
      token,
      P.id,
      openingCsv([
        ['due', P.units['A-3']!, '', '12000', '2026-01-15'],
        ['due', P.units['PK-1']!, '', '3000', '2026-01-15'],
      ]),
      { idem: newKey(h) },
    );
    expect(res.status).toBe(201);
    expect(res.body.rows).toEqual([
      expect.objectContaining({ row: 1, status: 'loaded' }),
      expect.objectContaining({ row: 2, status: 'rejected', field: 'unitId', code: 'UNIT_NOT_BILLABLE' }),
    ]);
    expect(await accountOf(h, P.id, P.units['A-3']!)).toMatchObject({ balance: '12000' });
  });

  it('BIL-11: opening invoices number on the opening series, gapless, separate from the invoice series, and keep the original due date', async () => {
    // L3 (I4 S3 fix2): self-contained. The dues it numbers are imported in this test's own property.
    const P = await makeOpeningProperty(h, token, 'Opening Numbering', [
      { code: 'A-1', status: 'vacant' },
      { code: 'A-3', status: 'blocked' },
    ]);
    const made = await importCsv(
      h,
      token,
      P.id,
      openingCsv([
        ['due', P.units['A-3']!, '', '12000', '2026-01-15'],
        ['due', P.units['A-1']!, '', '5000', '2026-02-01'],
      ]),
      { idem: newKey(h) },
    );
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const rows = await openingInvoices(P.id);
    expect(rows.map((r) => r.sequence_no)).toEqual(rows.map((_, i) => i + 1));
    for (const r of rows) {
      expect(r.number).toMatch(/^OPN\/2627\/\d{6}$/);
      expect(r.issue_date).toBe('2026-11-23');
      expect(r.tax_minor).toBe('0');
    }
    expect(rows.find((r) => r.total_minor === '12000')!.due_date).toBe('2026-01-15');
    const series = await sql<{ series: string; n: string }>(
      h,
      `SELECT s.series, count(i.id)::text AS n FROM receivables.number_series s
         JOIN receivables.invoice i ON i.number_series_id = s.id
        WHERE s.property_id = $1 GROUP BY s.series`,
      [P.id],
    );
    expect(series).toEqual([expect.objectContaining({ series: 'opening' })]);
    await expectLedgerAndNumbering(h, [P.id], 'BIL-11 numbering');
  });

  it('BIL-11: an advance row is a credit lot with its credit date, and a ledger entry moves the advance balance only', async () => {
    const res = await importCsv(h, token, P.id, openingCsv([['advance', P.units['A-1']!, '', '7500', '2026-03-01']]), {
      idem: newKey(h),
    });
    expect(res.status).toBe(201);
    expect(res.body.rows).toEqual([expect.objectContaining({ row: 1, status: 'loaded' })]);
    const acc = await accountOf(h, P.id, P.units['A-1']!);
    expect(acc).toMatchObject({ balance: '0', advance: '7500' });
    const lots = await lotsOf(h, acc!.id);
    expect(lots).toEqual([expect.objectContaining({ credit_on: '2026-03-01', original: '7500', remaining: '7500' })]);
    const entries = await sql<{ entry_type: string; balance_delta: string; advance_delta: string }>(
      h,
      `SELECT entry_type, balance_delta::text, advance_delta::text FROM receivables.ledger_entry WHERE account_id = $1`,
      [acc!.id],
    );
    expect(entries).toEqual([{ entry_type: 'opening_advance', balance_delta: '0', advance_delta: '7500' }]);
    await expectLedgerAndNumbering(h, [P.id], 'BIL-11 advance lot');
  });

  it('BIL-11: a front desk user cannot import (invoice:create), and the refusal writes nothing', async () => {
    const frontDesk = await createStaff(h, token, 'FRONT_DESK', [P.id], 'open-fd');
    const before = await financialCounts(h, P.id);
    const res = await importCsv(
      h,
      frontDesk.accessToken,
      P.id,
      openingCsv([['due', P.units['A-1']!, '', '100', '2026-01-15']]),
      {
        idem: newKey(h),
      },
    );
    expect(res.status).toBe(403);
    expect(await financialCounts(h, P.id)).toEqual(before);
  });

  it('BIL-11: a commit without an Idempotency-Key is refused; a replay returns the first result, a changed file is IDEMPOTENCY_KEY_REUSED', async () => {
    const noKey = await h
      .req('post', `/properties/${Q.id}/opening-balances/import?dryRun=false`, {
        token,
        headers: { 'content-type': 'text/csv' },
      })
      .send(openingCsv([['due', Q.units['B-1']!, '', '900', '2026-01-15']]));
    expect(noKey.status).toBe(400);
    const key = newKey(h);
    const csv = openingCsv([['due', Q.units['B-1']!, '', '900', '2026-01-15']]);
    const first = await importCsv(h, token, Q.id, csv, { idem: key });
    expect(first.status).toBe(201);
    const replay = await importCsv(h, token, Q.id, csv, { idem: key });
    expect(replay.body.id).toBe(first.body.id);
    const changed = await importCsv(h, token, Q.id, openingCsv([['due', Q.units['B-1']!, '', '901', '2026-01-15']]), {
      idem: key,
    });
    // ADR-0007: the same key with another body is 422 IDEMPOTENCY_KEY_REUSED (as on the invoice routes).
    expect(changed.status).toBe(422);
    expect(changed.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await openingInvoices(Q.id)).toHaveLength(1);
  });

  it('@isolation BIL-11: a read of an import is by id with fields, and another tenant gets 404', async () => {
    // Self-contained: the import is made here, so the test runs alone under the isolation filter.
    const made = await importCsv(h, token, P.id, openingCsv([['due', P.units['A-3']!, '', '700', '2026-01-15']]), {
      idem: newKey(h),
    });
    expect(made.status).toBe(201);
    const impId = made.body.id as string;
    const got = await h.get(`/properties/${P.id}/opening-balances/imports/${impId}`, token, {
      fields: 'id,mode,loadedCount',
    });
    expect(got.status, JSON.stringify(got.body)).toBe(200);
    expect(Object.keys(got.body).sort()).toEqual(['id', 'loadedCount', 'mode']);
    const foreign = await h.get(`/properties/${P.id}/opening-balances/imports/${impId}`, b.admin.accessToken);
    expect(foreign.status).toBe(404);
  });
});

describe('ORG-07 an archived property takes no opening import', () => {
  it('ORG-07: a commit on an archived property is 422 PROPERTY_ARCHIVED and writes nothing', async () => {
    const r = await makeOpeningProperty(h, token, 'Opening Archived', [{ code: 'X-1', status: 'vacant' }]);
    const archived = await h.post(`/properties/${r.id}/archive`, token, { version: 1 });
    expect(archived.status, JSON.stringify(archived.body)).toBe(200);
    const before = await financialCounts(h, r.id);
    const res = await importCsv(h, token, r.id, openingCsv([['due', r.units['X-1']!, '', '100', '2026-01-15']]), {
      idem: newKey(h),
    });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('PROPERTY_ARCHIVED');
    expect(await financialCounts(h, r.id)).toEqual(before);
  });
});

describe('@concurrency opening import against postings (ADR-0015 lock order)', () => {
  it('@concurrency BR-MNY-04: a commit and a posting on one account in parallel leave the balances equal the ledger', async () => {
    const d0 = await deadlocks(h);
    const p = await makeOpeningProperty(h, token, 'Opening Race', [{ code: 'R-1', status: 'vacant' }]);
    const unit = p.units['R-1']!;
    const [imp, post] = await Promise.all([
      importCsv(
        h,
        token,
        p.id,
        openingCsv([
          ['due', unit, '', '9000', '2026-01-15'],
          ['advance', unit, '', '4000', '2026-01-10'],
        ]),
        { idem: newKey(h) },
      ),
      postInvoice(h, token, p.id, {
        target: { unitId: unit },
        lines: [{ description: 'Levy', hsnSac: null, taxRateBp: 0, amountMinor: 2500 }],
      }),
    ]);
    expect(imp.status).toBe(201);
    expect(post.status).toBe(201);
    expect(await deadlocks(h)).toBe(d0);
    await expectLedgerAndNumbering(h, [p.id], 'import races posting');
  });
});

describe('H2 / OQ-66 / BR-MNY-06: the opening series year is the property-local financial year of the import day', () => {
  it('H2: an import on 31 March 23:30 IST numbers in the year that ends there; an import on 1 April 00:30 IST numbers in the next (UTC is still 31 March)', async () => {
    await at('2027-03-31T23:30:00+05:30');
    const B = await makeOpeningProperty(h, token, 'Opening Boundary', [
      { code: 'Y-1', status: 'vacant' },
      { code: 'Y-2', status: 'vacant' },
    ]);
    const before = await importCsv(h, token, B.id, openingCsv([['due', B.units['Y-1']!, '', '100', '2027-01-10']]));
    expect(before.status, JSON.stringify(before.body)).toBe(201);
    const [olderRow] = await sql<{ number: string }>(
      h,
      `SELECT number FROM receivables.invoice WHERE property_id = $1 AND source = 'opening'`,
      [B.id],
    );
    expect(olderRow!.number).toMatch(/^OPN\/2627\/000001$/);
    await at('2027-04-01T00:30:00+05:30');
    const after = await importCsv(h, token, B.id, openingCsv([['due', B.units['Y-2']!, '', '200', '2027-01-10']]));
    expect(after.status, JSON.stringify(after.body)).toBe(201);
    const numbers = await sql<{ number: string }>(
      h,
      `SELECT number FROM receivables.invoice WHERE property_id = $1 AND source = 'opening' ORDER BY number`,
      [B.id],
    );
    expect(numbers.map((r) => r.number)).toEqual(['OPN/2627/000001', 'OPN/2728/000001']);
  });
});
