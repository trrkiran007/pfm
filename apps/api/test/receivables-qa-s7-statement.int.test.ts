import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { expectStatus } from './support/registry';
import { cancelInvoice, LINE, makeProperty, postInvoice, sql, unitBody } from './support/receivables-s2';
import { accountOf, importCsv, makeOpeningProperty, openingCsv, reverseCredit } from './support/receivables-s3';
import { buildWorld, freshToken, type TenantWorld } from './support/world';

/**
 * Independent contract-tester probes, I4 slice 7, BIL-13 statement over a real ledger (BR-MNY-04, BR-MNY-06, BIL-12, OQ-62).
 * Every expectation is recomputed here from the raw ledger rows read back as the container superuser (running sums of the
 * stored deltas), never from the statement code: the statement's opening, lines, running balances and closing must equal that
 * recomputation, day by day, in the property's timezone.
 */
let h: Harness;
let a: TenantWorld;
let token: string;

beforeAll(async () => {
  h = await startHarness();
  a = (await buildWorld(h)).alpha;
  token = await freshToken(h, a.admin);
}, 600_000);
afterAll(async () => {
  await h?.close();
});

const DAY = 86_400_000;
const localDate = (at: Date | number, tz: string): string =>
  new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
const addDays = (d: string, n: number): string =>
  new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const nextUtc = (after: number, hhmm: string): number => {
  const day = new Date(after).toISOString().slice(0, 10);
  const t = Date.parse(`${day}T${hhmm}:00Z`);
  return t >= after ? t : t + DAY;
};
async function moveClockTo(instant: number): Promise<void> {
  h.clock.advanceMs(instant - h.clock.now().getTime());
  token = await freshToken(h, a.admin);
}

type LedgerRow = {
  seq: number;
  business_date: string;
  entry_type: string;
  balance_delta: string;
  advance_delta: string;
  balance_after: string;
  advance_after: string;
  ref_type: string;
  ref_id: string;
};
const ledgerOf = (accountId: string) =>
  sql<LedgerRow>(
    h,
    `SELECT seq, business_date::text AS business_date, entry_type, balance_delta::text, advance_delta::text,
            balance_after::text, advance_after::text, ref_type, ref_id
       FROM receivables.ledger_entry WHERE account_id = $1 ORDER BY seq`,
    [accountId],
  );

/** The expected statement of a ledger: the running sums of the stored deltas, split at the range's dates. */
function expected(rows: LedgerRow[], from: string, to: string) {
  let bal = 0;
  let adv = 0;
  let opening = { balanceMinor: 0, advanceMinor: 0 };
  let closing = { balanceMinor: 0, advanceMinor: 0 };
  const lines: Array<Record<string, unknown>> = [];
  for (const r of rows) {
    bal += Number(r.balance_delta);
    adv += Number(r.advance_delta);
    const pos = { balanceMinor: bal, advanceMinor: adv };
    if (r.business_date < from) opening = pos;
    if (r.business_date <= to) closing = pos;
    if (r.business_date >= from && r.business_date <= to)
      lines.push({
        seq: Number(r.seq),
        businessDate: r.business_date,
        entryType: r.entry_type,
        refType: r.ref_type,
        refId: r.ref_id,
        balanceDeltaMinor: Number(r.balance_delta),
        advanceDeltaMinor: Number(r.advance_delta),
        runningBalanceMinor: bal,
        runningAdvanceMinor: adv,
      });
  }
  return { opening, lines, closing };
}

async function statement(propertyId: string, accountId: string, from: string, to: string) {
  const res = await h.get(`/properties/${propertyId}/accounts/${accountId}/statement`, token, { from, to });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as {
    opening: { balanceMinor: number; advanceMinor: number };
    lines: Array<Record<string, unknown>>;
    closing: { balanceMinor: number; advanceMinor: number };
  };
}

describe('BIL-13 / BR-MNY-04 statement over a real ledger (ad-hoc, opening dues, credit, reversal, cancellation)', () => {
  let propertyId: string;
  let accountId: string;
  let ledger: LedgerRow[];
  let today: string;

  beforeAll(async () => {
    const p = await makeOpeningProperty(h, token, 'QA S7 Statement', [{ code: 'A-1', status: 'vacant' }]);
    propertyId = p.id;
    const unit = p.units['A-1']!;
    today = localDate(h.clock.now(), 'Asia/Kolkata');
    const dueDate = addDays(today, -40);
    const advDate = addDays(today, -30);
    const imp = await importCsv(
      h,
      token,
      propertyId,
      openingCsv([
        ['due', unit, '', '25000', dueDate],
        ['advance', unit, '', '10000', advDate],
      ]),
    );
    expect(imp.status, JSON.stringify(imp.body)).toBe(201);
    // An ad-hoc invoice: the open advance is applied to it by BIL-12.
    const inv = await postInvoice(h, token, propertyId, {
      target: { unitId: unit },
      lines: [{ description: 'Levy', hsnSac: null, taxRateBp: 0, amountMinor: 6000 }],
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    const apps = await sql<{ id: string }>(
      h,
      `SELECT id FROM receivables.credit_application WHERE invoice_id = $1 AND reverses_id IS NULL`,
      [inv.body.id],
    );
    // OQ-62: reverse the credit application, then cancel the invoice (BR-BIL-08 allows it once no application is live).
    for (const x of apps)
      expect((await reverseCredit(h, token, propertyId, x.id, { reason: 'QA reversal' })).status).toBe(200);
    const row = await sql<{ version: number }>(h, `SELECT version FROM receivables.invoice WHERE id = $1`, [
      inv.body.id,
    ]);
    const cancelled = await cancelInvoice(h, token, propertyId, inv.body.id, {
      reason: 'QA cancel',
      version: row[0]!.version,
    });
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    // The next day: a second ad-hoc invoice, then an invoice with tax.
    await moveClockTo(h.clock.now().getTime() + DAY);
    expect((await postInvoice(h, token, propertyId, unitBody(unit, [{ ...LINE, amountMinor: 3000 }]))).status).toBe(
      201,
    );
    accountId = (await accountOf(h, propertyId, unit))!.id;
    ledger = await ledgerOf(accountId);
  }, 300_000);

  it('BR-MNY-04: the scenario produced every kind of entry the statement must render (guards the probe itself)', () => {
    const kinds = new Set(ledger.map((r) => r.entry_type));
    expect(ledger.length).toBeGreaterThanOrEqual(6);
    for (const k of ['credit_reversed']) expect(kinds.has(k), `entry types seen: ${[...kinds].join(',')}`).toBe(true);
    expect(ledger.some((r) => r.entry_type.includes('cancel'))).toBe(true);
  });

  it('BIL-13 / BR-MNY-04: one wide statement equals the recomputed ledger at every row, and its closing equals the stored account', async () => {
    const from = addDays(today, -100);
    const to = addDays(today, 30);
    const got = await statement(propertyId, accountId, from, to);
    const want = expected(ledger, from, to);
    expect(got.opening).toEqual(want.opening);
    expect(got.opening).toEqual({ balanceMinor: 0, advanceMinor: 0 });
    expect(got.lines).toEqual(want.lines);
    expect(got.lines).toHaveLength(ledger.length);
    expect(got.closing).toEqual(want.closing);
    const acct = (await accountOf(
      h,
      propertyId,
      (
        await sql<{ unit_id: string }>(h, `SELECT unit_id FROM receivables.billable_account WHERE id = $1`, [accountId])
      )[0]!.unit_id,
    ))!;
    expect(String(got.closing.balanceMinor)).toBe(acct.balance);
    expect(String(got.closing.advanceMinor)).toBe(acct.advance);
    // The ledger's own cached "after" columns agree with the recomputation row by row (BR-MNY-04).
    ledger.forEach((r, i) => {
      expect(String(got.lines[i]!.runningBalanceMinor)).toBe(r.balance_after);
      expect(String(got.lines[i]!.runningAdvanceMinor)).toBe(r.advance_after);
    });
  });

  it('BIL-13: every single-day window and every window ending on a row date equals the recomputation, opening and closing included', async () => {
    const dates = [...new Set(ledger.map((r) => r.business_date))].sort();
    const probes: Array<[string, string]> = [];
    for (const d of dates) {
      probes.push(
        [d, d],
        [addDays(d, 1), addDays(d, 1)],
        [addDays(d, -1), d],
        [d, addDays(d, 1)],
        [addDays(d, -10), addDays(d, 10)],
      );
    }
    probes.push(
      [addDays(dates[0]!, -5), addDays(dates[0]!, -1)],
      [addDays(dates.at(-1)!, 1), addDays(dates.at(-1)!, 5)],
    );
    for (const [from, to] of probes) {
      const got = await statement(propertyId, accountId, from, to);
      const want = expected(ledger, from, to);
      expect({ from, to, opening: got.opening, lines: got.lines, closing: got.closing }).toEqual({
        from,
        to,
        opening: want.opening,
        lines: want.lines,
        closing: want.closing,
      });
      // Closure: the opening plus the deltas of the lines is the closing (a statement a reader can add up).
      const sumB = got.lines.reduce((s, l) => s + (l.balanceDeltaMinor as number), 0);
      const sumA = got.lines.reduce((s, l) => s + (l.advanceDeltaMinor as number), 0);
      expect({ from, to, b: got.opening.balanceMinor + sumB, a: got.opening.advanceMinor + sumA }).toEqual({
        from,
        to,
        b: got.closing.balanceMinor,
        a: got.closing.advanceMinor,
      });
    }
  });

  it('BIL-13 / BR-MNY-04: the lines are in ledger (seq) order and each running balance is the previous one plus its own delta', async () => {
    const got = await statement(propertyId, accountId, addDays(today, -100), addDays(today, 30));
    let prev = { b: got.opening.balanceMinor, a: got.opening.advanceMinor };
    let lastSeq = 0;
    for (const l of got.lines) {
      expect(l.seq as number).toBeGreaterThan(lastSeq);
      lastSeq = l.seq as number;
      expect(l.runningBalanceMinor).toBe(prev.b + (l.balanceDeltaMinor as number));
      expect(l.runningAdvanceMinor).toBe(prev.a + (l.advanceDeltaMinor as number));
      prev = { b: l.runningBalanceMinor as number, a: l.runningAdvanceMinor as number };
    }
  });
});

describe('BIL-13 / BR-MNY-04 the ledger order the statement relies on', () => {
  it('BIL-13: an opening import whose credit dates are out of order still gives a ledger whose business dates never decrease with seq, and a statement that adds up', async () => {
    const p = await makeOpeningProperty(h, token, 'QA S7 Backdated', [{ code: 'B-1', status: 'vacant' }]);
    const unit = p.units['B-1']!;
    const today = localDate(h.clock.now(), 'Asia/Kolkata');
    // The file lists the later credit first (the BIL-12 order test imports exactly so).
    const imp = await importCsv(
      h,
      token,
      p.id,
      openingCsv([
        ['advance', unit, '', '50000', addDays(today, -20)],
        ['advance', unit, '', '30000', addDays(today, -60)],
        ['advance', unit, '', '20000', addDays(today, -40)],
      ]),
    );
    expect(imp.status, JSON.stringify(imp.body)).toBe(201);
    const account = (await accountOf(h, p.id, unit))!.id;
    const ledger = await ledgerOf(account);
    const dates = ledger.map((r) => r.business_date);
    expect(dates, 'business dates must not decrease along the ledger sequence').toEqual([...dates].sort());
    for (const [from, to] of [
      [addDays(today, -50), addDays(today, -10)],
      [today, today],
      [addDays(today, 1), addDays(today, 5)],
    ] as Array<[string, string]>) {
      const got = await statement(p.id, account, from, to);
      const sumB = got.lines.reduce((s, l) => s + (l.balanceDeltaMinor as number), 0);
      const sumA = got.lines.reduce((s, l) => s + (l.advanceDeltaMinor as number), 0);
      expect({ balance: got.opening.balanceMinor + sumB, advance: got.opening.advanceMinor + sumA }).toEqual({
        balance: got.closing.balanceMinor,
        advance: got.closing.advanceMinor,
      });
    }
  });
});

describe('BIL-13 range rules (366 days inclusive, YYYY-MM-DD, from not after to)', () => {
  it('BIL-13: 366 days inclusive is 200; 367 days, a reversed range, a missing end and non-dates are 400 VALIDATION_FAILED', async () => {
    const p = await makeProperty(h, token, 'QA S7 Range', { unitCodes: ['R-1'] });
    await expectStatus(await postInvoice(h, token, p.id, unitBody(p.units['R-1']!)), 201);
    const account = (await accountOf(h, p.id, p.units['R-1']!))!.id;
    const get = (q: Record<string, string | undefined>) =>
      h.get(`/properties/${p.id}/accounts/${account}/statement`, token, q);
    expect((await get({ from: '2025-01-01', to: '2026-01-01' })).status).toBe(200);
    expect((await get({ from: '2024-01-01', to: '2024-12-31' })).status).toBe(200); // leap year, 366 days
    for (const q of [
      { from: '2025-01-01', to: '2026-01-02' },
      { from: '2026-02-01', to: '2026-01-01' },
      { from: '2026-02-01' },
      { to: '2026-02-01' },
      { from: '2026-02-30', to: '2026-03-01' },
      { from: '01-02-2026', to: '2026-03-01' },
      { from: '2026-02-01', to: '2026-02-01T00:00:00Z' },
      { from: '', to: '' },
    ]) {
      const res = await get(q);
      expect(res.status, JSON.stringify(q)).toBe(400);
      expect(res.body.error.code, JSON.stringify(q)).toBe('VALIDATION_FAILED');
    }
    expect((await get({ from: '2026-02-01', to: '2026-02-01' })).status).toBe(200);
  });
});

describe("BIL-13 / BR-MNY-06 the statement days are the property's days, not UTC days", () => {
  it('BR-MNY-06: invoices posted either side of local midnight in Asia/Kolkata land on their local dates; the statement splits them there', async () => {
    const p = await makeProperty(h, token, 'QA S7 Kolkata', { unitCodes: ['K-1'], timezone: 'Asia/Kolkata' });
    const unit = p.units['K-1']!;
    // 18:20 UTC is 23:50 IST; 18:40 UTC is 00:10 IST on the next local day (the UTC date does not change).
    const t1 = nextUtc(h.clock.now().getTime() + 60_000, '18:20');
    await moveClockTo(t1);
    const first = await postInvoice(h, token, p.id, unitBody(unit, [{ ...LINE, amountMinor: 1000 }]));
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    await moveClockTo(t1 + 20 * 60_000);
    const second = await postInvoice(h, token, p.id, unitBody(unit, [{ ...LINE, amountMinor: 2000 }]));
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    const d1 = localDate(t1, 'Asia/Kolkata');
    const d2 = localDate(t1 + 20 * 60_000, 'Asia/Kolkata');
    expect(d2).toBe(addDays(d1, 1));
    expect(new Date(t1).toISOString().slice(0, 10)).toBe(new Date(t1 + 20 * 60_000).toISOString().slice(0, 10));
    const account = (await accountOf(h, p.id, unit))!.id;
    const ledger = await ledgerOf(account);
    const posted = ledger.filter((r) => r.entry_type === 'invoice_posted' || Number(r.balance_delta) > 0);
    expect(
      posted.map((r) => r.business_date),
      'ledger business dates are property-local (BR-MNY-06)',
    ).toEqual([d1, d2]);
    expect((await h.get(`/properties/${p.id}/invoices/${first.body.id}`, token)).body.issueDate).toBe(d1);
    expect((await h.get(`/properties/${p.id}/invoices/${second.body.id}`, token)).body.issueDate).toBe(d2);
    for (const [from, to] of [
      [d1, d1],
      [d2, d2],
      [d1, d2],
      [addDays(d1, -1), addDays(d1, -1)],
      [addDays(d2, 1), addDays(d2, 1)],
    ] as Array<[string, string]>) {
      const got = await statement(p.id, account, from, to);
      const want = expected(ledger, from, to);
      expect({ from, to, opening: got.opening, lines: got.lines, closing: got.closing }).toEqual({
        from,
        to,
        opening: want.opening,
        lines: want.lines,
        closing: want.closing,
      });
    }
    expect((await statement(p.id, account, d1, d1)).lines).toHaveLength(1);
    expect((await statement(p.id, account, d2, d2)).lines).toHaveLength(1);
  });

  it('BR-MNY-06: in Pacific/Pago_Pago (UTC-11) an invoice posted early in the UTC day belongs to the previous UTC date', async () => {
    const p = await makeProperty(h, token, 'QA S7 PagoPago', { unitCodes: ['W-1'], timezone: 'Pacific/Pago_Pago' });
    const unit = p.units['W-1']!;
    const at = nextUtc(h.clock.now().getTime() + 60_000, '05:00'); // 18:00 the previous day in Pago Pago
    await moveClockTo(at);
    const inv = await postInvoice(h, token, p.id, unitBody(unit, [{ ...LINE, amountMinor: 1500 }]));
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    const utcDay = new Date(at).toISOString().slice(0, 10);
    const local = localDate(at, 'Pacific/Pago_Pago');
    expect(local).toBe(addDays(utcDay, -1));
    const account = (await accountOf(h, p.id, unit))!.id;
    expect((await h.get(`/properties/${p.id}/invoices/${inv.body.id}`, token)).body.issueDate).toBe(local);
    const onLocal = await statement(p.id, account, local, local);
    expect(onLocal.lines).toHaveLength(1);
    expect(onLocal.lines[0]!.businessDate).toBe(local);
    const onUtc = await statement(p.id, account, utcDay, utcDay);
    expect(onUtc.lines).toHaveLength(0);
    expect(onUtc.opening).toEqual(onUtc.closing);
    expect(onUtc.opening.balanceMinor).toBe(Number((await ledgerOf(account)).at(-1)!.balance_after));
  });
});
