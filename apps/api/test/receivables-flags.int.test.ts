import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { buildWorld, createProperty, type TenantWorld, type World } from './support/world';

/**
 * D3 / BIL-14 / PRK-09 / Q-12: the two P1 settings honour their flags. Off refuses a change to that setting and never
 * blocks another setting; on allows it.
 */
let h: Harness;
let w: World;
let a: TenantWorld;

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
}, 300_000);
afterAll(async () => {
  await h?.close();
});

const FLAGS = [
  { flag: 'bil.pro_rata', other: 'prk.billing', field: 'proRataEnabled', column: 'pro_rata_enabled', initial: false },
  { flag: 'prk.billing', other: 'bil.pro_rata', field: 'parkingIncluded', column: 'parking_included', initial: true },
] as const;

const setFlag = async (key: string, enabled: boolean) => {
  const r = await h.req('put', '/platform/feature-flags', {
    token: w.platformToken,
    body: { key, enabled, tenantId: a.tenantId },
  });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
};
const property = () => createProperty(h, a.admin.accessToken, `Flags ${h.ids.next()}`);
const patch = (p: string, body: Record<string, unknown>) =>
  h.patch(`/properties/${p}/billing-settings`, a.admin.accessToken, body);
const stored = async (p: string) =>
  (
    await h.db.superPool.query(
      `SELECT pro_rata_enabled, parking_included, batch_size, version FROM receivables.property_billing
        WHERE property_id = $1`,
      [p],
    )
  ).rows;

describe.each(FLAGS)('Q-12 the setting $field and the flag $flag', ({ flag, other, field, column, initial }) => {
  it(`Q-12: ${flag} on: the setting changes and is stored`, async () => {
    await setFlag(flag, true);
    const p = await property();
    const r = await patch(p, { version: 1, [field]: !initial });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect((await stored(p))[0][column]).toBe(!initial);
  });

  it(`Q-12: ${flag} off: a change of the setting is 404 FEATURE_DISABLED and nothing of the request is stored`, async () => {
    const p = await property();
    await setFlag(flag, false);
    try {
      const r = await patch(p, { version: 1, [field]: !initial, batchSize: 55 });
      expect(r.status, JSON.stringify(r.body)).toBe(404);
      expect(r.body.error.code).toBe('FEATURE_DISABLED');
      expect(await stored(p)).toEqual([]);
      const audited = await h.db.superPool.query(
        `SELECT 1 FROM audit.audit_log WHERE property_id = $1 AND action = 'receivables.billing_settings.updated'`,
        [p],
      );
      expect(audited.rows).toEqual([]);
    } finally {
      await setFlag(flag, true);
    }
  });

  it(`Q-12: ${flag} off: other settings change, also when the patch restates this one`, async () => {
    const p = await property();
    await setFlag(flag, false);
    try {
      const alone = await patch(p, { version: 1, batchSize: 40, financialYearStartMonth: 7 });
      expect(alone.status, JSON.stringify(alone.body)).toBe(200);
      const restated = await patch(p, { version: 2, batchSize: 45, [field]: initial });
      expect(restated.status, JSON.stringify(restated.body)).toBe(200);
      expect((await stored(p))[0]).toMatchObject({ batch_size: 45, [column]: initial, version: 3 });
    } finally {
      await setFlag(flag, true);
    }
  });

  it(`Q-12: ${flag} off does not gate the setting of ${other}`, async () => {
    const p = await property();
    const sibling = FLAGS.find((f) => f.flag === other)!;
    await setFlag(flag, false);
    try {
      expect((await patch(p, { version: 1, [sibling.field]: !sibling.initial })).status).toBe(200);
    } finally {
      await setFlag(flag, true);
    }
  });

  it(`Q-12: ${flag} off: a value set while it was on cannot be changed back`, async () => {
    const p = await property();
    expect((await patch(p, { version: 1, [field]: !initial })).status).toBe(200);
    await setFlag(flag, false);
    try {
      const r = await patch(p, { version: 2, [field]: initial });
      expect(r.status).toBe(404);
      expect(r.body.error.code).toBe('FEATURE_DISABLED');
    } finally {
      await setFlag(flag, true);
    }
  });
});
