import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { buildWorld, createProperty, freshToken, type TenantWorld } from './support/world';

/**
 * OQ-69 / OQ-83 / OQ-84 prefix rules over HTTP and real PostgreSQL. Dates are fixed, so every year is a literal:
 * 25 March 2027 is in the financial year 2026 and 5 April 2027 in 2027 (April start).
 */
let h: Harness;
let a: TenantWorld;
let token: string;

beforeAll(async () => {
  h = await startHarness();
  a = (await buildWorld(h)).alpha;
  token = a.admin.accessToken;
}, 300_000);
afterAll(async () => {
  h?.clock.reset();
  await h?.close();
});

async function at(istIso: string): Promise<void> {
  h.clock.advanceMs(Date.parse(`${istIso}+05:30`) - h.clock.now().getTime());
  token = await freshToken(h, a.admin);
}
let serial = 0;
const registration = () => `32PREFX${String(++serial).padStart(4, '0')}P1Z5`;
const key = () => `prefix-test-key-${h.ids.next()}`;
const bank = {
  accountHolderName: 'Prefix Test Trust',
  accountNumber: '200300400500',
  ifsc: 'TEST0000001',
  bankName: 'Synthetic Test Bank',
};
const property = () => createProperty(h, token, `Prefix ${h.ids.next()}`);
const create = (propertyId: string, taxRegistration: string, over: Record<string, unknown> = {}) =>
  h.req('post', `/properties/${propertyId}/collecting-entities`, {
    token,
    body: { legalName: 'Prefix Test Trust', taxRegistration, bank, ...over },
    headers: { 'Idempotency-Key': key() },
  });

describe('OQ-83 when no default prefix is free', () => {
  it('OQ-83 / OQ-82: 409 CONFLICT on prefix, never NUMBER_SERIES_EXHAUSTED, and nothing is written', async () => {
    await at('2027-03-25T12:00:00');
    const tax = registration();
    const defaults = [
      'INV',
      ...Array.from({ length: 8 }, (_, i) => `INV${i + 2}`),
      ...Array.from({ length: 90 }, (_, i) => `IN${i + 10}`),
    ];
    for (const prefix of defaults) {
      const [entity, otherProperty] = [h.ids.next(), h.ids.next()];
      await h.db.superPool.query(
        `INSERT INTO receivables.collecting_entity
           (id, tenant_id, property_id, legal_name, tax_registration, effective_from, account_last4, wrapped_dek, bank_sealed)
         VALUES ($1,$2,$3,'Holder',$4,'2026-04-01','1234','\\x00','\\x00')`,
        [entity, a.tenantId, otherProperty, tax],
      );
      await h.db.superPool.query(
        `INSERT INTO receivables.number_series
           (id, tenant_id, property_id, collecting_entity_id, series, financial_year, tax_registration, prefix)
         VALUES ($1,$2,$3,$4,'invoice',2026,$5,$6)`,
        [h.ids.next(), a.tenantId, otherProperty, entity, tax, prefix],
      );
    }
    const p = await property();
    const res = await create(p, tax);
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'CONFLICT', details: [{ field: 'prefix' }] });
    const { rows } = await h.db.superPool.query(`SELECT 1 FROM receivables.collecting_entity WHERE property_id = $1`, [
      p,
    ]);
    expect(rows).toEqual([]);
  });
});

describe('OQ-83 / OQ-84 a roll-over over two properties', () => {
  const series = async (p: string) =>
    (await h.get(`/properties/${p}/number-series`, token)).body.items as {
      id: string;
      series: string;
      financialYear: number;
      prefix: string;
      version: number;
    }[];

  it('OQ-84: the April property skips the carried prefixes, typed and patched ones are 409, and the March property rolls over', async () => {
    h.clock.reset();
    await at('2027-03-25T12:00:00');
    const tax = registration();
    const p = await property();
    const ep = await create(p, tax);
    expect(ep.status).toBe(201);

    await at('2027-04-05T12:00:00');
    const q = await property();
    const typed = await create(q, tax, { invoicePrefix: 'INV' });
    expect(typed.status, JSON.stringify(typed.body)).toBe(409);
    expect(typed.body.error).toMatchObject({ code: 'CONFLICT', details: [{ field: 'prefix' }] });

    const eq = await create(q, tax);
    expect(eq.status, JSON.stringify(eq.body)).toBe(201);
    const invoice = (await series(q)).find((s) => s.series === 'invoice')!;
    expect(invoice).toMatchObject({ financialYear: 2027, prefix: 'INV2' });
    const patched = await h.patch(`/properties/${q}/number-series/${invoice.id}`, token, {
      version: invoice.version,
      prefix: 'INV',
    });
    expect(patched.status).toBe(409);

    const r = await property();
    const er = await create(r, registration());
    expect(er.status).toBe(201);
    const moved = await h.patch(`/properties/${r}/collecting-entities/${er.body.id}`, token, {
      version: 1,
      taxRegistration: tax,
    });
    expect(moved.status).toBe(409);

    const opened = await h.req('post', `/properties/${p}/number-series`, {
      token,
      body: { collectingEntityId: ep.body.id, series: 'invoice', financialYear: 2027 },
      headers: { 'Idempotency-Key': key() },
    });
    expect(opened.status, JSON.stringify(opened.body)).toBe(201);
    expect(opened.body).toMatchObject({ financialYear: 2027, prefix: 'INV', nextNumber: 1 });
  });
});
