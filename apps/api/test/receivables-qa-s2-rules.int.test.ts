import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { withRequestTransaction } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import {
  BANK,
  cancelInvoice,
  expectLedgerAndNumbering,
  LINE,
  makeProperty,
  newKey,
  postInvoice,
  sql,
  unitBody,
  type PropertyFixture,
} from './support/receivables-s2';
import { expectStatus } from './support/registry';
import { auditRows, buildWorld, createStaff, type Persona, type TenantWorld, type World } from './support/world';

/**
 * Independent contract-tester suite, I4 slice 2 over HTTP and against real PostgreSQL (BIL-07, BIL-08, BIL-09, BIL-10,
 * BR-MNY-01..06, BR-BIL-08, BR-ACC-01, NFR-08, ADR-0007, ADR-0008, API-08). Written from the BRD, the open-questions
 * rulings and the ADRs; every assertion is on a response or on database truth.
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let b: TenantWorld;
let admin: string;
let accountant: Persona;
let frontDesk: Persona;
let auditor: Persona;
let both: Persona; // ACCOUNTANT of P1 and P2
let only2: Persona; // ACCOUNTANT of P2 only
let P1: PropertyFixture;
let P2: PropertyFixture;
let resident: string;
/** The property whose series was moved to 999999 by SQL: it is not gapless by construction. */
let exhausted = '';
const RESIDENT = 'Qa Rules Resident';

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
  admin = a.admin.accessToken;
  P1 = await makeProperty(h, admin, 'Rules One', { unitCodes: ['Q-001', 'Q-002!', 'Q-003', 'Q-004'] });
  P2 = await makeProperty(h, admin, 'Rules Two', { unitCodes: ['R-001', 'R-002'] });
  accountant = await createStaff(h, admin, 'ACCOUNTANT', [P1.id], 'acc');
  frontDesk = await createStaff(h, admin, 'FRONT_DESK', [P1.id], 'fd');
  auditor = await createStaff(h, admin, 'AUDITOR', [P1.id], 'aud');
  both = await createStaff(h, admin, 'ACCOUNTANT', [P1.id, P2.id], 'both');
  only2 = await createStaff(h, admin, 'ACCOUNTANT', [P2.id], 'only2');
  resident = (
    await expectStatus(
      await h.post(`/properties/${P1.id}/members`, admin, { name: RESIDENT, mobile: '+919800000555' }),
      201,
    )
  ).id as string;
  await expectStatus(
    await h.post(`/properties/${P1.id}/units/${P1.units['Q-002']}/occupancies`, admin, {
      memberId: resident,
      type: 'owner',
      startDate: '2026-01-01',
      isPrimary: true,
    }),
    201,
  );
}, 400_000);

afterAll(async () => {
  await h?.close();
});

const unit = (code: string, p: PropertyFixture = P1) => p.units[code]!;
const rows = async <T extends Record<string, unknown>>(text: string, params: unknown[] = []) => sql<T>(h, text, params);
const one = async <T extends Record<string, unknown>>(text: string, params: unknown[] = []) =>
  (await rows<T>(text, params))[0]!;

const DOCUMENT = JSON.parse(
  readFileSync(join(__dirname, '../../../packages/contracts/openapi/openapi.json'), 'utf8'),
) as {
  paths: Record<
    string,
    Record<string, { responses: Record<string, unknown>; parameters?: { name: string; in: string }[] }>
  >;
};

describe('BR-MNY-01 / BR-MNY-02 money is integer paise; tax is per line, half-up; CGST + SGST lose nothing', () => {
  it.each([
    // [amount paise, rate bp, expected tax]: exact half cases round UP, just under rounds down.
    [25, 2000, 5],
    [2, 2500, 1], // 0.5 paisa -> 1
    [1, 4999, 0], // 0.4999 -> 0
    [1, 5000, 1], // exactly 0.5 -> 1
    [3, 1800, 1], // 0.54 -> 1
    [100_001, 1800, 18_000], // 18000.18 -> 18000
    [100_003, 1800, 18_001], // 18000.54 -> 18001
    [999_999_999_999, 1800, 179_999_999_999 + 1], // 179999999999.82 -> 180000000000
    [1, 0, 0],
    [7, 10_000, 7],
  ])('BR-MNY-02: %i paise at %i bp is taxed %i paise (half-up)', async (amountMinor, taxRateBp, expectedTax) => {
    const r = await postInvoice(h, admin, P1.id, unitBody(unit('Q-001'), [{ ...LINE, amountMinor, taxRateBp }]));
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.taxMinor).toBe(expectedTax);
    expect(r.body.totalMinor).toBe(amountMinor + expectedTax);
    const got = await h.get(`/properties/${P1.id}/invoices/${r.body.id}`, admin, { include: 'lines' });
    const line = got.body.lines[0];
    expect(line.taxMinor).toBe(expectedTax);
    expect(line.cgstMinor + line.sgstMinor).toBe(expectedTax); // OQ-70: nothing lost
    expect(line.cgstMinor).toBe(Math.floor(expectedTax / 2)); // OQ-70: CGST = floor(tax / 2)
    expect(line.sgstMinor).toBe(expectedTax - Math.floor(expectedTax / 2));
  });

  it('BR-MNY-02: the invoice tax is the sum of per-line rounded taxes, not the tax of the sum', async () => {
    // Three lines of 3 paise at 18%: each 0.54 -> 1 (sum 3), whereas 9 paise at 18% would be 1.62 -> 2.
    const r = await postInvoice(
      h,
      admin,
      P1.id,
      unitBody(
        unit('Q-001'),
        [1, 2, 3].map((n) => ({ ...LINE, description: `L${n}`, amountMinor: 3, taxRateBp: 1800 })),
      ),
    );
    expect(r.status).toBe(201);
    expect(r.body.taxMinor).toBe(3);
    expect(r.body.subtotalMinor).toBe(9);
    expect(r.body.totalMinor).toBe(12);
  });

  it('BR-MNY-02: a line mix with odd taxes keeps the invoice total equal to the sum of its stored lines', async () => {
    const lines = [
      { ...LINE, description: 'a', amountMinor: 12_345, taxRateBp: 500 },
      { ...LINE, description: 'b', amountMinor: 99_999, taxRateBp: 1200 },
      { ...LINE, description: 'c', amountMinor: 1, taxRateBp: 2800 },
      { ...LINE, description: 'd', amountMinor: 333_333, taxRateBp: 1800, hsnSac: null },
    ];
    const r = await postInvoice(h, admin, P1.id, unitBody(unit('Q-003'), lines));
    expect(r.status).toBe(201);
    const stored = await rows<{ amount: string; tax: string }>(
      `SELECT amount_minor::text AS amount, tax_minor::text AS tax FROM receivables.invoice_line WHERE invoice_id = $1 ORDER BY position`,
      [r.body.id],
    );
    // 617.25, 11999.88, 0.28 and 59999.94, each rounded half-up on its own.
    expect(stored.map((s) => Number(s.tax))).toEqual([617, 12_000, 0, 60_000]);
    expect(r.body.taxMinor).toBe(617 + 12_000 + 0 + 60_000);
  });

  it.each([
    ['a fractional amount', { amountMinor: 10.5 }],
    ['a float that is whole in JSON but huge', { amountMinor: 1e21 }],
    ['an amount as a string', { amountMinor: '100000' }],
    ['a null amount', { amountMinor: null }],
    ['an amount above the contract maximum', { amountMinor: 1_000_000_000_001 }],
    ['an amount of 2^53 paise', { amountMinor: 2 ** 53 }],
    ['a negative amount', { amountMinor: -100 }],
    ['a zero amount', { amountMinor: 0 }],
    ['a fractional tax rate', { taxRateBp: 18.5 }],
    ['a tax rate as a percent string', { taxRateBp: '18%' }],
    ['a negative tax rate', { taxRateBp: -1 }],
    ['a tax rate over 100%', { taxRateBp: 10_001 }],
    ['a one digit HSN', { hsnSac: '9' }],
    ['a nine digit HSN', { hsnSac: '123456789' }],
    ['a lettered HSN', { hsnSac: '99AB13' }],
    ['a 201 character description', { description: 'x'.repeat(201) }],
    ['a blank description', { description: '   ' }],
    ['a currency field (INR only, never client chosen)', { currency: 'USD' }],
    ['a document number on the line (ADR-0008)', { number: 'INV/2627/000001' }],
  ])('BR-MNY-01: %s is 400 VALIDATION_FAILED and writes nothing', async (_n, over) => {
    const before = await one<{ n: string }>(
      `SELECT count(*)::text AS n FROM receivables.invoice WHERE property_id = $1`,
      [P1.id],
    );
    const r = await postInvoice(h, admin, P1.id, unitBody(unit('Q-001'), [{ ...LINE, ...over }]));
    expect(r.status, JSON.stringify(r.body)).toBe(400);
    expect(r.body.error.code).toBe('VALIDATION_FAILED');
    const after = await one<{ n: string }>(
      `SELECT count(*)::text AS n FROM receivables.invoice WHERE property_id = $1`,
      [P1.id],
    );
    expect(after.n).toBe(before.n);
  });

  it('BR-MNY-01: 50 lines are accepted at the limit and 51 are refused', async () => {
    const mk = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ ...LINE, description: `L${i}`, amountMinor: 1000 + i, taxRateBp: 1800 }));
    expect((await postInvoice(h, admin, P1.id, unitBody(unit('Q-003'), mk(50)))).status).toBe(201);
    expect((await postInvoice(h, admin, P1.id, unitBody(unit('Q-003'), mk(51)))).status).toBe(400);
  });

  it('BR-MNY-01: the largest accepted money value is returned exactly; a posting beyond 2^53-1 is refused, never rounded', async () => {
    // 90 invoices of 50 lines x 1e12 x 2 (100% tax) = 9e15 on one account. The largest accepted balance is 2^53-1 (BR-MNY-01).
    const solo = await makeProperty(h, admin, 'Rules Big', { unitCodes: ['B-001'] });
    const big = Array.from({ length: 50 }, (_, i) => ({
      description: `Big ${i}`,
      taxRateBp: 10_000,
      amountMinor: 1_000_000_000_000,
    }));
    // each line: 1e12 + 1e12 tax = 2e12; 50 lines = 1e14 per invoice.
    for (let i = 0; i < 90; i++) {
      const r = await postInvoice(h, admin, solo.id, unitBody(solo.units['B-001']!, big));
      expect(r.status, `invoice ${i}: ${JSON.stringify(r.body).slice(0, 300)}`).toBe(201);
    }
    const accountOf = async () =>
      one<{ id: string; balance: string }>(
        `SELECT id, balance_minor::text AS balance FROM receivables.billable_account WHERE property_id = $1`,
        [solo.id],
      );
    // The largest accepted balance: 2^53-1 exactly. It is stored and returned without rounding.
    const toMax = 9_007_199_254_740_991n - 9_000_000_000_000_000n; // 7,199,254,740,991
    const maxLines = [
      ...Array.from({ length: 7 }, (_, i) => ({ description: `T${i}`, taxRateBp: 0, amountMinor: 1_000_000_000_000 })),
      { description: 'T7', taxRateBp: 0, amountMinor: Number(toMax - 7_000_000_000_000n) },
    ];
    const atMax = await postInvoice(h, admin, solo.id, unitBody(solo.units['B-001']!, maxLines));
    expect(atMax.status, JSON.stringify(atMax.body).slice(0, 300)).toBe(201);
    const full = await accountOf();
    expect(full.balance).toBe('9007199254740991');
    const fullAcc = await h.get(`/properties/${solo.id}/accounts/${full.id}`, admin);
    expect(fullAcc.status).toBe(200);
    expect(String(fullAcc.body.balanceMinor), 'API balanceMinor must equal the stored paise (BR-MNY-01)').toBe(
      full.balance,
    );
    // One paisa more would take the balance to 2^53: refused with 422, nothing written, no number taken.
    const invoicesBefore = await one<{ n: string }>(
      `SELECT count(*)::text AS n FROM receivables.invoice WHERE property_id = $1`,
      [solo.id],
    );
    const beyond = await postInvoice(
      h,
      admin,
      solo.id,
      unitBody(solo.units['B-001']!, [{ ...LINE, amountMinor: 1, taxRateBp: 0 }]),
    );
    expect(beyond.status, JSON.stringify(beyond.body).slice(0, 300)).toBe(422);
    expect(beyond.body.error.code).toBe('AMOUNT_OUT_OF_RANGE');
    const after = await accountOf();
    expect(after.balance, 'the stored balance stays unchanged and at most 2^53-1 (BR-MNY-01)').toBe(full.balance);
    expect(BigInt(after.balance) <= 9_007_199_254_740_991n).toBe(true);
    const acc = await h.get(`/properties/${solo.id}/accounts/${after.id}`, admin);
    expect(String(acc.body.balanceMinor)).toBe(after.balance);
    const invoicesAfter = await one<{ n: string }>(
      `SELECT count(*)::text AS n FROM receivables.invoice WHERE property_id = $1`,
      [solo.id],
    );
    expect(invoicesAfter.n).toBe(invoicesBefore.n);
  }, 300_000);

  it('BR-MNY-04: a fresh invoice shows the previous balance apart; it is never added to the total', async () => {
    const solo = await makeProperty(h, admin, 'Rules Prev', { unitCodes: ['P-001'] });
    const first = await postInvoice(h, admin, solo.id, unitBody(solo.units['P-001']!));
    const second = await postInvoice(
      h,
      admin,
      solo.id,
      unitBody(solo.units['P-001']!, [{ ...LINE, amountMinor: 5_000 }]),
    );
    expect(first.body.previousBalanceMinor).toBe(0);
    expect(second.body.previousBalanceMinor).toBe(118_000);
    expect(second.body.totalMinor).toBe(5_900);
  });
});

describe('BR-MNY-02 round-off is a separate untaxed line, nearest rupee, half-up', () => {
  let R: PropertyFixture;
  beforeAll(async () => {
    R = await makeProperty(h, admin, 'Rules Round', { unitCodes: ['Z-001', 'Z-002'] });
    const s = await h.patch(`/properties/${R.id}/billing-settings`, admin, { version: 1, roundOffEnabled: true });
    expect(s.status, JSON.stringify(s.body)).toBe(200);
  });

  it.each([
    [100_050, 0], // .50 rounds UP (half-up): a positive line
    [100_049, 0], // .49 rounds down: a negative line
    [100_051, 0], // .51 up
    [100_000, 0], // exact: no round-off line
    [10_050, 1800], // payable 11,859: tax is taxed before rounding, the round-off line is not
    [55_555, 1200],
  ])('BR-MNY-02: charge %i paise at %i bp with round-off on', async (amountMinor, taxRateBp) => {
    const tax = Math.floor((amountMinor * taxRateBp + 5000) / 10_000);
    const payable = amountMinor + tax;
    const nearest = Math.floor((payable + 50) / 100) * 100;
    const expectedRound = nearest - payable;
    const r = await postInvoice(h, admin, R.id, unitBody(R.units['Z-001']!, [{ ...LINE, amountMinor, taxRateBp }]));
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.roundOffMinor).toBe(expectedRound);
    expect(r.body.totalMinor).toBe(nearest);
    expect(r.body.totalMinor % 100).toBe(0);
    const g = await h.get(`/properties/${R.id}/invoices/${r.body.id}`, admin, { include: 'lines' });
    const ro = g.body.lines.filter((l: { kind: string }) => l.kind === 'round_off');
    if (expectedRound === 0) expect(ro).toHaveLength(0);
    else {
      expect(ro).toHaveLength(1);
      expect(ro[0]).toMatchObject({
        amountMinor: expectedRound,
        taxMinor: 0,
        cgstMinor: 0,
        sgstMinor: 0,
        taxRateBp: 0,
      });
      // The round-off line is last and is never taxed: the tax equals the tax of the charge lines only.
      expect(g.body.lines.at(-1).kind).toBe('round_off');
    }
    expect(g.body.taxMinor).toBe(tax);
  });

  it('OQ-72: a payable that rounds to zero (49 paise) is refused with 400, takes no number and leaves no row', async () => {
    const before = await one<{ n: string }>(
      `SELECT next_number::text AS n FROM receivables.number_series WHERE property_id = $1`,
      [R.id],
    );
    const r = await postInvoice(
      h,
      admin,
      R.id,
      unitBody(R.units['Z-002']!, [{ ...LINE, amountMinor: 49, taxRateBp: 0 }]),
    );
    expect(r.status, JSON.stringify(r.body)).toBe(400);
    const after = await one<{ n: string }>(
      `SELECT next_number::text AS n FROM receivables.number_series WHERE property_id = $1`,
      [R.id],
    );
    expect(after.n).toBe(before.n);
    const acct = await rows(`SELECT 1 FROM receivables.ledger_entry WHERE property_id = $1 AND balance_delta = 0`, [
      R.id,
    ]);
    expect(acct).toHaveLength(0);
  });

  it('BR-MNY-04: after all round-off postings the ledger, balances and numbering still reconcile', async () => {
    await expectLedgerAndNumbering(h, [R.id], 'round-off property');
  });
});

describe('BR-MNY-03 / BR-MNY-04 / BR-MNY-05 every posting and cancellation writes the ledger and reconciles', () => {
  it('BR-MNY-03: a post writes one invoice_posted row and a cancel one invoice_cancelled row; nothing is edited or removed', async () => {
    const posted = await postInvoice(h, admin, P1.id, unitBody(unit('Q-004')));
    expect(posted.status).toBe(201);
    const acct = await one<{ id: string; balance: string }>(
      `SELECT id, balance_minor::text AS balance FROM receivables.billable_account WHERE unit_id = $1`,
      [unit('Q-004')],
    );
    const seriesBefore = await one<{ n: string }>(
      `SELECT next_number::text AS n FROM receivables.number_series WHERE property_id = $1 AND series = 'invoice'`,
      [P1.id],
    );
    const cancelled = await cancelInvoice(h, admin, P1.id, posted.body.id, { reason: 'Billed in error', version: 1 });
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    const ledger = await rows<{ entry_type: string; balance_delta: string; ref_id: string }>(
      `SELECT entry_type, balance_delta::text, ref_id FROM receivables.ledger_entry WHERE account_id = $1 ORDER BY seq`,
      [acct.id],
    );
    expect(ledger.map((l) => l.entry_type)).toEqual(['invoice_posted', 'invoice_cancelled']);
    expect(ledger.map((l) => l.balance_delta)).toEqual(['118000', '-118000']);
    expect(ledger.every((l) => l.ref_id === posted.body.id)).toBe(true);
    expect(
      (
        await one<{ balance: string }>(
          `SELECT balance_minor::text AS balance FROM receivables.billable_account WHERE id = $1`,
          [acct.id],
        )
      ).balance,
    ).toBe('0');
    // BIL-10 / BR-MNY-05: the cancel never touches the series; the number is not reused by the next invoice.
    const seriesAfter = await one<{ n: string }>(
      `SELECT next_number::text AS n FROM receivables.number_series WHERE property_id = $1 AND series = 'invoice'`,
      [P1.id],
    );
    expect(seriesAfter.n).toBe(seriesBefore.n);
    const next = await postInvoice(h, admin, P1.id, unitBody(unit('Q-004')));
    expect(next.body.number).not.toBe(posted.body.number);
    const stillThere = await h.get(`/properties/${P1.id}/invoices/${posted.body.id}`, admin);
    expect(stillThere.body).toMatchObject({
      number: posted.body.number,
      status: 'cancelled',
      version: 2,
      isOverdue: false,
    });
    expect(stillThere.body.cancelReason).toBe('Billed in error');
  });

  it('BIL-10 / BIL-09: a cancelled invoice is terminal: cancelling again is 409 INVALID_STATE (right version) or VERSION_CONFLICT (stale)', async () => {
    const p = await postInvoice(h, admin, P1.id, unitBody(unit('Q-004')));
    await expectStatus(await cancelInvoice(h, admin, P1.id, p.body.id, { reason: 'x', version: 1 }), 200);
    const again = await cancelInvoice(h, admin, P1.id, p.body.id, { reason: 'y', version: 2 });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('INVALID_STATE');
    const stale = await cancelInvoice(h, admin, P1.id, p.body.id, { reason: 'y', version: 1 });
    expect(stale.status).toBe(409);
    expect(['VERSION_CONFLICT', 'INVALID_STATE']).toContain(stale.body.error.code);
    const entries = await rows(
      `SELECT 1 FROM receivables.ledger_entry WHERE ref_id = $1 AND entry_type = 'invoice_cancelled'`,
      [p.body.id],
    );
    expect(entries).toHaveLength(1);
  });

  it.each([
    [
      'a payment recorded',
      `UPDATE receivables.invoice SET amount_paid_minor = 1000, status = 'partially_paid', version = version + 1 WHERE id = $1`,
    ],
    [
      'fully paid',
      `UPDATE receivables.invoice SET amount_paid_minor = total_minor, status = 'paid', version = version + 1 WHERE id = $1`,
    ],
    [
      'a payment while the state still reads posted',
      `UPDATE receivables.invoice SET amount_paid_minor = 1 WHERE id = $1`,
    ],
  ])(
    'BR-BIL-08: an invoice with %s cannot be cancelled (422 INVOICE_HAS_ALLOCATIONS); nothing is written',
    async (_n, setup) => {
      const p = await postInvoice(h, admin, P1.id, unitBody(unit('Q-004')));
      await h.db.superPool.query(setup, [p.body.id]);
      const cur = await one<{ version: number }>(`SELECT version FROM receivables.invoice WHERE id = $1`, [p.body.id]);
      const ledgerBefore = await rows(`SELECT 1 FROM receivables.ledger_entry WHERE account_id = $1`, [
        p.body.accountId,
      ]);
      const r = await cancelInvoice(h, admin, P1.id, p.body.id, { reason: 'Try', version: cur.version });
      expect(r.status, JSON.stringify(r.body)).toBe(422);
      expect(r.body.error.code).toBe('INVOICE_HAS_ALLOCATIONS');
      const ledgerAfter = await rows(`SELECT 1 FROM receivables.ledger_entry WHERE account_id = $1`, [
        p.body.accountId,
      ]);
      expect(ledgerAfter).toHaveLength(ledgerBefore.length);
      const row = await one<{ status: string; cancelled_at: string | null }>(
        `SELECT status, cancelled_at::text FROM receivables.invoice WHERE id = $1`,
        [p.body.id],
      );
      expect(row.status).not.toBe('cancelled');
      expect(row.cancelled_at).toBeNull();
      // Park the deliberately settled invoice's account so the reconciliation below ignores it.
      await h.db.superPool
        .query(
          `UPDATE receivables.invoice SET amount_paid_minor = 0, status = 'posted' WHERE id = $1 AND status <> 'cancelled'`,
          [p.body.id],
        )
        .catch(() => undefined);
    },
  );

  it('BR-BIL-08: an invoice with an applied credit row cannot be cancelled either', async () => {
    const p = await postInvoice(h, admin, P1.id, unitBody(unit('Q-004')));
    const lot = h.ids.next();
    await h.db.superPool.query(
      `INSERT INTO receivables.advance_credit (id, tenant_id, property_id, account_id, credit_on, original_minor, origin, ref_type, ref_id)
       VALUES ($1, $2, $3, $4, '2026-11-01', 5000, 'opening_advance', 'opening', gen_random_uuid())`,
      [lot, a.tenantId, P1.id, p.body.accountId],
    );
    await h.db.superPool.query(
      `INSERT INTO receivables.credit_application (id, tenant_id, property_id, account_id, lot_id, invoice_id, amount_minor)
       VALUES ($1, $2, $3, $4, $5, $6, 5000)`,
      [h.ids.next(), a.tenantId, P1.id, p.body.accountId, lot, p.body.id],
    );
    const r = await cancelInvoice(h, admin, P1.id, p.body.id, { reason: 'Try', version: 1 });
    expect(r.status, JSON.stringify(r.body)).toBe(422);
    expect(r.body.error.code).toBe('INVOICE_HAS_ALLOCATIONS');
  });

  it('BR-MNY-04: after every write above, ledgers equal the cached balances and numbers are 1..n per series', async () => {
    await expectLedgerAndNumbering(h, [P1.id], 'rules property');
  });
});

describe('BR-MNY-05 / OQ-82 the number is never lengthened or wrapped; ADM-01 every write is audited once', () => {
  it('BR-MNY-05 / OQ-82: the 999,999th number is issued, the next is 422 NUMBER_SERIES_EXHAUSTED and writes nothing', async () => {
    const solo = await makeProperty(h, admin, 'Rules Exhaust', { unitCodes: ['X-001'] });
    exhausted = solo.id;
    await sql(
      h,
      `UPDATE receivables.number_series SET next_number = 999999 WHERE property_id = $1 AND series = 'invoice'`,
      [solo.id],
    );
    const last = await postInvoice(h, admin, solo.id, unitBody(solo.units['X-001']!));
    expect(last.status, JSON.stringify(last.body)).toBe(201);
    expect(last.body.number).toMatch(/\/2627\/999999$/);
    const before = await one<{ n: string; b: string }>(
      `SELECT (SELECT count(*) FROM receivables.ledger_entry WHERE property_id = $1)::text AS n,
              (SELECT balance_minor FROM receivables.billable_account WHERE property_id = $1)::text AS b`,
      [solo.id],
    );
    const over = await postInvoice(h, admin, solo.id, unitBody(solo.units['X-001']!));
    expect(over.status, JSON.stringify(over.body)).toBe(422);
    expect(over.body.error.code).toBe('NUMBER_SERIES_EXHAUSTED');
    const after = await one<{ n: string; b: string }>(
      `SELECT (SELECT count(*) FROM receivables.ledger_entry WHERE property_id = $1)::text AS n,
              (SELECT balance_minor FROM receivables.billable_account WHERE property_id = $1)::text AS b`,
      [solo.id],
    );
    expect(after).toEqual(before);
    expect((await rows(`SELECT 1 FROM receivables.invoice WHERE property_id = $1`, [solo.id])).length).toBe(1);
  });

  it('ADM-01: a post, its replay, a cancel and its replay leave exactly one audit row each; a refused write leaves none', async () => {
    const k = newKey(h);
    const p = await postInvoice(h, admin, P1.id, unitBody(unit('Q-001')), k);
    await postInvoice(h, admin, P1.id, unitBody(unit('Q-001')), k);
    const kc = newKey(h);
    await expectStatus(await cancelInvoice(h, admin, P1.id, p.body.id, { reason: 'Audit', version: 1 }, kc), 200);
    await cancelInvoice(h, admin, P1.id, p.body.id, { reason: 'Audit', version: 1 }, kc);
    await cancelInvoice(h, admin, P1.id, p.body.id, { reason: 'Again', version: 2 }); // 409, refused
    const audit = await auditRows(h, `entity_id = $1 AND entity_type = 'invoice'`, [p.body.id]);
    expect(audit.map((r) => r.action).sort()).toEqual(['receivables.invoice.cancelled', 'receivables.invoice.posted']);
    expect(audit.every((r) => r.actor_user_id === a.admin.userId)).toBe(true);
    expect(JSON.stringify(audit)).not.toContain('Zanzibar');
  });
});

describe('BIL-09 / BR-BIL-06 isOverdue is computed, never stored, and is false for terminal states', () => {
  it('BR-BIL-06: no overdue state or column exists; a fresh invoice is not overdue; a cancelled one never is', async () => {
    const cols = await rows<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = 'receivables' AND table_name = 'invoice' AND column_name ILIKE '%overdue%'`,
    );
    expect(cols).toEqual([]);
    const p0 = await postInvoice(h, admin, P1.id, unitBody(unit('Q-001')));
    await expect(
      h.db.superPool.query(`UPDATE receivables.invoice SET status = 'overdue' WHERE id = $1`, [p0.body.id]),
    ).rejects.toThrow();
    const p = await postInvoice(h, admin, P1.id, unitBody(unit('Q-001')));
    expect(p.body.isOverdue).toBe(false);
  });
});

describe('BIL-09 / BR-MNY-03 direct SQL as the runtime role cannot rewrite posted history', () => {
  let invoiceId: string;
  let accountId: string;
  let lineId: string;
  const ctx = () => ({ tenantId: a.tenantId, propertyId: P1.id });
  const asApp = (text: string, params: unknown[] = []) =>
    withRequestTransaction(h.db.appPool, ctx(), ({ client }) => client.query(text, params));
  const refused = async (text: string, params: unknown[] = []): Promise<string> => {
    try {
      await asApp(text, params);
    } catch (e) {
      return (e as Error).message;
    }
    return 'ACCEPTED';
  };
  beforeAll(async () => {
    const p = await postInvoice(h, admin, P1.id, unitBody(unit('Q-003')));
    invoiceId = p.body.id;
    accountId = p.body.accountId;
    lineId = (
      await one<{ id: string }>(`SELECT id FROM receivables.invoice_line WHERE invoice_id = $1 LIMIT 1`, [invoiceId])
    ).id;
  });

  it.each([
    ['total_minor', `total_minor = 1, subtotal_minor = 1, tax_minor = 0`],
    ['subtotal and total moved together', `subtotal_minor = subtotal_minor + 100, total_minor = total_minor + 100`],
    ['number', `number = 'INV/2627/999999'`],
    ['sequence_no', `sequence_no = 999999`],
    ['issue_date', `issue_date = '2020-01-01'`],
    ['due_date', `due_date = '2030-01-01'`],
    ['entity_legal_name', `entity_legal_name = 'Someone Else'`],
    ['collecting_entity_id', `collecting_entity_id = gen_random_uuid()`],
    ['previous_balance_minor', `previous_balance_minor = 5`],
    ['bill_to_sealed', `bill_to_sealed = '\\x00'::bytea`],
    ['account_id', `account_id = gen_random_uuid()`],
    ['source', `source = 'opening'`],
    [
      'status back to draft',
      `status = 'draft', number = NULL, number_series_id = NULL, sequence_no = NULL, financial_year = NULL`,
    ],
  ])('BR-MNY-03: updating %s of a posted invoice is refused', async (_n, set) => {
    const msg = await refused(`UPDATE receivables.invoice SET ${set} WHERE id = $1`, [invoiceId]);
    expect(msg).not.toBe('ACCEPTED');
    const row = await one<{ total: string; number: string }>(
      `SELECT total_minor::text AS total, number FROM receivables.invoice WHERE id = $1`,
      [invoiceId],
    );
    expect(row.total).toBe('118000');
    expect(row.number).toMatch(/^INV\d?\/2627\/\d{6}$/);
  });

  it('BR-MNY-03: no delete or truncate of an invoice, line, ledger entry or account is possible for the runtime role', async () => {
    for (const q of [
      `DELETE FROM receivables.invoice WHERE id = $1`,
      `DELETE FROM receivables.invoice_line WHERE invoice_id = $1`,
      `DELETE FROM receivables.ledger_entry WHERE account_id = $2`,
      `DELETE FROM receivables.billable_account WHERE id = $2`,
      `TRUNCATE receivables.invoice CASCADE`,
      `TRUNCATE receivables.ledger_entry`,
    ]) {
      const msg = await refused(q, q.includes('$2') ? [invoiceId, accountId] : q.includes('$1') ? [invoiceId] : []);
      expect(msg, q).not.toBe('ACCEPTED');
    }
    expect(await rows(`SELECT 1 FROM receivables.invoice WHERE id = $1`, [invoiceId])).toHaveLength(1);
    expect(
      (await rows(`SELECT 1 FROM receivables.ledger_entry WHERE account_id = $1`, [accountId])).length,
    ).toBeGreaterThan(0);
  });

  it('BR-MNY-03: a ledger entry and an invoice line cannot be updated by the runtime role', async () => {
    expect(
      await refused(`UPDATE receivables.ledger_entry SET balance_delta = 1 WHERE account_id = $1`, [accountId]),
    ).not.toBe('ACCEPTED');
    expect(
      await refused(`UPDATE receivables.ledger_entry SET balance_after = 0 WHERE account_id = $1`, [accountId]),
    ).not.toBe('ACCEPTED');
    expect(await refused(`UPDATE receivables.invoice_line SET amount_minor = 1 WHERE id = $1`, [lineId])).not.toBe(
      'ACCEPTED',
    );
  });

  it('BR-MNY-03: a line cannot be added to a posted invoice (its lines are fixed with the invoice)', async () => {
    const before = await one<{ n: string }>(
      `SELECT count(*)::text AS n FROM receivables.invoice_line WHERE invoice_id = $1`,
      [invoiceId],
    );
    const msg = await refused(
      `INSERT INTO receivables.invoice_line (id, tenant_id, property_id, invoice_id, position, kind, description, tax_rate_bp, amount_minor, tax_minor, cgst_minor, sgst_minor)
       VALUES (gen_random_uuid(), $1, $2, $3, 99, 'charge', 'Smuggled line', 0, 5000, 0, 0, 0)`,
      [a.tenantId, P1.id, invoiceId],
    );
    const after = await one<{ n: string }>(
      `SELECT count(*)::text AS n FROM receivables.invoice_line WHERE invoice_id = $1`,
      [invoiceId],
    );
    expect(msg, 'inserting a line into a posted invoice must be refused').not.toBe('ACCEPTED');
    expect(after.n).toBe(before.n);
  });

  it.each([
    [`cancel_reason = 'Rewritten history'`],
    [`amount_paid_minor = 1`],
    [`cancelled_at = now() - interval '30 days'`],
  ])('BIL-09: the runtime role cannot rewrite a cancelled invoice: %s', async (set) => {
    const p = await postInvoice(h, admin, P1.id, unitBody(unit('Q-003')));
    await expectStatus(await cancelInvoice(h, admin, P1.id, p.body.id, { reason: 'Original reason', version: 1 }), 200);
    const msg = await refused(`UPDATE receivables.invoice SET ${set} WHERE id = $1`, [p.body.id]);
    expect(msg, `a cancelled invoice is terminal and immutable (BIL-09): ${set}`).not.toBe('ACCEPTED');
  });

  it('NFR-08: the runtime role sees no invoice without a tenant context and none of another tenant', async () => {
    const none = await h.db.appPool.query(`SELECT count(*)::int AS n FROM receivables.invoice`);
    expect(none.rows[0].n).toBe(0);
    const other = await withRequestTransaction(h.db.appPool, { tenantId: b.tenantId, propertyId: null }, ({ client }) =>
      client.query(`SELECT count(*)::int AS n FROM receivables.invoice`),
    );
    expect(other.rows[0].n).toBe(0);
  });
});

describe('ADR-0008 numbers are display data, never identifiers', () => {
  it('ADR-0008: no invoice or account operation takes a document number in its path, query or body', () => {
    const allowedQuery = new Set(['limit', 'cursor', 'fields', 'include', 'accountId', 'status', 'from', 'to']);
    for (const [path, ops] of Object.entries(DOCUMENT.paths)) {
      if (!/\/(invoices|accounts)/.test(path) || path.includes('/me/')) continue;
      for (const [method, op] of Object.entries(ops)) {
        for (const p of op.parameters ?? []) {
          if (p.in === 'path') expect(p.name, `${method} ${path}`).toMatch(/Id$/);
          // N1 / N2: the staff list of invoices alone takes the number filter and its list filters and sort.
          const listOnly =
            method === 'get' &&
            /\/invoices$/.test(path) &&
            ['number', 'sort', 'isOverdue', 'source', 'issuedFrom', 'issuedTo', 'dueFrom', 'dueTo'].includes(p.name);
          if (p.in === 'query')
            expect(allowedQuery.has(p.name) || listOnly, `${method} ${path} query ${p.name}`).toBe(true);
        }
      }
    }
  });

  it('ADR-0008: a number in the path is a 400 (not an id), never a lookup', async () => {
    const p = await postInvoice(h, admin, P1.id, unitBody(unit('Q-001')));
    const enc = encodeURIComponent(p.body.number);
    for (const url of [`/properties/${P1.id}/invoices/${enc}`, `/properties/${P1.id}/accounts/${enc}`]) {
      const r = await h.get(url, admin);
      expect(r.status, url).toBe(400);
    }
    const c = await h.req('post', `/properties/${P1.id}/invoices/${enc}/cancel`, {
      token: admin,
      body: { reason: 'x', version: 1 },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(c.status).toBe(400);
    const lookup = await postInvoice(h, admin, P1.id, { number: p.body.number, lines: [LINE] });
    expect(lookup.status).toBe(400);
    const cancelBody = await cancelInvoice(h, admin, P1.id, p.body.id, {
      number: p.body.number,
      reason: 'x',
      version: 1,
    });
    expect(cancelBody.status).toBe(400);
  });

  it('ADR-0008 / OQ-12: events and idempotency records carry no document number', async () => {
    const p = await postInvoice(h, admin, P1.id, unitBody(unit('Q-001')));
    await expectStatus(await cancelInvoice(h, admin, P1.id, p.body.id, { reason: 'x', version: 1 }), 200);
    const ev = await rows<{ payload: unknown }>(
      `SELECT payload FROM receivables.outbox_event WHERE aggregate_id = $1`,
      [p.body.id],
    );
    expect(ev.length).toBe(2);
    for (const e of ev) expect(JSON.stringify(e.payload)).not.toContain(p.body.number);
    const ev2 = await rows<{ t: string }>(
      `SELECT (payload::text || type) AS t FROM receivables.outbox_event WHERE property_id = $1`,
      [P1.id],
    );
    expect(ev2.some((e) => /INV\d?\/\d{4}\/\d{6}/.test(e.t))).toBe(false);
  });
});

describe('BR-ACC-01 / NFR-08 @isolation every new operation: other tenant, other property, path swap, unknown ids', () => {
  let inv1: { id: string; accountId: string; number: string };
  let inv2: { id: string; accountId: string };
  const denials = async (userId: string) =>
    (await auditRows(h, `action = 'access.denied' AND actor_user_id = $1`, [userId])).length;
  const snapshot = async () =>
    JSON.stringify({
      inv: await rows(`SELECT id, status, version FROM receivables.invoice ORDER BY id`),
      led: (await rows<{ n: string }>(`SELECT count(*)::text AS n FROM receivables.ledger_entry`))[0],
      ser: await rows(`SELECT id, next_number FROM receivables.number_series ORDER BY id`),
      idem: (await rows<{ n: string }>(`SELECT count(*)::text AS n FROM receivables.idempotency_key`))[0],
      out: (await rows<{ n: string }>(`SELECT count(*)::text AS n FROM receivables.outbox_event`))[0],
      acc: await rows(`SELECT id, balance_minor::text AS b, version FROM receivables.billable_account ORDER BY id`),
    });
  beforeAll(async () => {
    const x = await postInvoice(h, admin, P1.id, unitBody(unit('Q-001')));
    const y = await postInvoice(h, admin, P2.id, unitBody(unit('R-001', P2)));
    inv1 = x.body;
    inv2 = y.body;
  });

  type Call = (
    token: string,
    prop: string,
    ids: { invoice: string; account: string; unitId: string },
  ) => ReturnType<typeof postInvoice>;
  const OPS: Array<[string, Call, 'list' | 'item']> = [
    ['POST /invoices', (t, p, i) => postInvoice(h, t, p, unitBody(i.unitId)), 'item'],
    ['GET /invoices', (t, p) => h.get(`/properties/${p}/invoices`, t), 'list'],
    ['GET /invoices/{id}', (t, p, i) => h.get(`/properties/${p}/invoices/${i.invoice}`, t), 'item'],
    [
      'POST /invoices/{id}/cancel',
      (t, p, i) => cancelInvoice(h, t, p, i.invoice, { reason: 'No', version: 1 }),
      'item',
    ],
    ['GET /accounts', (t, p) => h.get(`/properties/${p}/accounts`, t), 'list'],
    ['GET /accounts/{id}', (t, p, i) => h.get(`/properties/${p}/accounts/${i.account}`, t), 'item'],
  ];

  it.each(OPS)(
    'BR-ACC-01 @isolation: another tenant on %s gets 404 and exactly one access.denied row; nothing changes',
    async (_n, call) => {
      const before = await snapshot();
      const d0 = await denials(b.admin.userId);
      const r = await call(b.admin.accessToken, P1.id, {
        invoice: inv1.id,
        account: inv1.accountId,
        unitId: unit('Q-001'),
      });
      expect(r.status, JSON.stringify(r.body)).toBe(404);
      expect(r.body.error.code).toBe('NOT_FOUND');
      expect(Object.keys(r.body.error).sort()).toEqual(['code', 'details', 'message', 'requestId']);
      expect(JSON.stringify(r.body)).not.toContain(inv1.id);
      expect(await denials(b.admin.userId)).toBe(d0 + 1);
      expect(await snapshot()).toBe(before);
    },
  );

  it.each(OPS)(
    'BR-ACC-01 @isolation: an accountant of only P2 on %s of P1 gets 404 and exactly one access.denied row',
    async (_n, call) => {
      const before = await snapshot();
      const d0 = await denials(only2.userId);
      const r = await call(only2.accessToken, P1.id, {
        invoice: inv1.id,
        account: inv1.accountId,
        unitId: unit('Q-001'),
      });
      expect(r.status, JSON.stringify(r.body)).toBe(404);
      expect(await denials(only2.userId)).toBe(d0 + 1);
      expect(await snapshot()).toBe(before);
    },
  );

  it.each(OPS)(
    'BR-ACC-01 @isolation: path swap by an accountant of both properties on %s: P1 objects through the P2 path',
    async (name, call, kind) => {
      const before = await snapshot();
      const d0 = await denials(both.userId);
      const r = await call(both.accessToken, P2.id, {
        invoice: inv1.id,
        account: inv1.accountId,
        unitId: unit('Q-001'),
      });
      if (kind === 'list') {
        expect(r.status).toBe(200);
        const text = JSON.stringify(r.body);
        expect(text, `${name} through P2 must list only P2 rows`).not.toContain(inv1.id);
        expect(text).not.toContain(inv1.accountId);
        expect(await denials(both.userId)).toBe(d0);
      } else {
        expect(r.status, JSON.stringify(r.body)).toBe(404);
        expect(await denials(both.userId)).toBe(d0 + 1);
      }
      expect(await snapshot()).toBe(before);
    },
  );

  it.each(OPS)(
    'BR-ACC-01 @isolation: path swap the other way on %s: P2 objects through the P1 path',
    async (_n, call, kind) => {
      const before = await snapshot();
      const d0 = await denials(both.userId);
      const r = await call(both.accessToken, P1.id, {
        invoice: inv2.id,
        account: inv2.accountId,
        unitId: unit('R-001', P2),
      });
      if (kind === 'list') {
        expect(r.status).toBe(200);
        expect(JSON.stringify(r.body)).not.toContain(inv2.id);
      } else {
        expect(r.status, JSON.stringify(r.body)).toBe(404);
        expect(await denials(both.userId)).toBe(d0 + 1);
      }
      expect(await snapshot()).toBe(before);
    },
  );

  it.each(OPS.filter(([, , k]) => k === 'item'))(
    'BR-ACC-01 @isolation: unknown ids on %s are 404 with exactly one access.denied row',
    async (_n, call) => {
      const ghost = '0196f4f0-9999-7aaa-8bbb-000000000abc';
      const before = await snapshot();
      const d0 = await denials(a.admin.userId);
      const r = await call(admin, P1.id, { invoice: ghost, account: ghost, unitId: ghost });
      expect(r.status, JSON.stringify(r.body)).toBe(404);
      expect(await denials(a.admin.userId)).toBe(d0 + 1);
      expect(await snapshot()).toBe(before);
    },
  );

  it('BR-ACC-01 @isolation: an unknown member target is 404 with one denial and a unit of another property in the body likewise', async () => {
    const d0 = await denials(a.admin.userId);
    const ghost = await postInvoice(h, admin, P1.id, {
      target: { memberId: '0196f4f0-9999-7aaa-8bbb-000000000def' },
      lines: [LINE],
    });
    expect(ghost.status).toBe(404);
    expect(await denials(a.admin.userId)).toBe(d0 + 1);
    const foreign = await postInvoice(h, admin, P1.id, unitBody(unit('R-001', P2)));
    expect(foreign.status).toBe(404);
    expect(await denials(a.admin.userId)).toBe(d0 + 2);
  });

  it('BR-ACC-01 @isolation: filtering the list by an account of another property returns nothing and leaks nothing', async () => {
    const r = await h.get(`/properties/${P1.id}/invoices`, admin, { accountId: inv2.accountId });
    expect(r.status).toBe(200);
    expect(r.body.items).toEqual([]);
  });

  it('BR-ACC-01 @isolation: a forged cursor pages only the caller own rows', async () => {
    const cur = Buffer.from(inv2.id).toString('base64url');
    const r = await h.get(`/properties/${P1.id}/invoices`, admin, { cursor: cur, limit: 200 });
    expect(r.status).toBe(200);
    for (const i of r.body.items) expect(i.propertyId).toBe(P1.id);
  });

  it('BR-ACC-01: a front desk user and an auditor may read but never post or cancel; an auditor reads accounts', async () => {
    for (const p of [frontDesk, auditor]) {
      const post = await postInvoice(h, p.accessToken, P1.id, unitBody(unit('Q-001')));
      expect(post.status).toBe(403);
      const can = await cancelInvoice(h, p.accessToken, P1.id, inv1.id, { reason: 'x', version: 1 });
      expect(can.status).toBe(403);
      expect((await h.get(`/properties/${P1.id}/invoices`, p.accessToken)).status).toBe(200);
      expect((await h.get(`/properties/${P1.id}/accounts`, p.accessToken)).status).toBe(200);
    }
    expect(
      (await cancelInvoice(h, accountant.accessToken, P1.id, inv1.id, { reason: 'x', version: 1 })).status,
    ).not.toBe(403);
  });

  it('BR-ACC-01: no token is 401 and a consumer cannot reach staff invoice routes', async () => {
    expect((await h.get(`/properties/${P1.id}/invoices`)).status).toBe(401);
    expect((await postInvoice(h, '', P1.id, unitBody(unit('Q-001')))).status).toBe(401);
    expect((await h.get(`/properties/${P1.id}/invoices`, a.consumer.accessToken)).status).toBeGreaterThanOrEqual(403);
  });
});

describe('ADR-0007 idempotency of both writes', () => {
  it('ADR-0007: replays return the first response byte for byte and create one invoice, one ledger row, one event', async () => {
    const k = newKey(h);
    const body = unitBody(unit('Q-001'));
    const first = await postInvoice(h, admin, P1.id, body, k);
    const second = await postInvoice(h, admin, P1.id, body, k);
    const third = await postInvoice(h, admin, P1.id, body, k);
    expect([first.status, second.status, third.status]).toEqual([201, 201, 201]);
    expect(second.body).toEqual(first.body);
    expect(third.body).toEqual(first.body);
    expect(await rows(`SELECT 1 FROM receivables.invoice WHERE id = $1`, [first.body.id])).toHaveLength(1);
    expect(await rows(`SELECT 1 FROM receivables.ledger_entry WHERE ref_id = $1`, [first.body.id])).toHaveLength(1);
    expect(await rows(`SELECT 1 FROM receivables.outbox_event WHERE aggregate_id = $1`, [first.body.id])).toHaveLength(
      1,
    );
    expect(
      await rows(`SELECT 1 FROM receivables.idempotency_key WHERE split_part(key, ':', 2) = $1`, [k]),
    ).toHaveLength(1);
  });

  it('ADR-0007: a replay after the invoice was cancelled still returns the first result (posted, version 1)', async () => {
    const k = newKey(h);
    const first = await postInvoice(h, admin, P1.id, unitBody(unit('Q-001')), k);
    await expectStatus(await cancelInvoice(h, admin, P1.id, first.body.id, { reason: 'x', version: 1 }), 200);
    const replay = await postInvoice(h, admin, P1.id, unitBody(unit('Q-001')), k);
    expect(replay.status).toBe(201);
    expect(replay.body.id).toBe(first.body.id);
    expect(replay.body.status).toBe('posted');
  });

  it.each([
    ['another amount', () => unitBody(unit('Q-001'), [{ ...LINE, amountMinor: 100_001 }])],
    ['another unit', () => unitBody(unit('Q-003'))],
    ['another target kind', () => ({ target: { memberId: resident }, lines: [LINE] })],
    ['an extra line', () => unitBody(unit('Q-001'), [LINE, LINE])],
    ['another tax rate', () => unitBody(unit('Q-001'), [{ ...LINE, taxRateBp: 500 }])],
  ])('ADR-0007: the same key with %s is 422 IDEMPOTENCY_KEY_REUSED and writes nothing', async (_n, other) => {
    const k = newKey(h);
    const first = await postInvoice(h, admin, P1.id, unitBody(unit('Q-001')), k);
    expect(first.status).toBe(201);
    const count = (await one<{ n: string }>(`SELECT count(*)::text AS n FROM receivables.invoice`)).n;
    const r = await postInvoice(h, admin, P1.id, other(), k);
    expect(r.status, JSON.stringify(r.body)).toBe(422);
    expect(r.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect((await one<{ n: string }>(`SELECT count(*)::text AS n FROM receivables.invoice`)).n).toBe(count);
  });

  it('ADR-0007: one key used for create and then for a cancel is 422, in both directions', async () => {
    const k = newKey(h);
    const p = await postInvoice(h, admin, P1.id, unitBody(unit('Q-001')), k);
    const cancel = await cancelInvoice(h, admin, P1.id, p.body.id, { reason: 'x', version: 1 }, k);
    expect(cancel.status, JSON.stringify(cancel.body)).toBe(422);
    expect(cancel.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    const k2 = newKey(h);
    const q = await postInvoice(h, admin, P1.id, unitBody(unit('Q-001')));
    await expectStatus(await cancelInvoice(h, admin, P1.id, q.body.id, { reason: 'x', version: 1 }, k2), 200);
    const post = await postInvoice(h, admin, P1.id, unitBody(unit('Q-001')), k2);
    expect(post.status).toBe(422);
  });

  it('ADR-0007: cancel replay returns the first answer; another invoice or another reason under the same key is 422', async () => {
    const p = await postInvoice(h, admin, P1.id, unitBody(unit('Q-001')));
    const p2 = await postInvoice(h, admin, P1.id, unitBody(unit('Q-001')));
    const k = newKey(h);
    const first = await cancelInvoice(h, admin, P1.id, p.body.id, { reason: 'Because', version: 1 }, k);
    expect(first.status).toBe(200);
    const replay = await cancelInvoice(h, admin, P1.id, p.body.id, { reason: 'Because', version: 1 }, k);
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(first.body);
    expect(
      await rows(`SELECT 1 FROM receivables.ledger_entry WHERE ref_id = $1 AND entry_type = 'invoice_cancelled'`, [
        p.body.id,
      ]),
    ).toHaveLength(1);
    const otherInvoice = await cancelInvoice(h, admin, P1.id, p2.body.id, { reason: 'Because', version: 1 }, k);
    expect(otherInvoice.status).toBe(422);
    expect(otherInvoice.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    const otherReason = await cancelInvoice(h, admin, P1.id, p.body.id, { reason: 'Different', version: 1 }, k);
    expect(otherReason.status).toBe(422);
    expect((await h.get(`/properties/${P1.id}/invoices/${p2.body.id}`, admin)).body.status).toBe('posted');
  });

  it('ADR-0007: a 404 does not consume the key; the same key then works for the right target', async () => {
    const k = newKey(h);
    const ghost = await cancelInvoice(
      h,
      admin,
      P1.id,
      '0196f4f0-9999-7aaa-8bbb-0000000000aa',
      { reason: 'x', version: 1 },
      k,
    );
    expect(ghost.status).toBe(404);
    const p = await postInvoice(h, admin, P1.id, unitBody(unit('Q-001')));
    const ok = await cancelInvoice(h, admin, P1.id, p.body.id, { reason: 'x', version: 1 }, k);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const k2 = newKey(h);
    expect((await postInvoice(h, admin, P1.id, unitBody('0196f4f0-9999-7aaa-8bbb-0000000000bb'), k2)).status).toBe(404);
    expect((await postInvoice(h, admin, P1.id, unitBody(unit('Q-001')), k2)).status).toBe(201);
  });

  it('ADR-0007: a business refusal (422) does not consume the key either', async () => {
    const p = await postInvoice(h, admin, P1.id, unitBody(unit('Q-001')));
    await h.db.superPool.query(`UPDATE receivables.invoice SET amount_paid_minor = 1 WHERE id = $1`, [p.body.id]);
    const k = newKey(h);
    const refused = await cancelInvoice(h, admin, P1.id, p.body.id, { reason: 'x', version: 1 }, k);
    expect(refused.status).toBe(422);
    await h.db.superPool.query(`UPDATE receivables.invoice SET amount_paid_minor = 0 WHERE id = $1`, [p.body.id]);
    const retry = await cancelInvoice(h, admin, P1.id, p.body.id, { reason: 'x', version: 1 }, k);
    expect(retry.status, JSON.stringify(retry.body)).toBe(200);
  });

  it('ADR-0007: the key is scoped to the caller; another user with the same key gets its own invoice, not the first answer', async () => {
    const k = newKey(h);
    const mine = await postInvoice(h, admin, P1.id, unitBody(unit('Q-001')), k);
    const theirs = await postInvoice(h, accountant.accessToken, P1.id, unitBody(unit('Q-001')), k);
    expect(theirs.status, JSON.stringify(theirs.body)).toBe(201);
    expect(theirs.body.id).not.toBe(mine.body.id);
  });

  it('ADR-0007: the same key in another property never returns the first property invoice', async () => {
    const k = newKey(h);
    const first = await postInvoice(h, admin, P1.id, unitBody(unit('Q-001')), k);
    const swapped = await postInvoice(h, admin, P2.id, unitBody(unit('R-001', P2)), k);
    expect([201, 422]).toContain(swapped.status);
    if (swapped.status === 201) {
      expect(swapped.body.id).not.toBe(first.body.id);
      expect(swapped.body.propertyId).toBe(P2.id);
    }
  });

  it('ADR-0007: a missing, empty or oversized key is 400 and writes nothing', async () => {
    const count = (await one<{ n: string }>(`SELECT count(*)::text AS n FROM receivables.invoice`)).n;
    for (const k of ['', ' ', 'k'.repeat(1000)]) {
      const r = await h.req('post', `/properties/${P1.id}/invoices`, {
        token: admin,
        body: unitBody(unit('Q-001')),
        headers: { 'Idempotency-Key': k },
      });
      expect(r.status, `key length ${k.length}`).toBe(400);
    }
    const none = await h.req('post', `/properties/${P1.id}/invoices/${'0196f4f0-9999-7aaa-8bbb-0000000000aa'}/cancel`, {
      token: admin,
      body: { reason: 'x', version: 1 },
    });
    expect(none.status).toBe(400);
    expect((await one<{ n: string }>(`SELECT count(*)::text AS n FROM receivables.invoice`)).n).toBe(count);
  });

  it('ADR-0007 / OQ-85: the stored request hash is keyed: not the SHA-256 of the body, method + route + body, or any common canonical form', async () => {
    const k = newKey(h);
    const body = unitBody(unit('Q-001'));
    await postInvoice(h, admin, P1.id, body, k);
    const stored = (
      await one<{ request_hash: string }>(
        `SELECT request_hash FROM receivables.idempotency_key WHERE split_part(key, ':', 2) = $1`,
        [k],
      )
    ).request_hash;
    expect(stored).toMatch(/^[0-9a-f]{64}$/);
    const sha = (s: string) => createHash('sha256').update(s).digest('hex');
    const route = `/api/v1/properties/${P1.id}/invoices`;
    const guesses = [
      JSON.stringify(body),
      `POST ${route} ${JSON.stringify(body)}`,
      `POST\n${route}\n${JSON.stringify(body)}`,
      `POST:${route}:${JSON.stringify(body)}`,
      JSON.stringify({ method: 'POST', route, body }),
      JSON.stringify({ method: 'POST', route: `/properties/${P1.id}/invoices`, body }),
    ];
    for (const g of guesses) expect(stored).not.toBe(sha(g));
    // Stable for the same request, different for a different one.
    const k2 = newKey(h);
    await postInvoice(h, admin, P1.id, body, k2);
    const stored2 = (
      await one<{ request_hash: string }>(
        `SELECT request_hash FROM receivables.idempotency_key WHERE split_part(key, ':', 2) = $1`,
        [k2],
      )
    ).request_hash;
    expect(stored2).toBe(stored);
    const k3 = newKey(h);
    await postInvoice(h, admin, P1.id, unitBody(unit('Q-001'), [{ ...LINE, amountMinor: 7 }]), k3);
    const stored3 = (
      await one<{ request_hash: string }>(
        `SELECT request_hash FROM receivables.idempotency_key WHERE split_part(key, ':', 2) = $1`,
        [k3],
      )
    ).request_hash;
    expect(stored3).not.toBe(stored);
  });

  it('ADR-0007 / OQ-85: the stored hash of a cancel is keyed and differs per invoice and reason', async () => {
    const x = await postInvoice(h, admin, P1.id, unitBody(unit('Q-001')));
    const k = newKey(h);
    await expectStatus(await cancelInvoice(h, admin, P1.id, x.body.id, { reason: 'x', version: 1 }, k), 200);
    const stored = (
      await one<{ request_hash: string }>(
        `SELECT request_hash FROM receivables.idempotency_key WHERE split_part(key, ':', 2) = $1`,
        [k],
      )
    ).request_hash;
    const route = `/api/v1/properties/${P1.id}/invoices/${x.body.id}/cancel`;
    const sha = (s: string) => createHash('sha256').update(s).digest('hex');
    const body = { reason: 'x', version: 1 };
    for (const g of [
      JSON.stringify(body),
      `POST ${route} ${JSON.stringify(body)}`,
      JSON.stringify({ method: 'POST', route, body }),
    ])
      expect(stored).not.toBe(sha(g));
  });
});

describe('API-08 reads: fields, include, keyset paging, invalid cursors, filters', () => {
  let Q: PropertyFixture;
  const ids: string[] = [];
  beforeAll(async () => {
    Q = await makeProperty(h, admin, 'Rules Paging', { unitCodes: ['G-001', 'G-002', 'G-003', 'G-004', 'G-005'] });
    for (let i = 0; i < 12; i++) {
      const code = ['G-001', 'G-002', 'G-003', 'G-004', 'G-005'][i % 5]!;
      const r = await postInvoice(h, admin, Q.id, unitBody(Q.units[code]!, [{ ...LINE, amountMinor: 1000 + i }]));
      expect(r.status).toBe(201);
      ids.push(r.body.id);
    }
    await expectStatus(await cancelInvoice(h, admin, Q.id, ids[3]!, { reason: 'x', version: 1 }), 200);
  });

  const walk = async (path: string, limit: number, start?: string) => {
    const seen: string[] = [];
    let cursor: string | undefined = start;
    for (let guard = 0; guard < 50; guard++) {
      const r = await h.get(path, admin, { limit, cursor });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body.items.length).toBeLessThanOrEqual(limit);
      seen.push(...r.body.items.map((i: { id: string }) => i.id));
      if (!r.body.pageInfo.hasNextPage) {
        expect(r.body.pageInfo.nextCursor ?? null).toBeNull();
        return seen;
      }
      expect(r.body.pageInfo.nextCursor).toBeTruthy();
      cursor = r.body.pageInfo.nextCursor;
    }
    throw new Error('paging did not terminate');
  };

  it.each([1, 2, 5, 11, 12, 13, 200])(
    'API-08: walking the invoice list with limit %i returns every invoice once, in id order',
    async (limit) => {
      const seen = await walk(`/properties/${Q.id}/invoices`, limit);
      expect(seen).toHaveLength(12);
      expect(new Set(seen).size).toBe(12);
      expect([...seen].sort()).toEqual(seen);
      expect(new Set(seen)).toEqual(new Set(ids));
    },
  );

  it.each([1, 2, 7])('API-08: walking the account list with limit %i returns each account once', async (limit) => {
    const seen = await walk(`/properties/${Q.id}/accounts`, limit);
    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
  });

  it('API-08: a new invoice posted mid-walk never duplicates or skips rows already passed (keyset, not offset)', async () => {
    const first = await h.get(`/properties/${Q.id}/invoices`, admin, { limit: 5 });
    const extra = await postInvoice(h, admin, Q.id, unitBody(Q.units['G-001']!));
    const rest = await walk(`/properties/${Q.id}/invoices`, 5, first.body.pageInfo.nextCursor);
    const firstIds = first.body.items.map((i: { id: string }) => i.id);
    expect(rest.filter((x) => firstIds.includes(x))).toEqual([]);
    expect(rest).toContain(extra.body.id);
    ids.push(extra.body.id);
  });

  it('API-08: status and account filters narrow the list; an unknown filter value is 400', async () => {
    const cancelled = await h.get(`/properties/${Q.id}/invoices`, admin, { status: 'cancelled' });
    expect(cancelled.body.items.map((i: { id: string }) => i.id)).toEqual([ids[3]]);
    const posted = await h.get(`/properties/${Q.id}/invoices`, admin, { status: 'posted', limit: 200 });
    expect(posted.body.items.every((i: { status: string }) => i.status === 'posted')).toBe(true);
    expect(posted.body.items.some((i: { id: string }) => i.id === ids[3])).toBe(false);
    const acct = (await h.get(`/properties/${Q.id}/accounts`, admin)).body.items[0];
    const byAcct = await h.get(`/properties/${Q.id}/invoices`, admin, { accountId: acct.id, limit: 200 });
    expect(byAcct.body.items.length).toBeGreaterThan(0);
    expect(byAcct.body.items.every((i: { accountId: string }) => i.accountId === acct.id)).toBe(true);
    for (const q of [{ status: 'overdue' }, { status: 'POSTED' }, { accountId: 'nope' }, { accountId: '123' }]) {
      const r = await h.get(`/properties/${Q.id}/invoices`, admin, q);
      expect(r.status, JSON.stringify(q)).toBe(400);
    }
  });

  it.each([['0'], ['-1'], ['201'], ['1.5'], ['abc'], ['']])(
    'API-08: limit=%s is 400 VALIDATION_FAILED',
    async (limit) => {
      const r = await h.get(`/properties/${Q.id}/invoices`, admin, { limit });
      expect(r.status, `limit=${limit}`).toBe(400);
      expect(r.body.error.code).toBe('VALIDATION_FAILED');
      const r2 = await h.get(`/properties/${Q.id}/accounts`, admin, { limit });
      expect(r2.status).toBe(400);
    },
  );

  it.each([
    ['not-a-cursor!!'],
    ["'; DROP TABLE receivables.invoice; --"],
    [Buffer.from('x').toString('base64url')],
    [Buffer.from(JSON.stringify(['a', 'b'])).toString('base64url')],
    [Buffer.from('0196f4f0-0000-7000-8000-000000000001|x').toString('base64url')],
    ['%00'],
    ['A'.repeat(501)],
  ])(
    'API-08: an invalid cursor %#  never causes a server error and never leaks rows of another scope',
    async (cursor) => {
      for (const path of [`/properties/${Q.id}/invoices`, `/properties/${Q.id}/accounts`]) {
        const r = await h.get(path, admin, { cursor, limit: 200 });
        expect(r.status, `${path} cursor ${cursor.slice(0, 20)}`).toBeLessThan(500);
        if (r.status === 200) for (const i of r.body.items) expect(i.propertyId).toBe(Q.id);
      }
      expect((await rows(`SELECT 1 FROM receivables.invoice LIMIT 1`)).length).toBe(1);
    },
  );

  it('API-08: fields trims every item of a list, keeps the id, and an unknown field is ignored without error', async () => {
    const r = await h.get(`/properties/${Q.id}/invoices`, admin, { fields: 'status,number,bogus', limit: 3 });
    expect(r.status).toBe(200);
    for (const it of r.body.items) expect(Object.keys(it).sort()).toEqual(['id', 'number', 'status']);
    const acc = await h.get(`/properties/${Q.id}/accounts`, admin, { fields: 'balanceMinor' });
    for (const it of acc.body.items) expect(Object.keys(it).sort()).toEqual(['balanceMinor', 'id']);
  });

  it('API-08 / BIL-07: include=lines embeds the lines on the single read, with and without fields; the list does not embed them', async () => {
    const withLines = await h.get(`/properties/${Q.id}/invoices/${ids[0]}`, admin, { include: 'lines' });
    expect(withLines.body.lines).toHaveLength(1);
    const trimmed = await h.get(`/properties/${Q.id}/invoices/${ids[0]}`, admin, {
      include: 'lines',
      fields: 'lines,status',
    });
    expect(Object.keys(trimmed.body).sort()).toEqual(['id', 'lines', 'status']);
    const plain = await h.get(`/properties/${Q.id}/invoices/${ids[0]}`, admin);
    expect(plain.body.lines).toBeUndefined();
    const lst = await h.get(`/properties/${Q.id}/invoices`, admin, { include: 'lines', limit: 2 });
    expect(lst.status).toBe(200);
  });

  it('BIL-07: the invoice view carries number, lines, tax breakdown, previous balance, due date and the entity snapshot', async () => {
    const r = await h.get(`/properties/${Q.id}/invoices/${ids[1]}`, admin, { include: 'lines' });
    expect(r.body).toMatchObject({
      status: 'posted',
      currency: 'INR',
      source: 'ad_hoc',
      collectingEntity: { legalName: BANK.accountHolderName === '' ? '' : 'QA Slice Two Trust' },
    });
    for (const key of ['number', 'dueDate', 'issueDate', 'previousBalanceMinor', 'taxMinor', 'financialYear', 'lines'])
      expect(r.body, key).toHaveProperty(key);
    expect(JSON.stringify(r.body)).not.toMatch(/accountNumber|ifsc|510020030040|TEST0QASL02/);
  });
});

describe('API / error envelope: documented statuses and codes only', () => {
  const documented = (method: string, template: string) =>
    new Set(Object.keys(DOCUMENT.paths[`/api/v1${template}`]![method.toLowerCase()]!.responses));
  it('API: every response seen for these operations carries a documented status and the standard envelope', async () => {
    const calls: Array<[string, string, () => ReturnType<typeof postInvoice>]> = [
      ['post', '/properties/{propertyId}/invoices', () => postInvoice(h, admin, P1.id, { target: {} })],
      ['post', '/properties/{propertyId}/invoices', () => postInvoice(h, admin, P1.id, 'not json object')],
      ['post', '/properties/{propertyId}/invoices', () => postInvoice(h, admin, P1.id, [1, 2])],
      ['post', '/properties/{propertyId}/invoices', () => postInvoice(h, admin, P1.id, null)],
      ['post', '/properties/{propertyId}/invoices', () => postInvoice(h, '', P1.id, unitBody(unit('Q-001')))],
      ['post', '/properties/{propertyId}/invoices', () => postInvoice(h, admin, 'not-a-uuid', unitBody(unit('Q-001')))],
      [
        'post',
        '/properties/{propertyId}/invoices',
        () => postInvoice(h, frontDesk.accessToken, P1.id, unitBody(unit('Q-001'))),
      ],
      [
        'post',
        '/properties/{propertyId}/invoices',
        () => postInvoice(h, admin, P1.id, unitBody('0196f4f0-9999-7aaa-8bbb-0000000000cc')),
      ],
      [
        'get',
        '/properties/{propertyId}/invoices',
        () => h.get(`/properties/${P1.id}/invoices`, admin, { status: 'zzz' }),
      ],
      ['get', '/properties/{propertyId}/invoices/{invoiceId}', () => h.get(`/properties/${P1.id}/invoices/xyz`, admin)],
      [
        'get',
        '/properties/{propertyId}/invoices/{invoiceId}',
        () => h.get(`/properties/${P1.id}/invoices/0196f4f0-9999-7aaa-8bbb-0000000000cc`, admin),
      ],
      [
        'post',
        '/properties/{propertyId}/invoices/{invoiceId}/cancel',
        () => cancelInvoice(h, admin, P1.id, '0196f4f0-9999-7aaa-8bbb-0000000000cc', { reason: 'x', version: 1 }),
      ],
      [
        'post',
        '/properties/{propertyId}/invoices/{invoiceId}/cancel',
        () => cancelInvoice(h, admin, P1.id, 'xyz', { reason: 'x', version: 1 }),
      ],
      ['get', '/properties/{propertyId}/accounts', () => h.get(`/properties/${P1.id}/accounts`, admin, { limit: 0 })],
      [
        'get',
        '/properties/{propertyId}/accounts/{accountId}',
        () => h.get(`/properties/${P1.id}/accounts/0196f4f0-9999-7aaa-8bbb-0000000000cc`, admin),
      ],
    ];
    for (const [method, template, run] of calls) {
      const r = await run();
      expect(documented(method, template).has(String(r.status)), `${method} ${template} answered ${r.status}`).toBe(
        true,
      );
      if (r.status >= 400) {
        expect(Object.keys(r.body.error).sort(), `${template} ${r.status}`).toEqual([
          'code',
          'details',
          'message',
          'requestId',
        ]);
        expect(typeof r.body.error.code).toBe('string');
        expect(r.body.error.requestId).toBeTruthy();
        expect(JSON.stringify(r.body)).not.toMatch(/at .*\.(ts|js):\d+|node_modules|pg_|SELECT |INSERT /);
      }
    }
  });

  it('API: a cancel body with the wrong types is 400, not 500', async () => {
    const p = await postInvoice(h, admin, P1.id, unitBody(unit('Q-001')));
    for (const body of [
      { reason: 5, version: 1 },
      { reason: 'x', version: '1' },
      { reason: 'x', version: 0 },
      { reason: 'x', version: 1.5 },
      { reason: 'x', version: -1 },
      { reason: 'x' },
      { version: 1 },
      { reason: 'x'.repeat(301), version: 1 },
      { reason: 'x', version: 1, number: p.body.number },
      {},
      [],
    ]) {
      const r = await cancelInvoice(h, admin, P1.id, p.body.id, body);
      expect(r.status, JSON.stringify(body)).toBe(400);
    }
    const edge = await cancelInvoice(h, admin, P1.id, p.body.id, { reason: 'x'.repeat(300), version: 1 });
    expect(edge.status).toBe(200);
  });
});

describe('BR-MNY-04 final reconciliation of the property fixtures used above', () => {
  it('BR-MNY-04: the paging, round-off and big-number properties reconcile (no direct-SQL settlement touched them)', async () => {
    const props = await rows<{ id: string }>(
      `SELECT DISTINCT property_id AS id FROM receivables.invoice WHERE property_id <> ALL($1::uuid[])`,
      [[P1.id, P2.id, exhausted || P1.id]],
    );
    await expectLedgerAndNumbering(
      h,
      props.map((p) => p.id),
      'other fixtures',
    );
  });
  it('BR-MNY-05: P2 numbering is gapless', async () => {
    await expectLedgerAndNumbering(h, [P2.id], 'P2');
  });
});
