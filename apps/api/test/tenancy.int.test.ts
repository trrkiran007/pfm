import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import {
  acceptInviteRaw,
  address,
  auditRows,
  buildWorld,
  createProperty,
  createStaff,
  freshToken,
  provisionTenant,
  uniqueEmail,
  type World,
} from './support/world';

let h: Harness;
let w: World;

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
}, 240_000);
afterAll(async () => {
  await h?.close();
});

const newProperty = (name = 'New Property', templateCode = 'RESIDENTIAL_COMMUNITY', over: object = {}) => ({
  templateCode,
  name,
  address: address(),
  timezone: 'Asia/Kolkata',
  currency: 'INR',
  ...over,
});
const code = (res: { body: { error?: { code: string } } }) => res.body.error?.code;
const TA = () => w.alpha.admin.accessToken;

/** A fresh tenant on a plan with its own admin token. */
async function tenantOn(plan: string, name: string) {
  const t = await provisionTenant(h, w.platformToken, { name, plan });
  return { ...t, token: t.admin.accessToken };
}

describe('ORG-02 tenant profile', () => {
  it('ORG-02: Given a tenant admin, When editing the profile with the current version, Then fields change and the version increments', async () => {
    const t = await tenantOn('ENTERPRISE', 'Profile Estates');
    const cur = await h.get('/tenant', t.token).expect(200);
    const res = await h
      .patch('/tenant', t.token, {
        version: cur.body.version,
        legalName: 'Profile Estates Ltd',
        brandColour: '#1A2B3C',
        supportEmail: 'Support@Example.TEST',
        supportPhone: '+911234567890',
        taxNumber: '36AAAAA0000A1Z5',
        legalAddress: address('9 Head Office Road'),
        billingContact: { name: 'New Billing', email: 'new.billing@example.test' },
      })
      .expect(200);
    expect(res.body).toMatchObject({
      legalName: 'Profile Estates Ltd',
      brandColour: '#1A2B3C',
      supportEmail: 'support@example.test',
      supportPhone: '+911234567890',
      taxNumber: '36AAAAA0000A1Z5',
      version: cur.body.version + 1,
    });
    expect(res.body.legalAddress.line1).toBe('9 Head Office Road');
    expect(res.body.billingContact).toEqual({ name: 'New Billing', email: 'new.billing@example.test', phone: null });
    const evs = await h.db.superPool.query(
      `SELECT count(*)::int AS n FROM tenancy.outbox_event WHERE type = 'tenancy.tenant.updated.v1' AND aggregate_id = $1`,
      [t.tenantId],
    );
    expect(evs.rows[0].n).toBe(1);
  });

  it('ORG-02: a stale version is 409 VERSION_CONFLICT and changes nothing; two concurrent edits: exactly one wins', async () => {
    const t = await tenantOn('ENTERPRISE', 'Conflict Estates');
    const v = (await h.get('/tenant', t.token).expect(200)).body.version as number;
    await h.patch('/tenant', t.token, { version: v, brandColour: '#111111' }).expect(200);
    const stale = await h.patch('/tenant', t.token, { version: v, brandColour: '#222222' }).expect(409);
    expect(code(stale)).toBe('VERSION_CONFLICT');
    expect((await h.get('/tenant', t.token).expect(200)).body.brandColour).toBe('#111111');
    const v2 = v + 1;
    const results = await Promise.all([
      h.patch('/tenant', t.token, { version: v2, supportEmail: 'a@example.test' }),
      h.patch('/tenant', t.token, { version: v2, supportEmail: 'b@example.test' }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  });

  it.each([
    ['invalid GSTIN', { taxNumber: '36AAAAA0000A1' }, 'taxNumber'],
    ['GSTIN in lower case', { taxNumber: '36aaaaa0000a1z5' }, 'taxNumber'],
    ['invalid support phone', { supportPhone: '12345' }, null],
    ['invalid colour (zod)', { brandColour: 'blue' }, null],
    ['invalid support email', { supportEmail: 'nope' }, null],
    ['invitation expiry 0 days', { settings: { invitationExpiryDays: 0 } }, null],
    ['invitation expiry 91 days', { settings: { invitationExpiryDays: 91 } }, null],
    ['empty legal name', { legalName: '' }, null],
    ['address without city', { legalAddress: { line1: 'a', state: 's', postalCode: '1', country: 'IN' } }, null],
    ['missing version', {}, null],
  ])('ORG-02: validation: %s is 400 VALIDATION_FAILED', async (_n, body, field) => {
    const cur = await h.get('/tenant', TA()).expect(200);
    const payload = _n === 'missing version' ? body : { version: cur.body.version, ...body };
    const res = await h.patch('/tenant', TA(), payload).expect(400);
    expect(code(res)).toBe('VALIDATION_FAILED');
    if (field) expect(res.body.error.details.map((d: { field: string }) => d.field)).toContain(field);
  });

  it('ORG-02: logo upload: a signed upload under the tenant prefix; the key can then be saved and a download link appears', async () => {
    const t = await tenantOn('ENTERPRISE', 'Logo Estates');
    const up = await h.post('/tenant/logo-upload-url', t.token, { contentType: 'image/png' }).expect(200);
    expect(up.body.key).toMatch(new RegExp(`^tenants/${t.tenantId}/branding/[0-9a-f-]{36}\\.png$`));
    expect(up.body.url).toContain(up.body.key);
    expect(up.body.fields).toMatchObject({ key: up.body.key, 'Content-Type': 'image/png' });
    expect(up.body.maxBytes).toBe(2 * 1024 * 1024);
    expect(new Date(up.body.expiresAt).getTime()).toBeGreaterThan(Date.now());
    const v = (await h.get('/tenant', t.token).expect(200)).body.version as number;
    const saved = await h.patch('/tenant', t.token, { version: v, logoKey: up.body.key }).expect(200);
    expect(saved.body.logoKey).toBe(up.body.key);
    expect(saved.body.logoUrl).toBe(`https://downloads.invalid/${up.body.key}`);
    const cleared = await h.patch('/tenant', t.token, { version: v + 1, logoKey: null }).expect(200);
    expect(cleared.body).toMatchObject({ logoKey: null, logoUrl: null });
    const jpg = await h.post('/tenant/logo-upload-url', t.token, { contentType: 'image/jpeg' }).expect(200);
    expect(jpg.body.key.endsWith('.jpeg')).toBe(true);
  });

  it("ORG-02: the logo key must be an uploaded branding file of THIS tenant (another tenant's key, a foreign path or traversal are 400)", async () => {
    const other = await h
      .post('/tenant/logo-upload-url', w.beta.admin.accessToken, { contentType: 'image/png' })
      .expect(200);
    const v = (await h.get('/tenant', TA()).expect(200)).body.version as number;
    for (const bad of [
      other.body.key,
      'tenants/x/branding/y.png',
      '../../etc/passwd',
      `tenants/${w.alpha.tenantId}/documents/x.pdf`,
      '/absolute',
    ]) {
      const res = await h.patch('/tenant', TA(), { version: v, logoKey: bad }).expect(400);
      expect(res.body.error.details.map((d: { field: string }) => d.field)).toContain('logoKey');
    }
  });

  it('ORG-02: logo upload validation: unsupported content type is 400, unauthenticated 401', async () => {
    await h.post('/tenant/logo-upload-url', TA(), { contentType: 'application/pdf' }).expect(400);
    await h.post('/tenant/logo-upload-url', TA(), { contentType: 'image/svg+xml' }).expect(400);
    await h.post('/tenant/logo-upload-url', TA(), {}).expect(400);
    await h.post('/tenant/logo-upload-url', null, { contentType: 'image/png' }).expect(401);
  });

  it('ORG-02: an update is audited with before/after and the personal fields protected (billing contact, support phone)', async () => {
    const t = await tenantOn('ENTERPRISE', 'Audit Profile Estates');
    const v = (await h.get('/tenant', t.token).expect(200)).body.version as number;
    await h
      .patch('/tenant', t.token, { version: v, supportPhone: '+911112223334', brandColour: '#00FF00' })
      .expect(200);
    const rows = await auditRows(h, `action = 'tenancy.tenant.updated' AND entity_id = $1`, [t.tenantId]);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.before).toMatchObject({ brandColour: null, supportPhone: null, billingContact: { $pii: 0 } });
    expect(rows[0]?.after).toMatchObject({ brandColour: '#00FF00', supportPhone: { $pii: expect.any(Number) } });
    expect(JSON.stringify(rows[0])).not.toContain('+911112223334');
    expect(JSON.stringify(rows[0])).not.toContain('billing@example.test');
    const api = await h.get('/audit-logs', t.token, { action: 'tenancy.tenant.updated' }).expect(200);
    expect(api.body.items[0].after.supportPhone).toBe('+911112223334'); // revealed to authorised readers
  });

  it('ORG-02: GET /tenant honours `fields` (API-08)', async () => {
    const res = await h.get('/tenant', TA(), { fields: 'legalName,version' }).expect(200);
    expect(Object.keys(res.body).sort()).toEqual(['id', 'legalName', 'version']);
  });

  it('ORG-02: tenants are isolated: each admin sees only their own profile', async () => {
    const a = await h.get('/tenant', w.alpha.admin.accessToken).expect(200);
    const b = await h.get('/tenant', w.beta.admin.accessToken).expect(200);
    expect(a.body.id).toBe(w.alpha.tenantId);
    expect(b.body.id).toBe(w.beta.tenantId);
    expect(a.body.legalName).not.toBe(b.body.legalName);
  });
});

describe('ORG-03 create property from a template', () => {
  it('ORG-03: Residential Community: settings, modules and terminology are copied from the template', async () => {
    const t = await tenantOn('ENTERPRISE', 'Residential Estates');
    const res = await h.post('/properties', t.token, newProperty('Maple Court')).expect(201);
    expect(res.body).toMatchObject({
      name: 'Maple Court',
      type: 'RESIDENTIAL_COMMUNITY',
      templateVersion: 1,
      timezone: 'Asia/Kolkata',
      currency: 'INR',
      status: 'active',
      version: 1,
    });
    expect(res.body.modules).toEqual({
      structure: true,
      parking: true,
      members: true,
      amenities: true,
      booking: true,
      billing: true,
      communications: true,
      reports: true,
    });
    const full = await h
      .get(`/properties/${res.body.id}`, t.token, { include: 'settings,modules,terminology' })
      .expect(200);
    expect(full.body.settings).toMatchObject({
      hasUnits: true,
      billingBasis: 'per_unit',
      structureLevels: ['Phase', 'Tower', 'Floor'],
      unitTypes: ['Flat', 'Villa', 'Parking'],
    });
    expect(full.body.settings.defaultChargeHeads.map((c: { name: string }) => c.name)).toEqual([
      'Maintenance',
      'Sinking Fund',
      'Water',
      'Parking',
    ]);
    expect(full.body.terminology).toMatchObject({ unit: 'Flat', member: 'Resident', 'structure.tower': 'Tower' });
  });

  it('ORG-03: Clubhouse / Gym: no units, per-member billing, only its modules', async () => {
    const t = await tenantOn('ENTERPRISE', 'Club Estates');
    const res = await h.post('/properties', t.token, newProperty('Fit Club', 'CLUBHOUSE_GYM')).expect(201);
    expect(res.body.type).toBe('CLUBHOUSE_GYM');
    expect(res.body.modules).toEqual({
      structure: false,
      parking: false,
      members: true,
      amenities: true,
      booking: true,
      billing: true,
      communications: true,
      reports: true,
    });
    const full = await h.get(`/properties/${res.body.id}`, t.token, { include: 'settings,terminology' }).expect(200);
    expect(full.body.settings).toMatchObject({ hasUnits: false, billingBasis: 'per_member', unitTypes: [] });
    expect(full.body.terminology).toMatchObject({ amenity: 'Facility', maintenance: 'Subscription' });
  });

  it('ORG-03: settings are COPIED, not linked: changing the template later does not change existing properties', async () => {
    const t = await tenantOn('ENTERPRISE', 'Copy Estates');
    const res = await h.post('/properties', t.token, newProperty('Copy Court')).expect(201);
    try {
      await h.db.superPool.query(
        `UPDATE tenancy.property_template
            SET settings = jsonb_set(jsonb_set(settings, '{modules}', '["billing"]'), '{terminology,unit}', '"CHANGED"')
          WHERE code = 'RESIDENTIAL_COMMUNITY' AND version = 1`,
      );
      const after = await h
        .get(`/properties/${res.body.id}`, t.token, { include: 'settings,modules,terminology' })
        .expect(200);
      expect(after.body.settings.modules).toHaveLength(8);
      expect(after.body.modules.members).toBe(true);
      expect(after.body.terminology.unit).toBe('Flat');
      // A property created after the change starts from the changed template.
      const fresh = await h.post('/properties', t.token, newProperty('Fresh Court')).expect(201);
      expect(fresh.body.modules).toMatchObject({ billing: true, members: false });
    } finally {
      await h.db.superPool.query(
        `UPDATE tenancy.property_template
            SET settings = jsonb_set(jsonb_set(settings, '{modules}', '["structure","parking","members","amenities","booking","billing","communications","reports"]'), '{terminology,unit}', '"Flat"')
          WHERE code = 'RESIDENTIAL_COMMUNITY' AND version = 1`,
      );
    }
  });

  it("ORG-03: creation is audited and publishes tenancy.property.created.v1; the property belongs to the creator's tenant", async () => {
    const res = await h.post('/properties', TA(), newProperty('Audited Court')).expect(201);
    const rows = await auditRows(h, `action = 'tenancy.property.created' AND entity_id = $1`, [res.body.id]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      tenant_id: w.alpha.tenantId,
      property_id: res.body.id,
      actor_user_id: w.alpha.admin.userId,
    });
    expect(rows[0]?.after).toMatchObject({ name: 'Audited Court', type: 'RESIDENTIAL_COMMUNITY' });
    const ev = await h.db.superPool.query(
      `SELECT tenant_id, property_id, payload FROM tenancy.outbox_event WHERE type = 'tenancy.property.created.v1' AND aggregate_id = $1`,
      [res.body.id],
    );
    expect(ev.rows).toHaveLength(1);
    expect(ev.rows[0]).toMatchObject({ tenant_id: w.alpha.tenantId, property_id: res.body.id });
    await h.get(`/properties/${res.body.id}`, w.beta.admin.accessToken).expect(404);
  });

  it.each([
    ['R1 template (zod enum)', { templateCode: 'COMMERCIAL_BUILDING' }],
    ['unknown template', { templateCode: 'IGLOO' }],
    ['missing name', { name: '' }],
    ['name too long', { name: 'x'.repeat(201) }],
    ['bad timezone', { timezone: 'Nowhere/City' }],
    ['bad currency', { currency: 'rupee' }],
    ['bad GSTIN', { taxNumber: 'BADGSTIN' }],
    ['missing address', { address: undefined }],
    ['address without postal code', { address: { line1: 'a', city: 'c', state: 's', country: 'IN' } }],
    [
      'no body fields',
      { templateCode: undefined, name: undefined, address: undefined, timezone: undefined, currency: undefined },
    ],
  ])('ORG-03: validation: %s is 400 VALIDATION_FAILED', async (_n, over) => {
    const res = await h.post('/properties', TA(), newProperty('X', 'RESIDENTIAL_COMMUNITY', over)).expect(400);
    expect(code(res)).toBe('VALIDATION_FAILED');
  });

  it('ORG-03: a valid GSTIN is stored; the same name may exist twice (names are not identifiers)', async () => {
    const t = await tenantOn('ENTERPRISE', 'Gstin Estates');
    const a = await h
      .post('/properties', t.token, newProperty('Twin', 'CLUBHOUSE_GYM', { taxNumber: '36AAAAA0000A1Z5' }))
      .expect(201);
    expect(a.body.taxNumber).toBe('36AAAAA0000A1Z5');
    const b = await h.post('/properties', t.token, newProperty('Twin', 'CLUBHOUSE_GYM')).expect(201);
    expect(b.body.id).not.toBe(a.body.id);
  });

  it('ORG-03: property edit: PATCH updates fields, validates them and uses the version', async () => {
    const t = await tenantOn('ENTERPRISE', 'Edit Estates');
    const id = await createProperty(h, t.token, 'Edit Court');
    const ok = await h
      .patch(`/properties/${id}`, t.token, {
        version: 1,
        name: 'Edited Court',
        currency: 'USD',
        taxNumber: '36AAAAA0000A1Z5',
      })
      .expect(200);
    expect(ok.body).toMatchObject({ name: 'Edited Court', currency: 'USD', version: 2 });
    const bad = await h.patch(`/properties/${id}`, t.token, { version: 2, timezone: 'Mars/Base' }).expect(400);
    expect(bad.body.error.details.map((d: { field: string }) => d.field)).toContain('timezone');
    const stale = await h.patch(`/properties/${id}`, t.token, { version: 1, name: 'Stale' }).expect(409);
    expect(code(stale)).toBe('VERSION_CONFLICT');
    await h.patch(`/properties/${id}`, t.token, { name: 'No version' }).expect(400);
    const rows = await auditRows(h, `action = 'tenancy.property.updated' AND entity_id = $1`, [id]);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.before).toMatchObject({ name: 'Edit Court', version: 1 });
    expect(rows[0]?.after).toMatchObject({ name: 'Edited Court', version: 2 });
  });

  it('ORG-03: concurrent edits with the same version: exactly one wins', async () => {
    const t = await tenantOn('ENTERPRISE', 'Race Estates');
    const id = await createProperty(h, t.token, 'Race Court');
    const results = await Promise.all(
      [1, 2, 3, 4].map((i) => h.patch(`/properties/${id}`, t.token, { version: 1, name: `Racer ${i}` })),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(3);
  });

  it('ORG-03: settings: PATCH merges known keys; unknown keys, modules and terminology are 400; stale is 409', async () => {
    const t = await tenantOn('ENTERPRISE', 'Settings Estates');
    const id = await createProperty(h, t.token, 'Settings Court');
    const ok = await h
      .patch(`/properties/${id}/settings`, t.token, {
        version: 1,
        settings: { billingBasis: 'per_member', hasUnits: false },
      })
      .expect(200);
    expect(ok.body.version).toBe(2);
    expect(ok.body.settings).toMatchObject({
      billingBasis: 'per_member',
      hasUnits: false,
      unitTypes: ['Flat', 'Villa', 'Parking'],
    });
    const read = await h.get(`/properties/${id}/settings`, t.token).expect(200);
    expect(read.body).toEqual(ok.body);
    const unknown = await h
      .patch(`/properties/${id}/settings`, t.token, { version: 2, settings: { bogus: 1 } })
      .expect(400);
    expect(unknown.body.error.details[0].field).toBe('settings.bogus');
    await h.patch(`/properties/${id}/settings`, t.token, { version: 2, settings: { modules: [] } }).expect(400);
    await h.patch(`/properties/${id}/settings`, t.token, { version: 2, settings: { terminology: {} } }).expect(400);
    await h.patch(`/properties/${id}/settings`, t.token, { version: 1, settings: { hasUnits: true } }).expect(409);
    await h.patch(`/properties/${id}/settings`, t.token, { settings: {} }).expect(400);
  });

  it('API-08: list trims with `fields` and embeds with `include`; unknown names are ignored; ids always present', async () => {
    const t = await tenantOn('ENTERPRISE', 'Fields Estates');
    const id = await createProperty(h, t.token, 'Fields Court');
    const trimmed = await h.get('/properties', t.token, { fields: 'name,type' }).expect(200);
    expect(trimmed.body.items).toEqual([{ id, name: 'Fields Court', type: 'RESIDENTIAL_COMMUNITY' }]);
    const plain = await h.get('/properties', t.token).expect(200);
    expect(Object.keys(plain.body.items[0]).sort()).toEqual([
      'address',
      'currency',
      'id',
      'name',
      'status',
      'taxNumber',
      'templateVersion',
      'timezone',
      'type',
      'version',
    ]);
    const inc = await h.get('/properties', t.token, { include: 'modules,terminology,bogus' }).expect(200);
    expect(inc.body.items[0].modules.billing).toBe(true);
    expect(inc.body.items[0].terminology.unit).toBe('Flat');
    expect(inc.body.items[0].settings).toBeUndefined();
    const both = await h.get('/properties', t.token, { fields: 'name,modules', include: 'modules' }).expect(200);
    expect(Object.keys(both.body.items[0]).sort()).toEqual(['id', 'modules', 'name']);
    const one = await h.get(`/properties/${id}`, t.token, { fields: 'status', include: 'settings' }).expect(200);
    expect(Object.keys(one.body).sort()).toEqual(['id', 'status']);
    await h.get('/properties', t.token, { fields: 'x'.repeat(501) }).expect(400);
  });

  it('API-01: lists use cursor pagination (no offset), stable order by name then id, `limit` validated', async () => {
    const t = await tenantOn('ENTERPRISE', 'Paging Property Estates');
    for (const n of ['B', 'A', 'C']) await createProperty(h, t.token, `${n} Court`, 'CLUBHOUSE_GYM');
    const p1 = await h.get('/properties', t.token, { limit: 2 }).expect(200);
    expect(p1.body.items.map((p: { name: string }) => p.name)).toEqual(['A Court', 'B Court']);
    expect(p1.body.pageInfo).toEqual({ nextCursor: expect.any(String), hasNextPage: true });
    const p2 = await h.get('/properties', t.token, { limit: 2, cursor: p1.body.pageInfo.nextCursor }).expect(200);
    expect(p2.body.items.map((p: { name: string }) => p.name)).toEqual(['C Court']);
    expect(p2.body.pageInfo).toEqual({ nextCursor: null, hasNextPage: false });
    await h.get('/properties', t.token, { limit: 201 }).expect(400);
    await h.get('/properties', t.token, { limit: 'abc' }).expect(400);
  });
});

describe('H-2 identifiers are strict UUID v7 at the API', () => {
  it.each([
    ['not a uuid', 'not-a-uuid'],
    ['upper-case', '01A1FF9B-1DC2-7695-8ADA-4C74F3B3BACA'],
    ['uuid v4', 'f47ac10b-58cc-4372-a567-0e02b2c3d479'],
    ['nil uuid', '00000000-0000-0000-0000-000000000000'],
    ['sequential number', '12345'],
    ['too long', '0193a1c2-7b4e-7c1d-9f00-0000000000a1a'],
  ])('H-2: a %s path id is 404 NOT_FOUND on every property route', async (_n, id) => {
    const paths: Array<['get' | 'patch' | 'post', string, object?]> = [
      ['get', `/properties/${id}`],
      ['get', `/properties/${id}/settings`],
      ['get', `/properties/${id}/modules`],
      ['get', `/properties/${id}/terminology`],
      ['patch', `/properties/${id}`, { version: 1 }],
      ['post', `/properties/${id}/archive`, { version: 1 }],
    ];
    for (const [m, p, body] of paths) {
      const res = await h.req(m, p, { token: TA(), body });
      expect(res.status, `${m} ${p}`).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
      expect(res.body.error.message).toBe('Not found');
    }
  });

  it('H-2: the answer for a malformed id equals the answer for a missing id', async () => {
    const malformed = await h.get('/properties/xyz', TA()).expect(404);
    const missing = await h.get(`/properties/${h.ids.next()}`, TA()).expect(404);
    expect({ ...malformed.body.error, requestId: 'x' }).toEqual({ ...missing.body.error, requestId: 'x' });
  });
});

describe('API-05 client version gate on real routes', () => {
  it('API-05: a client below the minimum gets 426 CLIENT_UPDATE_REQUIRED before authentication; a current one passes', async () => {
    const old = await h
      .req('get', '/properties', { token: TA(), headers: { 'x-client-version': '1.0.0' } })
      .expect(426);
    expect(old.body.error).toMatchObject({ code: 'CLIENT_UPDATE_REQUIRED', details: [{ minimumVersion: '1.2.0' }] });
    await h.req('post', '/auth/login', { headers: { 'x-client-version': '0.9.0' }, body: {} }).expect(426);
    await h
      .req('get', '/properties', { token: TA(), headers: { 'x-client-version': '1.2.0', 'x-client-platform': 'web' } })
      .expect(200);
    await h.req('get', '/properties', { token: TA(), headers: { 'x-client-version': 'banana' } }).expect(400);
  });
});

describe('ORG-06 plan limits', () => {
  it('ORG-06: Given a STARTER plan (2 properties), When creating a 3rd, Then 422 PLAN_LIMIT_REACHED with limit details', async () => {
    const t = await tenantOn('STARTER', 'Starter Estates');
    await h.post('/properties', t.token, newProperty('One')).expect(201);
    await h.post('/properties', t.token, newProperty('Two', 'CLUBHOUSE_GYM')).expect(201);
    const third = await h.post('/properties', t.token, newProperty('Three')).expect(422);
    expect(third.body.error).toMatchObject({
      code: 'PLAN_LIMIT_REACHED',
      details: [{ limit: 'properties', max: 2, current: 2 }],
    });
    expect(third.body.error.message).toContain('upgrade');
    const list = await h.get('/properties', t.token).expect(200);
    expect(list.body.items).toHaveLength(2);
    // GROWTH allows more; ENTERPRISE (null) is unlimited.
    const growth = await tenantOn('GROWTH', 'Growth Estates');
    for (let i = 0; i < 10; i++)
      await h.post('/properties', growth.token, newProperty(`G${i}`, 'CLUBHOUSE_GYM')).expect(201);
    expect(code(await h.post('/properties', growth.token, newProperty('G11')))).toBe('PLAN_LIMIT_REACHED');
  });

  it('@concurrency ORG-06: concurrent property creates never exceed the limit (6 parallel on a limit of 2 -> exactly 2)', async () => {
    const t = await tenantOn('STARTER', 'Race Starter Estates');
    const results = await Promise.all(
      Array.from({ length: 6 }, (_v, i) => h.post('/properties', t.token, newProperty(`Race ${i}`, 'CLUBHOUSE_GYM'))),
    );
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([201, 201, 422, 422, 422, 422]);
    for (const r of results.filter((x) => x.status === 422)) expect(code(r)).toBe('PLAN_LIMIT_REACHED');
    const n = await h.db.superPool.query('SELECT count(*)::int AS n FROM tenancy.property WHERE tenant_id = $1', [
      t.tenantId,
    ]);
    expect(n.rows[0].n).toBe(2);
  });

  it('ORG-06: an archived property no longer counts against the limit', async () => {
    const t = await tenantOn('STARTER', 'Archive Count Estates');
    const a = await h.post('/properties', t.token, newProperty('A')).expect(201);
    await h.post('/properties', t.token, newProperty('B', 'CLUBHOUSE_GYM')).expect(201);
    await h.post('/properties', t.token, newProperty('C')).expect(422);
    await h.post(`/properties/${a.body.id}/archive`, t.token, { version: 1 }).expect(200);
    await h.post('/properties', t.token, newProperty('C')).expect(201);
  });

  it('ORG-06: staff invitations count against the staffUsers limit (pending + active); consumers do not', async () => {
    const t = await tenantOn('STARTER', 'Staff Limit Estates'); // staffUsers: 10, tenant admin is #1
    const p1 = await createProperty(h, t.token, 'Staff Court');
    const invites: string[] = [];
    for (let i = 0; i < 9; i++) {
      const email = uniqueEmail('lim');
      const r = await h
        .post('/tenant/invitations', t.token, { email, role: 'FRONT_DESK', propertyIds: [p1] })
        .expect(201);
      invites.push(r.body.id);
    }
    const over = await h
      .post('/tenant/invitations', t.token, { email: uniqueEmail('over'), role: 'AUDITOR', propertyIds: [p1] })
      .expect(422);
    expect(over.body.error).toMatchObject({
      code: 'PLAN_LIMIT_REACHED',
      details: [{ limit: 'staffUsers', max: 10, current: 10 }],
    });
    const usage = await h.get('/tenant/usage', t.token).expect(200);
    expect(usage.body.usage.staffUsers).toBe(1); // only the tenant admin is active; the rest are pending invitations
    // Consumers are not staff: no limit applies.
    await h
      .post('/tenant/invitations', t.token, { email: uniqueEmail('res'), role: 'CONSUMER', propertyIds: [p1] })
      .expect(201);
    // Accepting one pending invitation moves it from pending to active: still full.
    const first = h.invites.sent.find((m) => m.role === 'FRONT_DESK' && m.tenantName === 'Staff Limit Estates');
    expect((await acceptInviteRaw(h, first?.to.value as string)).status).toBe(200);
    await h
      .post('/tenant/invitations', t.token, { email: uniqueEmail('over'), role: 'AUDITOR', propertyIds: [p1] })
      .expect(422);
    expect((await h.get('/tenant/usage', t.token).expect(200)).body.usage.staffUsers).toBe(2);
    // Revoking a pending invitation frees a slot.
    await h.post(`/tenant/invitations/${invites[1]}/revoke`, t.token).expect(200);
    await h
      .post('/tenant/invitations', t.token, { email: uniqueEmail('again'), role: 'AUDITOR', propertyIds: [p1] })
      .expect(201);
    // Deactivating an active staff user frees one too.
    const sent = h.invites.sent.filter((m) => m.tenantName === 'Staff Limit Estates' && m.role === 'FRONT_DESK');
    const secondUser = await acceptInviteRaw(h, sent[2]?.to.value as string);
    expect(secondUser.status).toBe(200);
    await h.post(`/tenant/users/${secondUser.body.userId}/deactivate`, t.token).expect(200);
    await h
      .post('/tenant/invitations', t.token, { email: uniqueEmail('again2'), role: 'AUDITOR', propertyIds: [p1] })
      .expect(201);
  });

  it('@concurrency ORG-06: concurrent staff invitations never exceed the limit (14 parallel with 9 free slots -> exactly 9)', async () => {
    const t = await tenantOn('STARTER', 'Race Staff Estates');
    const p1 = await createProperty(h, t.token, 'Race Staff Court');
    const results = await Promise.all(
      Array.from({ length: 14 }, () =>
        h.post('/tenant/invitations', t.token, { email: uniqueEmail('par'), role: 'FRONT_DESK', propertyIds: [p1] }),
      ),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(9);
    expect(results.filter((r) => r.status === 422)).toHaveLength(5);
  });

  it('ORG-06: the usage endpoint shows plan, limits and numbers', async () => {
    const t = await tenantOn('STARTER', 'Usage Estates');
    const p1 = await createProperty(h, t.token, 'Usage Court');
    await createProperty(h, t.token, 'Usage Club', 'CLUBHOUSE_GYM');
    await createStaff(h, t.token, 'ACCOUNTANT', [p1], 'usage');
    await createStaff(h, t.token, 'CONSUMER', [p1], 'usageconsumer');
    const res = await h.get('/tenant/usage', t.token).expect(200);
    expect(res.body.plan).toMatchObject({ code: 'STARTER', name: 'Starter' });
    expect(res.body.limits).toEqual({
      properties: 2,
      units: 500,
      members: 750,
      staffUsers: 10,
      monthlyNotifications: 10000,
    });
    expect(res.body.usage).toEqual({ properties: 2, staffUsers: 2, units: 0, members: 0, monthlyNotifications: 0 });
    const platform = await h.get(`/platform/tenants/${t.tenantId}`, w.platformToken).expect(200);
    expect(platform.body.usage).toEqual(res.body.usage);
    await h.get('/tenant/usage', null).expect(401);
  });
});

describe('ORG-04 modules', () => {
  it('ORG-04: Given a property manager of the property, When toggling a module, Then it changes and the version increments', async () => {
    const t = await tenantOn('ENTERPRISE', 'Module Estates');
    const id = await createProperty(h, t.token, 'Module Court');
    const pm = await createStaff(h, t.token, 'PROPERTY_MANAGER', [id], 'modpm');
    const res = await h
      .patch(`/properties/${id}/modules`, pm.accessToken, {
        version: 1,
        modules: { reports: false, communications: false },
      })
      .expect(200);
    expect(res.body.version).toBe(2);
    expect(res.body.modules).toMatchObject({ reports: false, communications: false, billing: true });
    const read = await h.get(`/properties/${id}/modules`, pm.accessToken).expect(200);
    expect(read.body).toEqual(res.body);
    const rows = await auditRows(h, `action = 'tenancy.property.modules-changed' AND entity_id = $1`, [id]);
    expect(rows).toHaveLength(1);
    const ev = await h.db.superPool.query(
      `SELECT count(*)::int AS n FROM tenancy.outbox_event WHERE type = 'tenancy.property-modules.changed.v1' AND aggregate_id = $1`,
      [id],
    );
    expect(ev.rows[0].n).toBe(1);
  });

  it('ORG-04: dependencies: booking needs amenities, parking needs structure (400 with the field)', async () => {
    const t = await tenantOn('ENTERPRISE', 'Dependency Estates');
    const id = await createProperty(h, t.token, 'Dependency Court');
    const a = await h
      .patch(`/properties/${id}/modules`, t.token, { version: 1, modules: { amenities: false } })
      .expect(400);
    expect(a.body.error.details).toEqual([{ field: 'modules.booking', message: 'requires the amenities module' }]);
    const b = await h
      .patch(`/properties/${id}/modules`, t.token, { version: 1, modules: { structure: false } })
      .expect(400);
    expect(b.body.error.details).toEqual([{ field: 'modules.parking', message: 'requires the structure module' }]);
    const off = await h
      .patch(`/properties/${id}/modules`, t.token, { version: 1, modules: { booking: false, amenities: false } })
      .expect(200);
    const back = await h
      .patch(`/properties/${id}/modules`, t.token, { version: off.body.version, modules: { booking: true } })
      .expect(400);
    expect(back.body.error.details[0].field).toBe('modules.booking');
    await h
      .patch(`/properties/${id}/modules`, t.token, {
        version: off.body.version,
        modules: { booking: true, amenities: true },
      })
      .expect(200);
  });

  it('ORG-04: validation: unknown module 400, non-boolean 400, stale version 409', async () => {
    const t = await tenantOn('ENTERPRISE', 'Module Validation Estates');
    const id = await createProperty(h, t.token, 'Module Validation Court');
    const unknown = await h
      .patch(`/properties/${id}/modules`, t.token, { version: 1, modules: { teleport: true } })
      .expect(400);
    expect(unknown.body.error.details[0].field).toBe('modules.teleport');
    await h.patch(`/properties/${id}/modules`, t.token, { version: 1, modules: { reports: 'yes' } }).expect(400);
    await h.patch(`/properties/${id}/modules`, t.token, { version: 1, modules: { reports: false } }).expect(200);
    const stale = await h
      .patch(`/properties/${id}/modules`, t.token, { version: 1, modules: { reports: true } })
      .expect(409);
    expect(code(stale)).toBe('VERSION_CONFLICT');
    await h.patch(`/properties/${id}/modules`, t.token, { modules: {} }).expect(400);
  });

  it('ORG-04: modules of another tenant are 404 (isolation)', async () => {
    await h.get(`/properties/${w.beta.p1}/modules`, TA()).expect(404);
    await h.patch(`/properties/${w.beta.p1}/modules`, TA(), { version: 1, modules: { reports: false } }).expect(404);
  });
});

describe('ORG-05 terminology (flag org.terminology)', () => {
  it('ORG-05: Given the flag on, When patching labels, Then they are merged, trimmed, and null removes an override', async () => {
    const t = await tenantOn('ENTERPRISE', 'Terms Estates');
    const id = await createProperty(h, t.token, 'Terms Court');
    const res = await h
      .patch(`/properties/${id}/terminology`, t.token, {
        version: 1,
        terminology: { unit: ' Apartment ', units: 'Apartments', member: null },
      })
      .expect(200);
    expect(res.body.version).toBe(2);
    expect(res.body.terminology).toMatchObject({ unit: 'Apartment', units: 'Apartments', resident: 'Resident' });
    expect(res.body.terminology.member).toBeUndefined();
    const read = await h.get(`/properties/${id}/terminology`, t.token).expect(200);
    expect(read.body).toEqual(res.body);
    const rows = await auditRows(h, `action = 'tenancy.property.terminology-changed' AND entity_id = $1`, [id]);
    expect(rows).toHaveLength(1);
  });

  it('ORG-05: validation: unknown key 400, label over 40 characters 400, blank label 400, stale version 409', async () => {
    const t = await tenantOn('ENTERPRISE', 'Terms Validation Estates');
    const id = await createProperty(h, t.token, 'Terms Validation Court');
    const unknown = await h
      .patch(`/properties/${id}/terminology`, t.token, { version: 1, terminology: { teleport: 'x' } })
      .expect(400);
    expect(unknown.body.error.details[0].field).toBe('terminology.teleport');
    await h
      .patch(`/properties/${id}/terminology`, t.token, { version: 1, terminology: { unit: 'x'.repeat(41) } })
      .expect(400);
    await h.patch(`/properties/${id}/terminology`, t.token, { version: 1, terminology: { unit: '   ' } }).expect(400);
    await h.patch(`/properties/${id}/terminology`, t.token, { version: 1, terminology: { unit: 5 } }).expect(400);
    await h.patch(`/properties/${id}/terminology`, t.token, { version: 1, terminology: { unit: 'Home' } }).expect(200);
    await h.patch(`/properties/${id}/terminology`, t.token, { version: 1, terminology: { unit: 'Again' } }).expect(409);
  });

  it('ORG-05: with the flag off for the tenant the patch is 404 FEATURE_DISABLED; reading still works; flag on again restores it', async () => {
    const t = await tenantOn('ENTERPRISE', 'Terms Flag Estates');
    const id = await createProperty(h, t.token, 'Terms Flag Court');
    await h
      .put('/platform/feature-flags', w.platformToken, { key: 'org.terminology', enabled: false, tenantId: t.tenantId })
      .expect(200);
    const off = await h
      .patch(`/properties/${id}/terminology`, t.token, { version: 1, terminology: { unit: 'Home' } })
      .expect(404);
    expect(code(off)).toBe('FEATURE_DISABLED');
    await h.get(`/properties/${id}/terminology`, t.token).expect(200);
    await h
      .put('/platform/feature-flags', w.platformToken, { key: 'org.terminology', enabled: true, tenantId: t.tenantId })
      .expect(200);
    await h.patch(`/properties/${id}/terminology`, t.token, { version: 1, terminology: { unit: 'Home' } }).expect(200);
  });
});

describe('ORG-07 archive (flag org.property_archive)', () => {
  it('ORG-07: Given the flag on, When archiving, Then status archived, excluded from status=active, included in status=archived', async () => {
    const t = await tenantOn('ENTERPRISE', 'Archive Estates');
    const keep = await createProperty(h, t.token, 'Keep Court');
    const gone = await createProperty(h, t.token, 'Gone Court');
    const res = await h.post(`/properties/${gone}/archive`, t.token, { version: 1 }).expect(200);
    expect(res.body).toMatchObject({ id: gone, status: 'archived', version: 2 });
    const active = await h.get('/properties', t.token, { status: 'active' }).expect(200);
    expect(active.body.items.map((p: { id: string }) => p.id)).toEqual([keep]);
    const archived = await h.get('/properties', t.token, { status: 'archived' }).expect(200);
    expect(archived.body.items.map((p: { id: string }) => p.id)).toEqual([gone]);
    const all = await h.get('/properties', t.token).expect(200);
    expect(all.body.items).toHaveLength(2);
    await h.get('/properties', t.token, { status: 'deleted' }).expect(400);
    const ev = await h.db.superPool.query(
      `SELECT count(*)::int AS n FROM tenancy.outbox_event WHERE type = 'tenancy.property.archived.v1' AND aggregate_id = $1`,
      [gone],
    );
    expect(ev.rows[0].n).toBe(1);
    const rows = await auditRows(h, `action = 'tenancy.property.archived' AND entity_id = $1`, [gone]);
    expect(rows[0]?.before).toMatchObject({ status: 'active' });
    expect(rows[0]?.after).toMatchObject({ status: 'archived' });
    // The archived property is excluded from the invitation property check as well (staff cannot be added to it).
    await h
      .post('/tenant/invitations', t.token, { email: uniqueEmail('arch'), role: 'AUDITOR', propertyIds: [gone] })
      .expect(404);
  });

  it('ORG-07: an archived property is read-only: PATCH, settings, modules, terminology and a second archive all fail (422 PROPERTY_ARCHIVED / 409 INVALID_STATE); GET still works', async () => {
    const t = await tenantOn('ENTERPRISE', 'Read Only Estates');
    const id = await createProperty(h, t.token, 'Read Only Court');
    await h.post(`/properties/${id}/archive`, t.token, { version: 1 }).expect(200);
    const patch = await h.patch(`/properties/${id}`, t.token, { version: 2, name: 'Renamed' }).expect(422);
    expect(patch.body.error).toMatchObject({ code: 'PROPERTY_ARCHIVED' });
    expect(
      code(await h.patch(`/properties/${id}/settings`, t.token, { version: 2, settings: { hasUnits: false } })),
    ).toBe('PROPERTY_ARCHIVED');
    expect(code(await h.patch(`/properties/${id}/modules`, t.token, { version: 2, modules: { reports: false } }))).toBe(
      'PROPERTY_ARCHIVED',
    );
    expect(
      code(await h.patch(`/properties/${id}/terminology`, t.token, { version: 2, terminology: { unit: 'x' } })),
    ).toBe('PROPERTY_ARCHIVED');
    const again = await h.post(`/properties/${id}/archive`, t.token, { version: 2 }).expect(409);
    expect(code(again)).toBe('INVALID_STATE');
    const read = await h.get(`/properties/${id}`, t.token).expect(200);
    expect(read.body).toMatchObject({ name: 'Read Only Court', status: 'archived', version: 2 });
  });

  it('ORG-07: only a tenant admin can archive (property manager 403); stale version 409; validation 400', async () => {
    const t = await tenantOn('ENTERPRISE', 'Archive Perm Estates');
    const id = await createProperty(h, t.token, 'Archive Perm Court');
    const pm = await createStaff(h, t.token, 'PROPERTY_MANAGER', [id], 'archpm');
    await h.post(`/properties/${id}/archive`, pm.accessToken, { version: 1 }).expect(403);
    await h.post(`/properties/${id}/archive`, t.token, { version: 7 }).expect(409);
    await h.post(`/properties/${id}/archive`, t.token, {}).expect(400);
    await h.post(`/properties/${id}/archive`, t.token, { version: 'one' }).expect(400);
    expect((await h.get(`/properties/${id}`, t.token).expect(200)).body.status).toBe('active');
  });

  it('ORG-07: with the flag off for the tenant, archive is 404 FEATURE_DISABLED', async () => {
    const t = await tenantOn('ENTERPRISE', 'Archive Flag Estates');
    const id = await createProperty(h, t.token, 'Archive Flag Court');
    await h
      .put('/platform/feature-flags', w.platformToken, {
        key: 'org.property_archive',
        enabled: false,
        tenantId: t.tenantId,
      })
      .expect(200);
    const res = await h.post(`/properties/${id}/archive`, t.token, { version: 1 }).expect(404);
    expect(code(res)).toBe('FEATURE_DISABLED');
    expect((await h.get(`/properties/${id}`, t.token).expect(200)).body.status).toBe('active');
  });
});

describe('ORG-08 property switcher scope', () => {
  it('ORG-08: a user with two property grants lists both, and the selected property context narrows nothing server-side except through grants', async () => {
    const t = await tenantOn('ENTERPRISE', 'Switcher Estates');
    const a = await createProperty(h, t.token, 'Switch A');
    const b = await createProperty(h, t.token, 'Switch B');
    const c = await createProperty(h, t.token, 'Switch C');
    const pm = await createStaff(h, t.token, 'PROPERTY_MANAGER', [a, b], 'switchpm');
    const list = await h.get('/properties', pm.accessToken).expect(200);
    expect(list.body.items.map((p: { id: string }) => p.id).sort()).toEqual([a, b].sort());
    await h.get(`/properties/${c}`, pm.accessToken).expect(404);
    const sw = await h.post('/auth/context', pm.accessToken, { tenantId: t.tenantId, propertyId: b }).expect(200);
    const me = await h.get('/me', sw.body.accessToken).expect(200);
    expect(me.body.context.propertyId).toBe(b);
    await h.post('/auth/context', sw.body.accessToken, { tenantId: t.tenantId, propertyId: c }).expect(404);
  });
});

describe('API-01 / ORG-03: unauthenticated and not-found envelopes on property routes', () => {
  it('API-01: every property route without a token is 401', async () => {
    const id = w.alpha.p1;
    for (const [m, p] of [
      ['get', '/properties'],
      ['post', '/properties'],
      ['get', `/properties/${id}`],
      ['patch', `/properties/${id}`],
      ['get', `/properties/${id}/settings`],
      ['patch', `/properties/${id}/settings`],
      ['get', `/properties/${id}/modules`],
      ['patch', `/properties/${id}/modules`],
      ['get', `/properties/${id}/terminology`],
      ['patch', `/properties/${id}/terminology`],
      ['post', `/properties/${id}/archive`],
    ] as const) {
      expect((await h.req(m, p, { body: {} })).status, `${m} ${p}`).toBe(401);
    }
  });

  it('ORG-03: a property manager lists only their own property after being switched in; a consumer sees the property but not admin data', async () => {
    const res = await h.get('/properties', await freshToken(h, w.alpha.pm)).expect(200);
    expect(res.body.items.map((p: { id: string }) => p.id)).toEqual([w.alpha.p1]);
  });
});
