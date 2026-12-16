import { ErrorEnvelopeSchema, TenantResponse } from '@propsquare/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuthController } from '../src/modules/auth.controller';
import { TenantController } from '../src/modules/tenant.controller';
import { startHarness, type Harness } from './support/harness';
import { buildWorld, freshToken, login, uniqueEmail, type World } from './support/world';

/**
 * I7 exit fix pass (owner ruling R68; security review S-M1; IAM-03, NFR-07, NFR-08): every invitation link issued (a new
 * invitation, or a fresh link shared in person) counts against the tenant's hourly limits: 20 per staff user and 100 per tenant by
 * default, stored tenant settings. Over a limit: 429 RATE_LIMITED, nothing created, sent or replaced. Another tenant is unaffected;
 * the window rolls with the clock; the OTP path is unchanged. Synthetic data only (example.test addresses, mobiles outside the
 * Indian range).
 */
let h: Harness;
let w: World;
const HOUR = 3_600_000;
let serial = 0;
const mobile = () => `+910${String(Date.now() % 10_000_000).padStart(7, '0')}${String(++serial).padStart(2, '0')}`;

beforeAll(async () => {
  h = await startHarness();
  // The R68 limits under test: the tenants keep the default settings (20 per user, 100 per tenant).
  w = await buildWorld(h, { invitationLimits: 'defaults' });
}, 600_000);
afterAll(async () => {
  h?.clock.reset();
  await h?.close();
});

/** Issuances recorded in the last hour (the window the API counts), for the tenant or one of its users. */
async function used(tenantId: string, userId?: string): Promise<number> {
  const since = new Date(h.clock.now().getTime() - HOUR);
  const r = await h.db.superPool.query(
    `SELECT count(*)::int AS n FROM identity.invitation_issuance
      WHERE tenant_id = $1 AND kind <> 'refused' AND issued_at >= $2 AND ($3::uuid IS NULL OR issued_by = $3::uuid)`,
    [tenantId, since, userId ?? null],
  );
  return r.rows[0].n as number;
}
const invite = (token: string, propertyId: string) =>
  h.post('/tenant/invitations', token, { email: uniqueEmail('r68'), role: 'CONSUMER', propertyIds: [propertyId] });
const inviteMobile = (token: string, propertyId: string) =>
  h.post('/tenant/invitations', token, { mobile: mobile(), role: 'CONSUMER', propertyIds: [propertyId] });
async function patchSettings(token: string, settings: Record<string, number>) {
  const t = await h.get('/tenant', token);
  return h.patch('/tenant', token, { version: t.body.version, settings });
}
const expectLimited = (
  r: { status: number; body: { error?: { code?: string; details?: unknown } } },
  scope: 'user' | 'tenant',
  limit: number,
) => {
  expect([r.status, r.body.error?.code], JSON.stringify(r.body)).toEqual([429, 'RATE_LIMITED']);
  expect(ErrorEnvelopeSchema.safeParse(r.body).success).toBe(true);
  expect(r.body.error?.details).toEqual([{ window: '1h', limit, scope }]);
};

describe('R67 / S-N1 responses carrying a live secret are not cached (Cache-Control: no-store)', () => {
  const noStore = (r: { headers: Record<string, string | undefined> }) =>
    expect(r.headers['cache-control']).toBe('no-store');

  it('S-N1: sign-in, refresh and a context switch (tokens) answer Cache-Control: no-store', async () => {
    const signIn = await h.post('/auth/login', null, {
      email: w.alpha.pm.email,
      password: w.alpha.pm.password,
      device: { platform: 'web', appVersion: '0.1.0' },
    });
    expect(signIn.status, JSON.stringify(signIn.body)).toBe(200);
    noStore(signIn);
    const refreshed = await h.post('/auth/refresh', null, { refreshToken: signIn.body.refreshToken });
    expect(refreshed.status).toBe(200);
    noStore(refreshed);
    const t = await login(h, w.alpha.admin.email, w.alpha.admin.password);
    const ctx = await h.post('/auth/context', t.accessToken, { tenantId: w.alpha.tenantId });
    expect(ctx.status, JSON.stringify(ctx.body)).toBe(200);
    noStore(ctx);
  });

  it('S-N1: creating an invitation and sharing one in person (a fresh token) answer Cache-Control: no-store', async () => {
    const admin = w.alpha.admin;
    const created = await h.post('/tenant/invitations', admin.accessToken, {
      mobile: mobile(),
      role: 'CONSUMER',
      propertyIds: [w.alpha.p1],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    noStore(created);
    // FIXTURE: the harness's sender delivers every invitation; production records a mobile invitation as awaiting an in-person
    // share (OQ-396), the only state a share accepts. No API sets it, so the row is set by id.
    await h.db.superPool.query(
      `UPDATE identity.invitation SET delivery_status = 'awaiting_in_person', sent_at = NULL WHERE id = $1`,
      [created.body.id],
    );
    const read = await h.get(`/tenant/invitations/${created.body.id}`, admin.accessToken);
    const shared = await h.post(`/tenant/invitations/${created.body.id}/share`, admin.accessToken, {
      version: read.body.version,
    });
    expect(shared.status, JSON.stringify(shared.body)).toBe(200);
    expect(typeof shared.body.token).toBe('string');
    noStore(shared);
  });

  it('S-N1: every handler whose answer carries a token or a secret declares Cache-Control: no-store', () => {
    const headersOf = (target: object, name: string) =>
      (Reflect.getMetadata('__headers__', (target as Record<string, unknown>)[name] as object) ?? []) as {
        name: string;
        value: string;
      }[];
    const handlers: [object, string][] = [
      [AuthController.prototype, 'otpLogin'],
      [AuthController.prototype, 'login'],
      [AuthController.prototype, 'refresh'],
      [AuthController.prototype, 'accept'],
      [AuthController.prototype, 'switchContext'],
      [AuthController.prototype, 'mfaEnroll'],
      [TenantController.prototype, 'invite'],
      [TenantController.prototype, 'share'],
    ];
    for (const [target, name] of handlers)
      expect(
        headersOf(target, name).some((x) => x.name.toLowerCase() === 'cache-control' && x.value === 'no-store'),
        name,
      ).toBe(true);
  });
});

describe('R68 / S-M1 invitation issuance limits through HTTP', () => {
  it('R68: GET /tenant shows the default limits (20 per user, 100 per tenant); a PATCH outside the bounds is 400', async () => {
    const t = await h.get('/tenant', w.alpha.admin.accessToken);
    expect(TenantResponse.strict().safeParse(t.body).success, JSON.stringify(t.body)).toBe(true);
    expect(t.body.settings).toMatchObject({
      invitationIssuesPerUserPerHour: 20,
      invitationIssuesPerTenantPerHour: 100,
    });
    const bad = await patchSettings(w.alpha.admin.accessToken, { invitationIssuesPerUserPerHour: 0 });
    expect([bad.status, bad.body.error?.code]).toEqual([400, 'VALIDATION_FAILED']);
  });

  it('R68: the 21st issuance by one staff user in the hour is 429 (nothing created); a share over the limit replaces nothing; another user still issues', async () => {
    const admin = w.alpha.admin;
    const pending = await inviteMobile(admin.accessToken, w.alpha.p1);
    expect(pending.status, JSON.stringify(pending.body)).toBe(201);
    for (let n = await used(w.alpha.tenantId, admin.userId); n < 20; n++)
      expect((await invite(admin.accessToken, w.alpha.p1)).status).toBe(201);
    const before = (
      await h.db.superPool.query(`SELECT count(*)::int AS n FROM identity.invitation WHERE tenant_id = $1`, [
        w.alpha.tenantId,
      ])
    ).rows[0].n;
    expectLimited(await invite(admin.accessToken, w.alpha.p1), 'user', 20);
    const after = (
      await h.db.superPool.query(`SELECT count(*)::int AS n FROM identity.invitation WHERE tenant_id = $1`, [
        w.alpha.tenantId,
      ])
    ).rows[0].n;
    expect(after).toBe(before);
    const token = (id: string) =>
      h.db.superPool.query(`SELECT token_hash FROM identity.invitation_token WHERE invitation_id = $1`, [id]);
    const hashBefore = (await token(pending.body.id)).rows[0].token_hash;
    // FIXTURE: the harness's sender delivers every invitation; production records a mobile invitation as awaiting an
    // in-person share (OQ-396), the only state a share accepts. No API sets it, so the row is set by id.
    await h.db.superPool.query(
      `UPDATE identity.invitation SET delivery_status = 'awaiting_in_person', sent_at = NULL WHERE id = $1`,
      [pending.body.id],
    );
    const read = await h.get(`/tenant/invitations/${pending.body.id}`, admin.accessToken);
    expect(read.body.delivery).toBe('awaiting_in_person');
    const share = await h.post(`/tenant/invitations/${pending.body.id}/share`, admin.accessToken, {
      version: read.body.version,
    });
    expectLimited(share, 'user', 20);
    expect((await token(pending.body.id)).rows[0].token_hash).toBe(hashBefore);
    expect((await invite(w.alpha.pm.accessToken, w.alpha.p1)).status).toBe(201);
    const refused = await h.db.superPool.query(
      `SELECT count(*)::int AS n FROM identity.invitation_issuance WHERE tenant_id = $1 AND kind = 'refused'`,
      [w.alpha.tenantId],
    );
    expect(refused.rows[0].n).toBe(2);
  });

  it('R68 @isolation: another tenant is unaffected by alpha’s limit', async () => {
    expect((await invite(w.beta.admin.accessToken, w.beta.p1)).status).toBe(201);
  });

  it('R68 / BR-ACC-03: the OTP path is unchanged while the invitation limit is reached', async () => {
    const r = await h.post('/auth/otp/request', null, { email: w.alpha.admin.email });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  });

  it('R68: the 101st issuance in the tenant is 429 at tenant scope, whoever issues it (per-user limit raised in settings)', async () => {
    const pm = w.alpha.pm;
    const raised = await patchSettings(w.alpha.admin.accessToken, { invitationIssuesPerUserPerHour: 1000 });
    expect(raised.status, JSON.stringify(raised.body)).toBe(200);
    for (let n = await used(w.alpha.tenantId); n < 100; n++)
      expect((await invite(pm.accessToken, w.alpha.p1)).status).toBe(201);
    expect(await used(w.alpha.tenantId)).toBe(100);
    expectLimited(await invite(pm.accessToken, w.alpha.p1), 'tenant', 100);
    expectLimited(await invite(w.alpha.admin.accessToken, w.alpha.p1), 'tenant', 100);
  });

  it('R68: the window rolls with the clock: an hour later the tenant issues again', async () => {
    h.clock.advanceMs(HOUR + 60_000);
    try {
      const token = await freshToken(h, w.alpha.pm);
      expect((await invite(token, w.alpha.p1)).status).toBe(201);
    } finally {
      h.clock.reset();
    }
  });
});
