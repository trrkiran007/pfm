import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { BANK, newKey, postInvoice, sql } from './support/receivables-s2';
import {
  financialCounts,
  importCsv,
  lotsOf,
  accountOf,
  makeOpeningProperty,
  openingCsv,
  reverseCredit,
} from './support/receivables-s3';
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

/** The reversal of one opening advance lot (OQ-74 / OQ-62). */
const reverseLot = (propertyId: string, lotId: string, body: unknown) =>
  h.req('post', `/properties/${propertyId}/advance-lots/${lotId}/reverse`, {
    token: a.admin.accessToken,
    body,
    headers: { 'Idempotency-Key': newKey(h) },
  });

/** The counts a refused write must leave unchanged: the financial rows and the reversal rows of the property. */
async function writesOf(propertyId: string) {
  const [rev] = await sql<{ n: string }>(
    h,
    `SELECT count(*)::text AS n FROM receivables.advance_credit_reversal WHERE property_id = $1`,
    [propertyId],
  );
  return { ...(await financialCounts(h, propertyId)), reversals: rev!.n };
}

/**
 * The property's entity is one whose period ended before today (set by the test as the superuser): no entity is in force
 * on the posting day, so the posting gate refuses with NO_COLLECTING_ENTITY. The rows the gate reads are the only change.
 */
async function endEntity(propertyId: string): Promise<void> {
  await sql(
    h,
    `UPDATE receivables.collecting_entity SET effective_from = '2026-01-01', effective_to = '2026-06-30' WHERE property_id = $1`,
    [propertyId],
  );
}

describe('L1 / B2 / ADR-0015: the credit and the lot reversals refuse with NO_COLLECTING_ENTITY and write nothing', () => {
  it('L1: a credit reversal on a property with no entity in force is 422 NO_COLLECTING_ENTITY; nothing is written', async () => {
    const P = await makeOpeningProperty(h, a.admin.accessToken, 'Fix2 NoEntity Credit', [
      { code: 'NC-1', status: 'vacant' },
    ]);
    const unit = P.units['NC-1']!;
    const lot = await importCsv(h, a.admin.accessToken, P.id, openingCsv([['advance', unit, '', '20000', D]]));
    expect(lot.status, JSON.stringify(lot.body)).toBe(201);
    const posted = await postInvoice(h, a.admin.accessToken, P.id, {
      target: { unitId: unit },
      lines: [{ description: 'Levy', hsnSac: null, taxRateBp: 0, amountMinor: 20_000 }],
    });
    expect(posted.status, JSON.stringify(posted.body)).toBe(201);
    const [app] = await sql<{ id: string }>(
      h,
      `SELECT id FROM receivables.credit_application WHERE invoice_id = $1 AND reverses_id IS NULL`,
      [posted.body.id],
    );
    await endEntity(P.id);
    const before = await writesOf(P.id);
    const rev = await reverseCredit(h, a.admin.accessToken, P.id, app!.id, { reason: 'No entity in force' });
    expect(rev.status, JSON.stringify(rev.body)).toBe(422);
    expect(rev.body.error.code).toBe('NO_COLLECTING_ENTITY');
    expect(await writesOf(P.id)).toEqual(before);
    expect(await accountOf(h, P.id, unit)).toMatchObject({ balance: '0', advance: '0' });
  });

  it('L1: a lot reversal on a property with no entity in force is 422 NO_COLLECTING_ENTITY; the lot stays unused and nothing is written', async () => {
    const P = await makeOpeningProperty(h, a.admin.accessToken, 'Fix2 NoEntity Lot', [{ code: 'NL-1', status: 'vacant' }]);
    const unit = P.units['NL-1']!;
    const lot = await importCsv(h, a.admin.accessToken, P.id, openingCsv([['advance', unit, '', '9000', D]]));
    expect(lot.status, JSON.stringify(lot.body)).toBe(201);
    const lotId = lot.body.rows[0].creditLotId as string;
    await endEntity(P.id);
    const before = await writesOf(P.id);
    const res = await reverseLot(P.id, lotId, { reason: 'No entity in force' });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.error.code).toBe('NO_COLLECTING_ENTITY');
    expect(await writesOf(P.id)).toEqual(before);
    const acc = await accountOf(h, P.id, unit);
    expect(await lotsOf(h, acc!.id)).toEqual([expect.objectContaining({ id: lotId, remaining: '9000' })]);
  });

  it('L1 / OQ-74: while an unused opening lot exists a change of entity is ENTITY_CHANGE_BLOCKED, so no lot reversal can meet a pending change', async () => {
    const P = await makeOpeningProperty(h, a.admin.accessToken, 'Fix2 Lot Blocks Change', [
      { code: 'BC-1', status: 'vacant' },
    ]);
    const lot = await importCsv(h, a.admin.accessToken, P.id, openingCsv([['advance', P.units['BC-1']!, '', '4000', D]]));
    expect(lot.status, JSON.stringify(lot.body)).toBe(201);
    const [entity] = await sql<{ id: string; version: number }>(
      h,
      `SELECT id, version FROM receivables.collecting_entity WHERE property_id = $1`,
      [P.id],
    );
    const change = await h.req('post', `/properties/${P.id}/collecting-entities`, {
      token: a.admin.accessToken,
      body: {
        legalName: 'Successor Fix Two Trust',
        taxRegistration: null,
        bank: BANK,
        replacesEntityId: entity!.id,
        replacesVersion: entity!.version,
      },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(change.status, JSON.stringify(change.body)).toBe(409);
    expect(change.body.error.code).toBe('ENTITY_CHANGE_BLOCKED');
    const [count] = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.collecting_entity WHERE property_id = $1`,
      [P.id],
    );
    expect(count!.n).toBe('1');
  });
});

describe('L2 / BIL-12: two lots with the same credit date are applied in id order, over HTTP', () => {
  it('L2: a posting that takes 4000 of two 3000-paise lots of one date uses the lower id first, then the higher id for the rest', async () => {
    const P = await makeOpeningProperty(h, a.admin.accessToken, 'Fix2 Same Date Lots', [{ code: 'SD-1', status: 'vacant' }]);
    const unit = P.units['SD-1']!;
    const made = await importCsv(
      h,
      a.admin.accessToken,
      P.id,
      openingCsv([
        ['advance', unit, '', '3000', D],
        ['advance', unit, '', '3000', D],
      ]),
    );
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const acc = await accountOf(h, P.id, unit);
    const lots = (await lotsOf(h, acc!.id)).map((l) => l.id).sort();
    expect(lots).toHaveLength(2);
    const posted = await postInvoice(h, a.admin.accessToken, P.id, {
      target: { unitId: unit },
      lines: [{ description: 'Levy', hsnSac: null, taxRateBp: 0, amountMinor: 4000 }],
    });
    expect(posted.status, JSON.stringify(posted.body)).toBe(201);
    const remaining = await lotsOf(h, acc!.id);
    const byId = Object.fromEntries(remaining.map((l) => [l.id, l.remaining]));
    expect(byId).toEqual({ [lots[0]!]: '0', [lots[1]!]: '2000' });
    expect(await accountOf(h, P.id, unit)).toMatchObject({ advance: '2000' });
  });
});
