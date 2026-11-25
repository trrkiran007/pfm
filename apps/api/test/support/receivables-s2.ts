import { expect } from 'vitest';
import type { Harness } from './harness';
import { allItems, csvPost, expectStatus, node, setLevels, unitType } from './registry';
import { address, type Persona } from './world';

/**
 * Independent contract-tester support (I4 slice 2): fixtures and database-truth checkers for invoices, ledger and
 * numbering. Everything the checkers assert comes from BR-MNY-02, BR-MNY-04 and BR-MNY-05 as written in the BRD, read
 * back with the container superuser, never from the code under test.
 */
export const BANK = {
  accountHolderName: 'QA Slice Two Trust',
  accountNumber: '510020030040',
  ifsc: 'TEST0QASL02',
  bankName: 'Synthetic Test Bank',
};
export const LINE = { description: 'Maintenance charge', hsnSac: '998713', taxRateBp: 1800, amountMinor: 100_000 };

let keySerial = 0;
export const newKey = (h: Harness) => `qa-s2-${h.ids.next()}-${++keySerial}`;
let gstSerial = 0;
export const newGstin = () => `36QASLT${String(++gstSerial).padStart(4, '0')}Q1Z5`;

export const sql = async <T extends Record<string, unknown>>(h: Harness, text: string, params: unknown[] = []) =>
  (await h.db.superPool.query(text, params)).rows as T[];

export const deadlocks = async (h: Harness) =>
  Number(
    (
      await sql<{ d: string }>(
        h,
        `SELECT deadlocks::text AS d FROM pg_stat_database WHERE datname = current_database()`,
      )
    )[0]!.d,
  );

export interface PropertyFixture {
  readonly id: string;
  readonly units: Record<string, string>;
  readonly entityId: string;
}

export interface FixtureOptions {
  readonly timezone?: string;
  /** A code ending in ! is imported occupied. */
  readonly unitCodes?: readonly string[];
  /** Undefined gives a synthetic GSTIN (OQ-70); null gives an entity without a registration. */
  readonly taxRegistration?: string | null;
  readonly invoicePrefix?: string;
  readonly noEntity?: boolean;
  /** NFR-02 harness: every unit gets this area in square feet (a per-area line needs it). Undefined leaves the area blank. */
  readonly unitArea?: number;
}

/** A property with a structure, vacant units and one collecting entity in force from the property's today. */
export async function makeProperty(
  h: Harness,
  token: string,
  name: string,
  o: FixtureOptions = {},
): Promise<PropertyFixture> {
  const res = await h.post('/properties', token, {
    templateCode: 'RESIDENTIAL_COMMUNITY',
    name: `${name} ${h.ids.next().slice(-6)}`,
    address: address(`${name} Road`),
    timezone: o.timezone ?? 'Asia/Kolkata',
    currency: 'INR',
  });
  const id = (await expectStatus(res, 201)).id as string;
  await setLevels(h, id, token);
  await node(h, id, token, { name: 'Tower Q' });
  await unitType(h, id, token, 'Flat', 'flat');
  const codes = o.unitCodes ?? ['Q-001', 'Q-002', 'Q-003'];
  const csv =
    [
      'code,unitType,structurePath,area,areaUom,bedrooms,status',
      ...codes.map(
        (c) =>
          `${c.replace('!', '')},Flat,Tower Q,${o.unitArea ?? ''},${o.unitArea === undefined ? '' : 'sqft'},,${c.endsWith('!') ? 'occupied' : 'vacant'}`,
      ),
    ].join('\r\n') + '\r\n';
  expect((await csvPost(h, `/properties/${id}/units/import`, token, csv)).status).toBe(200);
  const units: Record<string, string> = {};
  for (const u of await allItems(h, `/properties/${id}/units`, token)) units[u.code as string] = u.id as string;
  let entityId = '';
  if (!o.noEntity) {
    const body: Record<string, unknown> = {
      legalName: 'QA Slice Two Trust',
      // R1 / OQ-70: a taxed line needs a registration; the fixture gives a synthetic one unless a test asks for none.
      taxRegistration: o.taxRegistration === undefined ? newGstin() : o.taxRegistration,
      bank: BANK,
    };
    if (o.invoicePrefix) body.invoicePrefix = o.invoicePrefix;
    const e = await expectStatus(
      await h.req('post', `/properties/${id}/collecting-entities`, {
        token,
        body,
        headers: { 'Idempotency-Key': newKey(h) },
      }),
      201,
    );
    entityId = e.id as string;
  }
  return { id, units, entityId };
}

export const postInvoice = (h: Harness, token: string, propertyId: string, body: unknown, idem = newKey(h)) =>
  h.req('post', `/properties/${propertyId}/invoices`, { token, body, headers: { 'Idempotency-Key': idem } });

export const cancelInvoice = (
  h: Harness,
  token: string,
  propertyId: string,
  invoiceId: string,
  body: unknown,
  idem = newKey(h),
) =>
  h.req('post', `/properties/${propertyId}/invoices/${invoiceId}/cancel`, {
    token,
    body,
    headers: { 'Idempotency-Key': idem },
  });

export const unitBody = (unitId: string, lines: unknown[] = [LINE]) => ({ target: { unitId }, lines });

export const tokenOf = (p: Persona) => p.accessToken;

/**
 * BR-MNY-04 and BR-MNY-05 read back from PostgreSQL for the given properties. `financialYearStartMonth` is the month
 * the numbers' year code was built from (default April). `skipSettlementCheck` is for accounts a test deliberately
 * settled by direct SQL.
 */
export async function expectLedgerAndNumbering(
  h: Harness,
  properties: readonly string[],
  label: string,
  o: { startMonth?: number } = {},
): Promise<void> {
  // BR-MNY-04: the stored balance equals the recomputation from the ledger, the sequence has no gap, the "after" columns chain.
  const accounts = await sql<{
    id: string;
    balance: string;
    advance: string;
    seq: string;
    n: string;
    mx: string | null;
    sum_b: string;
    sum_a: string;
    invoiced: string;
  }>(
    h,
    `SELECT a.id, a.balance_minor::text AS balance, a.advance_balance_minor::text AS advance, a.ledger_seq::text AS seq,
            count(l.id)::text AS n, max(l.seq)::text AS mx,
            COALESCE(sum(l.balance_delta), 0)::text AS sum_b, COALESCE(sum(l.advance_delta), 0)::text AS sum_a,
            COALESCE((SELECT sum(i.total_minor - i.amount_paid_minor) FROM receivables.invoice i
                       WHERE i.account_id = a.id AND i.status <> 'cancelled'), 0)::text AS invoiced
       FROM receivables.billable_account a LEFT JOIN receivables.ledger_entry l ON l.account_id = a.id
      WHERE a.property_id = ANY($1::uuid[]) GROUP BY a.id`,
    [properties],
  );
  for (const a of accounts) {
    expect(a.balance, `${label}: account ${a.id} cached balance equals the ledger sum (BR-MNY-04)`).toBe(a.sum_b);
    expect(a.advance, `${label}: account ${a.id} cached advance equals the ledger sum`).toBe(a.sum_a);
    expect(a.seq, `${label}: account ${a.id} ledger_seq equals the entry count`).toBe(a.n);
    expect(a.mx ?? '0', `${label}: account ${a.id} ledger sequence is 1..n`).toBe(a.n);
    expect(a.balance, `${label}: account ${a.id} balance equals non-cancelled invoices less paid (BR-MNY-04)`).toBe(
      a.invoiced,
    );
  }
  const broken = await sql<{ account_id: string; seq: string }>(
    h,
    `SELECT account_id, seq::text FROM (
        SELECT account_id, seq, balance_after, advance_after,
               sum(balance_delta) OVER w AS b, sum(advance_delta) OVER w AS a, row_number() OVER w AS rn
          FROM receivables.ledger_entry WHERE property_id = ANY($1::uuid[])
        WINDOW w AS (PARTITION BY account_id ORDER BY seq)) t
      WHERE balance_after <> b OR advance_after <> a OR seq <> rn`,
    [properties],
  );
  expect(broken, `${label}: every ledger row's balance_after is the running sum`).toEqual([]);

  // Every invoice: total is the sum of its lines, tax is the sum of the line taxes, CGST + SGST = tax (BR-MNY-02).
  const bad = await sql<{ id: string }>(
    h,
    `SELECT i.id FROM receivables.invoice i
       LEFT JOIN receivables.invoice_line l ON l.invoice_id = i.id
      WHERE i.property_id = ANY($1::uuid[]) GROUP BY i.id
     HAVING i.subtotal_minor <> COALESCE(sum(l.amount_minor) FILTER (WHERE l.kind = 'charge'), 0)
         OR i.tax_minor <> COALESCE(sum(l.tax_minor), 0)
         OR i.round_off_minor <> COALESCE(sum(l.amount_minor) FILTER (WHERE l.kind = 'round_off'), 0)
         OR i.total_minor <> COALESCE(sum(l.amount_minor), 0) + COALESCE(sum(l.tax_minor), 0)`,
    [properties],
  );
  expect(bad, `${label}: invoice totals equal the sum of their lines (BR-MNY-02)`).toEqual([]);

  // BR-MNY-05: per series, sequence numbers are exactly 1..n (cancelled ones included), next_number is n + 1.
  // H1: every series kind (invoice and opening, I4 slice 3) is gapless, not only the invoice series.
  const series = await sql<{
    id: string;
    series: string;
    prefix: string;
    financial_year: number;
    next_number: string;
    n: string;
    mx: string | null;
    distinct_n: string;
    wrong_number: string;
  }>(
    h,
    `SELECT s.id, s.series, s.prefix, s.financial_year, s.next_number::text, count(i.id)::text AS n, max(i.sequence_no)::text AS mx,
            count(DISTINCT i.sequence_no)::text AS distinct_n,
            count(*) FILTER (WHERE i.number IS DISTINCT FROM s.prefix || '/' ||
                right(s.financial_year::text, 2) || right((s.financial_year + CASE WHEN $2 = 1 THEN 0 ELSE 1 END)::text, 2)
                || '/' || lpad(i.sequence_no::text, 6, '0'))::text AS wrong_number
       FROM receivables.number_series s LEFT JOIN receivables.invoice i ON i.number_series_id = s.id
      WHERE s.property_id = ANY($1::uuid[]) GROUP BY s.id`,
    [properties, o.startMonth ?? 4],
  );
  for (const s of series) {
    const name = `${s.series} series ${s.prefix}/${s.financial_year}`;
    expect(s.distinct_n, `${label}: ${name} has no duplicate number`).toBe(s.n);
    expect(s.mx ?? '0', `${label}: ${name} is gapless 1..n (BR-MNY-05)`).toBe(s.n);
    expect(s.next_number, `${label}: ${name} next_number is n + 1`).toBe(String(Number(s.n) + 1));
    expect(s.wrong_number, `${label}: ${name} numbers are PREFIX/YYNN/NNNNNN`).toBe('0');
  }
}
