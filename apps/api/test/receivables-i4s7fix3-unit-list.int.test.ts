import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { expectStatus } from './support/registry';
import { LINE, makeProperty, postInvoice, sql, unitBody, type PropertyFixture } from './support/receivables-s2';
import { buildWorld, freshToken, type TenantWorld } from './support/world';

/**
 * I4 slice 7 fix pass 3, m5 (PRP-07): the unit detail's invoices are bounded (the most recent N, N a stored property setting
 * with default 50), say whether more exist, and a failed read of receivables degrades the unit detail (invoicesVisible false)
 * instead of failing it.
 */
let h: Harness;
let a: TenantWorld;
let token: string;
let P: PropertyFixture;
let unitId: string;
const posted: string[] = [];

beforeAll(async () => {
  h = await startHarness();
  a = (await buildWorld(h)).alpha;
  token = await freshToken(h, a.admin);
  P = await makeProperty(h, token, 'M5 Unit List', { unitCodes: ['L-1'] });
  unitId = P.units['L-1']!;
  for (let i = 0; i < 3; i += 1) {
    const res = await postInvoice(h, token, P.id, unitBody(unitId, [LINE]));
    expect(res.status).toBe(201);
    posted.push(res.body.id as string);
  }
}, 600_000);
afterAll(async () => {
  await h?.close();
});

describe('PRP-07 m5 (fix 3): the unit detail lists a bounded, most-recent set of its invoices', () => {
  it('m5: the stored list limit defaults to 50 (column default read back from PostgreSQL)', async () => {
    const rows = await sql<{ def: string | null }>(
      h,
      `SELECT column_default AS def FROM information_schema.columns
        WHERE table_schema = 'receivables' AND table_name = 'property_billing'
          AND column_name = 'unit_invoice_list_limit'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.def).toMatch(/^50\b/);
  });

  it('m5: with a stored limit of 2 the detail lists the two most recent invoices and says more exist', async () => {
    await sql(
      h,
      `UPDATE receivables.property_billing SET unit_invoice_list_limit = 2 WHERE property_id = $1`,
      [P.id],
    );
    const detail = await expectStatus(await h.get(`/properties/${P.id}/units/${unitId}`, token), 200);
    expect(detail.invoicesVisible).toBe(true);
    expect(detail.invoicesHasMore).toBe(true);
    expect(detail.invoices.map((i: { id: string }) => i.id)).toEqual([posted[2], posted[1]]);
  });

  it('m5: when the list fits the limit it says nothing more exists', async () => {
    await sql(
      h,
      `UPDATE receivables.property_billing SET unit_invoice_list_limit = 50 WHERE property_id = $1`,
      [P.id],
    );
    const detail = await expectStatus(await h.get(`/properties/${P.id}/units/${unitId}`, token), 200);
    expect(detail.invoicesHasMore).toBe(false);
    expect(detail.invoices).toHaveLength(3);
  });

  it('m5 degradation: a failed read of receivables leaves the unit detail answering 200 with invoicesVisible false', async () => {
    await sql(h, `REVOKE SELECT ON receivables.invoice FROM ps_app`);
    try {
      const res = await h.get(`/properties/${P.id}/units/${unitId}`, token);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.invoicesVisible).toBe(false);
      expect(res.body.invoices).toEqual([]);
    } finally {
      await sql(h, `GRANT SELECT ON receivables.invoice TO ps_app`);
    }
  });
});
