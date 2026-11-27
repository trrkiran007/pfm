import { startLoggedHarness, type LoggedHarness } from './support/logged-harness';
import { expectDocumented } from './support/receivables-qa-s3';
import { sql } from './support/receivables-s2';
import { buildWorld, type TenantWorld, type World } from './support/world';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * I5 slice 5 carry-in (OQ-150, OQ-141, CLAUDE.md section 1.12): the online order validity window over HTTP, read and changed
 * through `GET/PATCH .../payment-settings` at the shared version, audited, documented; validation, permission, stale version
 * and tenant isolation (a 404 with an access-denial row). Synthetic data only.
 */
let h: LoggedHarness;
let w: World;
let a: TenantWorld;
let b: TenantWorld;

beforeAll(async () => {
  h = await startLoggedHarness();
  w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
}, 300_000);
afterAll(async () => {
  await h?.close();
});

const path = (p: string) => `/properties/${p}/payment-settings`;

describe('OQ-150 the online order validity window in the payment settings', () => {
  it('OQ-150: the default is 1440 minutes, documented in the settings view', async () => {
    const res = await h.get(path(a.p1), a.accountant.accessToken);
    expect(res.status).toBe(200);
    expect(res.body.onlineOrderValidityMinutes).toBe(1440);
    expectDocumented('getPaymentSettings', res, 'default validity');
  });

  it('OQ-150: the property manager sets 30 minutes; it is read back, stored in the 0069 column and audited', async () => {
    const before = (await h.get(path(a.p1), a.admin.accessToken)).body;
    const res = await h.patch(path(a.p1), a.pm.accessToken, {
      version: before.version,
      onlineOrderValidityMinutes: 30,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ onlineOrderValidityMinutes: 30, version: before.version + 1 });
    expectDocumented('updatePaymentSettings', res, 'validity change');
    expect((await h.get(path(a.p1), a.admin.accessToken)).body.onlineOrderValidityMinutes).toBe(30);
    const stored = await sql<{ m: number }>(
      h,
      `SELECT online_order_validity_minutes AS m FROM receivables.property_billing WHERE property_id = $1`,
      [a.p1],
    );
    expect(stored[0]!.m).toBe(30);
    const audit = await sql<{ after: Record<string, unknown> }>(
      h,
      `SELECT after FROM audit.audit_log WHERE property_id = $1 AND action = 'receivables.payment_settings.updated'
        ORDER BY occurred_at DESC LIMIT 1`,
      [a.p1],
    );
    expect(audit[0]!.after).toMatchObject({ onlineOrderValidityMinutes: 30 });
  });

  it('OQ-150: 14, 10,081, a fraction, null and a string are 400 VALIDATION_FAILED and change nothing', async () => {
    const before = (await h.get(path(a.p1), a.admin.accessToken)).body;
    for (const bad of [14, 10_081, 1.5, null, '60']) {
      const res = await h.patch(path(a.p1), a.admin.accessToken, {
        version: before.version,
        onlineOrderValidityMinutes: bad,
      });
      expect(res.status, String(bad)).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expectDocumented('updatePaymentSettings', res, 'validity validation');
    }
    expect((await h.get(path(a.p1), a.admin.accessToken)).body).toEqual(before);
  });

  it('OQ-150: the bounds 15 and 10,080 are accepted; a stale version is 409 VERSION_CONFLICT', async () => {
    let v = (await h.get(path(a.p1), a.admin.accessToken)).body.version as number;
    for (const ok of [15, 10_080]) {
      const res = await h.patch(path(a.p1), a.admin.accessToken, { version: v, onlineOrderValidityMinutes: ok });
      expect(res.status, String(ok)).toBe(200);
      expect(res.body.onlineOrderValidityMinutes).toBe(ok);
      v = res.body.version;
    }
    const stale = await h.patch(path(a.p1), a.admin.accessToken, { version: v - 1, onlineOrderValidityMinutes: 60 });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('VERSION_CONFLICT');
    expectDocumented('updatePaymentSettings', stale, 'validity stale');
  });

  it('OQ-150 / OQ-110: the accountant and front desk may not change it (403); another tenant is 404 with a denial row', async () => {
    const before = (await h.get(path(a.p1), a.admin.accessToken)).body;
    for (const who of [a.accountant, a.frontDesk]) {
      const res = await h.patch(path(a.p1), who.accessToken, {
        version: before.version,
        onlineOrderValidityMinutes: 60,
      });
      expect(res.status).toBe(403);
    }
    const other = await h.patch(path(a.p1), b.admin.accessToken, {
      version: before.version,
      onlineOrderValidityMinutes: 60,
    });
    expect(other.status).toBe(404);
    // BR-ACC-01: the denial row names the acting user, not the property.
    const denial = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM audit.audit_log WHERE action = 'access.denied' AND actor_user_id = $1`,
      [b.admin.userId],
    );
    expect(Number(denial[0]!.n)).toBeGreaterThan(0);
    expect((await h.get(path(a.p1), a.admin.accessToken)).body).toEqual(before);
  });
});
