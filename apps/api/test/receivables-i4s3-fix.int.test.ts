import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { BANK, LINE, makeProperty, newKey, postInvoice, sql } from './support/receivables-s2';
import {
  accountOf,
  financialCounts,
  importCsv,
  lotsOf,
  makeOpeningProperty,
  openingCsv,
  reverseCredit,
} from './support/receivables-s3';
import { buildWorld, type TenantWorld } from './support/world';

/**
 * I4 slice 3 fix pass (B2, C3, M1, M4, M5, M6, H1, H2, D1-D3, m1-m8): the posting gate of ADR-0015 is checked by every
 * writer that creates or moves money, before any write, with the same verdict on a dry run and a commit. Real PostgreSQL,
 * the production HTTP pipeline, assertions on database truth.
 */
let h: Harness;
let a: TenantWorld;
const IST = '2026-11-23T10:00:00+05:30';
const D = '2026-01-15';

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

/** Schedules a change of the collecting entity: from tomorrow posting refuses until it takes effect (OQ-67). */
async function schedulePendingChange(propertyId: string, entityId: string): Promise<void> {
  const [row] = await sql<{ version: number }>(
    h,
    `SELECT version FROM receivables.collecting_entity WHERE id = $1`,
    [entityId],
  );
  const res = await h.req('post', `/properties/${propertyId}/collecting-entities`, {
    token: a.admin.accessToken,
    body: {
      legalName: 'Successor Slice Three Trust',
      taxRegistration: null,
      bank: BANK,
      replacesEntityId: entityId,
      replacesVersion: row!.version,
    },
    headers: { 'Idempotency-Key': newKey(h) },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
}

describe('B2 / C3 / OQ-70 ADR-0015: the opening import checks the posting gate before any write, in both modes', () => {
  it('C3: an advance-only commit on a property with no collecting entity is 422 NO_COLLECTING_ENTITY, and the dry run says the same', async () => {
    const N = await makeProperty(h, a.admin.accessToken, 'Fix NoEntity Advance', { noEntity: true });
    const csv = openingCsv([['advance', N.units['Q-001']!, '', '100', D]]);
    const commit = await importCsv(h, a.admin.accessToken, N.id, csv);
    expect(commit.status, JSON.stringify(commit.body)).toBe(422);
    expect(commit.body.error.code).toBe('NO_COLLECTING_ENTITY');
    const dry = await importCsv(h, a.admin.accessToken, N.id, csv, { dryRun: true });
    expect(dry.status, JSON.stringify(dry.body)).toBe(422);
    expect(dry.body.error.code).toBe('NO_COLLECTING_ENTITY');
    const [counts] = await sql<{ lots: string; ledger: string }>(
      h,
      `SELECT (SELECT count(*) FROM receivables.advance_credit WHERE property_id = $1)::text AS lots,
              (SELECT count(*) FROM receivables.ledger_entry WHERE property_id = $1)::text AS ledger`,
      [N.id],
    );
    expect(counts).toEqual({ lots: '0', ledger: '0' });
  });

  it('B2: a dry run of a due on a property with a pending entity change is 409 ENTITY_CHANGE_PENDING, as the commit is', async () => {
    const P = await makeOpeningProperty(h, a.admin.accessToken, 'Fix Pending Dry', [
      { code: 'G-1', status: 'vacant' },
    ]);
    await schedulePendingChange(P.id, P.entityId);
    const csv = openingCsv([['due', P.units['G-1']!, '', '100', D]]);
    const dry = await importCsv(h, a.admin.accessToken, P.id, csv, { dryRun: true });
    const commit = await importCsv(h, a.admin.accessToken, P.id, csv);
    expect(dry.status, JSON.stringify(dry.body)).toBe(409);
    expect(dry.body.error.code).toBe('ENTITY_CHANGE_PENDING');
    expect(commit.status).toBe(409);
    expect(commit.body.error.code).toBe('ENTITY_CHANGE_PENDING');
  });
});

describe('B2 / OQ-62 ADR-0015: a credit reversal checks the posting gate before any write', () => {
  it('B2: reversing a credit application while an entity change is pending is 409 ENTITY_CHANGE_PENDING, nothing written', async () => {
    const P = await makeOpeningProperty(h, a.admin.accessToken, 'Fix Pending Reverse', [
      { code: 'R-1', status: 'vacant' },
    ]);
    const unit = P.units['R-1']!;
    // The lot is used up by the invoice, so the account holds no balance and no advance: a change of entity is allowed
    // (its blockers, ENTITY_CHANGE_BLOCKED), and only then is the reversal the write that the pending change refuses.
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
    await schedulePendingChange(P.id, P.entityId);
    const before = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.credit_application WHERE property_id = $1`,
      [P.id],
    );
    const rev = await reverseCredit(h, a.admin.accessToken, P.id, app!.id, { reason: 'Pending change' });
    expect(rev.status, JSON.stringify(rev.body)).toBe(409);
    expect(rev.body.error.code).toBe('ENTITY_CHANGE_PENDING');
    const after = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.credit_application WHERE property_id = $1`,
      [P.id],
    );
    expect(after).toEqual(before);
    const acc = await accountOf(h, P.id, unit);
    const [remaining] = await lotsOf(h, acc!.id);
    expect(remaining!.remaining).toBe('0');
  });
});

const MAX = 9_007_199_254_740_991;
const row = (r: { body: Record<string, unknown> }, n: number) =>
  (r.body.rows as { row: number; status: string; field?: string; code?: string }[]).find((x) => x.row === n);

describe('BR-MNY-01 / BIL-11 / OQ-74: the opening import refuses what cannot be stated exactly, the same way in both modes', () => {
  it('BIL-11 M1: a commit of more than 1,000 data rows is 422 OPENING_FILE_TOO_LARGE and writes nothing; a dry run of the same file validates it', async () => {
    const P = await makeOpeningProperty(h, a.admin.accessToken, 'Fix Batch Cap', [
      { code: 'B-1', status: 'vacant' },
      { code: 'B-2', status: 'vacant' },
    ]);
    const csv = openingCsv(Array.from({ length: 1001 }, (_, i) => ['due', P.units[i % 2 ? 'B-2' : 'B-1']!, '', '1', D]));
    const before = await financialCounts(h, P.id);
    const commit = await importCsv(h, a.admin.accessToken, P.id, csv);
    expect(commit.status, JSON.stringify(commit.body.error)).toBe(422);
    expect(commit.body.error.code).toBe('OPENING_FILE_TOO_LARGE');
    expect(await financialCounts(h, P.id)).toEqual(before);
    const dry = await importCsv(h, a.admin.accessToken, P.id, csv, { dryRun: true });
    expect(dry.status).toBe(201);
    expect(dry.body.rowCount).toBe(1001);
  });

  it('BR-MNY-01: a file whose loaded total passes 2^53-1 is 422 AMOUNT_OUT_OF_RANGE for the file, the same in a dry run and a commit', async () => {
    const P = await makeOpeningProperty(h, a.admin.accessToken, 'Fix Total Overflow', [
      { code: 'T-1', status: 'vacant' },
      { code: 'T-2', status: 'vacant' },
    ]);
    const csv = openingCsv([
      ['due', P.units['T-1']!, '', String(MAX), D],
      ['due', P.units['T-2']!, '', '1', D],
    ]);
    const dry = await importCsv(h, a.admin.accessToken, P.id, csv, { dryRun: true });
    const commit = await importCsv(h, a.admin.accessToken, P.id, csv);
    expect(dry.status).toBe(422);
    expect(dry.body.error.code).toBe('AMOUNT_OUT_OF_RANGE');
    expect(commit.status).toBe(422);
    expect(commit.body.error.code).toBe('AMOUNT_OUT_OF_RANGE');
    expect(await financialCounts(h, P.id)).toMatchObject({ invoices: '0', ledger: '0' });
  });

  it('C2: a row that would push its account past 2^53-1 refuses the file with 422 AMOUNT_OUT_OF_RANGE naming that row, the same in a dry run and a commit', async () => {
    const P = await makeOpeningProperty(h, a.admin.accessToken, 'Fix Account Overflow', [
      { code: 'X-1', status: 'vacant' },
      { code: 'X-2', status: 'vacant' },
    ]);
    // The account of X-1 already holds 10^15 paise of dues from 20 ad-hoc invoices of 50 lines of 10^12 paise each (the
    // largest line and invoice the API takes). An opening due of MAX - 10^15 + 1 is itself a valid amount, but it
    // takes the balance past MAX, so the file is refused for the account, and the error names that row.
    for (let i = 0; i < 20; i++) {
      const seed = await postInvoice(h, a.admin.accessToken, P.id, {
        target: { unitId: P.units['X-1']! },
        lines: Array.from({ length: 50 }, () => ({ ...LINE, taxRateBp: 0, amountMinor: 1_000_000_000_000 })),
      });
      expect(seed.status, JSON.stringify(seed.body)).toBe(201);
    }
    const csv = openingCsv([
      ['due', P.units['X-1']!, '', String(MAX - 10 ** 15 + 1), D],
      ['due', P.units['X-2']!, '', '5', D],
    ]);
    const before = await financialCounts(h, P.id);
    const dry = await importCsv(h, a.admin.accessToken, P.id, csv, { dryRun: true });
    const commit = await importCsv(h, a.admin.accessToken, P.id, csv);
    for (const r of [dry, commit]) {
      expect(r.status, JSON.stringify(r.body)).toBe(422);
      expect(r.body.error.code).toBe('AMOUNT_OUT_OF_RANGE');
      expect(r.body.error.details).toEqual([expect.objectContaining({ row: 1, field: 'amountMinor', code: 'AMOUNT_OUT_OF_RANGE' })]);
    }
    expect(await financialCounts(h, P.id)).toEqual(before);
    expect((await accountOf(h, P.id, P.units['X-1']!))!.balance).toBe(String(10 ** 15));
  });
});
