import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { importCsv, makeOpeningProperty } from './support/receivables-s3';
import { buildWorld, type TenantWorld } from './support/world';

/**
 * I4 slice 3, second fix pass (R1, R2, L1-L5): the row line of an import, the credit and lot reversals' gate verdicts,
 * BIL-12 same-date lots in id order over HTTP, the batched reads counted at the statement level, and the lock proofs.
 * Real PostgreSQL and the production HTTP pipeline; assertions on database truth.
 */
let h: Harness;
let a: TenantWorld;
const IST = '2026-11-23T10:00:00+05:30';
const D = '2026-01-15';
const MAX = 9_007_199_254_740_991;

async function at(iso: string): Promise<void> {
  h.clock.advanceMs(Date.parse(iso) - h.clock.now().getTime());
}

beforeAll(async () => {
  h = await startHarness();
  const w = await buildWorld(h);
  a = w.alpha;
  await at(IST);
}, 600_000);
afterAll(async () => {
  await h?.close();
});

describe('R1 / D1 (I4 S3 fix2): an import row carries the physical line of its file, next to its data-row number', () => {
  it('R1: blank lines and a multi-line quoted cell keep the row number and give the physical line of each row', async () => {
    const P = await makeOpeningProperty(h, a.admin.accessToken, 'Fix2 Lines', [
      { code: 'L-1', status: 'vacant' },
      { code: 'L-2', status: 'vacant' },
    ]);
    // Physical lines: 1 header, 2 blank, 3 first row, 4 blank, 5-6 a quoted kind that spans two lines, 7 the third row.
    const csv =
      'kind,unitId,memberId,amountMinor,date\r\n' +
      '\r\n' +
      `due,${P.units['L-1']},,100,${D}\r\n` +
      '\r\n' +
      `"lev\r\ny",${P.units['L-1']},,100,${D}\r\n` +
      `advance,${P.units['L-2']},,50,${D}\r\n`;
    const dry = await importCsv(h, a.admin.accessToken, P.id, csv, { dryRun: true });
    expect(dry.status, JSON.stringify(dry.body)).toBe(201);
    expect(dry.body.rows).toEqual([
      { row: 1, line: 3, status: 'valid', kind: 'due' },
      { row: 2, line: 5, status: 'rejected', field: 'kind', code: 'INVALID_KIND' },
      { row: 3, line: 7, status: 'valid', kind: 'advance' },
    ]);
  });

  it('R1: a commit answers the same lines, and a stored import reads them back', async () => {
    const P = await makeOpeningProperty(h, a.admin.accessToken, 'Fix2 Lines Commit', [{ code: 'M-1', status: 'vacant' }]);
    const csv = `kind,unitId,memberId,amountMinor,date\r\n\r\ndue,${P.units['M-1']},,100,${D}\r\n`;
    const commit = await importCsv(h, a.admin.accessToken, P.id, csv);
    expect(commit.status, JSON.stringify(commit.body)).toBe(201);
    expect(commit.body.rows).toEqual([expect.objectContaining({ row: 1, line: 3, status: 'loaded' })]);
    const read = await h.req('get', `/properties/${P.id}/opening-balances/imports/${commit.body.id}?include=rows`, {
      token: a.admin.accessToken,
    });
    expect(read.body.rows).toEqual([expect.objectContaining({ row: 1, line: 3, status: 'loaded' })]);
  });

  it('R1: the overflow detail names the row and its line in both modes', async () => {
    const P = await makeOpeningProperty(h, a.admin.accessToken, 'Fix2 Overflow Line', [{ code: 'O-1', status: 'vacant' }]);
    const u = P.units['O-1']!;
    const csv = `kind,unitId,memberId,amountMinor,date\r\n\r\ndue,${u},,${MAX},${D}\r\ndue,${u},,1,${D}\r\n`;
    for (const dryRun of [true, false]) {
      const r = await importCsv(h, a.admin.accessToken, P.id, csv, { dryRun });
      expect(r.status, JSON.stringify(r.body)).toBe(422);
      expect(r.body.error.code).toBe('AMOUNT_OUT_OF_RANGE');
      expect(r.body.error.details).toEqual([{ row: 2, line: 4, field: 'amountMinor', code: 'AMOUNT_OUT_OF_RANGE' }]);
    }
  });
});
