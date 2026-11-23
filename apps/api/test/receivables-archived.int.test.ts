import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { buildWorld, createProperty, type TenantWorld, type World } from './support/world';

/**
 * D1 / ORG-07 (BRD): "Archived properties are read-only and excluded from invoice runs and notifications." Every
 * receivables write on an archived property is refused with 422 PROPERTY_ARCHIVED (the code tenancy already uses),
 * before anything is written. Reads still work. Another tenant's write is 404, not a hint that the property exists.
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let b: TenantWorld;

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
}, 300_000);
afterAll(async () => {
  await h?.close();
});

const bank = {
  accountHolderName: 'Archive Trust',
  accountNumber: '900800700600',
  ifsc: 'TEST0000001',
  bankName: 'Synthetic Test Bank',
};
let serial = 0;
const registration = () => `27ARCHV${String(++serial).padStart(4, '0')}A1Z5`;
const key = () => `archived-key-${h.ids.next()}`;
const year = () => Number(new Date().toISOString().slice(0, 4));

/** A property with one entity in force, a scheduled change of it, and a series; then archived (version 1). */
async function archivedFixture(): Promise<{
  p: string;
  entity: string;
  change: string;
  series: string;
}> {
  const p = await createProperty(h, a.admin.accessToken, `Archived ${h.ids.next().slice(-8)}`);
  const first = await h.req('post', `/properties/${p}/collecting-entities`, {
    token: a.admin.accessToken,
    body: { legalName: 'Archive Trust', taxRegistration: registration(), bank, effectiveFrom: '2024-04-01' },
    headers: { 'Idempotency-Key': key() },
  });
  expect(first.status, JSON.stringify(first.body)).toBe(201);
  const change = await h.req('post', `/properties/${p}/collecting-entities`, {
    token: a.admin.accessToken,
    body: {
      legalName: 'Archive Trust Two',
      taxRegistration: registration(),
      bank,
      replacesEntityId: first.body.id,
      replacesVersion: first.body.version,
    },
    headers: { 'Idempotency-Key': key() },
  });
  expect(change.status, JSON.stringify(change.body)).toBe(201);
  const series = (await h.get(`/properties/${p}/number-series`, a.admin.accessToken)).body.items as { id: string }[];
  expect(series.length).toBeGreaterThan(0);
  const archive = await h.post(`/properties/${p}/archive`, a.admin.accessToken, { version: 1 });
  expect(archive.status, JSON.stringify(archive.body)).toBe(200);
  return { p, entity: first.body.id, change: change.body.id, series: series[0]!.id };
}

const rowCounts = async (p: string) =>
  (
    await h.db.superPool.query<{ entities: number; series: number; audit: number }>(
      `SELECT (SELECT count(*)::int FROM receivables.collecting_entity WHERE property_id = $1) AS entities,
              (SELECT count(*)::int FROM receivables.number_series WHERE property_id = $1) AS series,
              (SELECT count(*)::int FROM audit.audit_log WHERE property_id = $1) AS audit`,
      [p],
    )
  ).rows[0]!;

describe('D1 / ORG-07 an archived property is read-only for receivables', () => {
  it('D1: every receivables write on an archived property is 422 PROPERTY_ARCHIVED and writes nothing', async () => {
    const f = await archivedFixture();
    const P = `/properties/${f.p}`;
    const before = await rowCounts(f.p);
    const refused = [
      h.req('post', `${P}/collecting-entities`, {
        token: a.admin.accessToken,
        body: {
          legalName: 'Late',
          taxRegistration: registration(),
          bank,
          replacesEntityId: f.entity,
          replacesVersion: 1,
        },
        headers: { 'Idempotency-Key': key() },
      }),
      h.patch(`${P}/collecting-entities/${f.entity}`, a.admin.accessToken, { version: 1, legalName: 'Late' }),
      h.post(`${P}/collecting-entities/${f.change}/cancel-change`, a.admin.accessToken, { version: 1 }),
      h.patch(`${P}/billing-settings`, a.admin.accessToken, { version: 1, invoiceDay: 2 }),
      h.req('post', `${P}/number-series`, {
        token: a.admin.accessToken,
        body: { collectingEntityId: f.entity, series: 'invoice', financialYear: year() + 1 },
        headers: { 'Idempotency-Key': key() },
      }),
      h.patch(`${P}/number-series/${f.series}`, a.admin.accessToken, { version: 1, nextNumber: 9 }),
    ];
    for (const call of refused) {
      const res = await call;
      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(res.body.error.code).toBe('PROPERTY_ARCHIVED');
    }
    expect(await rowCounts(f.p)).toEqual(before);
    const version = await h.get(`${P}/billing-settings`, a.admin.accessToken);
    expect(version.body.version).toBe(1);
  });

  it('D1: reads of an archived property still answer 200', async () => {
    const f = await archivedFixture();
    const P = `/properties/${f.p}`;
    expect((await h.get(`${P}/collecting-entities`, a.admin.accessToken)).status).toBe(200);
    expect((await h.get(`${P}/collecting-entities/${f.entity}`, a.admin.accessToken)).status).toBe(200);
    expect((await h.get(`${P}/billing-settings`, a.admin.accessToken)).status).toBe(200);
    expect((await h.get(`${P}/number-series`, a.admin.accessToken)).status).toBe(200);
  });

  it('@isolation D1: another tenant writing to an archived property gets 404, not PROPERTY_ARCHIVED', async () => {
    const f = await archivedFixture();
    const res = await h.patch(`/properties/${f.p}/billing-settings`, b.admin.accessToken, {
      version: 1,
      invoiceDay: 2,
    });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });
});
