import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { buildWorld, createProperty, type TenantWorld } from './support/world';

/** A7 / OQ-86 / ADR-0007: every write of a versioned row moves its version, so a stale change is seen. */
let h: Harness;
let a: TenantWorld;

beforeAll(async () => {
  h = await startHarness();
  a = (await buildWorld(h)).alpha;
}, 300_000);
afterAll(async () => {
  await h?.close();
});

const bank = {
  accountHolderName: 'Version Trust',
  accountNumber: '500600700800',
  ifsc: 'TEST0000001',
  bankName: 'Synthetic Test Bank',
};
let serial = 0;
const registration = () => `21VERSN${String(++serial).padStart(4, '0')}V1Z5`;
const property = () => createProperty(h, a.admin.accessToken, `Versions ${h.ids.next()}`);
const create = (p: string, over: Record<string, unknown> = {}) =>
  h.req('post', `/properties/${p}/collecting-entities`, {
    token: a.admin.accessToken,
    body: { legalName: 'Version Trust', taxRegistration: registration(), bank, ...over },
    headers: { 'Idempotency-Key': `versions-key-${h.ids.next()}` },
  });
const entityRow = async (id: string) =>
  (
    await h.db.superPool.query(
      `SELECT effective_to::text AS effective_to, version FROM receivables.collecting_entity WHERE id = $1`,
      [id],
    )
  ).rows[0];
const seriesVersions = async (entity: string) =>
  (
    await h.db.superPool.query<{ version: number }>(
      `SELECT version FROM receivables.number_series WHERE collecting_entity_id = $1`,
      [entity],
    )
  ).rows.map((r) => r.version);

describe('OQ-86 the predecessor version', () => {
  it('OQ-86: scheduling and cancelling each bump it, so a change made with the pre-change version is 409 VERSION_CONFLICT', async () => {
    const p = await property();
    const first = await create(p);
    expect(first.body.version).toBe(1);
    const named = { replacesEntityId: first.body.id };
    const change = await create(p, { ...named, replacesVersion: 1 });
    expect(change.status, JSON.stringify(change.body)).toBe(201);
    expect(await entityRow(first.body.id)).toEqual({ effective_to: change.body.effectiveFrom, version: 2 });

    const cancelled = await h.post(
      `/properties/${p}/collecting-entities/${change.body.id}/cancel-change`,
      a.admin.accessToken,
      { version: 1 },
    );
    expect(cancelled.status).toBe(200);
    expect(await entityRow(first.body.id)).toEqual({ effective_to: null, version: 3 });

    for (const stale of [1, 2]) {
      const res = await create(p, { ...named, replacesVersion: stale });
      expect(res.status, `version ${stale}`).toBe(409);
      expect(res.body.error.code).toBe('VERSION_CONFLICT');
    }
    expect((await create(p, { ...named, replacesVersion: 3 })).status).toBe(201);
  });

  it('ADR-0007: an edit of the predecessor with the pre-change version is 409 VERSION_CONFLICT', async () => {
    const p = await property();
    const first = await create(p);
    await create(p, { replacesEntityId: first.body.id, replacesVersion: 1 });
    const res = await h.patch(`/properties/${p}/collecting-entities/${first.body.id}`, a.admin.accessToken, {
      version: 1,
      legalName: 'Stale Edit',
    });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('VERSION_CONFLICT');
  });
});

describe('ADR-0007 the series versions', () => {
  it('OQ-67: retiring the series of a cancelled change bumps them', async () => {
    const p = await property();
    const first = await create(p);
    const change = await create(p, { replacesEntityId: first.body.id, replacesVersion: 1 });
    await h.post(`/properties/${p}/collecting-entities/${change.body.id}/cancel-change`, a.admin.accessToken, {
      version: 1,
    });
    expect(await seriesVersions(change.body.id)).toEqual([2, 2]);
  });

  it('OQ-69: a registration change bumps the series, so an edit from before it is 409 VERSION_CONFLICT', async () => {
    const p = await property();
    const first = await create(p);
    const moved = await h.patch(`/properties/${p}/collecting-entities/${first.body.id}`, a.admin.accessToken, {
      version: 1,
      taxRegistration: registration(),
    });
    expect(moved.status).toBe(200);
    expect(await seriesVersions(first.body.id)).toEqual([2, 2]);
    const series = (await h.get(`/properties/${p}/number-series`, a.admin.accessToken)).body.items[0];
    const res = await h.patch(`/properties/${p}/number-series/${series.id}`, a.admin.accessToken, {
      version: 1,
      nextNumber: 8,
    });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('VERSION_CONFLICT');
  });
});
