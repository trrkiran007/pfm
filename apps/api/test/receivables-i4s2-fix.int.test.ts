import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { LINE, makeProperty, postInvoice, sql, unitBody, type PropertyFixture } from './support/receivables-s2';
import { buildWorld, type World } from './support/world';

/**
 * I4 slice 2 fix pass: refusals and rules added in this pass, over HTTP against real PostgreSQL (OQ-70, BR-BIL-04,
 * BR-PRK-08, BR-MNY-01, BR-BIL-06, ADR-0008, API-08). Each test reads its result back from the database.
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

const counts = async (propertyId: string) => {
  const inv = await sql<{ n: string }>(h, `SELECT count(*)::text AS n FROM receivables.invoice WHERE property_id = $1`, [
    propertyId,
  ]);
  const led = await sql<{ n: string }>(
    h,
    `SELECT count(*)::text AS n FROM receivables.ledger_entry WHERE property_id = $1`,
    [propertyId],
  );
  const series = await sql<{ next: number }>(
    h,
    `SELECT next_number AS next FROM receivables.number_series WHERE property_id = $1 AND series = 'invoice' ORDER BY next_number`,
    [propertyId],
  );
  return { invoices: inv[0]!.n, ledger: led[0]!.n, series: series.map((r) => r.next) };
};

describe('OQ-70 (R1): an entity without a tax registration cannot post taxed lines', () => {
  let P: PropertyFixture;
  beforeAll(async () => {
    P = await makeProperty(h, admin, 'Fix Tax None', { unitCodes: ['T-001'], taxRegistration: null });
  });

  it('OQ-70: a taxed line is 422 TAX_REGISTRATION_REQUIRED; nothing is written and no number is taken', async () => {
    const before = await counts(P.id);
    const r = await postInvoice(h, admin, P.id, unitBody(P.units['T-001']!, [{ ...LINE, taxRateBp: 1800 }]));
    expect(r.status, JSON.stringify(r.body)).toBe(422);
    expect(r.body.error.code).toBe('TAX_REGISTRATION_REQUIRED');
    expect(await counts(P.id)).toEqual(before);
  });

  it('OQ-70: one taxed line among untaxed ones refuses the whole invoice', async () => {
    const before = await counts(P.id);
    const r = await postInvoice(
      h,
      admin,
      P.id,
      unitBody(P.units['T-001']!, [
        { ...LINE, taxRateBp: 0 },
        { ...LINE, description: 'Taxed', taxRateBp: 500 },
      ]),
    );
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('TAX_REGISTRATION_REQUIRED');
    expect(await counts(P.id)).toEqual(before);
  });

  it('OQ-70: untaxed lines still post on an entity without a registration', async () => {
    const r = await postInvoice(h, admin, P.id, unitBody(P.units['T-001']!, [{ ...LINE, taxRateBp: 0 }]));
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.taxMinor).toBe(0);
    expect(r.body.totalMinor).toBe(LINE.amountMinor);
  });
});
