import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEV_PASSWORD, seedDemo, type DemoSeed } from '../scripts/seed-core';
import { communicationsPipeline } from './support/e2e-communications';
import { drainInvoiceNotices, drainRunPosts } from './support/e2e-worker';
import { DEVICE, startHarness, type Harness } from './support/harness';
import { todayIst } from './support/receivables-invariants';
import { expectLedgerAndNumbering, newKey, sql } from './support/receivables-s2';

/**
 * I4 slice 8 contract probes for the E2E-02 amounts, numbering and re-run (BR-BIL-01, BR-MNY-02, BR-MNY-04, BR-MNY-05).
 * Expected paise are computed here from the plan as written in I4.md (fixed 500.00 plus 3.00 per sq ft at 18 per cent per
 * line, half-up), never from server output. The run is driven through the public API; the worker steps are driven from the
 * outbox; every expectation is read back from PostgreSQL as the container owner.
 */
let h: Harness;
let seed: DemoSeed;
let green = '';
let club = '';

const halfUp = (x: bigint) => (x * 1800n + 5000n) / 10000n; // 18 per cent in basis points, half-up
const lineTotal = (x: bigint) => x + halfUp(x);
/** Fixed 500.00 and 3.00 per sq ft, each line taxed on its own. */
const flat = (sqft: bigint) => lineTotal(50000n) + lineTotal(300n * sqft);
const member = lineTotal(250000n);

async function staff(propertyId: string): Promise<string> {
  const login = await h.req('post', '/auth/login', {
    body: { email: 'accountant@propsquare.test', password: DEV_PASSWORD, device: DEVICE },
  });
  expect(login.status, 'sign in as the demo accountant').toBe(200);
  const sw = await h.post('/auth/context', login.body.accessToken, {
    tenantId: seed.tenantId,
    propertyId,
    scope: 'tenant',
  });
  expect(sw.status).toBe(200);
  return sw.body.accessToken as string;
}

const runsPath = (p: string) => `/properties/${p}/invoice-runs`;
async function preview(token: string, p: string) {
  return h.req('post', runsPath(p), {
    token,
    body: { kind: 'recurring', period: todayIst(h) },
    headers: { 'Idempotency-Key': newKey(h) },
  });
}
async function post(token: string, p: string, run: { id: string; version: number }) {
  const res = await h.req('post', `${runsPath(p)}/${run.id}/post`, {
    token,
    body: { version: run.version },
    headers: { 'Idempotency-Key': newKey(h) },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(202);
  await drainRunPosts(h, p);
  await drainInvoiceNotices(h, p);
}

beforeAll(async () => {
  h = await startHarness();
  seed = await seedDemo({
    services: h.built.services,
    pool: h.built.pool,
    otp: h.otp,
    invites: h.invites,
    migrate: (text, params) => h.db.superPool.query(text, params),
  });
  green = seed.greenId;
  club = seed.clubId;
}, 600_000);
afterAll(async () => {
  await h?.close();
});

describe('E2E-02 amounts (BR-MNY-02): independent of the server', () => {
  it('E2E-02: the independent arithmetic is the one the plan states (sanity of the probe itself)', () => {
    expect(flat(1050n)).toBe(430_700n);
    expect(flat(1450n)).toBe(572_300n);
    expect(member).toBe(295_000n);
  });

  let greenRun: { id: string; version: number; counts: Record<string, number> };
  it('E2E-02 / OQ-95: the Green Meadows preview has 200 unit items, ready, and no member item, no skip, no exception; every item total is the independent amount for its area', async () => {
    const token = await staff(green);
    const res = await preview(token, green);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    greenRun = res.body;
    expect(res.body.counts).toMatchObject({ items: 200, ready: 200, skipped: 0, exception: 0 });
    const rows = await sql<{ kind: string; state: string; code: string | null; total: string; sqft: string | null }>(
      h,
      `SELECT i.subject_kind AS kind, i.state, i.code, i.total_minor::text AS total, (u.area_x100 / 100)::text AS sqft
         FROM receivables.invoice_run_item i LEFT JOIN property_registry.unit u ON u.id = i.subject_id
        WHERE i.run_id = $1`,
      [res.body.id],
    );
    expect(rows).toHaveLength(200);
    for (const r of rows) {
      expect(r.kind).toBe('unit');
      expect(r.state).toBe('ready');
      expect(r.code).toBeNull();
      expect(BigInt(r.total), `unit of ${r.sqft} sq ft`).toBe(flat(BigInt(r.sqft!)));
    }
    const sum = rows.reduce((s, r) => s + BigInt(r.total), 0n);
    expect(sum).toBe(120n * flat(1050n) + 80n * flat(1450n));
  });

  it('E2E-02 / BR-MNY-02: after posting, each invoice has the two independent lines (tax rounded half-up per line, no round-off needed), the total is the sum of the rounded lines, and the invoice, ledger and account all carry that exact paise', async () => {
    const token = await staff(green);
    await post(token, green, greenRun);
    const invoices = await sql<{
      id: string;
      total: string;
      subtotal: string;
      tax: string;
      sqft: string;
      balance: string;
      status: string;
    }>(
      h,
      `SELECT i.id::text, i.total_minor::text AS total, i.subtotal_minor::text AS subtotal, i.tax_minor::text AS tax,
              (u.area_x100 / 100)::text AS sqft, a.balance_minor::text AS balance, i.status
         FROM receivables.invoice i JOIN receivables.billable_account a ON a.id = i.account_id
         JOIN property_registry.unit u ON u.id = a.unit_id
        WHERE i.property_id = $1`,
      [green],
    );
    expect(invoices).toHaveLength(200);
    for (const i of invoices) {
      const s = BigInt(i.sqft);
      expect(i.status).toBe('posted');
      expect(BigInt(i.total), 'invoice total').toBe(flat(s));
      expect(BigInt(i.subtotal), 'subtotal').toBe(50000n + 300n * s);
      expect(BigInt(i.tax), 'tax is the sum of per-line rounded tax').toBe(halfUp(50000n) + halfUp(300n * s));
      expect(BigInt(i.balance), 'account balance equals the unpaid invoice').toBe(flat(s));
    }
    const lines = await sql<{ n: string; amount: string; tax: string }>(
      h,
      `SELECT count(*)::text AS n, sum(amount_minor)::text AS amount, sum(tax_minor)::text AS tax
         FROM receivables.invoice_line WHERE property_id = $1 AND kind = 'charge'`,
      [green],
    );
    expect(lines[0]!.n).toBe('400');
    expect(BigInt(lines[0]!.amount)).toBe(200n * 50000n + 300n * (120n * 1050n + 80n * 1450n));
    // The ledger holds exactly one debit per invoice, for the invoice total.
    const ledger = await sql<{ n: string; total: string }>(
      h,
      `SELECT count(*)::text AS n, sum(balance_delta)::text AS total FROM receivables.ledger_entry WHERE property_id = $1`,
      [green],
    );
    expect(ledger[0]!.n).toBe('200');
    expect(BigInt(ledger[0]!.total)).toBe(120n * flat(1050n) + 80n * flat(1450n));
  });

  it('E2E-02 / BR-MNY-05: 200 invoice numbers, gapless 1..200, INV/<FY>/NNNNNN with the financial year of the run date, series next_number 201; ledger equals stored balances (BR-MNY-04)', async () => {
    const today = todayIst(h); // YYYY-MM-DD
    const y = Number(today.slice(0, 4));
    const fy = Number(today.slice(5, 7)) >= 4 ? y : y - 1;
    const code = `${String(fy).slice(2)}${String(fy + 1).slice(2)}`;
    const numbers = await sql<{ number: string; sequence_no: string }>(
      h,
      `SELECT number, sequence_no::text FROM receivables.invoice WHERE property_id = $1 ORDER BY sequence_no::bigint`,
      [green],
    );
    expect(numbers.map((n) => Number(n.sequence_no))).toEqual(Array.from({ length: 200 }, (_, k) => k + 1));
    for (const n of numbers) expect(n.number).toBe(`INV/${code}/${n.sequence_no.padStart(6, '0')}`);
    expect(new Set(numbers.map((n) => n.number)).size).toBe(200);
    await expectLedgerAndNumbering(h, [green], 'E2E-02 Green Meadows');
  });

  it('E2E-02 / BR-BIL-01: a re-run of the same period gives 0 ready items and posts 0 invoices; two raced re-run previews leave at most one live run; the number series is untouched', async () => {
    const token = await staff(green);
    const before = await sql<{ next: string }>(
      h,
      `SELECT next_number::text AS next FROM receivables.number_series WHERE property_id = $1 AND series = 'invoice'`,
      [green],
    );
    const again = await preview(token, green);
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expect(again.body.counts, JSON.stringify(again.body)).toMatchObject({ ready: 0 });
    await post(token, green, again.body);
    // Two previews of the same period raced: at most one live run (BR-BIL-01), the other is refused RUN_EXISTS.
    const raced = await Promise.all([preview(token, green), preview(token, green)]);
    const created = raced.filter((r) => r.status === 201);
    const refused = raced.filter((r) => r.status === 409);
    expect(created.length + refused.length, JSON.stringify(raced.map((r) => r.body))).toBe(2);
    expect(created.length, 'at most one live run per period').toBeLessThanOrEqual(1);
    for (const r of refused) expect(r.body.error.code).toBe('RUN_EXISTS');
    for (const r of created) {
      expect(r.body.counts).toMatchObject({ ready: 0 });
      await post(token, green, r.body);
    }
    expect(
      await sql<{ n: string }>(h, `SELECT count(*)::text AS n FROM receivables.invoice WHERE property_id = $1`, [
        green,
      ]),
    ).toEqual([{ n: '200' }]);
    expect(
      await sql<{ next: string }>(
        h,
        `SELECT next_number::text AS next FROM receivables.number_series WHERE property_id = $1 AND series = 'invoice'`,
        [green],
      ),
    ).toEqual(before);
    expect(before).toEqual([{ next: '201' }]);
    await expectLedgerAndNumbering(h, [green], 'E2E-02 after re-runs');
  });

  it('E2E-02 notify: one invoice-issued notice per billed member (200), none duplicated by the re-runs', async () => {
    // R25 M1 (A15): through the real Communications intake and dispatch; per billed member one email sent and one titled in-app item.
    const pipeline = sharedPipeline();
    await pipeline.run(seed.tenantId);
    const per = await pipeline.perMember(seed.tenantId, green, 'receivables.invoice.issued');
    expect(per).toHaveLength(200);
    expect(per.filter((m) => m.emailsSent !== 1 || m.inApp !== 1 || m.inAppTitled !== 1)).toEqual([]);
  });
});

describe('E2E-02 membership run: Meadows Club', () => {
  it('E2E-02 club: 150 member invoices of the independent amount (2,500.00 plus 18 per cent), gapless, ledger equal, re-run 0', async () => {
    const token = await staff(club);
    const res = await preview(token, club);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.counts).toMatchObject({ items: 150, ready: 150, skipped: 0, exception: 0 });
    await post(token, club, res.body);
    const inv = await sql<{ total: string; member: string | null }>(
      h,
      `SELECT i.total_minor::text AS total, a.member_id::text AS member
         FROM receivables.invoice i JOIN receivables.billable_account a ON a.id = i.account_id WHERE i.property_id = $1`,
      [club],
    );
    expect(inv).toHaveLength(150);
    expect(inv.every((i) => BigInt(i.total) === member && i.member !== null)).toBe(true);
    expect(new Set(inv.map((i) => i.member)).size).toBe(150);
    await expectLedgerAndNumbering(h, [club], 'E2E-02 Meadows Club');
    const again = await preview(token, club);
    expect(again.body.counts).toMatchObject({ ready: 0 });
    await post(token, club, again.body);
    expect(
      await sql<{ n: string }>(h, `SELECT count(*)::text AS n FROM receivables.invoice WHERE property_id = $1`, [club]),
    ).toEqual([{ n: '150' }]);
  });
});

/** R25 M1: one Communications pipeline for the journey (its fake email provider sees every send of the file). */
let pipelineOfJourney: ReturnType<typeof communicationsPipeline> | undefined;
const sharedPipeline = () => (pipelineOfJourney ??= communicationsPipeline(h));

describe('E2E-02 notify through Communications (I7 slice 3, COM-01, BR-COM-01, BR-COM-02)', () => {
  it('E2E-02 / COM-01 / BR-COM-02: the 200 invoice-issued requests reach each billed member once: 200 emails sent and 200 in-app items, none duplicated by the re-runs', async () => {
    // The pipeline the notify test above already ran (one fake provider per journey, so its sends are all counted here).
    const pipeline = sharedPipeline();
    await pipeline.run(seed.tenantId);
    await pipeline.run(seed.tenantId); // a second relay pass (redelivery) adds nothing
    const msgs = await sql<{ id: string; recipient_id: string; channel: string; status: string }>(
      h,
      `SELECT id::text, recipient_id::text, channel, status FROM communications.message
        WHERE tenant_id = $1 AND property_id = $2 AND template_key = 'receivables.invoice.issued'`,
      [seed.tenantId, green],
    );
    expect(msgs.filter((m) => m.channel === 'email' && m.status === 'sent')).toHaveLength(200);
    expect(new Set(msgs.map((m) => m.recipient_id)).size).toBe(200);
    const items = await sql<{ n: string }>(
      h,
      `SELECT count(DISTINCT recipient_id)::text AS n FROM communications.in_app_item
        WHERE tenant_id = $1 AND property_id = $2 AND template_key = 'receivables.invoice.issued'`,
      [seed.tenantId, green],
    );
    expect(items).toEqual([{ n: '200' }]);
    // The provider received exactly one email per member, each carrying our message id as its reference.
    const greenIds = new Set(msgs.map((m) => m.id));
    const toGreen = pipeline.email.sent.filter((s) => greenIds.has(s.clientReference));
    expect(toGreen).toHaveLength(200);
    expect(new Set(toGreen.map((s) => s.clientReference)).size).toBe(200);
    // COM-07: no address or name is stored on a message row.
    const raw = await sql<{ j: string }>(
      h,
      `SELECT row_to_json(m)::text AS j FROM communications.message m WHERE tenant_id = $1 AND property_id = $2 LIMIT 5`,
      [seed.tenantId, green],
    );
    expect(raw.map((r) => r.j).join('\n')).not.toMatch(/@example\.test|Demo Owner/);
  });
});
