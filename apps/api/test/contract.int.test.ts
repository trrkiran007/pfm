import 'reflect-metadata';
import { ModulesContainer } from '@nestjs/core';
import { ErrorEnvelopeSchema, generateOpenApiDocument, V1_ROUTES, type RouteDef } from '@propsquare/contracts';
import { createPropSquareClient } from '@propsquare/contracts/client';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { REPO_ROOT } from './support/db';

/**
 * A4 (OQ-143, API-05): the routes exempt from the client-version check, read from the route table's clientVersionExempt flag
 * (the versioned webhook paths the middleware exempts); the version-check test asserts the set is exactly the webhook route.
 */
const VERSION_EXEMPT = new Set(V1_ROUTES.filter((r) => r.clientVersionExempt).map((r) => r.operationId));
import { DEVICE, MIN_CLIENT_VERSION, startHarness, TEST_PASSWORD, type Harness } from './support/harness';
import {
  acceptInviteRaw,
  buildWorld,
  createProperty,
  createStaff,
  lastCode,
  login,
  switchTo,
  uniqueEmail,
  type World,
} from './support/world';

let h: Harness;
let w: World;
let baseUrl: string;

beforeAll(async () => {
  h = await startHarness({ listen: true });
  w = await buildWorld(h);
  baseUrl = await h.app.getUrl();
}, 240_000);
afterAll(async () => {
  await h?.close();
});

const fillPath = (path: string) => path.replace(/\{[^}]+\}/g, () => h.ids.next());
const NEST_METHOD = ['get', 'post', 'put', 'delete', 'patch'] as const;

describe('API-03 the contract and the running API describe the same routes', () => {
  it('API-03: every V1_ROUTES entry (method + path) is served by the app, and the app serves nothing else under /api/v1', async () => {
    const modules = h.app.get(ModulesContainer);
    const served = new Set<string>();
    for (const m of modules.values()) {
      for (const c of m.controllers.values()) {
        const ctor = c.metatype as unknown as { prototype: Record<string, unknown> } | null;
        if (!ctor) continue;
        const base = (Reflect.getMetadata('path', ctor) as string | undefined) ?? '';
        for (const name of Object.getOwnPropertyNames(ctor.prototype)) {
          const fn = ctor.prototype[name];
          if (typeof fn !== 'function') continue;
          const sub = Reflect.getMetadata('path', fn) as string | undefined;
          const method = Reflect.getMetadata('method', fn) as number | undefined;
          if (sub === undefined || method === undefined) continue;
          const path = `/${[base, sub].filter((s) => s !== '/' && s !== '').join('/')}`.replace(
            /:([A-Za-z]+)/g,
            '{$1}',
          );
          served.add(`${NEST_METHOD[method]} ${path}`);
        }
      }
    }
    const contract = new Set(V1_ROUTES.map((r) => `${r.method} ${r.path}`));
    const infra = new Set(['get /health', 'get /health/ready']);
    expect([...contract].filter((r) => !served.has(r))).toEqual([]); // documented but not implemented
    expect([...served].filter((r) => !contract.has(r) && !infra.has(r))).toEqual([]); // implemented but undocumented
  });

  it.each(V1_ROUTES.map((r) => [`${r.method.toUpperCase()} ${r.path}`, r] as const))(
    'API-03: %s answers (never "Cannot GET"): public routes without a token, protected routes need one',
    async (_n, r: RouteDef) => {
      const path = fillPath(r.path);
      // A disposable tenant admin: logout/logout-all/context routes end its sessions, not the shared fixtures'.
      const scratch = await createStaff(h, w.alpha.admin.accessToken, 'TENANT_ADMIN', [], 'scratch');
      const token = r.path.startsWith('/platform') ? w.platformToken : (await login(h, scratch.email)).accessToken;
      const anon = await h.req(r.method, path, { body: r.method === 'get' || r.method === 'delete' ? undefined : {} });
      if (r.auth) {
        expect(anon.status, 'no token').toBe(401);
        expect(anon.body.error.code).toBe('UNAUTHENTICATED');
      } else {
        expect(anon.status, 'public').not.toBe(401);
      }
      const signed = await h.req(r.method, path, {
        token,
        body: r.method === 'get' || r.method === 'delete' ? undefined : {},
      });
      const message = signed.body?.error?.message ?? '';
      expect(message.startsWith('Cannot '), `${r.method} ${path}: ${message}`).toBe(false);
      expect(signed.status).not.toBe(500);
      if (signed.status >= 400)
        expect(ErrorEnvelopeSchema.safeParse(signed.body).success, JSON.stringify(signed.body)).toBe(true);
    },
  );

  it('API-03: unknown routes and methods answer 404 in the error envelope (the route check above is meaningful)', async () => {
    const res = await h.get('/definitely/not/here', w.alpha.admin.accessToken).expect(404);
    expect(res.body.error.message).toMatch(/^Cannot GET/);
    expect(ErrorEnvelopeSchema.safeParse(res.body).success).toBe(true);
    await h.req('delete', '/properties', { token: w.alpha.admin.accessToken }).expect(404);
  });

  it('API-03: the OpenAPI document contains every operationId and path of V1_ROUTES with matching methods and security', () => {
    const doc = JSON.parse(
      readFileSync(join(REPO_ROOT, 'packages', 'contracts', 'openapi', 'openapi.json'), 'utf8'),
    ) as {
      paths: Record<
        string,
        Record<string, { operationId: string; security?: unknown[]; responses: Record<string, unknown> }>
      >;
    };
    const ops = new Map<
      string,
      { method: string; path: string; security?: unknown[]; responses: Record<string, unknown> }
    >();
    for (const [path, item] of Object.entries(doc.paths))
      for (const [method, op] of Object.entries(item))
        if (op.operationId) ops.set(op.operationId, { method, path, security: op.security, responses: op.responses });
    for (const r of V1_ROUTES) {
      const op = ops.get(r.operationId);
      expect(op, r.operationId).toBeDefined();
      expect(op?.method).toBe(r.method);
      expect(op?.path).toBe(`/api/v1${r.path}`);
      expect(Boolean(op?.security?.length), `${r.operationId} security`).toBe(r.auth);
      expect(Object.keys(op?.responses ?? {})).toContain(String(r.status ?? 200));
      if (r.auth) expect(Object.keys(op?.responses ?? {})).toContain('401');
      if (!VERSION_EXEMPT.has(r.operationId)) expect(Object.keys(op?.responses ?? {})).toContain('426');
    }
    expect(new Set(V1_ROUTES.map((r) => r.operationId)).size).toBe(V1_ROUTES.length);
  });

  it('API-03: the committed OpenAPI document is current (regenerating from the Zod contracts yields the same paths and components)', () => {
    const committed = JSON.parse(
      readFileSync(join(REPO_ROOT, 'packages', 'contracts', 'openapi', 'openapi.json'), 'utf8'),
    );
    const fresh = JSON.parse(JSON.stringify(generateOpenApiDocument('0.0.0')));
    expect(fresh.paths).toEqual(committed.paths);
    expect(fresh.components).toEqual(committed.components);
  });
});

describe('API-03 producer/consumer: real responses satisfy the contract schemas (status and body)', () => {
  const route = (id: string) => V1_ROUTES.find((r) => r.operationId === id) as RouteDef;
  const conforms = (id: string, res: { status: number; body: unknown; text: string }) => {
    const r = route(id);
    expect(res.status, `${id}: ${res.text}`).toBe(r.status ?? 200);
    if (id === 'exportAuditLog') return;
    const parsed = r.response.safeParse(res.body);
    expect(parsed.success, `${id}: ${parsed.success ? '' : JSON.stringify(parsed.error.issues)}\n${res.text}`).toBe(
      true,
    );
  };
  const ta = () => w.alpha.admin.accessToken;

  it('API-03: auth and me endpoints conform', async () => {
    const email = uniqueEmail('contract');
    await h.post('/tenant/invitations', ta(), { email, role: 'ACCOUNTANT', propertyIds: [w.alpha.p1] }).expect(201);
    const token = h.invites.sent.at(-1)?.token as string;
    const inviteOtp = await h.post('/invitations/otp', null, { token });
    conforms('requestInvitationOtp', inviteOtp);
    const accepted = await h.post('/invitations/accept', null, {
      token,
      challengeId: inviteOtp.body.challengeId,
      code: lastCode(h, email, 'invitation'),
      displayName: 'C',
      password: TEST_PASSWORD,
      device: DEVICE,
    });
    conforms('acceptInvitation', accepted);

    const otp = await h.post('/auth/otp/request', null, { email });
    conforms('requestOtp', otp);
    const otpLogin = await h.post('/auth/otp/verify', null, {
      challengeId: otp.body.challengeId,
      email,
      code: lastCode(h, email, 'login'),
      device: DEVICE,
    });
    conforms('loginWithOtp', otpLogin);
    const pw = await h.post('/auth/login', null, { email, password: TEST_PASSWORD, device: DEVICE });
    conforms('loginWithPassword', pw);
    const refreshed = await h.post('/auth/refresh', null, { refreshToken: pw.body.refreshToken });
    conforms('refreshSession', refreshed);
    const t = refreshed.body.accessToken as string;

    conforms('getMe', await h.get('/me', t));
    conforms('getMyContexts', await h.get('/me/contexts', t));
    conforms('listMySessions', await h.get('/me/sessions', t));
    conforms('listMyDevices', await h.get('/me/devices', t));
    const sw = await h.post('/auth/context', t, { tenantId: w.alpha.tenantId, propertyId: w.alpha.p1 });
    conforms('switchContext', sw);
    conforms(
      'changeMyPassword',
      await h.put('/me/password', sw.body.accessToken, {
        currentPassword: TEST_PASSWORD,
        newPassword: 'Contract-Passw0rd-5!',
      }),
    );

    const reset = await h.post('/auth/password/reset/request', null, { email });
    conforms('requestPasswordReset', reset);
    conforms(
      'confirmPasswordReset',
      await h.post('/auth/password/reset/confirm', null, {
        challengeId: reset.body.challengeId,
        email,
        code: lastCode(h, email, 'password_reset'),
        newPassword: 'Contract-Passw0rd-6!',
      }),
    );

    const login2 = await login(h, email, 'Contract-Passw0rd-6!');
    const sessions = await h.get('/me/sessions', login2.accessToken);
    const other = await login(h, email, 'Contract-Passw0rd-6!');
    conforms('revokeMySession', await h.del(`/me/sessions/${other.sessionId}`, login2.accessToken));
    const devices = await h.get('/me/devices', login2.accessToken);
    expect(sessions.body.items.length).toBeGreaterThan(0);
    const deviceId = (
      await h.db.superPool.query('SELECT device_id FROM identity.session WHERE id = $1', [login2.sessionId])
    ).rows[0].device_id;
    expect(devices.body.items.map((d: { id: string }) => d.id)).toContain(deviceId);
    const logoutTok = (await login(h, email, 'Contract-Passw0rd-6!')).accessToken;
    conforms('logout', await h.post('/auth/logout', logoutTok));
    conforms('revokeMyDevice', await h.del(`/me/devices/${deviceId}`, login2.accessToken));
    const t3 = (await login(h, email, 'Contract-Passw0rd-6!')).accessToken;
    conforms('logoutAll', await h.post('/auth/logout-all', t3));

    const mfaUser = await login(h, w.alpha.auditor.email);
    const enroll = await h.post('/auth/mfa/enroll', mfaUser.accessToken);
    conforms('enrollMfa', enroll);
    const { totpAt } = await import('@propsquare/infrastructure-identity');
    conforms(
      'activateMfa',
      await h.post('/auth/mfa/activate', mfaUser.accessToken, { code: totpAt(enroll.body.secret, h.clock.now()) }),
    );
  });

  it('API-03: platform endpoints conform', async () => {
    const pa = w.platformToken;
    conforms('listTenants', await h.get('/platform/tenants', pa));
    const prov = await h.post('/platform/tenants', pa, {
      legalName: 'Contract Estates',
      planCode: 'GROWTH',
      country: 'IN',
      defaultCurrency: 'INR',
      defaultTimezone: 'Asia/Kolkata',
      billingContact: { name: 'B', email: 'b@example.test', phone: '+919876543210' },
      firstAdmin: { email: uniqueEmail('cadmin') },
    });
    conforms('provisionTenant', prov);
    conforms('getPlatformTenant', await h.get(`/platform/tenants/${prov.body.tenant.id}`, pa));
    conforms('listPlans', await h.get('/platform/plans', pa));
    conforms('listTemplates', await h.get('/platform/templates', pa));
    conforms('getPlatformFlags', await h.get('/platform/feature-flags', pa));
    conforms('setFeatureFlag', await h.put('/platform/feature-flags', pa, { key: 'iam.mfa', enabled: true }));
  });

  it('API-03: tenant, property and audit endpoints conform', async () => {
    conforms('getTenant', await h.get('/tenant', ta()));
    const t = await h.get('/tenant', ta());
    conforms(
      'updateTenant',
      await h.patch('/tenant', ta(), {
        version: t.body.version,
        brandColour: '#ABCDEF',
        legalAddress: { line1: 'x', city: 'c', state: 's', postalCode: '1', country: 'IN' },
        supportEmail: 'c@example.test',
        supportPhone: '+911234567890',
        taxNumber: '36AAAAA0000A1Z5',
      }),
    );
    conforms('requestLogoUpload', await h.post('/tenant/logo-upload-url', ta(), { contentType: 'image/webp' }));
    const logo = await h.post('/tenant/logo-upload-url', ta(), { contentType: 'image/png' });
    const t2 = await h.get('/tenant', ta());
    conforms('updateTenant', await h.patch('/tenant', ta(), { version: t2.body.version, logoKey: logo.body.key }));
    conforms('getTenantUsage', await h.get('/tenant/usage', ta()));
    conforms('listTenantUsers', await h.get('/tenant/users', ta(), { limit: 5 }));
    const email = uniqueEmail('cinvite');
    const inv = await h.post('/tenant/invitations', ta(), { email, role: 'AUDITOR', propertyIds: [w.alpha.p1] });
    conforms('createInvitation', inv);
    conforms('listInvitations', await h.get('/tenant/invitations', ta(), { limit: 5 }));
    conforms('revokeInvitation', await h.post(`/tenant/invitations/${inv.body.id}/revoke`, ta()));
    const victim = await acceptInviteRaw(
      h,
      await (async () => {
        const e = uniqueEmail('cvictim');
        await h
          .post('/tenant/invitations', ta(), { email: e, role: 'FRONT_DESK', propertyIds: [w.alpha.p1] })
          .expect(201);
        return e;
      })(),
    );
    conforms('deactivateUser', await h.post(`/tenant/users/${victim.body.userId}/deactivate`, ta()));

    const created = await h.post('/properties', ta(), {
      templateCode: 'RESIDENTIAL_COMMUNITY',
      name: 'Contract Court',
      address: { line1: 'a', city: 'c', state: 's', postalCode: '1', country: 'IN' },
      timezone: 'Asia/Kolkata',
      currency: 'INR',
    });
    conforms('createProperty', created);
    const id = created.body.id as string;
    conforms('listProperties', await h.get('/properties', ta(), { include: 'modules', status: 'active' }));
    conforms('getProperty', await h.get(`/properties/${id}`, ta(), { include: 'settings,modules,terminology' }));
    conforms('updateProperty', await h.patch(`/properties/${id}`, ta(), { version: 1, name: 'Contract Court 2' }));
    conforms('getPropertySettings', await h.get(`/properties/${id}/settings`, ta()));
    conforms(
      'updatePropertySettings',
      await h.patch(`/properties/${id}/settings`, ta(), { version: 2, settings: { hasUnits: true } }),
    );
    conforms('getPropertyModules', await h.get(`/properties/${id}/modules`, ta()));
    conforms(
      'updatePropertyModules',
      await h.patch(`/properties/${id}/modules`, ta(), { version: 3, modules: { reports: false } }),
    );
    conforms('getPropertyTerminology', await h.get(`/properties/${id}/terminology`, ta()));
    conforms(
      'updatePropertyTerminology',
      await h.patch(`/properties/${id}/terminology`, ta(), { version: 4, terminology: { unit: 'Home' } }),
    );
    conforms('archiveProperty', await h.post(`/properties/${id}/archive`, ta(), { version: 5 }));

    const search = await h.get('/audit-logs', ta(), { limit: 5 });
    conforms('searchAuditLog', search);
    expect(search.body.items.length).toBe(5);
    const exp = await h.get('/audit-logs/export', ta(), { limit: 5 } as never);
    conforms('exportAuditLog', exp);
  });

  it('API-03: every error status carries the section 11 envelope with a requestId equal to the x-request-id header', async () => {
    const cases = [
      await h.get('/properties', null), // 401
      await h.get('/properties/abc', ta()), // 404
      await h.get('/tenant', w.alpha.frontDesk.accessToken), // 403
      await h.post('/properties', ta(), {}), // 400
      await h.patch(`/properties/${w.alpha.p1}`, ta(), { version: 99, name: 'x' }), // 409
      await h.req('get', '/properties', { token: ta(), headers: { 'x-client-version': '0.0.1' } }), // 426
    ];
    expect(cases.map((c) => c.status)).toEqual([401, 404, 403, 400, 409, 426]);
    for (const c of cases) {
      expect(ErrorEnvelopeSchema.safeParse(c.body).success).toBe(true);
      expect(c.body.error.requestId).toBe(c.headers['x-request-id']);
    }
    expect(cases.map((c) => c.body.error.code)).toEqual([
      'UNAUTHENTICATED',
      'NOT_FOUND',
      'FORBIDDEN',
      'VALIDATION_FAILED',
      'VERSION_CONFLICT',
      'CLIENT_UPDATE_REQUIRED',
    ]);
  });
});

describe('API-05 client version', () => {
  it('API-05: the version check applies to every versioned route and not to health', async () => {
    // A15 (R12 / OQ-354, I5 webhook pattern; I7 slice 4): the messaging provider webhook is exempt as the payment webhook is (a
    // provider sends no client version); the exact list gains it at the end.
    expect([...VERSION_EXEMPT]).toEqual(['receiveRazorpayWebhook', 'receiveMessagingWebhook']);
    for (const r of V1_ROUTES.filter((x) => !VERSION_EXEMPT.has(x.operationId))) {
      const res = await h.req(r.method, fillPath(r.path), {
        headers: { 'x-client-version': '1.1.9' },
        body: r.method === 'get' || r.method === 'delete' ? undefined : {},
      });
      expect(res.status, `${r.method} ${r.path}`).toBe(426);
      expect(res.body.error.code).toBe('CLIENT_UPDATE_REQUIRED');
    }
    await h.req('get', '/health', { headers: { 'x-client-version': '0.0.1' } }).expect(200);
  });

  it('API-05: the minimum is inclusive and compared as semver, not as text', async () => {
    for (const v of ['1.2.0', '1.10.0', '2.0.0', '1.2.1-beta.1'])
      await h.req('get', '/health/ready', { headers: { 'x-client-version': v } }).expect(200);
    for (const v of ['1.1.99', '0.99.0'])
      await h
        .req('get', '/properties', { token: w.alpha.admin.accessToken, headers: { 'x-client-version': v } })
        .expect(426);
    expect(MIN_CLIENT_VERSION).toBe('1.2.0');
  });
});

describe('E2E-09 precursor: a script that uses ONLY the generated client', () => {
  it('E2E-09: sign in by OTP and list properties with createPropSquareClient (baseUrl = the listening server)', async () => {
    const session: { accessToken?: string } = {};
    const client = createPropSquareClient({
      baseUrl,
      clientVersion: '1.2.0',
      clientPlatform: 'script',
      getAccessToken: () => session.accessToken,
    });
    const email = w.alpha.pm.email;

    const challenge = await client.POST('/api/v1/auth/otp/request', { body: { email, purpose: 'login' } });
    expect(challenge.response.status).toBe(200);
    expect(challenge.data?.challengeId).toBeTruthy();
    const code = lastCode(h, email, 'login');

    const tokens = await client.POST('/api/v1/auth/otp/verify', {
      body: {
        challengeId: (challenge.data as { challengeId: string }).challengeId,
        email,
        code,
        device: { platform: 'script', name: 'e2e-09' },
      },
    });
    expect(tokens.response.status).toBe(200);
    expect(tokens.data?.context).toEqual({ tenantId: w.alpha.tenantId, propertyId: w.alpha.p1, scope: 'tenant' });
    session.accessToken = tokens.data?.accessToken;

    const props = await client.GET('/api/v1/properties', { params: { query: { limit: 10 } } });
    expect(props.response.status).toBe(200);
    expect(props.data?.items.map((p) => p.id)).toEqual([w.alpha.p1]);
    expect(props.data?.items[0]).toMatchObject({
      name: 'Alpha Estates Green',
      status: 'active',
      type: 'RESIDENTIAL_COMMUNITY',
    });
    expect(props.data?.pageInfo).toEqual({ nextCursor: null, hasNextPage: false });

    const me = await client.GET('/api/v1/me');
    expect(me.data?.user.email).toBe(email);
    const withFields = await client.GET('/api/v1/properties', { params: { query: { fields: 'name' } } });
    expect(withFields.data?.items[0]).toEqual({ id: w.alpha.p1, name: 'Alpha Estates Green' });
  });

  it('E2E-09: the client surfaces typed errors: 401 without a token, 404 across tenants, 426 for an old client', async () => {
    const anon = createPropSquareClient({ baseUrl, clientVersion: '1.2.0', clientPlatform: 'script' });
    const unauth = await anon.GET('/api/v1/properties');
    expect(unauth.response.status).toBe(401);
    expect(unauth.error).toMatchObject({ error: { code: 'UNAUTHENTICATED' } });

    const tokens = await login(h, w.alpha.pm.email);
    const authed = createPropSquareClient({
      baseUrl,
      clientVersion: '1.2.0',
      clientPlatform: 'web',
      getAccessToken: () => tokens.accessToken,
    });
    const cross = await authed.GET('/api/v1/properties/{propertyId}', { params: { path: { propertyId: w.beta.p1 } } });
    expect(cross.response.status).toBe(404);
    expect(cross.error).toMatchObject({ error: { code: 'NOT_FOUND' } });

    const old = createPropSquareClient({
      baseUrl,
      clientVersion: '1.0.0',
      clientPlatform: 'android',
      getAccessToken: () => tokens.accessToken,
    });
    const stale = await old.GET('/api/v1/properties');
    expect(stale.response.status).toBe(426);
    expect(stale.error).toMatchObject({ error: { code: 'CLIENT_UPDATE_REQUIRED' } });
  });

  it('E2E-09: the client can run a write with a version (optimistic concurrency) and sees VERSION_CONFLICT', async () => {
    const tokens = await login(h, w.alpha.admin.email);
    const client = createPropSquareClient({
      baseUrl,
      clientVersion: '1.2.0',
      clientPlatform: 'script',
      getAccessToken: () => tokens.accessToken,
    });
    const id = await createProperty(h, tokens.accessToken, 'Client Court');
    const ok = await client.PATCH('/api/v1/properties/{propertyId}', {
      params: { path: { propertyId: id } },
      body: { version: 1, name: 'Client Court 2' },
    });
    expect(ok.response.status).toBe(200);
    expect(ok.data?.version).toBe(2);
    const stale = await client.PATCH('/api/v1/properties/{propertyId}', {
      params: { path: { propertyId: id } },
      body: { version: 1, name: 'Stale' },
    });
    expect(stale.response.status).toBe(409);
    expect(stale.error).toMatchObject({ error: { code: 'VERSION_CONFLICT' } });
  });
});

describe('API-02 platform switch is visible to the typed client', () => {
  it('API-02: switching context through the client returns a token for the new context', async () => {
    const t = await login(h, w.platform.email);
    const platform = await switchTo(h, t.accessToken, { scope: 'platform' });
    const client = createPropSquareClient({
      baseUrl,
      clientVersion: '1.2.0',
      clientPlatform: 'script',
      getAccessToken: () => platform,
    });
    const tenants = await client.GET('/api/v1/platform/tenants', { params: { query: { limit: 50 } } });
    expect(tenants.response.status).toBe(200);
    expect(tenants.data?.items.map((x) => x.legalName)).toEqual(
      expect.arrayContaining(['Alpha Estates', 'Beta Estates']),
    );
  });
});
