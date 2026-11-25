import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RECEIVABLES_EVENT_SCHEMAS } from '@propsquare/contracts';
import { startHarness, type Harness } from './support/harness';
import { BANK, LINE, cancelInvoice, deadlocks, makeProperty, newKey, postInvoice, sql } from './support/receivables-s2';
import {
  accountOf,
  financialCounts,
  importCsv,
  lotsOf,
  makeOpeningProperty,
  openingCsv,
  reverseCredit,
} from './support/receivables-s3';
import { buildWorld, createStaff, type TenantWorld } from './support/world';
import { expectLedgerAndNumbering } from './support/receivables-s2';
import { expectCreditInvariants } from './support/receivables-invariants';

/**
 * I4 slice 3 fix pass (B2, C3, M1, M4, M5, M6, H1, H2, D1-D3, m1-m8): the posting gate of ADR-0015 is checked by every
 * writer that creates or moves money, before any write, with the same verdict on a dry run and a commit. Real PostgreSQL,
 * the production HTTP pipeline, assertions on database truth.
 */
let h: Harness;
let a: TenantWorld;
let b: TenantWorld;
const IST = '2026-11-23T10:00:00+05:30';
const D = '2026-01-15';

async function at(iso: string): Promise<void> {
  h.clock.advanceMs(Date.parse(iso) - h.clock.now().getTime());
}

beforeAll(async () => {
  h = await startHarness();
  const w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
  await at(IST);
}, 600_000);
afterAll(async () => {
  await h?.close();
});

/** Schedules a change of the collecting entity: from tomorrow posting refuses until it takes effect (OQ-67). */
async function schedulePendingChange(propertyId: string, entityId: string): Promise<void> {
  const [row] = await sql<{ version: number }>(h, `SELECT version FROM receivables.collecting_entity WHERE id = $1`, [
    entityId,
  ]);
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
    const P = await makeOpeningProperty(h, a.admin.accessToken, 'Fix Pending Dry', [{ code: 'G-1', status: 'vacant' }]);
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
    const csv = openingCsv(
      Array.from({ length: 1001 }, (_, i) => ['due', P.units[i % 2 ? 'B-2' : 'B-1']!, '', '1', D]),
    );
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
      expect(r.body.error.details).toEqual([
        expect.objectContaining({ row: 1, field: 'amountMinor', code: 'AMOUNT_OUT_OF_RANGE' }),
      ]);
    }
    expect(await financialCounts(h, P.id)).toEqual(before);
    expect((await accountOf(h, P.id, P.units['X-1']!))!.balance).toBe(String(10 ** 15));
  });
});

/** The reversal of one opening advance lot (OQ-74: one set per account; OQ-62: only while the lot is unused). */
const reverseLot = (h: Harness, token: string, propertyId: string, lotId: string, body: unknown, idem = newKey(h)) =>
  h.req('post', `/properties/${propertyId}/advance-lots/${lotId}/reverse`, {
    token,
    body,
    headers: { 'Idempotency-Key': idem },
  });

/** Imports advance rows for one unit and answers the lot id of each loaded row, in file order. */
async function lotsForUnit(
  propertyId: string,
  unit: string,
  amounts: readonly string[],
): Promise<{ status: number; lots: string[]; body: Record<string, unknown> }> {
  const res = await importCsv(
    h,
    a.admin.accessToken,
    propertyId,
    openingCsv(amounts.map((m, i) => ['advance', unit, '', m, i === 0 ? '2026-01-10' : '2026-03-01'])),
  );
  const rows = (res.body.rows as { creditLotId?: string }[] | undefined) ?? [];
  return { status: res.status, lots: rows.map((r) => r.creditLotId ?? ''), body: res.body };
}

describe('B1 / OQ-74 / OQ-62 ADR-0015: an opening advance lot is reversed once, and only while it is unused', () => {
  it('B1: reversing an unused opening lot returns 200, moves the advance balance in one ledger row, and is audited with the reason length only', async () => {
    const P = await makeOpeningProperty(h, a.admin.accessToken, 'Fix Lot Reverse', [{ code: 'L-1', status: 'vacant' }]);
    const unit = P.units['L-1']!;
    const imported = await lotsForUnit(P.id, unit, ['30000', '50000']);
    expect(imported.status, JSON.stringify(imported.body)).toBe(201);
    const [first] = imported.lots;
    const reason = 'Imported twice by mistake';
    const res = await reverseLot(h, a.admin.accessToken, P.id, first!, { reason });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ lotId: first, amountMinor: -30000 });
    const acc = await accountOf(h, P.id, unit);
    expect(acc!.advance).toBe('50000');
    const entries = await sql<{ advance_delta: string; ref_id: string; ref_type: string }>(
      h,
      `SELECT advance_delta::text, ref_id, ref_type FROM receivables.ledger_entry
        WHERE account_id = $1 AND entry_type = 'credit_reversed'`,
      [acc!.id],
    );
    expect(entries).toEqual([{ advance_delta: '-30000', ref_id: res.body.id, ref_type: 'advance_credit' }]);
    const audit = await sql<{ after: Record<string, unknown>; text: string }>(
      h,
      `SELECT after, after::text AS text FROM audit.audit_log WHERE action = 'receivables.advance_lot.reversed' AND entity_id = $1`,
      [first],
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]!.after).toMatchObject({ reasonLength: reason.length });
    expect(audit[0]!.text).not.toContain(reason);
    await expectLedgerAndNumbering(h, [P.id], 'B1 reversal');

    await expectCreditInvariants(h, [P.id], 'B1 reversal');
  });

  it('B1: a lot reversed twice is 409 INVALID_STATE on the second call, and the ledger holds one reversal', async () => {
    const P = await makeOpeningProperty(h, a.admin.accessToken, 'Fix Lot Twice', [{ code: 'L-2', status: 'vacant' }]);
    const imported = await lotsForUnit(P.id, P.units['L-2']!, ['20000']);
    const lot = imported.lots[0]!;
    expect((await reverseLot(h, a.admin.accessToken, P.id, lot, { reason: 'First' })).status).toBe(200);
    const again = await reverseLot(h, a.admin.accessToken, P.id, lot, { reason: 'Second' });
    expect(again.status, JSON.stringify(again.body)).toBe(409);
    expect(again.body.error.code).toBe('INVALID_STATE');
    const [n] = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.advance_credit_reversal WHERE lot_id = $1`,
      [lot],
    );
    expect(n!.n).toBe('1');
  });

  it('B1: a lot partly used by a posting is 409 INVALID_STATE and nothing moves: its applications are reversed first (OQ-62)', async () => {
    const P = await makeOpeningProperty(h, a.admin.accessToken, 'Fix Lot Used', [{ code: 'L-3', status: 'vacant' }]);
    const unit = P.units['L-3']!;
    const lot = (await lotsForUnit(P.id, unit, ['30000'])).lots[0]!;
    const posted = await postInvoice(h, a.admin.accessToken, P.id, {
      target: { unitId: unit },
      lines: [{ description: 'Levy', hsnSac: null, taxRateBp: 0, amountMinor: 10_000 }],
    });
    expect(posted.status, JSON.stringify(posted.body)).toBe(201);
    const before = await financialCounts(h, P.id);
    const res = await reverseLot(h, a.admin.accessToken, P.id, lot, { reason: 'Used lot' });
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.error.code).toBe('INVALID_STATE');
    expect(await financialCounts(h, P.id)).toEqual(before);
    await expectLedgerAndNumbering(h, [P.id], 'B1 partly used');

    await expectCreditInvariants(h, [P.id], 'B1 partly used');
  });

  it('B1: once its lot is reversed the unit takes a new opening import; before that the same unit is OPENING_SET_ACTIVE', async () => {
    const P = await makeOpeningProperty(h, a.admin.accessToken, 'Fix Lot Reimport', [
      { code: 'L-4', status: 'vacant' },
    ]);
    const unit = P.units['L-4']!;
    const lot = (await lotsForUnit(P.id, unit, ['30000'])).lots[0]!;
    const blocked = await importCsv(h, a.admin.accessToken, P.id, openingCsv([['advance', unit, '', '5000', D]]));
    expect(row(blocked, 1)).toMatchObject({ status: 'rejected', code: 'OPENING_SET_ACTIVE' });
    expect((await reverseLot(h, a.admin.accessToken, P.id, lot, { reason: 'Re-import' })).status).toBe(200);
    const again = await importCsv(h, a.admin.accessToken, P.id, openingCsv([['advance', unit, '', '5000', D]]));
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expect(again.body.loadedCount).toBe(1);
    await expectLedgerAndNumbering(h, [P.id], 'B1 re-import');

    await expectCreditInvariants(h, [P.id], 'B1 re-import');
  });

  it('OQ-74: a cancelled opening due no longer makes its unit an active set, so the unit can be imported again', async () => {
    const P = await makeOpeningProperty(h, a.admin.accessToken, 'Fix Due Cancel', [{ code: 'D-1', status: 'vacant' }]);
    const unit = P.units['D-1']!;
    const first = await importCsv(h, a.admin.accessToken, P.id, openingCsv([['due', unit, '', '10000', D]]));
    expect(first.status).toBe(201);
    const [inv] = await sql<{ id: string; version: number }>(
      h,
      `SELECT id, version FROM receivables.invoice WHERE property_id = $1 AND source = 'opening'`,
      [P.id],
    );
    const cancelled = await cancelInvoice(h, a.admin.accessToken, P.id, inv!.id, {
      reason: 'Opening due withdrawn',
      version: inv!.version,
    });
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    const again = await importCsv(h, a.admin.accessToken, P.id, openingCsv([['due', unit, '', '5000', D]]));
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expect(again.body.loadedCount).toBe(1);
  });

  it('m8: several rows for one account in one file load as one set; the next import of that account is refused', async () => {
    const P = await makeOpeningProperty(h, a.admin.accessToken, 'Fix Same Account', [
      { code: 'M-1', status: 'vacant' },
    ]);
    const unit = P.units['M-1']!;
    const file = await lotsForUnit(P.id, unit, ['100', '200']);
    expect(file.status).toBe(201);
    expect(file.body.loadedCount).toBe(2);
    const next = await importCsv(h, a.admin.accessToken, P.id, openingCsv([['advance', unit, '', '50', D]]));
    expect(next.body.rows).toEqual([
      expect.objectContaining({ row: 1, status: 'rejected', code: 'OPENING_SET_ACTIVE' }),
    ]);
  });

  it('m4: every opening advance lot is audited with its ids and paise', async () => {
    const P = await makeOpeningProperty(h, a.admin.accessToken, 'Fix Lot Audit', [{ code: 'A-9', status: 'vacant' }]);
    const file = await lotsForUnit(P.id, P.units['A-9']!, ['700', '800']);
    const audited = await sql<{ entity_id: string; after: Record<string, unknown> }>(
      h,
      `SELECT entity_id, after FROM audit.audit_log WHERE action = 'receivables.advance_lot.opened' AND property_id = $1 ORDER BY entity_id`,
      [P.id],
    );
    expect(audited.map((r) => r.entity_id).sort()).toEqual([...file.lots].sort());
    expect(audited.map((r) => r.after.amountMinor).sort()).toEqual(['700', '800']);
  });

  it('OQ-62 / B1: reversal needs invoice:delete (accountant may, front desk may not); a missing Idempotency-Key is 400', async () => {
    const P = await makeOpeningProperty(h, a.admin.accessToken, 'Fix Lot Perm', [{ code: 'P-1', status: 'vacant' }]);
    const lot = (await lotsForUnit(P.id, P.units['P-1']!, ['900'])).lots[0]!;
    const frontDesk = await createStaff(h, a.admin.accessToken, 'FRONT_DESK', [P.id], 'lot-fd');
    const denied = await reverseLot(h, frontDesk.accessToken, P.id, lot, { reason: 'Not mine' });
    expect(denied.status).toBe(403);
    const missing = await h.req('post', `/properties/${P.id}/advance-lots/${lot}/reverse`, {
      token: a.admin.accessToken,
      body: { reason: 'x' },
    });
    expect(missing.status).toBe(400);
    expect(missing.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    const accountant = await createStaff(h, a.admin.accessToken, 'ACCOUNTANT', [P.id], 'lot-acc');
    const ok = await reverseLot(h, accountant.accessToken, P.id, lot, { reason: 'Accountant' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
  });

  it('B1 isolation: another tenant’s lot is 404; a lot of another property on this path is 404 with exactly one denial row', async () => {
    const P = await makeOpeningProperty(h, a.admin.accessToken, 'Fix Lot Iso P', [{ code: 'I-1', status: 'vacant' }]);
    const Q = await makeOpeningProperty(h, a.admin.accessToken, 'Fix Lot Iso Q', [{ code: 'I-2', status: 'vacant' }]);
    const lot = (await lotsForUnit(P.id, P.units['I-1']!, ['400'])).lots[0]!;
    const foreign = await reverseLot(h, b.admin.accessToken, P.id, lot, { reason: 'Other tenant' });
    expect(foreign.status).toBe(404);
    const denialsBefore = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM audit.audit_log WHERE action = 'access.denied' AND entity_id = $1`,
      [lot],
    );
    const swapped = await reverseLot(h, a.admin.accessToken, Q.id, lot, { reason: 'Path swap' });
    expect(swapped.status).toBe(404);
    const denialsAfter = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM audit.audit_log WHERE action = 'access.denied' AND entity_id = $1`,
      [lot],
    );
    expect(Number(denialsAfter[0]!.n) - Number(denialsBefore[0]!.n)).toBe(1);
    expect((await accountOf(h, P.id, P.units['I-1']!))!.advance).toBe('400');
  });

  it('ADR-0007: the same key and body replays the first answer, a different body under that key is 422 IDEMPOTENCY_KEY_REUSED', async () => {
    const P = await makeOpeningProperty(h, a.admin.accessToken, 'Fix Lot Idem', [{ code: 'K-1', status: 'vacant' }]);
    const lot = (await lotsForUnit(P.id, P.units['K-1']!, ['600'])).lots[0]!;
    const key = newKey(h);
    const first = await reverseLot(h, a.admin.accessToken, P.id, lot, { reason: 'Same' }, key);
    expect(first.status).toBe(200);
    const replay = await reverseLot(h, a.admin.accessToken, P.id, lot, { reason: 'Same' }, key);
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(first.body);
    const reused = await reverseLot(h, a.admin.accessToken, P.id, lot, { reason: 'Different' }, key);
    expect(reused.status).toBe(422);
    expect(reused.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    const [n] = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.advance_credit_reversal WHERE lot_id = $1`,
      [lot],
    );
    expect(n!.n).toBe('1');
  });

  it('D2: an advance dated after the import’s business date is CREDIT_DATE_IN_FUTURE for that row, in a dry run and a commit; a due may carry a future date', async () => {
    const P = await makeOpeningProperty(h, a.admin.accessToken, 'Fix Future Credit', [
      { code: 'F-1', status: 'vacant' },
    ]);
    const csv = openingCsv([
      ['advance', P.units['F-1']!, '', '100', '2026-11-24'],
      ['due', P.units['F-1']!, '', '200', '2027-02-01'],
    ]);
    const dry = await importCsv(h, a.admin.accessToken, P.id, csv, { dryRun: true });
    const commit = await importCsv(h, a.admin.accessToken, P.id, csv);
    for (const r of [dry, commit]) {
      expect(row(r, 1)).toMatchObject({ status: 'rejected', field: 'date', code: 'CREDIT_DATE_IN_FUTURE' });
    }
    expect(row(commit, 2)).toMatchObject({ status: 'loaded' });
  });
});

describe('M3 / CLAUDE.md sections 5 and 9: every outbox row a credit reversal or a posting writes parses against its registered schema', () => {
  it('M3: the posted row carries source, creditAppliedMinor and amountDueMinor, and the reversal writes a settlement-changed row; both parse', async () => {
    const P = await makeOpeningProperty(h, a.admin.accessToken, 'Fix Events', [{ code: 'E-1', status: 'vacant' }]);
    const unit = P.units['E-1']!;
    const lot = await importCsv(h, a.admin.accessToken, P.id, openingCsv([['advance', unit, '', '30000', D]]));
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
    expect((await reverseCredit(h, a.admin.accessToken, P.id, app!.id, { reason: 'Event check' })).status).toBe(200);
    const rows = await sql<{ type: string; payload: Record<string, unknown> }>(
      h,
      `SELECT type, payload FROM receivables.outbox_event WHERE property_id = $1 AND aggregate_id = $2 ORDER BY occurred_at`,
      [P.id, posted.body.id],
    );
    const byType = Object.fromEntries(rows.map((r) => [r.type, r.payload]));
    const postedPayload = RECEIVABLES_EVENT_SCHEMAS['receivables.invoice.posted.v1']!.parse(
      byType['receivables.invoice.posted.v1'],
    );
    expect(postedPayload).toMatchObject({
      source: 'ad_hoc',
      creditAppliedMinor: '20000',
      amountDueMinor: '0',
      state: 'posted',
    });
    const settlement = RECEIVABLES_EVENT_SCHEMAS['receivables.invoice.settlement-changed.v1']!.parse(
      byType['receivables.invoice.settlement-changed.v1'],
    );
    expect(settlement).toEqual({
      invoiceId: posted.body.id,
      accountId: expect.any(String),
      state: 'posted',
      cause: 'credit_reversal',
      amountPaidMinor: '0',
      amountDueMinor: '20000',
    });
  });
});

describe('m3 / API-08: a read of one opening import leaves its row results out unless include=rows asks for them', () => {
  it('m3: GET without include has no rows; include=rows has them; an unknown include value is ignored (R4, as the sibling reads)', async () => {
    const P = await makeOpeningProperty(h, a.admin.accessToken, 'Fix Include Rows', [
      { code: 'R-9', status: 'vacant' },
    ]);
    const made = await importCsv(h, a.admin.accessToken, P.id, openingCsv([['due', P.units['R-9']!, '', '100', D]]));
    const id = made.body.id as string;
    const bare = await h.req('get', `/properties/${P.id}/opening-balances/imports/${id}`, {
      token: a.admin.accessToken,
    });
    expect(bare.status).toBe(200);
    expect(bare.body).not.toHaveProperty('rows');
    expect(bare.body.loadedCount).toBe(1);
    const withRows = await h.req('get', `/properties/${P.id}/opening-balances/imports/${id}?include=rows`, {
      token: a.admin.accessToken,
    });
    expect(withRows.status).toBe(200);
    expect(withRows.body.rows).toEqual([expect.objectContaining({ row: 1, status: 'loaded' })]);
    const unknown = await h.req('get', `/properties/${P.id}/opening-balances/imports/${id}?include=lines`, {
      token: a.admin.accessToken,
    });
    // R4 (ruling of the second pass): an unknown include value is ignored, as the invoice reads ignore it. The first pass
    // answered 400 here; this is the one assertion of that test changed by the second pass (authorised).
    expect(unknown.status).toBe(200);
    expect(unknown.body).not.toHaveProperty('rows');
    expect(unknown.body.loadedCount).toBe(1);
  });
});

describe('m7 / ADR-0007: an import commit stores its import id only, and a replay answers from the import record', () => {
  it('m7: the stored idempotency response names the import and nothing else; a replay returns the same body from the record', async () => {
    const P = await makeOpeningProperty(h, a.admin.accessToken, 'Fix Replay', [{ code: 'Z-9', status: 'vacant' }]);
    const csv = openingCsv([['due', P.units['Z-9']!, '', '300', D]]);
    const key = newKey(h);
    const first = await importCsv(h, a.admin.accessToken, P.id, csv, { idem: key });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const stored = await sql<{ response: Record<string, unknown> }>(
      h,
      `SELECT response FROM receivables.idempotency_key WHERE key LIKE '%' || $1`,
      [key],
    );
    expect(stored).toHaveLength(1);
    expect(stored[0]!.response).toEqual({ importId: first.body.id });
    const replay = await importCsv(h, a.admin.accessToken, P.id, csv, { idem: key });
    expect(replay.status).toBe(201);
    expect(replay.body).toEqual(first.body);
    const imports = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.opening_import WHERE property_id = $1 AND mode = 'commit'`,
      [P.id],
    );
    expect(imports[0]!.n).toBe('1');
  });
});

describe('m6 / ORG-07 / BR-ACC-01: archived properties refuse the reversals, and a path swap is one denial row', () => {
  it('m6: a credit reversal and an opening lot reversal on an archived property are 422 PROPERTY_ARCHIVED and write nothing', async () => {
    const P = await makeOpeningProperty(h, a.admin.accessToken, 'Fix Archived Rev', [
      { code: 'AR-1', status: 'vacant' },
    ]);
    const unit = P.units['AR-1']!;
    const lot = (await lotsForUnit(P.id, unit, ['20000', '30000'])).lots;
    const posted = await postInvoice(h, a.admin.accessToken, P.id, {
      target: { unitId: unit },
      lines: [{ description: 'Levy', hsnSac: null, taxRateBp: 0, amountMinor: 10_000 }],
    });
    const [app] = await sql<{ id: string }>(
      h,
      `SELECT id FROM receivables.credit_application WHERE invoice_id = $1 AND reverses_id IS NULL`,
      [posted.body.id],
    );
    const archived = await h.post(`/properties/${P.id}/archive`, a.admin.accessToken, { version: 1 });
    expect(archived.status, JSON.stringify(archived.body)).toBe(200);
    const before = await financialCounts(h, P.id);
    const credit = await reverseCredit(h, a.admin.accessToken, P.id, app!.id, { reason: 'Archived' });
    expect(credit.status).toBe(422);
    expect(credit.body.error.code).toBe('PROPERTY_ARCHIVED');
    const unused = await reverseLot(h, a.admin.accessToken, P.id, lot[1]!, { reason: 'Archived' });
    expect(unused.status).toBe(422);
    expect(unused.body.error.code).toBe('PROPERTY_ARCHIVED');
    expect(await financialCounts(h, P.id)).toEqual(before);
  });

  it('BR-ACC-01: a GET of an import of property P through property Q is 404 with exactly one denial row', async () => {
    const P = await makeOpeningProperty(h, a.admin.accessToken, 'Fix Import Swap P', [
      { code: 'SW-1', status: 'vacant' },
    ]);
    const Q = await makeOpeningProperty(h, a.admin.accessToken, 'Fix Import Swap Q', [
      { code: 'SW-2', status: 'vacant' },
    ]);
    const made = await importCsv(h, a.admin.accessToken, P.id, openingCsv([['due', P.units['SW-1']!, '', '100', D]]));
    const id = made.body.id as string;
    const before = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM audit.audit_log WHERE action = 'access.denied' AND entity_id = $1`,
      [id],
    );
    const swapped = await h.req('get', `/properties/${Q.id}/opening-balances/imports/${id}`, {
      token: a.admin.accessToken,
    });
    expect(swapped.status).toBe(404);
    const after = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM audit.audit_log WHERE action = 'access.denied' AND entity_id = $1`,
      [id],
    );
    expect(Number(after[0]!.n) - Number(before[0]!.n)).toBe(1);
  });
});

describe('D3 / ADR-0014: a credit reversal reason is kept out of the audit row and the stored response, in clear', () => {
  it('D3: the reason is stored with the reversal row only; the audit row and the idempotency response hold its length, never its words', async () => {
    const P = await makeOpeningProperty(h, a.admin.accessToken, 'Fix Reason Clear', [
      { code: 'RC-1', status: 'vacant' },
    ]);
    const unit = P.units['RC-1']!;
    await lotsForUnit(P.id, unit, ['20000']);
    const posted = await postInvoice(h, a.admin.accessToken, P.id, {
      target: { unitId: unit },
      lines: [{ description: 'Levy', hsnSac: null, taxRateBp: 0, amountMinor: 5_000 }],
    });
    const [app] = await sql<{ id: string }>(
      h,
      `SELECT id FROM receivables.credit_application WHERE invoice_id = $1 AND reverses_id IS NULL`,
      [posted.body.id],
    );
    const reason = 'Client wanted the levy on the other flat';
    const key = newKey(h);
    const res = await reverseCredit(h, a.admin.accessToken, P.id, app!.id, { reason }, key);
    expect(res.status).toBe(200);
    const audit = await sql<{ text: string }>(
      h,
      `SELECT (COALESCE(before::text, '') || COALESCE(after::text, '')) AS text FROM audit.audit_log
        WHERE property_id = $1 AND action LIKE 'receivables.credit.%'`,
      [P.id],
    );
    expect(audit.length).toBeGreaterThan(0);
    for (const r of audit) expect(r.text).not.toContain(reason);
    const idem = await sql<{ text: string }>(
      h,
      `SELECT response::text AS text FROM receivables.idempotency_key WHERE key LIKE '%' || $1`,
      [key],
    );
    expect(idem).toHaveLength(1);
    expect(idem[0]!.text).not.toContain(reason);
    const [stored] = await sql<{ reason: string }>(
      h,
      `SELECT reason FROM receivables.credit_application WHERE reverses_id = $1`,
      [app!.id],
    );
    expect(stored!.reason).toBe(reason);
  });
});

/** M6: waits until a statement of the given table is blocked on a lock (pg_stat_activity, never a sleep). */
async function untilLockWait(table: string, timeoutMs = 20_000): Promise<void> {
  const start = Date.now();
  for (;;) {
    const [row] = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE $1`,
      [`%${table}%`],
    );
    if (Number(row!.n) > 0) return;
    if (Date.now() - start > timeoutMs) throw new Error(`no lock wait on ${table} within ${timeoutMs} ms`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe('@concurrency M6 / ADR-0015 lock order: the lot reversal waits for the account lock; parallel reversals and a reversal racing a cancel are consistent', () => {
  it('@concurrency M6a: a reversal waits for the account row lock held by another transaction, then answers 200', async () => {
    const P = await makeOpeningProperty(h, a.admin.accessToken, 'Fix M6 Wait', [{ code: 'W-1', status: 'vacant' }]);
    const unit = P.units['W-1']!;
    const lot = (await importCsv(h, a.admin.accessToken, P.id, openingCsv([['advance', unit, '', '900', D]]))).body
      .rows[0].creditLotId as string;
    const account = (await accountOf(h, P.id, unit))!.id;
    const holder = await h.db.superPool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM receivables.billable_account WHERE id = $1 FOR UPDATE', [account]);
      const pending = reverseLot(h, a.admin.accessToken, P.id, lot, { reason: 'Lock wait' }).then((r) => r);
      await untilLockWait('receivables.billable_account');
      await holder.query('COMMIT');
      const res = await pending;
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    } finally {
      holder.release();
    }
    expect((await accountOf(h, P.id, unit))!.advance).toBe('0');
    await expectLedgerAndNumbering(h, [P.id], 'M6a');

    await expectCreditInvariants(h, [P.id], 'M6a');
  });

  it('@concurrency M6d: two reversals of one lot race: exactly one is 200 and the other 409 INVALID_STATE; one reversal row', async () => {
    const P = await makeOpeningProperty(h, a.admin.accessToken, 'Fix M6 Same Lot', [
      { code: 'SL-1', status: 'vacant' },
    ]);
    const unit = P.units['SL-1']!;
    const lot = (await importCsv(h, a.admin.accessToken, P.id, openingCsv([['advance', unit, '', '777', D]]))).body
      .rows[0].creditLotId as string;
    const rs = await Promise.all([
      reverseLot(h, a.admin.accessToken, P.id, lot, { reason: 'Race one' }),
      reverseLot(h, a.admin.accessToken, P.id, lot, { reason: 'Race two' }),
    ]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
    const loser = rs.find((r) => r.status === 409)!;
    expect(loser.body.error.code).toBe('INVALID_STATE');
    const [n] = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.advance_credit_reversal WHERE lot_id = $1`,
      [lot],
    );
    expect(n!.n).toBe('1');
    await expectLedgerAndNumbering(h, [P.id], 'M6d');

    await expectCreditInvariants(h, [P.id], 'M6d');
  });

  it('@concurrency M6b: five reversals of five lots on one account all answer 200, and the ledger sequence stays contiguous', async () => {
    const P = await makeOpeningProperty(h, a.admin.accessToken, 'Fix M6 Parallel', [
      { code: 'PL-1', status: 'vacant' },
    ]);
    const unit = P.units['PL-1']!;
    const lots = (
      await importCsv(
        h,
        a.admin.accessToken,
        P.id,
        openingCsv(['101', '102', '103', '104', '105'].map((m) => ['advance', unit, '', m, D])),
      )
    ).body.rows.map((r: { creditLotId: string }) => r.creditLotId);
    const results = await Promise.all(
      lots.map((lot: string) => reverseLot(h, a.admin.accessToken, P.id, lot, { reason: 'Parallel' })),
    );
    for (const r of results) expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect((await accountOf(h, P.id, unit))!.advance).toBe('0');
    await expectLedgerAndNumbering(h, [P.id], 'M6b');

    await expectCreditInvariants(h, [P.id], 'M6b');
  });

  it('@concurrency M6c: a credit reversal racing a cancel of the same invoice leaves a serial outcome and no deadlock', async () => {
    const P = await makeOpeningProperty(h, a.admin.accessToken, 'Fix M6 Cancel', [{ code: 'CN-1', status: 'vacant' }]);
    const unit = P.units['CN-1']!;
    await importCsv(h, a.admin.accessToken, P.id, openingCsv([['advance', unit, '', '50000', D]]));
    const posted = await postInvoice(h, a.admin.accessToken, P.id, {
      target: { unitId: unit },
      lines: [{ description: 'Levy', hsnSac: null, taxRateBp: 0, amountMinor: 20_000 }],
    });
    const [app] = await sql<{ id: string }>(
      h,
      `SELECT id FROM receivables.credit_application WHERE invoice_id = $1 AND reverses_id IS NULL`,
      [posted.body.id],
    );
    const before = await deadlocks(h);
    const rs = await Promise.all([
      reverseCredit(h, a.admin.accessToken, P.id, app!.id, { reason: 'Race cancel' }),
      cancelInvoice(h, a.admin.accessToken, P.id, posted.body.id, {
        reason: 'Race cancel',
        version: posted.body.version,
      }),
    ]);
    // Serial outcomes are all correct: the cancel first is refused (INVOICE_HAS_ALLOCATIONS, 422); the reversal first lets
    // the cancel through (200) or leaves it on a stale version (409). Never a deadlock, never a half-applied state.
    expect(rs[0]!.status).toBe(200);
    // The reversal also moves the invoice's version, so a cancel that read the old version after it is VERSION_CONFLICT.
    expect([200, 409, 422]).toContain(rs[1]!.status);
    if (rs[1]!.status === 422) expect(rs[1]!.body.error.code).toBe('INVOICE_HAS_ALLOCATIONS');
    if (rs[1]!.status === 409) expect(rs[1]!.body.error.code).toBe('VERSION_CONFLICT');
    expect(await deadlocks(h)).toBe(before);
    await expectLedgerAndNumbering(h, [P.id], 'M6c');

    await expectCreditInvariants(h, [P.id], 'M6c');
  });
});
