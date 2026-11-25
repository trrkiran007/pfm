import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { expectStatus } from './support/registry';
import { LINE, makeProperty, postInvoice, unitBody, type PropertyFixture } from './support/receivables-s2';
import { buildWorld, freshToken, type TenantWorld, type World } from './support/world';

/**
 * I4 slice 7 part 4, PRP-07: the unit detail lists the unit's invoices (ids, display number, dates, totals, state and
 * isOverdue), read through receivables' published query in one call. Isolation: another tenant's or property's unit is
 * 404 and shows no invoice. Drafts and other units' invoices are never listed (ADR-0008: the number is display only).
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let b: TenantWorld;
let token: string;
let pm2Token: string;
let otherTenantToken: string;
let P: PropertyFixture;
let invoiceId: string;
let invoiceNumberUnitId: string;

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
  token = await freshToken(h, a.admin);
  pm2Token = await freshToken(h, a.pm2);
  otherTenantToken = await freshToken(h, b.admin);
  P = await makeProperty(h, token, 'Unit Invoices', { unitCodes: ['U-1', 'U-2'] });
  invoiceId = (await expectStatus(await postInvoice(h, token, P.id, unitBody(P.units['U-1']!, [LINE])), 201))
    .id as string;
  invoiceNumberUnitId = P.units['U-1']!;
}, 600_000);

afterAll(async () => {
  await h?.close();
});

describe('PRP-07 unit detail lists the unit invoices', () => {
  it('PRP-07 / BIL-07: the unit detail of a unit with a posted invoice lists it, with its display number and state', async () => {
    const detail = await expectStatus(await h.get(`/properties/${P.id}/units/${invoiceNumberUnitId}`, token), 200);
    expect(detail.invoicesVisible).toBe(true);
    expect(detail.invoices).toEqual([
      expect.objectContaining({
        id: invoiceId,
        unitId: invoiceNumberUnitId,
        number: expect.any(String),
        status: 'posted',
        issueDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
        dueDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
        totalMinor: 118000,
        amountPaidMinor: 0,
        isOverdue: expect.any(Boolean),
      }),
    ]);
  });

  it('PRP-07: a unit without invoices lists none, and the answer still says the invoices are visible', async () => {
    const detail = await expectStatus(await h.get(`/properties/${P.id}/units/${P.units['U-2']!}`, token), 200);
    expect(detail.invoices).toEqual([]);
    expect(detail.invoicesVisible).toBe(true);
  });

  it('PRP-07 isolation: another tenant gets 404 for the unit and sees none of its invoices', async () => {
    const res = await h.get(`/properties/${P.id}/units/${invoiceNumberUnitId}`, otherTenantToken);
    expect(res.status).toBe(404);
    expect(JSON.stringify(res.body)).not.toContain(invoiceId);
  });

  it('PRP-07 isolation: a staff member of another property gets 404 for the unit', async () => {
    const res = await h.get(`/properties/${P.id}/units/${invoiceNumberUnitId}`, pm2Token);
    expect(res.status).toBe(404);
    expect(JSON.stringify(res.body)).not.toContain(invoiceId);
  });
});
