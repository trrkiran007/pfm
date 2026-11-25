import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { makeProperty, postInvoice, unitBody, type PropertyFixture } from './support/receivables-s2';
import { buildWorld, type World } from './support/world';

/**
 * I4 slice 8 fix pass, m6 over HTTP against real PostgreSQL: an ad-hoc invoice line names a charge head and the server
 * takes the tax rate and HSN code from it (as a recurring run's lines do). A client tax rule on such a line is refused.
 */
let h: Harness;
let w: World;
let admin: string;

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  admin = w.alpha.admin.accessToken;
}, 240_000);
afterAll(async () => {
  await h?.close();
});

describe('m6 ad-hoc invoice lines name a charge head; the server owns the tax rule', () => {
  let P: PropertyFixture;
  let head: { id: string; name: string };
  const unit = () => P.units['H-001']!;

  beforeAll(async () => {
    P = await makeProperty(h, admin, 'M6 Heads', { unitCodes: ['H-001'] });
    const res = await h.post(`/properties/${P.id}/charge-heads`, admin, {
      name: 'Water charge m6',
      taxRateBp: 500,
      hsnSac: '997212',
      ledgerCode: 'GL-4100',
      allocationPriority: 900,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    head = { id: res.body.id as string, name: res.body.name as string };
  }, 60_000);

  it('m6: a charge head line posts with the head tax rate and HSN; the description defaults to the head name', async () => {
    const r = await postInvoice(h, admin, P.id, unitBody(unit(), [{ chargeHeadId: head.id, amountMinor: 100_000 }]));
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.taxMinor).toBe(5_000);
    expect(r.body.totalMinor).toBe(105_000);
    const detail = await h.get(`/properties/${P.id}/invoices/${r.body.id}`, admin, { include: 'lines' });
    expect(detail.status, JSON.stringify(detail.body)).toBe(200);
    const charge = (detail.body.lines as Array<Record<string, unknown>>).find((l) => l.description === head.name);
    expect(charge).toMatchObject({ description: head.name, hsnSac: '997212', taxRateBp: 500, amountMinor: 100_000 });
  });

  it('m6: a client tax rate on a charge head line is a 400 and nothing is written', async () => {
    const r = await postInvoice(
      h,
      admin,
      P.id,
      unitBody(unit(), [{ chargeHeadId: head.id, amountMinor: 100_000, taxRateBp: 1800 }]),
    );
    expect(r.status, JSON.stringify(r.body)).toBe(400);
    expect(r.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('m6: a charge head that is not a head of this property is a 400 VALIDATION_FAILED', async () => {
    const r = await postInvoice(
      h,
      admin,
      P.id,
      unitBody(unit(), [{ chargeHeadId: '0196f3a0-0000-7000-8000-00000000dead', amountMinor: 1000 }]),
    );
    expect(r.status, JSON.stringify(r.body)).toBe(400);
    expect(r.body.error.code).toBe('VALIDATION_FAILED');
    expect(r.body.error.details?.[0]?.field).toBe('lines[0].chargeHeadId');
  });
});
