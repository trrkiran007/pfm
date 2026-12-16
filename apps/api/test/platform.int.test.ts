import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import {
  acceptInviteRaw,
  auditRows,
  buildWorld,
  createProperty,
  createStaff,
  lastInviteToken,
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

const PA = () => w.platformToken;
const provisionBody = (over: object = {}) => ({
  legalName: 'Gamma Estates Pvt Ltd',
  planCode: 'STARTER',
  country: 'IN',
  defaultCurrency: 'INR',
  defaultTimezone: 'Asia/Kolkata',
  billingContact: { name: 'Gamma Billing', email: 'billing@example.test', phone: '+919876543210' },
  firstAdmin: { email: uniqueEmail('gamma.admin') },
  ...over,
});

describe('ORG-01 / ADM-05 platform admin provisions a tenant', () => {
  it('ORG-01: Given a platform admin, When provisioning, Then 201, tenant created and the first tenant admin invitation is delivered', async () => {
    const body = provisionBody();
    const res = await h.post('/platform/tenants', PA(), body).expect(201);
    expect(res.body.tenant).toMatchObject({ legalName: 'Gamma Estates Pvt Ltd', status: 'active', country: 'IN' });
    expect(res.body.invitation).toEqual({ ok: true, invitationId: expect.any(String), errorCode: null });
    const sent = h.invites.sent.at(-1);
    expect(sent).toMatchObject({
      to: { kind: 'email', value: body.firstAdmin.email },
      role: 'TENANT_ADMIN',
      tenantName: 'Gamma Estates Pvt Ltd',
    });
    // The invitation is a normal pending TENANT_ADMIN invitation in the new tenant.
    const accepted = await acceptInviteRaw(h, body.firstAdmin.email);
    expect(accepted.status).toBe(200);
    expect(accepted.body.context).toEqual({ tenantId: res.body.tenant.id, propertyId: null, scope: 'tenant' });
    const me = await h.get('/me', accepted.body.accessToken).expect(200);
    expect(me.body.grants).toEqual([{ role: 'TENANT_ADMIN', tenantId: res.body.tenant.id, propertyId: null }]);
    const tenant = await h.get('/tenant', accepted.body.accessToken).expect(200);
    expect(tenant.body).toMatchObject({
      legalName: 'Gamma Estates Pvt Ltd',
      defaultCurrency: 'INR',
      defaultTimezone: 'Asia/Kolkata',
      settings: { invitationExpiryDays: 7, mfaRequiredForStaff: false },
      version: 1,
      logoUrl: null,
    });
    expect(tenant.body.billingContact).toEqual({
      name: 'Gamma Billing',
      email: 'billing@example.test',
      phone: '+919876543210',
    });
  });

  it('ORG-01: provisioning is audited (platform admin actor, tenant row) with the billing contact as protected PII, and emits tenancy.tenant.provisioned.v1', async () => {
    const body = provisionBody({ legalName: 'Audited Estates' });
    const res = await h.post('/platform/tenants', PA(), body).expect(201);
    const rows = await auditRows(h, `action = 'tenancy.tenant.created' AND entity_id = $1`, [res.body.tenant.id]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actor_kind: 'platform_admin',
      actor_user_id: w.platform.userId,
      tenant_id: res.body.tenant.id,
    });
    expect(rows[0]?.after).toMatchObject({ billingContact: { $pii: 0 }, supportPhone: null });
    expect(JSON.stringify(rows[0])).not.toContain('billing@example.test');
    const ev = await h.db.superPool.query(
      `SELECT payload FROM tenancy.outbox_event WHERE type = 'tenancy.tenant.provisioned.v1' AND aggregate_id = $1`,
      [res.body.tenant.id],
    );
    expect(ev.rows).toHaveLength(1);
    expect(ev.rows[0].payload).toMatchObject({ planCode: 'STARTER', country: 'IN' });
    const inv = await auditRows(h, `action = 'identity.invitation.created' AND tenant_id = $1`, [res.body.tenant.id]);
    expect(inv[0]?.actor_kind).toBe('platform_admin');
  });

  it.each([
    ['unknown plan', { planCode: 'PLATINUM' }, 'planCode'],
    ['bad country', { country: 'India' }, null],
    ['bad currency', { defaultCurrency: 'rupee' }, null],
    ['unknown timezone', { defaultTimezone: 'Mars/Base' }, 'defaultTimezone'],
    ['empty legal name', { legalName: '' }, null],
    ['bad billing email', { billingContact: { name: 'x', email: 'nope' } }, null],
    ['no first admin identifier', { firstAdmin: {} }, 'firstAdmin'],
    ['both first admin identifiers fail parsing', { firstAdmin: { email: 'a@example.test', mobile: 'x' } }, null],
    ['missing billing contact', { billingContact: undefined }, null],
  ])('ORG-01: validation: %s is 400 VALIDATION_FAILED', async (_n, over, field) => {
    const res = await h.post('/platform/tenants', PA(), provisionBody(over)).expect(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
    if (field) expect(res.body.error.details.map((d: { field: string }) => d.field)).toContain(field);
  });

  it('ORG-01: a validation failure creates no tenant', async () => {
    const before = await h.db.superPool.query('SELECT count(*)::int AS n FROM tenancy.tenant');
    await h.post('/platform/tenants', PA(), provisionBody({ defaultTimezone: 'Mars/Base' })).expect(400);
    await h.post('/platform/tenants', PA(), provisionBody({ planCode: 'NOPE' })).expect(400);
    const after = await h.db.superPool.query('SELECT count(*)::int AS n FROM tenancy.tenant');
    expect(after.rows[0].n).toBe(before.rows[0].n);
  });

  it('ADM-05: non-platform users get 404 (console is not discoverable), unauthenticated gets 401', async () => {
    for (const p of [w.alpha.admin, w.alpha.pm, w.alpha.consumer]) {
      await h.post('/platform/tenants', p.accessToken, provisionBody()).expect(404);
      await h.get('/platform/tenants', p.accessToken).expect(404);
      await h.get(`/platform/tenants/${w.alpha.tenantId}`, p.accessToken).expect(404);
      await h.put('/platform/feature-flags', p.accessToken, { key: 'iam.mfa', enabled: false }).expect(404);
    }
    await h.post('/platform/tenants', null, provisionBody()).expect(401);
    await h.get('/platform/tenants', null).expect(401);
  });
});

describe('ADM-05 listing, detail, plans, templates', () => {
  it('ADM-05: the tenant list shows tenants (summary only) with cursor pagination', async () => {
    const all = await h.get('/platform/tenants', PA(), { limit: 200 }).expect(200);
    const names = all.body.items.map((t: { legalName: string }) => t.legalName);
    expect(names).toEqual(expect.arrayContaining(['Alpha Estates', 'Beta Estates']));
    expect(Object.keys(all.body.items[0]).sort()).toEqual([
      'country',
      'createdAt',
      'id',
      'legalName',
      'planId',
      'status',
    ]);
    const p1 = await h.get('/platform/tenants', PA(), { limit: 1 }).expect(200);
    expect(p1.body.items).toHaveLength(1);
    expect(p1.body.pageInfo.hasNextPage).toBe(true);
    const p2 = await h.get('/platform/tenants', PA(), { limit: 1, cursor: p1.body.pageInfo.nextCursor }).expect(200);
    expect(p2.body.items[0].id).not.toBe(p1.body.items[0].id);
    await h.get('/platform/tenants', PA(), { limit: 0 }).expect(400);
  });

  it('ADM-05 / ORG-06: tenant detail shows plan, limits and usage numbers', async () => {
    const res = await h.get(`/platform/tenants/${w.alpha.tenantId}`, PA()).expect(200);
    expect(res.body.tenant).toMatchObject({ id: w.alpha.tenantId, legalName: 'Alpha Estates' });
    expect(res.body.plan).toMatchObject({ code: 'ENTERPRISE' });
    expect(res.body.limits).toEqual({
      properties: null,
      units: null,
      members: null,
      staffUsers: null,
      monthlyNotifications: null,
    });
    // 2 properties; staff = tenant admin + pm + accountant + front desk + auditor + pm2 + front desk 2 (consumer is not staff)
    expect(res.body.usage).toEqual({ properties: 2, staffUsers: 7, units: 0, members: 0, monthlyNotifications: 0 });
  });

  it('ADM-05: detail for an unknown tenant or non-v7 id is 404', async () => {
    await h.get(`/platform/tenants/${h.ids.next()}`, PA()).expect(404);
    await h.get('/platform/tenants/xyz', PA()).expect(404);
  });

  it('ADM-05: the platform admin sees tenant counts but never tenant data (no property/user routes work in platform scope)', async () => {
    await h.get('/properties', PA()).expect(404);
    await h.get(`/properties/${w.alpha.p1}`, PA()).expect(404);
    await h.get('/tenant/users', PA()).expect(404);
    await h.get('/audit-logs', PA()).expect(404);
  });

  it('ADM-05 / ORG-06: plans list with limits (null = unlimited)', async () => {
    const res = await h.get('/platform/plans', PA()).expect(200);
    const byCode = Object.fromEntries(res.body.items.map((p: { code: string }) => [p.code, p]));
    expect(Object.keys(byCode).sort()).toEqual(['ENTERPRISE', 'GROWTH', 'STARTER']);
    expect(byCode.STARTER.limits).toEqual({
      properties: 2,
      units: 500,
      members: 750,
      staffUsers: 10,
      monthlyNotifications: 10000,
    });
    expect(byCode.GROWTH.limits.properties).toBe(10);
    expect(byCode.ENTERPRISE.limits.properties).toBeNull();
  });

  it('ORG-03: templates list the MVP templates with their settings; tenant admins may read them too, other roles may not', async () => {
    const res = await h.get('/platform/templates', PA()).expect(200);
    expect(res.body.items.map((t: { code: string }) => t.code).sort()).toEqual([
      'CLUBHOUSE_GYM',
      'RESIDENTIAL_COMMUNITY',
    ]);
    for (const t of res.body.items) expect(t).toMatchObject({ release: 'MVP', version: 1 });
    const residential = res.body.items.find((t: { code: string }) => t.code === 'RESIDENTIAL_COMMUNITY');
    expect(residential.settings.modules).toEqual([
      'structure',
      'parking',
      'members',
      'amenities',
      'booking',
      'billing',
      'communications',
      'reports',
    ]);
    expect(residential.settings.hasUnits).toBe(true);
    // Tenant admins choose templates when creating properties; other roles cannot see the catalogue.
    const asAdmin = await h.get('/platform/templates', w.alpha.admin.accessToken).expect(200);
    expect(asAdmin.body.items).toHaveLength(2);
    await h.get('/platform/plans', w.alpha.admin.accessToken).expect(200);
    await h.get('/platform/templates', w.alpha.pm.accessToken).expect(404);
    await h.get('/platform/plans', w.alpha.consumer.accessToken).expect(404);
  });
});

describe('ADM-05 feature flags', () => {
  it('ADM-05: platform defaults list all flags (all P1 slices ship enabled)', async () => {
    const res = await h.get('/platform/feature-flags', PA()).expect(200);
    expect(res.body.flags).toEqual({
      'org.terminology': true,
      'org.property_archive': true,
      'iam.mfa': true,
      'prk.bulk_generation': true,
      'mem.family_invites': true,
      'amn.structure_link': true,
      'bkg.attendance': true,
      'bil.pro_rata': true,
      'prk.billing': true,
      // I5 slice 9 fix (owner ruling R1, migration 0083): off until the fee's tax treatment is ruled (OQ-08).
      'pay.convenience_fee': false,
      'pay.settlement_import': true,
      'rct.duplicate_reprint': true,
      // I6 slice 0 (BKG-12, OQ-220, migration 0090): on at platform level.
      'bkg.deposit_release': true,
      // I7 slice 0 (COM-09, OQ-325, owner rule R1 / OQ-340, migration 0114): appended, off at platform level.
      'com.quiet_hours': false,
    });
  });

  it('ADM-05: a tenant override beats the platform default in both directions and can be removed; it affects that tenant only', async () => {
    const t = await provisionTenant(h, PA(), { name: 'Flag Estates' });
    const p1 = await createProperty(h, t.admin.accessToken, 'Flag Green');
    const set = await h
      .put('/platform/feature-flags', PA(), { key: 'org.terminology', enabled: false, tenantId: t.tenantId })
      .expect(200);
    expect(set.body.flags).toEqual({
      'org.terminology': false,
      'org.property_archive': true,
      'iam.mfa': true,
      'prk.bulk_generation': true,
      'mem.family_invites': true,
      'amn.structure_link': true,
      'bkg.attendance': true,
      'bil.pro_rata': true,
      'prk.billing': true,
      // I5 slice 9 fix (owner ruling R1, migration 0083): off until the fee's tax treatment is ruled (OQ-08).
      'pay.convenience_fee': false,
      'pay.settlement_import': true,
      'rct.duplicate_reprint': true,
      // I6 slice 0 (BKG-12, OQ-220, migration 0090): on at platform level.
      'bkg.deposit_release': true,
      // I7 slice 0 (COM-09, OQ-325, owner rule R1 / OQ-340, migration 0114): appended, off at platform level.
      'com.quiet_hours': false,
    });
    const terminology = await h
      .patch(`/properties/${p1}/terminology`, t.admin.accessToken, { version: 1, terminology: { unit: 'Apt' } })
      .expect(404);
    expect(terminology.body.error.code).toBe('FEATURE_DISABLED');
    // Other tenants keep the default.
    const other = await h
      .patch(`/properties/${w.beta.p1}/terminology`, w.beta.admin.accessToken, {
        version: 1,
        terminology: { unit: 'Apt' },
      })
      .expect(200);
    expect(other.body.terminology.unit).toBe('Apt');
    // Platform default flipped off, tenant override on.
    await h.put('/platform/feature-flags', PA(), { key: 'org.property_archive', enabled: false }).expect(200);
    try {
      const flags = await h.get('/platform/feature-flags', PA()).expect(200);
      expect(flags.body.flags['org.property_archive']).toBe(false);
      await h.post(`/properties/${p1}/archive`, t.admin.accessToken, { version: 1 }).expect(404);
      await h
        .put('/platform/feature-flags', PA(), { key: 'org.property_archive', enabled: true, tenantId: t.tenantId })
        .expect(200);
      await h.post(`/properties/${p1}/archive`, t.admin.accessToken, { version: 1 }).expect(200);
    } finally {
      await h.put('/platform/feature-flags', PA(), { key: 'org.property_archive', enabled: true }).expect(200);
    }
    // Removing the override falls back to the platform default.
    const removed = await h
      .put('/platform/feature-flags', PA(), { key: 'org.terminology', enabled: null, tenantId: t.tenantId })
      .expect(200);
    expect(removed.body.flags['org.terminology']).toBe(true);
    const rows = await auditRows(h, `action = 'tenancy.feature-flag.set' AND tenant_id = $1`, [t.tenantId]);
    expect(rows.length).toBe(3);
    expect(rows[0]).toMatchObject({ actor_kind: 'platform_admin' });
  });

  it('ADM-05: validation: unknown key, platform default with enabled null, non-boolean, bad tenant id are 400', async () => {
    const bad = await h.put('/platform/feature-flags', PA(), { key: 'iam.sso', enabled: true }).expect(400);
    expect(bad.body.error.details[0].field).toBe('key');
    await h.put('/platform/feature-flags', PA(), { key: 'iam.mfa', enabled: null }).expect(400);
    await h.put('/platform/feature-flags', PA(), { key: 'iam.mfa', enabled: 'yes' }).expect(400);
    await h.put('/platform/feature-flags', PA(), { key: 'iam.mfa', enabled: true, tenantId: 'nope' }).expect(400);
    await h.put('/platform/feature-flags', PA(), {}).expect(400);
  });

  it('ADM-05: a tenant override for a tenant that does not exist changes nothing', async () => {
    const ghost = h.ids.next();
    await h.put('/platform/feature-flags', PA(), { key: 'iam.mfa', enabled: false, tenantId: ghost }).expect(404); // M2
    const rows = await h.db.superPool.query(
      'SELECT count(*)::int AS n FROM tenancy.feature_flag WHERE tenant_id = $1',
      [ghost],
    );
    expect(rows.rows[0].n).toBe(0);
  });

  it("ADM-05: platform admin tenant listing does not leak other tenants' flags to tenants (tenant admins cannot read or set flags)", async () => {
    await h.get('/platform/feature-flags', w.alpha.admin.accessToken).expect(404);
    await h
      .put('/platform/feature-flags', w.alpha.admin.accessToken, {
        key: 'iam.mfa',
        enabled: false,
        tenantId: w.alpha.tenantId,
      })
      .expect(404);
  });
});

describe('ADM-05 system health', () => {
  it('API-01: the readiness endpoint is public and healthy', async () => {
    await h.get('/health').expect(200);
    await h.get('/health/ready').expect(200);
  });
});

describe('IAM-03 first tenant admin is the only way into a new tenant', () => {
  it('ORG-01: the new tenant is invisible to other tenants and to users without grants', async () => {
    const t = await provisionTenant(h, PA(), { name: 'Hidden Estates' });
    const outsider = await createStaff(h, w.alpha.admin.accessToken, 'AUDITOR', [w.alpha.p1], 'outsider');
    const sw = await h.post('/auth/context', outsider.accessToken, { tenantId: t.tenantId }).expect(404);
    expect(sw.body.error.code).toBe('NOT_FOUND');
    expect(lastInviteToken(h, t.adminEmail)).toBeTruthy();
  });
});

describe('API-02 / CLAUDE.md section 8: every body-parser refusal carries the real request id', () => {
  it('API-02: malformed JSON is 400 and an oversize JSON body is 413, both with a request id that is a UUID', async () => {
    const malformed = await h
      .req('post', '/platform/tenants', { token: PA(), headers: { 'content-type': 'application/json' } })
      .send('{"legalName":');
    expect(malformed.status).toBe(400);
    expect(malformed.body.error.requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    const oversize = await h
      .req('post', '/platform/tenants', { token: PA(), headers: { 'content-type': 'application/json' } })
      .send(JSON.stringify({ legalName: 'x'.repeat(200_000) }));
    expect(oversize.status).toBe(413);
    expect(oversize.body.error.code).toBe('PAYLOAD_TOO_LARGE');
    expect(oversize.body.error.requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });
});
