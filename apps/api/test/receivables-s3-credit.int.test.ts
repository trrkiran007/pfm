import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { cancelInvoice, expectLedgerAndNumbering, newKey } from './support/receivables-s2';
import {
  accountOf,
  importCsv,
  lotsOf,
  makeOpeningProperty,
  openingCsv,
  postInvoice,
  reverseCredit,
  sql,
  unitBody,
  denialRows,
  type OpeningFixture,
} from './support/receivables-s3';
import { buildWorld, createStaff, freshToken, type TenantWorld } from './support/world';

/**
 * I4 slice 3 credit (BIL-12, BR-BIL-05, OQ-62, BR-BIL-08, BR-MNY-04): advance lots are applied oldest first at posting,
 * an application is reversed explicitly, and every scenario leaves the cached balances equal to the ledger. Real
 * PostgreSQL, the production HTTP pipeline, assertions on database truth.
 */
let h: Harness;
let a: TenantWorld;
let b: TenantWorld;
let IST = '2026-11-23T10:00:00+05:30';

async function at(iso: string): Promise<void> {
  h.clock.advanceMs(Date.parse(iso) - h.clock.now().getTime());
}

const LOTS = [
  { date: '2026-01-10', amountMinor: 30_000 },
  { date: '2026-03-01', amountMinor: 50_000 },
  { date: '2026-03-01', amountMinor: 50_000 },
];

/** A property whose flat A-1 holds three advance lots from an opening import (BIL-11, OQ-74). */
async function withLots(name: string, lots = LOTS): Promise<{ p: OpeningFixture; unit: string; accountId: string }> {
  const p = await makeOpeningProperty(h, a.admin.accessToken, name, [
    { code: 'A-1', status: 'vacant' },
    { code: 'A-2', status: 'occupied' },
    { code: 'PK-1', status: 'vacant', parking: true },
  ]);
  const unit = p.units['A-1']!;
  const res = await importCsv(
    h,
    a.admin.accessToken,
    p.id,
    openingCsv(lots.map((l) => ['advance', unit, '', String(l.amountMinor), l.date])),
  );
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  expect(res.body.loadedCount).toBe(lots.length);
  const acc = await accountOf(h, p.id, unit);
  return { p, unit, accountId: acc!.id };
}

const adHoc = (unit: string, amountMinor: number) => ({
  target: { unitId: unit },
  lines: [{ description: 'Levy', hsnSac: null, taxRateBp: 0, amountMinor }],
});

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

describe('BIL-12 advance application at posting (BR-BIL-05)', () => {
  it('BIL-12: credit is applied oldest first, partial use of a lot keeps its remainder, never beyond the total', async () => {
    const { p, unit, accountId } = await withLots('Credit Oldest');
    const res = await postInvoice(h, a.admin.accessToken, p.id, adHoc(unit, 60_000));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.status).toBe('paid');
    expect(res.body.amountPaidMinor).toBe(60_000);
    // Ordered by credit date, then id: the January lot, then the two March lots (the smaller id first).
    const lots = await lotsOf(h, accountId);
    expect(lots.map((l) => l.credit_on)).toEqual(['2026-01-10', '2026-03-01', '2026-03-01']);
    expect(lots[0]!.remaining).toBe('0');
    expect(lots[1]!.remaining).toBe('20000');
    expect(lots[2]!.remaining).toBe('50000');
    expect((await accountOf(h, p.id, unit))!.advance).toBe('70000');
    expect((await accountOf(h, p.id, unit))!.balance).toBe('0');
    await expectLedgerAndNumbering(h, [p.id], 'BIL-12 oldest first');
  });

  it('BIL-12: an exact total uses exactly that amount and the invoice is paid', async () => {
    const { p, unit, accountId } = await withLots('Credit Exact');
    const res = await postInvoice(h, a.admin.accessToken, p.id, adHoc(unit, 30_000));
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('paid');
    expect((await lotsOf(h, accountId))[0]!.remaining).toBe('0');
    await expectLedgerAndNumbering(h, [p.id], 'BIL-12 exact total');
  });

  it('BIL-12: a credit larger than the invoice applies only the invoice total, the lot keeps the rest', async () => {
    const { p, unit, accountId } = await withLots('Credit Larger');
    const res = await postInvoice(h, a.admin.accessToken, p.id, adHoc(unit, 10_000));
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('paid');
    expect((await lotsOf(h, accountId))[0]!.remaining).toBe('20000');
    // 130000 of credit less the 10000 applied.
    expect((await accountOf(h, p.id, unit))!.advance).toBe('120000');
    await expectLedgerAndNumbering(h, [p.id], 'BIL-12 credit larger');
  });

  it('BIL-12: an invoice that no credit covers in full is partially paid by what there was', async () => {
    const { p, unit } = await withLots('Credit Partial', [{ date: '2026-02-01', amountMinor: 4_000 }]);
    const res = await postInvoice(h, a.admin.accessToken, p.id, adHoc(unit, 10_000));
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('partially_paid');
    expect(res.body.amountPaidMinor).toBe(4_000);
    await expectLedgerAndNumbering(h, [p.id], 'BIL-12 partial');
  });

  it('BIL-12: opening dues are never set off against an advance of the same account (OQ-74)', async () => {
    const p = await makeOpeningProperty(h, a.admin.accessToken, 'Credit Opening Dues', [
      { code: 'A-2', status: 'occupied' },
    ]);
    const unit = p.units['A-2']!;
    const res = await importCsv(
      h,
      a.admin.accessToken,
      p.id,
      openingCsv([
        ['due', unit, '', '40000', '2026-01-15'],
        ['advance', unit, '', '20000', '2026-01-10'],
      ]),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const due = await sql<{ status: string; amount_paid_minor: string; total_minor: string }>(
      h,
      `SELECT status, amount_paid_minor::text, total_minor::text FROM receivables.invoice WHERE property_id = $1 AND source = 'opening'`,
      [p.id],
    );
    expect(due).toEqual([{ status: 'posted', amount_paid_minor: '0', total_minor: '40000' }]);
    expect(await accountOf(h, p.id, unit)).toMatchObject({ balance: '40000', advance: '20000' });
    await expectLedgerAndNumbering(h, [p.id], 'BIL-12 opening dues untouched');
  });
});

describe('OQ-62 credit application reversal and cancellation (BR-BIL-08)', () => {
  it('OQ-62: reversal returns the amount to its original lot, the invoice moves back, and cancellation is then allowed', async () => {
    const { p, unit, accountId } = await withLots('Reverse Back');
    const posted = await postInvoice(h, a.admin.accessToken, p.id, adHoc(unit, 30_000));
    expect(posted.status).toBe(201);
    const invoiceId = posted.body.id as string;
    const [app] = await sql<{ id: string; lot_id: string }>(
      h,
      `SELECT id, lot_id FROM receivables.credit_application WHERE invoice_id = $1 AND reverses_id IS NULL`,
      [invoiceId],
    );
    const cancelBefore = await cancelInvoice(h, a.admin.accessToken, p.id, invoiceId, {
      reason: 'Wrong levy',
      version: posted.body.version,
    });
    expect(cancelBefore.status).toBe(422);
    expect(cancelBefore.body.error.code).toBe('INVOICE_HAS_ALLOCATIONS');

    const rev = await reverseCredit(h, a.admin.accessToken, p.id, app!.id, { reason: 'Wrong invoice' });
    expect(rev.status, JSON.stringify(rev.body)).toBe(200);
    expect(rev.body).toMatchObject({ invoiceId, lotId: app!.lot_id, amountMinor: -30_000, reversesId: app!.id });
    const lot = (await lotsOf(h, accountId)).find((l) => l.id === app!.lot_id)!;
    expect(lot.remaining).toBe('30000');
    const inv = (
      await sql<{ status: string; amount_paid_minor: string }>(
        h,
        `SELECT status, amount_paid_minor::text FROM receivables.invoice WHERE id = $1`,
        [invoiceId],
      )
    )[0]!;
    expect(inv).toEqual({ status: 'posted', amount_paid_minor: '0' });

    const [current] = await sql<{ version: number }>(h, `SELECT version FROM receivables.invoice WHERE id = $1`, [
      invoiceId,
    ]);
    const cancelAfter = await cancelInvoice(h, a.admin.accessToken, p.id, invoiceId, {
      reason: 'Wrong levy',
      version: current!.version,
    });
    expect(cancelAfter.status, JSON.stringify(cancelAfter.body)).toBe(200);
    expect(cancelAfter.body.status).toBe('cancelled');
    await expectLedgerAndNumbering(h, [p.id], 'OQ-62 reversal then cancel');
  });

  it('OQ-62: an application is reversed at most once, and a reversal row is never reversed again (409 INVALID_STATE)', async () => {
    const { p, unit } = await withLots('Reverse Twice');
    const posted = await postInvoice(h, a.admin.accessToken, p.id, adHoc(unit, 5_000));
    const [app] = await sql<{ id: string }>(h, `SELECT id FROM receivables.credit_application WHERE invoice_id = $1`, [
      posted.body.id,
    ]);
    expect((await reverseCredit(h, a.admin.accessToken, p.id, app!.id, { reason: 'First' })).status).toBe(200);
    const twice = await reverseCredit(h, a.admin.accessToken, p.id, app!.id, { reason: 'Second' });
    expect(twice.status).toBe(409);
    expect(twice.body.error.code).toBe('INVALID_STATE');
    const [rev] = await sql<{ id: string }>(h, `SELECT id FROM receivables.credit_application WHERE reverses_id = $1`, [
      app!.id,
    ]);
    const ofReversal = await reverseCredit(h, a.admin.accessToken, p.id, rev!.id, { reason: 'Of a reversal' });
    expect(ofReversal.status).toBe(409);
    expect(ofReversal.body.error.code).toBe('INVALID_STATE');
    await expectLedgerAndNumbering(h, [p.id], 'OQ-62 double reversal');
  });

  it('OQ-62: reversal needs invoice:delete (accountant may, front desk may not), a reason, and is audited', async () => {
    const { p, unit } = await withLots('Reverse Permission');
    const posted = await postInvoice(h, a.admin.accessToken, p.id, adHoc(unit, 5_000));
    const [app] = await sql<{ id: string }>(h, `SELECT id FROM receivables.credit_application WHERE invoice_id = $1`, [
      posted.body.id,
    ]);
    const frontDesk = await createStaff(h, a.admin.accessToken, 'FRONT_DESK', [p.id], 'rcv-fd');
    const denied = await reverseCredit(h, frontDesk.accessToken, p.id, app!.id, { reason: 'Not mine' });
    expect(denied.status).toBe(403);
    const reversals = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.credit_application WHERE reverses_id = $1`,
      [app!.id],
    );
    expect(reversals[0]!.n).toBe('0');
    const missing = await reverseCredit(h, a.admin.accessToken, p.id, app!.id, {});
    expect(missing.status).toBe(400);
    const accountant = await createStaff(h, a.admin.accessToken, 'ACCOUNTANT', [p.id], 'rcv-acc');
    const ok = await reverseCredit(h, accountant.accessToken, p.id, app!.id, { reason: 'Accountant reversal' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const audited = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM audit.audit_log WHERE action = 'receivables.credit.reversed' AND entity_id = $1`,
      [ok.body.id],
    );
    expect(audited[0]!.n).toBe('1');
  });

  it('@isolation OQ-62: a reversal of another tenant is a 404 and a path swap to another property is a 404 with one denial row', async () => {
    const { p, unit } = await withLots('Reverse Isolation');
    const other = await makeOpeningProperty(h, a.admin.accessToken, 'Reverse Other', [
      { code: 'Z-1', status: 'vacant' },
    ]);
    const posted = await postInvoice(h, a.admin.accessToken, p.id, adHoc(unit, 5_000));
    const [app] = await sql<{ id: string }>(h, `SELECT id FROM receivables.credit_application WHERE invoice_id = $1`, [
      posted.body.id,
    ]);
    const foreign = await reverseCredit(h, b.admin.accessToken, p.id, app!.id, { reason: 'Other tenant' });
    expect(foreign.status).toBe(404);
    const before = Number((await denialRows(h, app!.id))[0]!.n);
    const swapped = await reverseCredit(h, a.admin.accessToken, other.id, app!.id, { reason: 'Path swap' });
    expect(swapped.status).toBe(404);
    expect(Number((await denialRows(h, app!.id))[0]!.n) - before).toBe(1);
    await expectLedgerAndNumbering(h, [p.id, other.id], 'OQ-62 isolation');
  });

  it('OQ-62: a replay with the same key returns the first result; the same key with another reason is IDEMPOTENCY_KEY_REUSED', async () => {
    const { p, unit } = await withLots('Reverse Replay');
    const posted = await postInvoice(h, a.admin.accessToken, p.id, adHoc(unit, 5_000));
    const [app] = await sql<{ id: string }>(h, `SELECT id FROM receivables.credit_application WHERE invoice_id = $1`, [
      posted.body.id,
    ]);
    const key = newKey(h);
    const first = await reverseCredit(h, a.admin.accessToken, p.id, app!.id, { reason: 'Same' }, key);
    expect(first.status).toBe(200);
    const replay = await reverseCredit(h, a.admin.accessToken, p.id, app!.id, { reason: 'Same' }, key);
    expect(replay.status).toBe(200);
    expect(replay.body.id).toBe(first.body.id);
    const reused = await reverseCredit(h, a.admin.accessToken, p.id, app!.id, { reason: 'Different' }, key);
    // ADR-0007: the same key with another body is 422 IDEMPOTENCY_KEY_REUSED (as on the invoice routes).
    expect(reused.status).toBe(422);
    expect(reused.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    const rows = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.credit_application WHERE reverses_id = $1`,
      [app!.id],
    );
    expect(rows[0]!.n).toBe('1');
  });
});

describe('@concurrency credit races (ADR-0015 lock order, BR-MNY-04)', () => {
  it('@concurrency BIL-12: two postings racing for one lot never over-apply it, and the balances equal the ledger', async () => {
    const { p, unit, accountId } = await withLots('Race One Lot', [{ date: '2026-01-10', amountMinor: 50_000 }]);
    const rs = await Promise.all([
      postInvoice(h, a.admin.accessToken, p.id, adHoc(unit, 40_000)),
      postInvoice(h, a.admin.accessToken, p.id, adHoc(unit, 40_000)),
    ]);
    for (const r of rs) expect(r.status).toBe(201);
    const applied = await sql<{ n: string }>(
      h,
      `SELECT COALESCE(sum(amount_minor), 0)::text AS n FROM receivables.credit_application WHERE lot_id = (SELECT id FROM receivables.advance_credit WHERE account_id = $1)`,
      [accountId],
    );
    expect(applied[0]!.n).toBe('50000');
    expect((await lotsOf(h, accountId))[0]!.remaining).toBe('0');
    await expectLedgerAndNumbering(h, [p.id], 'race one lot');
  });

  it('@concurrency OQ-62: a reversal racing a posting on the same account leaves consistent balances', async () => {
    const { p, unit } = await withLots('Race Reverse');
    const seed = await postInvoice(h, a.admin.accessToken, p.id, adHoc(unit, 20_000));
    const [app] = await sql<{ id: string }>(h, `SELECT id FROM receivables.credit_application WHERE invoice_id = $1`, [
      seed.body.id,
    ]);
    const rs = await Promise.all([
      reverseCredit(h, a.admin.accessToken, p.id, app!.id, { reason: 'Race' }),
      postInvoice(h, a.admin.accessToken, p.id, adHoc(unit, 15_000)),
    ]);
    expect(rs[0]!.status).toBe(200);
    expect(rs[1]!.status).toBe(201);
    await expectLedgerAndNumbering(h, [p.id], 'race reverse');
  });
});
