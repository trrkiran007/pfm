import { createPool, withRequestTransaction } from '@propsquare/platform';
import type { Body } from './support/registry';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { cancelInvoice, newKey, postInvoice, sql } from './support/receivables-s2';
import {
  accountOf,
  importCsv,
  lotsOf,
  makeOpeningProperty,
  openingCsv,
  reverseCredit,
  type OpeningFixture,
} from './support/receivables-s3';
import { expectCreditIdentities, expectDocumented, expectShape } from './support/receivables-qa-s3';
import { expectLedgerAndNumbering } from './support/receivables-s2';
import { auditRows, buildWorld, createStaff, type TenantWorld } from './support/world';

/**
 * Independent contract-tester suite, I4 slice 3, credit application and reversal, and the database guarantees of the two
 * new tables (BIL-12, OQ-62, OQ-71, BR-MNY-03, BR-MNY-04, BR-BIL-05, BR-BIL-08, BR-ACC-01, NFR-08, ADR-0007, ADR-0011,
 * ADR-0015). Expectations come from CLAUDE.md sections 6, 7, 8, 12 and 13 and the owner rulings; money is read back from
 * PostgreSQL. Tests named QA-DEFECT fail today on purpose: each comment says what is wrong.
 */
let h: Harness;
let a: TenantWorld;
let b: TenantWorld;
let token: string;
const IST = '2026-11-23T10:00:00+05:30';

beforeAll(async () => {
  h = await startHarness();
  const w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
  h.clock.advanceMs(Date.parse(IST) - h.clock.now().getTime());
  token = a.admin.accessToken;
}, 600_000);
afterAll(async () => {
  await h?.close();
});

const adHoc = (unit: string, amountMinor: number, taxRateBp = 0) => ({
  target: { unitId: unit },
  lines: [{ description: 'Levy', hsnSac: taxRateBp ? '998713' : null, taxRateBp, amountMinor }],
});

interface Scenario {
  readonly p: OpeningFixture;
  readonly unit: string;
  readonly accountId: string;
}
/** A property whose flat A-1 holds the given advance lots; the rows are imported in the order given. */
async function withLots(name: string, lots: readonly { date: string; amountMinor: number }[]): Promise<Scenario> {
  const p = await makeOpeningProperty(h, token, name, [
    { code: 'A-1', status: 'vacant' },
    { code: 'A-2', status: 'vacant' },
  ]);
  const unit = p.units['A-1']!;
  const res = await importCsv(
    h,
    token,
    p.id,
    openingCsv(lots.map((l) => ['advance', unit, '', String(l.amountMinor), l.date])),
  );
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  expect(res.body.loadedCount).toBe(lots.length);
  return { p, unit, accountId: (await accountOf(h, p.id, unit))!.id };
}
const applicationsOf = (invoiceId: string) =>
  sql<{ id: string; lot_id: string; amount_minor: string }>(
    h,
    `SELECT id, lot_id, amount_minor::text FROM receivables.credit_application WHERE invoice_id = $1 AND reverses_id IS NULL ORDER BY created_at, id`,
    [invoiceId],
  );
const invoiceRow = async (id: string) =>
  (
    await sql<{ status: string; paid: string; version: number; total: string }>(
      h,
      `SELECT status, amount_paid_minor::text AS paid, version, total_minor::text AS total FROM receivables.invoice WHERE id = $1`,
      [id],
    )
  )[0]!;

describe('BIL-12 credit arithmetic and ordering (BR-BIL-05)', () => {
  it('BIL-12: lots are used by credit date, not by the order the rows were imported or created', async () => {
    const { p, unit, accountId } = await withLots('QA Order', [
      { date: '2026-03-01', amountMinor: 50_000 },
      { date: '2025-12-31', amountMinor: 30_000 },
      { date: '2026-01-01', amountMinor: 20_000 },
    ]);
    const res = await postInvoice(h, token, p.id, adHoc(unit, 60_000));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({ status: 'paid', amountPaidMinor: 60_000 });
    const lots = await lotsOf(h, accountId);
    expect(lots.map((l) => [l.credit_on, l.remaining])).toEqual([
      ['2025-12-31', '0'],
      ['2026-01-01', '0'],
      ['2026-03-01', '40000'],
    ]);
    const apps = await applicationsOf(res.body.id);
    expect(apps.map((x) => x.amount_minor).sort()).toEqual(['10000', '20000', '30000'].sort());
    await expectCreditIdentities(h, p.id, 'order');
    await expectLedgerAndNumbering(h, [p.id], 'order');
  });

  it('BIL-12: credit of one account is never applied to another account of the property', async () => {
    const { p } = await withLots('QA Own Account', [{ date: '2026-01-01', amountMinor: 10_000 }]);
    const res = await postInvoice(h, token, p.id, adHoc(p.units['A-2']!, 5_000));
    expect(res.body).toMatchObject({ status: 'posted', amountPaidMinor: 0 });
    expect((await accountOf(h, p.id, p.units['A-1']!))!.advance).toBe('10000');
    await expectCreditIdentities(h, p.id, 'own account');
  });

  it('BIL-12: credit covers the total including tax and round-off; a part payment by credit is partially_paid, never more than the total', async () => {
    const { p, unit } = await withLots('QA Tax', [
      { date: '2026-01-01', amountMinor: 90_000 },
      { date: '2026-02-01', amountMinor: 40_000 },
    ]);
    const first = await postInvoice(h, token, p.id, adHoc(unit, 100_050, 1800));
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const total = first.body.totalMinor as number;
    expect(total).toBeGreaterThan(100_050);
    expect(first.body.amountPaidMinor).toBe(Math.min(total, 130_000));
    expect(first.body.status).toBe(total <= 130_000 ? 'paid' : 'partially_paid');
    const second = await postInvoice(h, token, p.id, adHoc(unit, 100_000));
    // Whatever credit is left is applied; the invoice is partly paid exactly by it.
    const left = 130_000 - (first.body.amountPaidMinor as number);
    expect(second.body.amountPaidMinor).toBe(Math.min(100_000, left));
    expect(second.body.status).toBe(left >= 100_000 ? 'paid' : left > 0 ? 'partially_paid' : 'posted');
    await expectCreditIdentities(h, p.id, 'tax');
    await expectLedgerAndNumbering(h, [p.id], 'tax');
  });

  it('BIL-12: with no credit the invoice stays posted and no application, ledger credit row or audit credit event is written', async () => {
    const p = await makeOpeningProperty(h, token, 'QA No Credit', [{ code: 'A-1', status: 'vacant' }]);
    const res = await postInvoice(h, token, p.id, adHoc(p.units['A-1']!, 5_000));
    expect(res.body).toMatchObject({ status: 'posted', amountPaidMinor: 0, version: 1 });
    const n = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.credit_application WHERE property_id = $1`,
      [p.id],
    );
    expect(n[0]!.n).toBe('0');
    expect((await auditRows(h, `action = 'receivables.credit.applied' AND property_id = $1`, [p.id])).length).toBe(0);
  });

  it('BIL-12: each application is audited once with ids and paise only, and each has exactly one ledger entry that refers to it', async () => {
    const { p, unit } = await withLots('QA Audit Applied', [
      { date: '2026-01-01', amountMinor: 3_000 },
      { date: '2026-02-01', amountMinor: 4_000 },
    ]);
    const res = await postInvoice(h, token, p.id, adHoc(unit, 5_000));
    const apps = await applicationsOf(res.body.id);
    expect(apps).toHaveLength(2);
    for (const x of apps) {
      const led = await sql<{ entry_type: string; balance_delta: string; advance_delta: string }>(
        h,
        `SELECT entry_type, balance_delta::text, advance_delta::text FROM receivables.ledger_entry WHERE ref_id = $1`,
        [x.id],
      );
      expect(led).toEqual([
        { entry_type: 'credit_applied', balance_delta: `-${x.amount_minor}`, advance_delta: `-${x.amount_minor}` },
      ]);
      const audit = await auditRows(h, `action = 'receivables.credit.applied' AND entity_id = $1`, [x.id]);
      expect(audit).toHaveLength(1);
      expect(Object.keys(audit[0]!.after ?? {}).sort()).toEqual(['amountMinor', 'invoiceId', 'lotId']);
    }
  });
});

describe('OQ-62 reversal: amounts, states and cancellation (ADR-0011 addendum B, BR-BIL-08)', () => {
  it('OQ-62: paid goes to partially_paid then posted as its applications are reversed, version +1 each, balances equal the ledger at every step', async () => {
    const { p, unit, accountId } = await withLots('QA Chain', [
      { date: '2026-01-01', amountMinor: 20_000 },
      { date: '2026-02-01', amountMinor: 20_000 },
      { date: '2026-03-01', amountMinor: 20_000 },
    ]);
    const inv = await postInvoice(h, token, p.id, adHoc(unit, 50_000));
    expect(inv.body).toMatchObject({ status: 'paid', amountPaidMinor: 50_000 });
    const apps = await applicationsOf(inv.body.id);
    expect(apps.map((x) => x.amount_minor)).toEqual(['20000', '20000', '10000']);
    let version = (await invoiceRow(inv.body.id)).version;
    const expectState = [
      ['partially_paid', '30000'],
      ['partially_paid', '10000'],
      ['posted', '0'],
    ];
    for (const [i, app] of apps.entries()) {
      const res = await reverseCredit(h, token, p.id, app.id, { reason: `Step ${i}` });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.amountMinor).toBe(-Number(app.amount_minor));
      expect(res.body.reversesId).toBe(app.id);
      expect(res.body.lotId).toBe(app.lot_id);
      const row = await invoiceRow(inv.body.id);
      expect([row.status, row.paid]).toEqual(expectState[i]);
      expect(row.version).toBe(version + 1);
      version = row.version;
      // The invoice cannot be cancelled while any application is live (BR-BIL-08).
      const cancel = await cancelInvoice(h, token, p.id, inv.body.id, { reason: 'Too early', version });
      if (i < apps.length - 1) {
        expect(cancel.status, `cancel after reversal ${i}`).toBe(422);
        expect(cancel.body.error.code).toBe('INVOICE_HAS_ALLOCATIONS');
      } else expect(cancel.status, JSON.stringify(cancel.body)).toBe(200);
      await expectCreditIdentities(h, p.id, `chain ${i}`);
      await expectLedgerAndNumbering(h, [p.id], `chain ${i}`);
    }
    expect((await lotsOf(h, accountId)).map((l) => l.remaining)).toEqual(['20000', '20000', '20000']);
    expect(await accountOf(h, p.id, unit)).toMatchObject({ balance: '0', advance: '60000' });
  });

  it('OQ-62: the reversal writes one ledger entry with equal positive deltas that refers to it, and one audit row without the reason text', async () => {
    const { p, unit } = await withLots('QA Reversal Ledger', [{ date: '2026-01-01', amountMinor: 9_000 }]);
    const inv = await postInvoice(h, token, p.id, adHoc(unit, 4_000));
    const [app] = await applicationsOf(inv.body.id);
    const reason = 'Qa secret reason words zebra';
    const res = await reverseCredit(h, token, p.id, app!.id, { reason });
    expect(res.status).toBe(200);
    const led = await sql<{ entry_type: string; balance_delta: string; advance_delta: string; ref_type: string }>(
      h,
      `SELECT entry_type, balance_delta::text, advance_delta::text, ref_type FROM receivables.ledger_entry WHERE ref_id = $1`,
      [res.body.id],
    );
    expect(led).toEqual([
      { entry_type: 'credit_reversed', balance_delta: '4000', advance_delta: '4000', ref_type: 'credit_application' },
    ]);
    const audit = await auditRows(h, `action = 'receivables.credit.reversed' AND entity_id = $1`, [res.body.id]);
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit[0])).not.toContain('zebra');
    const all = await sql<{ t: string }>(
      h,
      `SELECT COALESCE(string_agg(response::text, ' '), '') AS t FROM receivables.idempotency_key WHERE response::text LIKE '%reversesId%'`,
    );
    expect(all[0]!.t).not.toContain('zebra');
    expect(JSON.stringify(res.body)).not.toContain('zebra');
  });

  it('OQ-62: after a reversal the returned credit is used first by the next posting (oldest lot, returned amount included)', async () => {
    const { p, unit, accountId } = await withLots('QA Reuse', [
      { date: '2026-01-01', amountMinor: 10_000 },
      { date: '2026-02-01', amountMinor: 10_000 },
    ]);
    const first = await postInvoice(h, token, p.id, adHoc(unit, 10_000));
    const [app] = await applicationsOf(first.body.id);
    await reverseCredit(h, token, p.id, app!.id, { reason: 'Return' });
    const second = await postInvoice(h, token, p.id, adHoc(unit, 5_000));
    expect(second.body.status).toBe('paid');
    expect((await lotsOf(h, accountId)).map((l) => l.remaining)).toEqual(['5000', '10000']);
    await expectCreditIdentities(h, p.id, 'reuse');
  });

  it("OQ-62: a reversal of a reversal, of an unknown id and of a cancelled invoice's application is 409 INVALID_STATE or 404, never a second return of credit", async () => {
    const { p, unit } = await withLots('QA Twice', [{ date: '2026-01-01', amountMinor: 9_000 }]);
    const inv = await postInvoice(h, token, p.id, adHoc(unit, 4_000));
    const [app] = await applicationsOf(inv.body.id);
    expect((await reverseCredit(h, token, p.id, app!.id, { reason: 'once' })).status).toBe(200);
    const cur = await invoiceRow(inv.body.id);
    expect((await cancelInvoice(h, token, p.id, inv.body.id, { reason: 'cancel', version: cur.version })).status).toBe(
      200,
    );
    const again = await reverseCredit(h, token, p.id, app!.id, { reason: 'twice' });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('INVALID_STATE');
    expect((await reverseCredit(h, token, p.id, h.ids.next(), { reason: 'unknown' })).status).toBe(404);
    expect(await accountOf(h, p.id, unit)).toMatchObject({ balance: '0', advance: '9000' });
    await expectCreditIdentities(h, p.id, 'twice');
  });

  it('OQ-62: validation: reason missing, blank, over 300 characters, unknown key, no body, a non-v7 id are 400; each is documented and writes nothing', async () => {
    const { p, unit } = await withLots('QA Validation', [{ date: '2026-01-01', amountMinor: 9_000 }]);
    const inv = await postInvoice(h, token, p.id, adHoc(unit, 4_000));
    const [app] = await applicationsOf(inv.body.id);
    const bodies: unknown[] = [
      {},
      { reason: '' },
      { reason: '   ' },
      { reason: 'x'.repeat(301) },
      { reason: 5 },
      { reason: 'ok', extra: 1 },
      { reason: null },
      [],
      'text',
    ];
    for (const body of bodies) {
      const res = await reverseCredit(h, token, p.id, app!.id, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expectDocumented('reverseCreditApplication', res, JSON.stringify(body));
    }
    const noKey = await h.req('post', `/properties/${p.id}/credit-applications/${app!.id}/reverse`, {
      token,
      body: { reason: 'r' },
    });
    expect(noKey.status).toBe(400);
    expect(noKey.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    expectDocumented('reverseCreditApplication', noKey, 'no key');
    const badKey = await reverseCredit(h, token, p.id, app!.id, { reason: 'r' }, 'short');
    expect(badKey.body.error.code).toBe('IDEMPOTENCY_KEY_INVALID');
    expectDocumented('reverseCreditApplication', badKey, 'bad key');
    const badId = await reverseCredit(h, token, p.id, 'not-a-uuid', { reason: 'r' });
    expect(badId.status).toBe(400);
    const upper = await reverseCredit(h, token, p.id, app!.id.toUpperCase(), { reason: 'r' });
    expect(upper.status).toBe(400);
    expect((await invoiceRow(inv.body.id)).status).toBe('paid');
    await expectCreditIdentities(h, p.id, 'validation');
  });

  it('OQ-62: a reason of exactly 300 characters, with quotes, newlines and non-ASCII text, is accepted and returned nowhere', async () => {
    const { p, unit } = await withLots('QA Reason', [{ date: '2026-01-01', amountMinor: 9_000 }]);
    const inv = await postInvoice(h, token, p.id, adHoc(unit, 4_000));
    const [app] = await applicationsOf(inv.body.id);
    const reason = ('"\'\nकख ' + 'r'.repeat(300)).slice(0, 300);
    const res = await reverseCredit(h, token, p.id, app!.id, { reason });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expectShape('CreditApplication', res.body, 'reversal');
    expect(Number.isSafeInteger(res.body.amountMinor)).toBe(true);
    expectDocumented('reverseCreditApplication', res, 'ok');
  });

  it('@isolation OQ-62: an application of another tenant answers exactly as an unknown id and leaves one denial row per attempt', async () => {
    const { p, unit } = await withLots('QA Reverse Isolation', [{ date: '2026-01-01', amountMinor: 9_000 }]);
    const inv = await postInvoice(h, token, p.id, adHoc(unit, 4_000));
    const [app] = await applicationsOf(inv.body.id);
    const denials = async () =>
      (await auditRows(h, `action = 'access.denied' AND actor_user_id = $1`, [b.admin.userId])).length;
    const d0 = await denials();
    const foreign = await reverseCredit(h, b.admin.accessToken, p.id, app!.id, { reason: 'x' });
    const unknown = await reverseCredit(h, b.admin.accessToken, p.id, h.ids.next(), { reason: 'x' });
    expect(foreign.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect({ ...foreign.body.error, requestId: 0 }).toEqual({ ...unknown.body.error, requestId: 0 });
    expect((await denials()) - d0).toBe(2);
    expect((await invoiceRow(inv.body.id)).status).toBe('paid');
  });

  it('OQ-62: per role, only the tenant admin and the accountant reverse (invoice:delete); a denied call writes nothing', async () => {
    const { p, unit } = await withLots('QA Reverse Roles', [{ date: '2026-01-01', amountMinor: 90_000 }]);
    const roles = ['PROPERTY_MANAGER', 'ACCOUNTANT', 'FRONT_DESK', 'AUDITOR', 'CONSUMER'] as const;
    const invoices: string[] = [];
    for (let i = 0; i < roles.length + 1; i++)
      invoices.push((await postInvoice(h, token, p.id, adHoc(unit, 1_000))).body.id);
    const who = [{ role: 'TENANT_ADMIN', token }];
    for (const [i, role] of roles.entries())
      who.push({ role, token: (await createStaff(h, token, role, [p.id], `qa-rev-${i}`)).accessToken });
    for (const [i, w] of who.entries()) {
      const [app] = await applicationsOf(invoices[i]!);
      const res = await reverseCredit(h, w.token, p.id, app!.id, { reason: 'Role check' });
      const allowed = w.role === 'TENANT_ADMIN' || w.role === 'ACCOUNTANT';
      expect(res.status, `${w.role}: ${JSON.stringify(res.body)}`).toBe(allowed ? 200 : 403);
      expectDocumented('reverseCreditApplication', res, w.role);
      if (!allowed) expect((await invoiceRow(invoices[i]!)).status).toBe('paid');
    }
    const none = await h.req('post', `/properties/${p.id}/credit-applications/${h.ids.next()}/reverse`, {
      body: { reason: 'r' },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(none.status).toBe(401);
    await expectCreditIdentities(h, p.id, 'roles');
  });

  it('OQ-62: a manager of another property of the tenant (not granted this one) gets 404 with a denial row', async () => {
    const { p, unit } = await withLots('QA Reverse Property', [{ date: '2026-01-01', amountMinor: 9_000 }]);
    const inv = await postInvoice(h, token, p.id, adHoc(unit, 1_000));
    const [app] = await applicationsOf(inv.body.id);
    const other = await createStaff(h, token, 'ACCOUNTANT', [a.p2], 'qa-rev-other');
    const before = (await auditRows(h, `action = 'access.denied' AND actor_user_id = $1`, [other.userId])).length;
    const res = await reverseCredit(h, other.accessToken, p.id, app!.id, { reason: 'x' });
    expect(res.status).toBe(404);
    expect(
      (await auditRows(h, `action = 'access.denied' AND actor_user_id = $1`, [other.userId])).length - before,
    ).toBe(1);
    expect((await invoiceRow(inv.body.id)).status).toBe('paid');
  });

  it('ADR-0007: one key used for a different operation is 422 IDEMPOTENCY_KEY_REUSED, and a replay after the state changed returns the first answer', async () => {
    const { p, unit } = await withLots('QA Key Cross', [{ date: '2026-01-01', amountMinor: 90_000 }]);
    const shared = newKey(h);
    const posted = await postInvoice(h, token, p.id, adHoc(unit, 1_000), shared);
    expect(posted.status).toBe(201);
    const [app] = await applicationsOf(posted.body.id);
    const crossed = await reverseCredit(h, token, p.id, app!.id, { reason: 'x' }, shared);
    expect(crossed.status).toBe(422);
    expect(crossed.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    const key = newKey(h);
    const first = await reverseCredit(h, token, p.id, app!.id, { reason: 'same' }, key);
    expect(first.status).toBe(200);
    const replay = await reverseCredit(h, token, p.id, app!.id, { reason: 'same' }, key);
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(first.body);
    const importKey = newKey(h);
    await importCsv(h, token, p.id, openingCsv([['advance', p.units['A-2']!, '', '10', '2026-01-01']]), {
      idem: importKey,
    });
    const reuse = await reverseCredit(h, token, p.id, app!.id, { reason: 'same' }, importKey);
    expect(reuse.status).toBe(422);
    await expectCreditIdentities(h, p.id, 'keys');
  });
});

describe('BIL-11 / BIL-12 reads after the slice (API-08, OQ-71)', () => {
  it('OQ-71: the account read carries the advance balance as integer paise equal to the ledger, and fields trims it', async () => {
    const { p, unit, accountId } = await withLots('QA Account Read', [{ date: '2026-01-01', amountMinor: 9_000 }]);
    await postInvoice(h, token, p.id, adHoc(unit, 4_000));
    const got = await h.get(`/properties/${p.id}/accounts/${accountId}`, token);
    expect(got.status, JSON.stringify(got.body)).toBe(200);
    expect(got.body).toMatchObject({ balanceMinor: 0, advanceBalanceMinor: 5_000 });
    const trimmed = await h.get(`/properties/${p.id}/accounts/${accountId}`, token, {
      fields: 'id,advanceBalanceMinor',
    });
    expect(Object.keys(trimmed.body).sort()).toEqual(['advanceBalanceMinor', 'id']);
    const list = await h.get(`/properties/${p.id}/accounts`, token);
    expect(list.status).toBe(200);
    const mine = (list.body.items ?? list.body.edges?.map((e: Body) => e.node) ?? []).find(
      (x: Body) => x.id === accountId,
    );
    expect(mine).toMatchObject({ advanceBalanceMinor: 5_000 });
  });

  it('BIL-11: an opening invoice is found by its number filter on the staff list and carries source opening with its original due date', async () => {
    const p = await makeOpeningProperty(h, token, 'QA Number Filter', [{ code: 'A-1', status: 'vacant' }]);
    const res = await importCsv(h, token, p.id, openingCsv([['due', p.units['A-1']!, '', '700', '2025-04-10']]));
    const invoiceId = res.body.rows[0].invoiceId as string;
    const found = await h.get(`/properties/${p.id}/invoices`, token, { number: 'OPN/2627/000001' });
    expect(found.status, JSON.stringify(found.body)).toBe(200);
    const items = (found.body.items ?? found.body.edges?.map((e: Body) => e.node) ?? []) as Body[];
    expect(items.map((x) => x.id)).toEqual([invoiceId]);
    expect(items[0]).toMatchObject({
      source: 'opening',
      dueDate: '2025-04-10',
      isOverdue: true,
      taxMinor: 0,
      totalMinor: 700,
    });
  });

  it('ADM-01: a commit leaves one import audit row and one invoice.posted audit row per opening due, with counts and ids only', async () => {
    const p = await makeOpeningProperty(h, token, 'QA Audit Import', [
      { code: 'A-1', status: 'vacant' },
      { code: 'A-2', status: 'vacant' },
      { code: 'A-3', status: 'vacant' },
    ]);
    const res = await importCsv(
      h,
      token,
      p.id,
      openingCsv([
        ['due', p.units['A-1']!, '', '100', '2026-01-01'],
        ['due', p.units['A-2']!, '', '200', '2026-01-01'],
        ['advance', p.units['A-3']!, '', '300', '2026-01-01'],
        ['due', p.units['A-3']!, '', 'bad', '2026-01-01'],
      ]),
    );
    const imported = await auditRows(h, `action = 'receivables.opening.imported' AND entity_id = $1`, [res.body.id]);
    expect(imported).toHaveLength(1);
    expect(imported[0]!.after).toEqual({
      mode: 'commit',
      rowCount: 4,
      loadedCount: 3,
      rejectedCount: 1,
      loadedTotalMinor: '600',
    });
    const posted = await auditRows(h, `action = 'receivables.invoice.posted' AND property_id = $1`, [p.id]);
    expect(posted).toHaveLength(2);
    const dry = await importCsv(h, token, p.id, openingCsv([['due', p.units['A-3']!, '', '5', '2026-01-01']]), {
      dryRun: true,
    });
    expect(await auditRows(h, `action = 'receivables.opening.dry_run' AND entity_id = $1`, [dry.body.id])).toHaveLength(
      1,
    );
  });
});

describe('@concurrency credit races (ADR-0015 lock order, BR-MNY-04)', () => {
  it('@concurrency OQ-62: two reversals of one application with two keys give one 200 and one 409, and credit returns once', async () => {
    const { p, unit, accountId } = await withLots('QA Race Double', [{ date: '2026-01-01', amountMinor: 9_000 }]);
    const inv = await postInvoice(h, token, p.id, adHoc(unit, 4_000));
    const [app] = await applicationsOf(inv.body.id);
    const rs = await Promise.all(
      [1, 2, 3, 4].map((i) => reverseCredit(h, token, p.id, app!.id, { reason: `race ${i}` })),
    );
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409, 409, 409]);
    for (const r of rs.filter((x) => x.status === 409)) expect(r.body.error.code).toBe('INVALID_STATE');
    expect((await lotsOf(h, accountId))[0]!.remaining).toBe('9000');
    expect(await invoiceRow(inv.body.id)).toMatchObject({ status: 'posted', paid: '0' });
    await expectCreditIdentities(h, p.id, 'double reversal');
    await expectLedgerAndNumbering(h, [p.id], 'double reversal');
  });

  it('@concurrency OQ-62: a reversal racing the cancellation of its invoice ends consistent: cancelled only with no live application', async () => {
    const { p, unit } = await withLots('QA Race Cancel', [{ date: '2026-01-01', amountMinor: 9_000 }]);
    const inv = await postInvoice(h, token, p.id, adHoc(unit, 4_000));
    const [app] = await applicationsOf(inv.body.id);
    const [rev, can] = await Promise.all([
      reverseCredit(h, token, p.id, app!.id, { reason: 'race' }),
      cancelInvoice(h, token, p.id, inv.body.id, { reason: 'race', version: inv.body.version }),
    ]);
    expect(rev.status).toBe(200);
    expect([200, 409, 422]).toContain(can.status);
    const row = await invoiceRow(inv.body.id);
    expect(['posted', 'cancelled']).toContain(row.status);
    await expectCreditIdentities(h, p.id, 'reverse vs cancel');
    await expectLedgerAndNumbering(h, [p.id], 'reverse vs cancel');
  });

  it('@concurrency BIL-12: six postings racing over three lots apply exactly the credit there is, no lot below zero, no deadlock', async () => {
    const { p, unit, accountId } = await withLots('QA Race Six', [
      { date: '2026-01-01', amountMinor: 25_000 },
      { date: '2026-01-02', amountMinor: 25_000 },
      { date: '2026-01-03', amountMinor: 25_000 },
    ]);
    const d0 = Number(
      (
        await sql<{ d: string }>(
          h,
          `SELECT deadlocks::text AS d FROM pg_stat_database WHERE datname = current_database()`,
        )
      )[0]!.d,
    );
    const rs = await Promise.all([1, 2, 3, 4, 5, 6].map(() => postInvoice(h, token, p.id, adHoc(unit, 20_000))));
    for (const r of rs) expect(r.status, JSON.stringify(r.body)).toBe(201);
    const paid = rs.reduce((s, r) => s + (r.body.amountPaidMinor as number), 0);
    expect(paid).toBe(75_000);
    expect((await lotsOf(h, accountId)).map((l) => l.remaining)).toEqual(['0', '0', '0']);
    const d1 = Number(
      (
        await sql<{ d: string }>(
          h,
          `SELECT deadlocks::text AS d FROM pg_stat_database WHERE datname = current_database()`,
        )
      )[0]!.d,
    );
    expect(d1).toBe(d0);
    await expectCreditIdentities(h, p.id, 'six postings');
    await expectLedgerAndNumbering(h, [p.id], 'six postings');
  });

  it('@concurrency OQ-62: one key sent four times at once reverses once and answers the same body', async () => {
    const { p, unit } = await withLots('QA Race Key', [{ date: '2026-01-01', amountMinor: 9_000 }]);
    const inv = await postInvoice(h, token, p.id, adHoc(unit, 4_000));
    const [app] = await applicationsOf(inv.body.id);
    const key = newKey(h);
    const rs = await Promise.all(
      [1, 2, 3, 4].map(() => reverseCredit(h, token, p.id, app!.id, { reason: 'same' }, key)),
    );
    for (const r of rs) expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(new Set(rs.map((r) => r.body.id)).size).toBe(1);
    await expectCreditIdentities(h, p.id, 'same key');
  });
});

describe('BR-MNY-03 / NFR-08 database guarantees as ps_app (append-only, RLS, constraints)', () => {
  interface Ids {
    tenant: string;
    property: string;
    account: string;
    lot: string;
    invoice: string;
    application: string;
    importId: string;
  }
  let ids: Ids;
  let other: Ids;
  const make = async (name: string): Promise<Ids> => {
    const { p, unit, accountId } = await withLots(name, [{ date: '2026-01-01', amountMinor: 9_000 }]);
    const inv = await postInvoice(h, token, p.id, adHoc(unit, 4_000));
    const [app] = await applicationsOf(inv.body.id);
    const [lot] = await lotsOf(h, accountId);
    const [imp] = await sql<{ id: string }>(
      h,
      `SELECT id FROM receivables.opening_import WHERE property_id = $1 LIMIT 1`,
      [p.id],
    );
    const [t] = await sql<{ tenant_id: string }>(
      h,
      `SELECT tenant_id FROM receivables.billable_account WHERE id = $1`,
      [accountId],
    );
    return {
      tenant: t!.tenant_id,
      property: p.id,
      account: accountId,
      lot: lot!.id,
      invoice: inv.body.id,
      application: app!.id,
      importId: imp!.id,
    };
  };
  beforeAll(async () => {
    ids = await make('QA Db One');
    other = await make('QA Db Two');
  }, 120_000);

  const asApp = <T>(
    ctx: { tenantId: string | null; propertyId?: string | null },
    fn: (q: (text: string, params?: unknown[]) => Promise<Body>) => Promise<T>,
  ) => withRequestTransaction(h.db.appPool, ctx, ({ client }) => fn((text, params) => client.query(text, params)));

  it('BR-MNY-03: ps_app cannot update, delete or truncate an import record, a lot, an application or a ledger row (42501)', async () => {
    const stmts = [
      `UPDATE receivables.opening_import SET loaded_count = 0`,
      `DELETE FROM receivables.opening_import`,
      `TRUNCATE receivables.opening_import`,
      `UPDATE receivables.credit_application SET amount_minor = amount_minor`,
      `DELETE FROM receivables.credit_application`,
      `TRUNCATE receivables.credit_application`,
      `UPDATE receivables.advance_credit SET original_minor = 1`,
      `DELETE FROM receivables.advance_credit`,
      `UPDATE receivables.ledger_entry SET balance_delta = 0`,
      `DELETE FROM receivables.ledger_entry`,
    ];
    for (const s of stmts)
      await expect(
        asApp({ tenantId: ids.tenant }, (q) => q(s)),
        s,
      ).rejects.toMatchObject({ code: '42501' });
    // Nothing changed: the superuser still reads the original rows.
    expect(
      (
        await sql<{ n: string }>(h, `SELECT count(*)::text AS n FROM receivables.opening_import WHERE id = $1`, [
          ids.importId,
        ])
      )[0]!.n,
    ).toBe('1');
  });

  it('NFR-08: opening_import and credit_application are invisible without a tenant, to another tenant, and to another property under a property context', async () => {
    for (const table of ['opening_import', 'credit_application']) {
      expect(
        (await h.db.appPool.query(`SELECT count(*)::int AS n FROM receivables.${table}`)).rows[0].n,
        `${table} no context`,
      ).toBe(0);
      expect(
        (await asApp({ tenantId: b.tenantId }, (q) => q(`SELECT count(*)::int AS n FROM receivables.${table}`))).rows[0]
          .n,
        `${table} other tenant`,
      ).toBe(0);
      const mine = await asApp({ tenantId: ids.tenant, propertyId: ids.property }, (q) =>
        q(`SELECT DISTINCT property_id FROM receivables.${table}`),
      );
      expect(
        mine.rows.map((r: Body) => r.property_id),
        `${table} property scope`,
      ).toEqual([ids.property]);
      const none = await asApp({ tenantId: ids.tenant, propertyId: other.property }, (q) =>
        q(`SELECT count(*)::int AS n FROM receivables.${table} WHERE property_id = $1`, [ids.property]),
      );
      expect(none.rows[0].n, `${table} other property`).toBe(0);
    }
  });

  it('NFR-08: ps_app cannot insert an import record for another tenant, or for another property under a property context (42501, RLS)', async () => {
    const ins = (tenant: string, property: string) =>
      `INSERT INTO receivables.opening_import (id, tenant_id, property_id, mode, file_hash, business_date, row_count, loaded_count, rejected_count, loaded_total_minor)
       VALUES ('${h.ids.next()}', '${tenant}', '${property}', 'dry_run', '${'a'.repeat(64)}', '2026-11-23', 0, 0, 0, 0)`;
    await expect(asApp({ tenantId: b.tenantId }, (q) => q(ins(ids.tenant, ids.property)))).rejects.toMatchObject({
      code: '42501',
    });
    await expect(
      asApp({ tenantId: ids.tenant, propertyId: other.property }, (q) => q(ins(ids.tenant, ids.property))),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(asApp({ tenantId: null }, (q) => q(ins(ids.tenant, ids.property)))).rejects.toMatchObject({
      code: '42501',
    });
    const ok = await asApp({ tenantId: ids.tenant, propertyId: ids.property }, (q) => q(ins(ids.tenant, ids.property)));
    expect(ok.rowCount).toBe(1);
  });

  it('BR-MNY-03: ps_system and ps_readonly have no access to the import record or the credit tables (42501)', async () => {
    const readonly = createPool({
      connectionString: h.db.url('ps_readonly'),
      max: 1,
      applicationName: 'qa-s3-readonly',
    });
    try {
      for (const [who, pool] of [
        ['ps_system', h.db.systemPool],
        ['ps_readonly', readonly],
      ] as const)
        for (const t of ['opening_import', 'credit_application', 'advance_credit'])
          await expect(pool.query(`SELECT 1 FROM receivables.${t} LIMIT 1`), `${who} ${t}`).rejects.toMatchObject({
            code: '42501',
          });
    } finally {
      await readonly.end();
    }
  });

  it('BR-MNY-04: the database refuses a credit application that breaks its own shape (check, foreign key and uniqueness)', async () => {
    const ctx = { tenantId: ids.tenant, propertyId: ids.property };
    const ins = (cols: Record<string, string | number | null>) => {
      const row = {
        id: h.ids.next(),
        tenant_id: ids.tenant,
        property_id: ids.property,
        account_id: ids.account,
        lot_id: ids.lot,
        invoice_id: ids.invoice,
        reverses_id: null,
        amount_minor: 100,
        ...cols,
      };
      const keys = Object.keys(row);
      return asApp(ctx, (q) =>
        q(
          `INSERT INTO receivables.credit_application (${keys.join(',')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(',')})`,
          Object.values(row),
        ),
      );
    };
    // A reversal must be negative; an application positive.
    await expect(ins({ reverses_id: ids.application, amount_minor: 100 })).rejects.toMatchObject({ code: '23514' });
    await expect(ins({ amount_minor: -100 })).rejects.toMatchObject({ code: '23514' });
    await expect(ins({ amount_minor: 0 })).rejects.toMatchObject({ code: '23514' });
    // An application names an invoice and lot of its own account and property.
    await expect(ins({ invoice_id: other.invoice })).rejects.toMatchObject({ code: '23503' });
    await expect(ins({ lot_id: other.lot })).rejects.toMatchObject({ code: '23503' });
    // A reversal of an application of another account is refused.
    await expect(ins({ reverses_id: other.application, amount_minor: -100 })).rejects.toMatchObject({ code: '23503' });
    // A reversal returns to its own lot; the one reversal of an application is unique.
    await ins({ reverses_id: ids.application, amount_minor: -4000 });
    await expect(ins({ reverses_id: ids.application, amount_minor: -4000 })).rejects.toMatchObject({ code: '23505' });
  });

  it('BR-MNY-04: the database refuses a negative cached balance, a zero lot, and a ledger row with no change', async () => {
    const ctx = { tenantId: other.tenant, propertyId: other.property };
    await expect(
      asApp(ctx, (q) =>
        q(`UPDATE receivables.billable_account SET advance_balance_minor = -1 WHERE id = $1`, [other.account]),
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      asApp(ctx, (q) => q(`UPDATE receivables.billable_account SET balance_minor = -1 WHERE id = $1`, [other.account])),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      asApp(ctx, (q) =>
        q(
          `INSERT INTO receivables.advance_credit (id, tenant_id, property_id, account_id, credit_on, original_minor, origin, ref_type, ref_id)
           VALUES ($1, $2, $3, $4, '2026-01-01', 0, 'opening_advance', 'x', $1)`,
          [h.ids.next(), other.tenant, other.property, other.account],
        ),
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('BR-MNY-03: a posted invoice cannot be turned into an opening invoice (or back) and its due date cannot move before its issue date', async () => {
    const ctx = { tenantId: other.tenant, propertyId: other.property };
    await expect(
      asApp(ctx, (q) => q(`UPDATE receivables.invoice SET source = 'opening' WHERE id = $1`, [other.invoice])),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      asApp(ctx, (q) => q(`UPDATE receivables.invoice SET due_date = issue_date - 1 WHERE id = $1`, [other.invoice])),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      asApp(ctx, (q) =>
        q(`UPDATE receivables.invoice SET total_minor = total_minor + 1 WHERE id = $1`, [other.invoice]),
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });
});
