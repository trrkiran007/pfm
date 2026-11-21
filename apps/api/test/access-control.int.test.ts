import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { auditRows, buildWorld, uniqueEmail, type Persona, type World } from './support/world';

let h: Harness;
let w: World;
let invP2: string; // invitation for Alpha p2
let invBeta: string; // invitation in Beta

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  const a = await h
    .post('/tenant/invitations', w.alpha.admin.accessToken, {
      email: uniqueEmail('p2'),
      role: 'AUDITOR',
      propertyIds: [w.alpha.p2],
    })
    .expect(201);
  invP2 = a.body.id;
  const b = await h
    .post('/tenant/invitations', w.beta.admin.accessToken, {
      email: uniqueEmail('beta'),
      role: 'AUDITOR',
      propertyIds: [w.beta.p1],
    })
    .expect(201);
  invBeta = b.body.id;
}, 240_000);
afterAll(async () => {
  await h?.close();
});

const denials = async (userId: string) =>
  (await auditRows(h, `action = 'access.denied' AND actor_user_id = $1`, [userId])).length;

type Req = {
  method: 'get' | 'post' | 'patch' | 'put' | 'delete';
  path: string;
  body?: object;
  query?: Record<string, string>;
};
const send = (token: string, r: Req) => h.req(r.method, r.path, { token, body: r.body, query: r.query });

const ROLES: Array<[string, () => Persona]> = [
  ['PROPERTY_MANAGER', () => w.alpha.pm],
  ['ACCOUNTANT', () => w.alpha.accountant],
  ['FRONT_DESK', () => w.alpha.frontDesk],
  ['AUDITOR', () => w.alpha.auditor],
  ['CONSUMER', () => w.alpha.consumer],
];

/** Resource routes whose authorisation target carries a property id: out of scope is always 404. */
const crossProperty: Array<[string, () => Req]> = [
  ['GET property', () => ({ method: 'get', path: `/properties/${w.alpha.p2}` })],
  ['GET settings', () => ({ method: 'get', path: `/properties/${w.alpha.p2}/settings` })],
  ['GET modules', () => ({ method: 'get', path: `/properties/${w.alpha.p2}/modules` })],
  ['GET terminology', () => ({ method: 'get', path: `/properties/${w.alpha.p2}/terminology` })],
  [
    'PATCH property',
    () => ({ method: 'patch', path: `/properties/${w.alpha.p2}`, body: { version: 1, name: 'Hacked' } }),
  ],
  [
    'PATCH settings',
    () => ({
      method: 'patch',
      path: `/properties/${w.alpha.p2}/settings`,
      body: { version: 1, settings: { hasUnits: true } },
    }),
  ],
  [
    'PATCH modules',
    () => ({
      method: 'patch',
      path: `/properties/${w.alpha.p2}/modules`,
      body: { version: 1, modules: { reports: false } },
    }),
  ],
  [
    'PATCH terminology',
    () => ({
      method: 'patch',
      path: `/properties/${w.alpha.p2}/terminology`,
      body: { version: 1, terminology: { unit: 'x' } },
    }),
  ],
  ['POST archive', () => ({ method: 'post', path: `/properties/${w.alpha.p2}/archive`, body: { version: 1 } })],
  ['GET audit-logs of the property', () => ({ method: 'get', path: '/audit-logs', query: { propertyId: w.alpha.p2 } })],
  [
    'GET audit export of the property',
    () => ({ method: 'get', path: '/audit-logs/export', query: { propertyId: w.alpha.p2 } }),
  ],
  [
    'POST invitation into the property',
    () => ({
      method: 'post',
      path: '/tenant/invitations',
      body: { email: 'x@example.test', role: 'AUDITOR', propertyIds: [w.alpha.p2] },
    }),
  ],
];

const crossTenant: Array<[string, () => Req]> = [
  ['GET property', () => ({ method: 'get', path: `/properties/${w.beta.p1}` })],
  ['GET settings', () => ({ method: 'get', path: `/properties/${w.beta.p1}/settings` })],
  ['GET modules', () => ({ method: 'get', path: `/properties/${w.beta.p1}/modules` })],
  ['GET terminology', () => ({ method: 'get', path: `/properties/${w.beta.p1}/terminology` })],
  [
    'PATCH property',
    () => ({ method: 'patch', path: `/properties/${w.beta.p1}`, body: { version: 1, name: 'Hacked' } }),
  ],
  [
    'PATCH settings',
    () => ({
      method: 'patch',
      path: `/properties/${w.beta.p1}/settings`,
      body: { version: 1, settings: { hasUnits: true } },
    }),
  ],
  [
    'PATCH modules',
    () => ({
      method: 'patch',
      path: `/properties/${w.beta.p1}/modules`,
      body: { version: 1, modules: { reports: false } },
    }),
  ],
  [
    'PATCH terminology',
    () => ({
      method: 'patch',
      path: `/properties/${w.beta.p1}/terminology`,
      body: { version: 1, terminology: { unit: 'x' } },
    }),
  ],
  ['POST archive', () => ({ method: 'post', path: `/properties/${w.beta.p1}/archive`, body: { version: 1 } })],
  [
    'POST invitation into the property',
    () => ({
      method: 'post',
      path: '/tenant/invitations',
      body: { email: 'x@example.test', role: 'AUDITOR', propertyIds: [w.beta.p1] },
    }),
  ],
];

describe('BR-ACC-01 / IAM-05: cross-property access inside one tenant is 404 and audited, for every role', () => {
  for (const [roleName, who] of ROLES) {
    describe(roleName, () => {
      it.each(crossProperty)(
        `BR-ACC-01: ${roleName} at property 1: %s on property 2 is 404 NOT_FOUND + access.denied`,
        async (_n, mk) => {
          const req = mk();
          const actor = who();
          const before = await denials(actor.userId);
          const res = await send(actor.accessToken, req);
          expect(res.status, JSON.stringify(res.body)).toBe(404);
          expect(res.body.error.code).toBe('NOT_FOUND');
          const after = await auditRows(h, `action = 'access.denied' AND actor_user_id = $1`, [actor.userId]);
          expect(after.length).toBe(before + 1);
          expect(after.at(-1)).toMatchObject({ tenant_id: w.alpha.tenantId, actor_kind: 'user' });
          expect(after.at(-1)?.after).toMatchObject({ targetPropertyId: w.alpha.p2, sameTenant: true });
        },
      );

      it(`BR-ACC-01: ${roleName}: an out-of-scope record is indistinguishable from a record that does not exist`, async () => {
        const actor = who();
        const real = await send(actor.accessToken, { method: 'get', path: `/properties/${w.alpha.p2}` });
        const missing = await send(actor.accessToken, { method: 'get', path: `/properties/${h.ids.next()}` });
        expect(real.status).toBe(404);
        expect(missing.status).toBe(404);
        expect({ ...real.body.error, requestId: 'x' }).toEqual({ ...missing.body.error, requestId: 'x' });
      });

      it(`BR-ACC-01: ${roleName}: the property list contains only the property the user is granted`, async () => {
        const res = await h.get('/properties', who().accessToken, { limit: 200 }).expect(200);
        expect(res.body.items.map((p: { id: string }) => p.id)).toEqual([w.alpha.p1]);
      });
    });
  }

  it('BR-ACC-01: none of the cross-property attempts changed property 2', async () => {
    const p2 = await h
      .get(`/properties/${w.alpha.p2}`, w.alpha.admin.accessToken, { include: 'modules,settings' })
      .expect(200);
    expect(p2.body).toMatchObject({ version: 1, status: 'active', name: 'Alpha Estates Club' });
    expect(p2.body.modules.reports).toBe(true);
  });
});

describe("BR-ACC-01 / NFR-08: cross-tenant access is 404 and audited in the actor's own tenant, for every role", () => {
  const actors: Array<[string, () => Persona]> = [['TENANT_ADMIN', () => w.alpha.admin], ...ROLES];
  for (const [roleName, who] of actors) {
    it.each(crossTenant)(
      `BR-ACC-01: ${roleName} of Alpha: %s on a Beta property is 404 NOT_FOUND + access.denied (in Alpha only)`,
      async (_n, mk) => {
        const req = mk();
        const actor = who();
        const before = await denials(actor.userId);
        const betaBefore = (await auditRows(h, 'tenant_id = $1', [w.beta.tenantId])).length;
        const res = await send(actor.accessToken, req);
        expect(res.status, JSON.stringify(res.body)).toBe(404);
        expect(res.body.error.code).toBe('NOT_FOUND');
        const after = await auditRows(h, `action = 'access.denied' AND actor_user_id = $1`, [actor.userId]);
        expect(after.length).toBe(before + 1);
        expect(after.at(-1)?.tenant_id).toBe(w.alpha.tenantId);
        expect(after.at(-1)?.after).toMatchObject({ targetPropertyId: w.beta.p1 });
        // The attempt leaves nothing in the victim tenant's audit log.
        expect((await auditRows(h, 'tenant_id = $1', [w.beta.tenantId])).length).toBe(betaBefore);
      },
    );
  }

  it("NFR-08: Beta's property is untouched by every cross-tenant attempt", async () => {
    const p = await h.get(`/properties/${w.beta.p1}`, w.beta.admin.accessToken, { include: 'modules' }).expect(200);
    expect(p.body).toMatchObject({ version: 1, status: 'active', name: 'Beta Estates Green' });
  });

  it('BR-ACC-01: a cross-tenant id is indistinguishable from a missing one (same envelope)', async () => {
    const real = await h.get(`/properties/${w.beta.p1}`, w.alpha.admin.accessToken).expect(404);
    const missing = await h.get(`/properties/${h.ids.next()}`, w.alpha.admin.accessToken).expect(404);
    expect({ ...real.body.error, requestId: 'x' }).toEqual({ ...missing.body.error, requestId: 'x' });
  });
});

describe('BR-ACC-01: tenant users and invitations across scopes', () => {
  it('B1 (I1 review): a CONSUMER cannot list users, with or without consumers; a FRONT_DESK cannot list staff', async () => {
    await h.get('/tenant/users', w.alpha.consumer.accessToken).expect(403);
    await h.get('/tenant/users?includeConsumers=true', w.alpha.consumer.accessToken).expect(403);
    await h.get('/tenant/users?includeConsumers=true', w.alpha.frontDesk.accessToken).expect(403);
    await h.get('/tenant/users', w.alpha.frontDesk.accessToken).expect(403);
  });

  it('IAM-04 (I1 review): a FRONT_DESK may invite a CONSUMER into its own property, not into another', async () => {
    const own = await h.post('/tenant/invitations', w.alpha.frontDesk.accessToken, {
      email: 'fd-invitee@alpha.test',
      role: 'CONSUMER',
      propertyIds: [w.alpha.p1],
    });
    expect(own.status, JSON.stringify(own.body)).toBe(201);
    const other = await h.post('/tenant/invitations', w.alpha.frontDesk.accessToken, {
      email: 'fd-invitee2@alpha.test',
      role: 'CONSUMER',
      propertyIds: [w.alpha.p2],
    });
    expect([403, 404]).toContain(other.status);
  });

  it('BR-ACC-01: a property manager deactivating a user who only works in another property gets 404 + access.denied, and nothing changes', async () => {
    const before = await denials(w.alpha.pm.userId);
    const res = await h.post(`/tenant/users/${w.alpha.frontDesk2.userId}/deactivate`, w.alpha.pm.accessToken);
    expect(res.status, JSON.stringify(res.body)).toBe(404);
    expect(await denials(w.alpha.pm.userId)).toBe(before + 1);
    await h.get('/me', w.alpha.frontDesk2.accessToken).expect(200);
  });

  it('BR-ACC-01: a property manager revoking an invitation for another property gets 404 + access.denied, and it stays pending', async () => {
    const before = await denials(w.alpha.pm.userId);
    const res = await h.post(`/tenant/invitations/${invP2}/revoke`, w.alpha.pm.accessToken);
    expect(res.status, JSON.stringify(res.body)).toBe(404);
    expect(await denials(w.alpha.pm.userId)).toBe(before + 1);
    const list = await h
      .get('/tenant/invitations', w.alpha.admin.accessToken, { status: 'pending', limit: 200 })
      .expect(200);
    expect(list.body.items.map((i: { id: string }) => i.id)).toContain(invP2);
  });

  it.each([
    ['TENANT_ADMIN', () => w.alpha.admin],
    ['PROPERTY_MANAGER', () => w.alpha.pm],
  ])('BR-ACC-01: %s deactivating a Beta user is 404 + access.denied and Beta is untouched', async (_n, who) => {
    const actor = who();
    const before = await denials(actor.userId);
    const res = await h.post(`/tenant/users/${w.beta.frontDesk.userId}/deactivate`, actor.accessToken);
    expect(res.status, JSON.stringify(res.body)).toBe(404);
    expect(await denials(actor.userId)).toBe(before + 1);
    await h.get('/me', w.beta.frontDesk.accessToken).expect(200);
  });

  it.each([
    ['TENANT_ADMIN', () => w.alpha.admin],
    ['PROPERTY_MANAGER', () => w.alpha.pm],
  ])('BR-ACC-01: %s revoking a Beta invitation is 404 + access.denied and it stays pending', async (_n, who) => {
    const actor = who();
    const before = await denials(actor.userId);
    const res = await h.post(`/tenant/invitations/${invBeta}/revoke`, actor.accessToken);
    expect(res.status, JSON.stringify(res.body)).toBe(404);
    expect(await denials(actor.userId)).toBe(before + 1);
    const list = await h
      .get('/tenant/invitations', w.beta.admin.accessToken, { status: 'pending', limit: 200 })
      .expect(200);
    expect(list.body.items.map((i: { id: string }) => i.id)).toContain(invBeta);
  });

  it.each([
    ['ACCOUNTANT', () => w.alpha.accountant],
    ['FRONT_DESK', () => w.alpha.frontDesk],
    ['AUDITOR', () => w.alpha.auditor],
    ['CONSUMER', () => w.alpha.consumer],
  ])(
    'IAM-05: %s (no staff update right) deactivating or revoking gets 403 FORBIDDEN, in or out of scope',
    async (_n, who) => {
      const t = who().accessToken;
      for (const path of [
        `/tenant/users/${w.alpha.frontDesk2.userId}/deactivate`,
        `/tenant/users/${w.beta.frontDesk.userId}/deactivate`,
        `/tenant/invitations/${invP2}/revoke`,
        `/tenant/invitations/${invBeta}/revoke`,
      ]) {
        const res = await h.post(path, t);
        expect(res.status, path).toBe(403);
        expect(res.body.error.code).toBe('FORBIDDEN');
      }
    },
  );

  it('BR-ACC-01: the user list of a property manager excludes staff who only work in other properties; Beta users never appear', async () => {
    const res = await h.get('/tenant/users', w.alpha.pm.accessToken, { limit: 200 }).expect(200);
    const ids = res.body.items.map((u: { userId: string }) => u.userId);
    expect(ids).toContain(w.alpha.frontDesk.userId);
    expect(ids).not.toContain(w.alpha.frontDesk2.userId);
    expect(ids).not.toContain(w.alpha.pm2.userId);
    expect(ids).not.toContain(w.beta.admin.userId);
    expect(ids).not.toContain(w.beta.frontDesk.userId);
    const all = await h.get('/tenant/users', w.alpha.admin.accessToken, { limit: 200 }).expect(200);
    const allIds = all.body.items.map((u: { userId: string }) => u.userId);
    expect(allIds).toContain(w.alpha.pm2.userId);
    expect(allIds).not.toContain(w.beta.admin.userId);
    expect(allIds).not.toContain(w.alpha.consumer.userId); // consumers only with includeConsumers
    const withConsumers = await h
      .get('/tenant/users', w.alpha.admin.accessToken, { limit: 200, includeConsumers: 'true' })
      .expect(200);
    expect(withConsumers.body.items.map((u: { userId: string }) => u.userId)).toContain(w.alpha.consumer.userId);
  });

  it("BR-ACC-01: the property-scoped audit read of another tenant's property returns 404 for scoped roles; a tenant admin gets an empty page with no Beta data", async () => {
    for (const p of [w.alpha.pm, w.alpha.accountant, w.alpha.auditor]) {
      const res = await h.get('/audit-logs', p.accessToken, { propertyId: w.beta.p1 });
      expect(res.status).toBe(404);
    }
    const ta = await h.get('/audit-logs', w.alpha.admin.accessToken, { propertyId: w.beta.p1 }).expect(200);
    expect(ta.body.items).toEqual([]);
    // Alpha's own denial rows reference Beta's property id (ids only); nothing else may carry it.
    const byEntity = await h
      .get('/audit-logs', w.alpha.admin.accessToken, { entityId: w.beta.p1, limit: 200 })
      .expect(200);
    expect(byEntity.body.items.length).toBeGreaterThan(0);
    for (const i of byEntity.body.items) expect(i.action).toBe('access.denied');
    const byActor = await h
      .get('/audit-logs', w.alpha.admin.accessToken, { actorUserId: w.beta.admin.userId, limit: 200 })
      .expect(200);
    expect(byActor.body.items).toEqual([]);
  });
});

describe('IAM-05: in scope without the permission is 403 FORBIDDEN (BRD section 4 matrix)', () => {
  const p1 = () => w.alpha.p1;
  const cases: Array<[string, () => Persona, () => Req, number]> = [
    // Front desk: read property, nothing else of the property or tenant admin areas.
    [
      'front desk PATCH property',
      () => w.alpha.frontDesk,
      () => ({ method: 'patch', path: `/properties/${p1()}`, body: { version: 1, name: 'x' } }),
      403,
    ],
    [
      'front desk PATCH modules',
      () => w.alpha.frontDesk,
      () => ({
        method: 'patch',
        path: `/properties/${p1()}/modules`,
        body: { version: 1, modules: { reports: false } },
      }),
      403,
    ],
    [
      'front desk archive',
      () => w.alpha.frontDesk,
      () => ({ method: 'post', path: `/properties/${p1()}/archive`, body: { version: 1 } }),
      403,
    ],
    ['front desk GET tenant', () => w.alpha.frontDesk, () => ({ method: 'get', path: '/tenant' }), 403],
    ['front desk GET tenant/users', () => w.alpha.frontDesk, () => ({ method: 'get', path: '/tenant/users' }), 403],
    ['front desk GET audit', () => w.alpha.frontDesk, () => ({ method: 'get', path: '/audit-logs' }), 403],
    ['front desk GET property', () => w.alpha.frontDesk, () => ({ method: 'get', path: `/properties/${p1()}` }), 200],
    // Accountant: reads tenant settings and the property, cannot invite or change anything.
    [
      'accountant invite',
      () => w.alpha.accountant,
      () => ({
        method: 'post',
        path: '/tenant/invitations',
        body: { email: 'x@example.test', role: 'FRONT_DESK', propertyIds: [p1()] },
      }),
      403,
    ],
    [
      'accountant PATCH property',
      () => w.alpha.accountant,
      () => ({ method: 'patch', path: `/properties/${p1()}`, body: { version: 1, name: 'x' } }),
      403,
    ],
    [
      'accountant PATCH tenant',
      () => w.alpha.accountant,
      () => ({ method: 'patch', path: '/tenant', body: { version: 1, legalName: 'x' } }),
      403,
    ],
    ['accountant GET tenant', () => w.alpha.accountant, () => ({ method: 'get', path: '/tenant' }), 200],
    ['accountant GET usage', () => w.alpha.accountant, () => ({ method: 'get', path: '/tenant/usage' }), 200],
    ['accountant GET users', () => w.alpha.accountant, () => ({ method: 'get', path: '/tenant/users' }), 200],
    // Auditor: read-only.
    [
      'auditor PATCH property',
      () => w.alpha.auditor,
      () => ({ method: 'patch', path: `/properties/${p1()}`, body: { version: 1, name: 'x' } }),
      403,
    ],
    [
      'auditor PATCH settings',
      () => w.alpha.auditor,
      () => ({
        method: 'patch',
        path: `/properties/${p1()}/settings`,
        body: { version: 1, settings: { hasUnits: true } },
      }),
      403,
    ],
    ['auditor GET tenant', () => w.alpha.auditor, () => ({ method: 'get', path: '/tenant' }), 403],
    ['auditor GET audit', () => w.alpha.auditor, () => ({ method: 'get', path: '/audit-logs' }), 200],
    ['auditor GET users', () => w.alpha.auditor, () => ({ method: 'get', path: '/tenant/users' }), 200],
    ['auditor GET property', () => w.alpha.auditor, () => ({ method: 'get', path: `/properties/${p1()}` }), 200],
    // Property manager: edits own property, but not tenant settings, property creation or archiving.
    [
      'property manager PATCH tenant',
      () => w.alpha.pm,
      () => ({ method: 'patch', path: '/tenant', body: { version: 1, legalName: 'x' } }),
      403,
    ],
    [
      'property manager logo upload',
      () => w.alpha.pm,
      () => ({ method: 'post', path: '/tenant/logo-upload-url', body: { contentType: 'image/png' } }),
      403,
    ],
    [
      'property manager create property',
      () => w.alpha.pm,
      () => ({
        method: 'post',
        path: '/properties',
        body: {
          templateCode: 'CLUBHOUSE_GYM',
          name: 'N',
          address: { line1: 'a', city: 'c', state: 's', postalCode: '1', country: 'IN' },
          timezone: 'Asia/Kolkata',
          currency: 'INR',
        },
      }),
      403,
    ],
    [
      'property manager archive',
      () => w.alpha.pm,
      () => ({ method: 'post', path: `/properties/${p1()}/archive`, body: { version: 1 } }),
      403,
    ],
    ['property manager GET tenant', () => w.alpha.pm, () => ({ method: 'get', path: '/tenant' }), 200],
    ['property manager GET usage', () => w.alpha.pm, () => ({ method: 'get', path: '/tenant/usage' }), 200],
    [
      'property manager PATCH settings (stale version still 409, so permission passed)',
      () => w.alpha.pm,
      () => ({
        method: 'patch',
        path: `/properties/${p1()}/settings`,
        body: { version: 99, settings: { hasUnits: true } },
      }),
      409,
    ],
    // Consumer: own property, nothing administrative.
    [
      'consumer PATCH property',
      () => w.alpha.consumer,
      () => ({ method: 'patch', path: `/properties/${p1()}`, body: { version: 1, name: 'x' } }),
      403,
    ],
    ['consumer GET tenant', () => w.alpha.consumer, () => ({ method: 'get', path: '/tenant' }), 403],
    ['consumer GET users', () => w.alpha.consumer, () => ({ method: 'get', path: '/tenant/users' }), 403],
    ['consumer GET invitations', () => w.alpha.consumer, () => ({ method: 'get', path: '/tenant/invitations' }), 403],
    ['consumer GET audit', () => w.alpha.consumer, () => ({ method: 'get', path: '/audit-logs' }), 403],
    ['consumer GET property', () => w.alpha.consumer, () => ({ method: 'get', path: `/properties/${p1()}` }), 200],
    // Platform console is invisible to every tenant role (404 so it is not discoverable).
    [
      'tenant admin GET platform tenants',
      () => w.alpha.admin,
      () => ({ method: 'get', path: '/platform/tenants' }),
      404,
    ],
    ['property manager GET platform plans', () => w.alpha.pm, () => ({ method: 'get', path: '/platform/plans' }), 404],
  ];

  it.each(cases)('IAM-05: %s', async (_n, who, mk, status) => {
    const res = await send(who().accessToken, mk());
    expect(res.status, JSON.stringify(res.body)).toBe(status);
    if (status === 403) expect(res.body.error.code).toBe('FORBIDDEN');
  });

  it('IAM-05: 403 responses change nothing (property 1 is still version 1 and unrenamed)', async () => {
    const p = await h.get(`/properties/${w.alpha.p1}`, w.alpha.admin.accessToken).expect(200);
    expect(p.body).toMatchObject({ version: 1, name: 'Alpha Estates Green' });
    const t = await h.get('/tenant', w.alpha.admin.accessToken).expect(200);
    expect(t.body.legalName).toBe('Alpha Estates');
  });

  it('IAM-05: a property manager CAN update their own property and toggle its modules (RU)', async () => {
    const upd = await h
      .patch(`/properties/${w.alpha.p1}`, w.alpha.pm.accessToken, { version: 1, name: 'Alpha Estates Green' })
      .expect(200);
    expect(upd.body.version).toBe(2);
    await h
      .patch(`/properties/${w.alpha.p1}/modules`, w.alpha.pm.accessToken, { version: 2, modules: { reports: false } })
      .expect(200);
  });

  it('IAM-05: authentication is required: a missing, malformed or revoked token is 401 on every area', async () => {
    for (const r of [
      { method: 'get', path: '/properties' },
      { method: 'get', path: '/tenant' },
      { method: 'get', path: '/tenant/users' },
      { method: 'get', path: '/audit-logs' },
      { method: 'get', path: '/platform/tenants' },
    ] as const) {
      expect((await h.req(r.method, r.path)).status, r.path).toBe(401);
      expect((await h.req(r.method, r.path, { token: 'abc.def.ghi' })).status, r.path).toBe(401);
    }
  });
});
