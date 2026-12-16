import type { TenancyTx } from '@propsquare/application-tenancy';
import {
  createPropertyFromTemplate,
  createTenant,
  setModules,
  archiveProperty,
  type Property,
  type PropertyTemplate,
  type Tenant,
} from '@propsquare/domain-tenancy';
import { UuidV7Generator } from '@propsquare/platform';
import { FixedClock, unwrap } from '@propsquare/shared-kernel';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgTenancyUnitOfWork } from '../src';
import { startDb, type TestDb } from './support/db';

let db: TestDb;
let uow: PgTenancyUnitOfWork;
const ids = new UuidV7Generator();
const clock = new FixedClock(new Date('2026-05-01T10:00:00Z'));
const STARTER = '01936f00-0000-7000-8000-000000000101';
const ACTOR = '0193a1c2-7b4e-7c1d-9f00-0000000000d1';

beforeAll(async () => {
  db = await startDb();
  uow = new PgTenancyUnitOfWork({ pool: db.appPool, kek: randomBytes(32), ids, clock });
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const in_ = <T>(
  tenantId: string | null,
  fn: (tx: TenancyTx) => Promise<T>,
  extra: { userId?: string; propertyId?: string; scope?: 'platform' } = {},
) => uow.run({ tenantId, ...extra }, fn);

const mkTenant = (name = 'Acme'): Tenant =>
  unwrap(
    createTenant(ids.next(), {
      legalName: name,
      planId: STARTER,
      country: 'IN',
      defaultCurrency: 'INR',
      defaultTimezone: 'Asia/Kolkata',
      billingContact: { name: 'B', email: 'b@example.test' },
    }),
  );
const address = { line1: '1 Road', city: 'Hyderabad', state: 'TS', postalCode: '500001', country: 'IN' };

async function seedTenant(name?: string) {
  const t = mkTenant(name);
  await in_(t.id, (tx) => tx.tenants.insert(t), { userId: ACTOR });
  return t;
}
async function template(
  code: 'RESIDENTIAL_COMMUNITY' | 'CLUBHOUSE_GYM' = 'RESIDENTIAL_COMMUNITY',
): Promise<PropertyTemplate> {
  const t = await in_(null, (tx) => tx.catalog.latestTemplate(code));
  return t as PropertyTemplate;
}
async function seedProperty(
  tenant: Tenant,
  name = 'Court',
  code: 'RESIDENTIAL_COMMUNITY' | 'CLUBHOUSE_GYM' = 'RESIDENTIAL_COMMUNITY',
): Promise<Property> {
  const p = unwrap(
    createPropertyFromTemplate(ids.next(), tenant.id, await template(code), {
      name,
      address,
      timezone: 'Asia/Kolkata',
      currency: 'INR',
    }),
  );
  await in_(tenant.id, (tx) => tx.properties.insert(p), { userId: ACTOR });
  return p;
}

describe('ORG-01 / ORG-02 tenants', () => {
  it('ORG-01: insert/get round-trips every field, with created_by/updated_by from the actor', async () => {
    const t = await seedTenant('Round Trip');
    const got = await in_(t.id, (tx) => tx.tenants.get(t.id));
    expect(got).toEqual(t);
    const row = await db.superPool.query('SELECT created_by, updated_by FROM tenancy.tenant WHERE id = $1', [t.id]);
    expect(row.rows[0]).toEqual({ created_by: ACTOR, updated_by: ACTOR });
  });

  it('ORG-02: update is optimistic (stale version -> false, nothing written) and persists all editable fields', async () => {
    const t = await seedTenant();
    const next = {
      ...t,
      legalName: 'Renamed',
      brandColour: '#112233',
      supportEmail: 's@example.test',
      legalAddress: address,
      // A15 (R68): the settings carry the invitation issuance limits too; they persist like the others.
      settings: {
        invitationExpiryDays: 3,
        mfaRequiredForStaff: true,
        invitationIssuesPerUserPerHour: 5,
        invitationIssuesPerTenantPerHour: 50,
      },
      version: 2,
    };
    expect(await in_(t.id, (tx) => tx.tenants.update(next, 1), { userId: ACTOR })).toBe(true);
    expect(
      await in_(t.id, (tx) => tx.tenants.update({ ...next, legalName: 'Stale', version: 3 }, 1), { userId: ACTOR }),
    ).toBe(false);
    expect(await in_(t.id, (tx) => tx.tenants.get(t.id))).toEqual(next);
  });

  it('NFR-08: a tenant context cannot read, update or insert another tenant; no context sees none; lock() takes a row lock', async () => {
    const a = await seedTenant('Tenant A');
    const b = await seedTenant('Tenant B');
    expect(await in_(a.id, (tx) => tx.tenants.get(b.id))).toBeNull();
    expect(await in_(a.id, (tx) => tx.tenants.update({ ...b, legalName: 'x', version: 2 }, 1))).toBe(false);
    expect((await in_(b.id, (tx) => tx.tenants.get(b.id)))?.legalName).toBe('Tenant B');
    expect(await in_(null, (tx) => tx.tenants.get(a.id))).toBeNull();
    await expect(in_(a.id, (tx) => tx.tenants.insert(mkTenant('Foreign')))).rejects.toMatchObject({
      cause: { code: '42501' },
    });
    const order: string[] = [];
    const first = in_(a.id, async (tx) => {
      await tx.tenants.lock(a.id);
      order.push('first');
      await new Promise((r) => setTimeout(r, 250));
      order.push('first-done');
    });
    await new Promise((r) => setTimeout(r, 60));
    const second = in_(a.id, async (tx) => {
      await tx.tenants.lock(a.id);
      order.push('second');
    });
    await Promise.all([first, second]);
    expect(order).toEqual(['first', 'first-done', 'second']);
  });

  it('ADR-0012: platform scope lists tenants (summary, name order, keyset pages) and reads one; it cannot write', async () => {
    const names = ['Zeta Platform Co', 'Alpha Platform Co', 'Mid Platform Co'];
    for (const n of names) await seedTenant(n);
    const p1 = await in_(null, (tx) => tx.tenants.list({ limit: 2 }), { scope: 'platform', userId: ACTOR });
    expect(p1.items).toHaveLength(2);
    expect(p1.items.map((i) => i.legalName)).toEqual([...p1.items.map((i) => i.legalName)].sort());
    expect(p1.nextCursor).toBeTruthy();
    const all: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await in_(null, (tx) => tx.tenants.list({ limit: 2, ...(cursor ? { cursor } : {}) }), {
        scope: 'platform',
      });
      all.push(...page.items.map((i) => i.legalName));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(all).toEqual([...all].sort());
    expect(all).toEqual(expect.arrayContaining(names));
    const one = await in_(
      null,
      async (tx) =>
        tx.tenants.summary(
          (await in_(null, (t2) => t2.tenants.list({ limit: 1 }), { scope: 'platform' })).items[0]?.id as string,
        ),
      { scope: 'platform' },
    );
    expect(one).toMatchObject({ status: 'active', country: 'IN', createdAt: expect.stringMatching(/^\d{4}-/) });
    // Without platform scope nothing is listed.
    expect((await in_(null, (tx) => tx.tenants.list({ limit: 50 }))).items).toEqual([]);
    await expect(in_(null, (tx) => tx.tenants.insert(mkTenant('Nope')), { scope: 'platform' })).rejects.toMatchObject({
      cause: { code: '42501' },
    });
  });
});

describe('ORG-03 / ORG-04 / ORG-07 properties', () => {
  it('ORG-03: a property round-trips with its modules (all module rows written) and copied settings and terminology', async () => {
    const t = await seedTenant();
    const p = await seedProperty(t, 'Round Court');
    const got = await in_(t.id, (tx) => tx.properties.get(p.id));
    expect(got).toEqual(p);
    const mods = await db.superPool.query(
      'SELECT module_code, enabled FROM tenancy.property_module WHERE property_id = $1 ORDER BY module_code',
      [p.id],
    );
    expect(mods.rows).toHaveLength(8);
    const club = await seedProperty(t, 'Club', 'CLUBHOUSE_GYM');
    expect((await in_(t.id, (tx) => tx.properties.get(club.id)))?.modules).toMatchObject({
      structure: false,
      parking: false,
      members: true,
    });
  });

  it('ORG-04 / ORG-07: update persists modules, terminology, status and archived_at, and is optimistic', async () => {
    const t = await seedTenant();
    const p = await seedProperty(t);
    const toggled = unwrap(setModules(p, { reports: false, communications: false }));
    expect(await in_(t.id, (tx) => tx.properties.update(toggled, 1))).toBe(true);
    expect((await in_(t.id, (tx) => tx.properties.get(p.id)))?.modules).toMatchObject({
      reports: false,
      communications: false,
      billing: true,
    });
    expect(await in_(t.id, (tx) => tx.properties.update({ ...toggled, name: 'Stale', version: 3 }, 1))).toBe(false);
    const archived = unwrap(archiveProperty(toggled));
    expect(await in_(t.id, (tx) => tx.properties.update(archived, 2))).toBe(true);
    const row = await db.superPool.query('SELECT status, archived_at FROM tenancy.property WHERE id = $1', [p.id]);
    expect(row.rows[0].status).toBe('archived');
    expect(row.rows[0].archived_at).toBeInstanceOf(Date);
  });

  it('ORG-03: list filters by ids and status, orders by name then id, paginates with a cursor; empty id list is empty', async () => {
    const t = await seedTenant();
    const a = await seedProperty(t, 'A Court');
    const b = await seedProperty(t, 'B Court');
    const c = await seedProperty(t, 'C Court');
    await in_(t.id, (tx) => tx.properties.update(unwrap(archiveProperty(c)), 1));
    const list = (filter: { ids: string[] | null; status?: 'active' | 'archived' }, page = { limit: 50 }) =>
      in_(t.id, (tx) => tx.properties.list(filter, page));
    expect((await list({ ids: null })).items.map((p) => p.name)).toEqual(['A Court', 'B Court', 'C Court']);
    expect((await list({ ids: null, status: 'active' })).items.map((p) => p.name)).toEqual(['A Court', 'B Court']);
    expect((await list({ ids: null, status: 'archived' })).items.map((p) => p.name)).toEqual(['C Court']);
    expect((await list({ ids: [b.id] })).items.map((p) => p.id)).toEqual([b.id]);
    expect((await list({ ids: [] })).items).toEqual([]);
    const p1 = await list({ ids: [a.id, b.id, c.id] }, { limit: 2 });
    expect(p1.items.map((p) => p.name)).toEqual(['A Court', 'B Court']);
    const p2 = await in_(t.id, (tx) =>
      tx.properties.list({ ids: null }, { limit: 2, cursor: p1.nextCursor as string }),
    );
    expect(p2.items.map((p) => p.name)).toEqual(['C Court']);
    expect(p2.nextCursor).toBeNull();
  });

  it('ORG-06: countActive counts non-archived properties of the tenant in context; countActiveForTenant works in platform scope', async () => {
    const t = await seedTenant();
    const a = await seedProperty(t, 'One');
    await seedProperty(t, 'Two');
    expect(await in_(t.id, (tx) => tx.properties.countActive())).toBe(2);
    await in_(t.id, (tx) => tx.properties.update(unwrap(archiveProperty(a)), 1));
    expect(await in_(t.id, (tx) => tx.properties.countActive())).toBe(1);
    expect(await in_(null, (tx) => tx.properties.countActiveForTenant(t.id), { scope: 'platform' })).toBe(1);
    expect(await in_(null, (tx) => tx.properties.countActiveForTenant(t.id))).toBe(0); // no scope, no rows
  });

  it('NFR-08 / ADR-0004: tenant and property scoping through RLS: other tenants and other properties are invisible', async () => {
    const a = await seedTenant('Iso A');
    const b = await seedTenant('Iso B');
    const pa1 = await seedProperty(a, 'A1');
    const pa2 = await seedProperty(a, 'A2');
    const pb = await seedProperty(b, 'B1');
    expect(await in_(a.id, (tx) => tx.properties.get(pb.id))).toBeNull();
    expect(
      (await in_(a.id, (tx) => tx.properties.list({ ids: null }, { limit: 50 }))).items.map((p) => p.id).sort(),
    ).toEqual([pa1.id, pa2.id].sort());
    expect(
      (await in_(a.id, (tx) => tx.properties.list({ ids: null }, { limit: 50 }), { propertyId: pa1.id })).items.map(
        (p) => p.id,
      ),
    ).toEqual([pa1.id]);
    expect(await in_(a.id, (tx) => tx.properties.update({ ...pb, name: 'x', version: 2 }, 1))).toBe(false);
    await expect(in_(a.id, (tx) => tx.properties.insert({ ...pb, id: ids.next() }))).rejects.toMatchObject({
      cause: { code: '42501' },
    });
    expect((await in_(b.id, (tx) => tx.properties.get(pb.id)))?.name).toBe('B1');
  });
});

describe('ORG-03 catalogue (plans and templates)', () => {
  it('ORG-06: plans are listed by code with their limits; lookups by id and code; unknown is null', async () => {
    const plans = await in_(null, (tx) => tx.catalog.plans());
    expect(plans.map((p) => p.code)).toEqual(['ENTERPRISE', 'GROWTH', 'STARTER']);
    expect(plans.find((p) => p.code === 'STARTER')?.limits).toEqual({
      properties: 2,
      units: 500,
      members: 750,
      staffUsers: 10,
      monthlyNotifications: 10000,
    });
    expect(plans.find((p) => p.code === 'ENTERPRISE')?.limits.properties).toBeNull();
    expect((await in_(null, (tx) => tx.catalog.plan(STARTER)))?.code).toBe('STARTER');
    expect((await in_(null, (tx) => tx.catalog.planByCode('GROWTH')))?.name).toBe('Growth');
    expect(await in_(null, (tx) => tx.catalog.planByCode('NOPE'))).toBeNull();
    expect(await in_(null, (tx) => tx.catalog.plan(ids.next()))).toBeNull();
  });

  it('ORG-03: templates list the latest version of each; the application role cannot change plans or templates', async () => {
    const templates = await in_(null, (tx) => tx.catalog.templates());
    expect(templates.map((t) => t.code).sort()).toEqual(['CLUBHOUSE_GYM', 'RESIDENTIAL_COMMUNITY']);
    expect(await in_(null, (tx) => tx.catalog.latestTemplate('PUBLIC_MALL'))).toBeNull();
    await expect(db.appPool.query(`UPDATE tenancy.plan SET name = 'x'`)).rejects.toMatchObject({ code: '42501' });
    await expect(db.appPool.query(`DELETE FROM tenancy.property_template`)).rejects.toMatchObject({ code: '42501' });
    await expect(
      db.appPool.query(
        `INSERT INTO tenancy.plan (id, code, name, limits, enabled_channels) VALUES (gen_random_uuid(), 'X', 'x', '{}', '{}')`,
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });
});

describe('ADM-05 feature flags', () => {
  it('ADM-05: platform defaults come from the migration; a tenant override is set, changed and removed (null)', async () => {
    const t = await seedTenant();
    expect(await in_(null, (tx) => tx.flags.platformDefaults())).toEqual({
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
    expect(await in_(t.id, (tx) => tx.flags.tenantOverrides(t.id))).toEqual({});
    await in_(t.id, (tx) => tx.flags.set('iam.mfa', t.id, false));
    expect(await in_(t.id, (tx) => tx.flags.tenantOverrides(t.id))).toEqual({ 'iam.mfa': false });
    await in_(t.id, (tx) => tx.flags.set('iam.mfa', t.id, true));
    expect(await in_(t.id, (tx) => tx.flags.tenantOverrides(t.id))).toEqual({ 'iam.mfa': true });
    await in_(t.id, (tx) => tx.flags.set('iam.mfa', t.id, null));
    expect(await in_(t.id, (tx) => tx.flags.tenantOverrides(t.id))).toEqual({});
    const rows = await db.superPool.query('SELECT count(*)::int AS n FROM tenancy.feature_flag WHERE tenant_id = $1', [
      t.id,
    ]);
    expect(rows.rows[0].n).toBe(0);
  });

  it("ADM-05: a platform default can only be written in platform scope; a tenant cannot touch defaults or another tenant's overrides", async () => {
    const a = await seedTenant();
    const b = await seedTenant();
    await expect(in_(a.id, (tx) => tx.flags.set('iam.mfa', null, false))).rejects.toMatchObject({
      cause: { code: '42501' },
    });
    await expect(in_(null, (tx) => tx.flags.set('iam.mfa', null, false))).rejects.toMatchObject({
      cause: { code: '42501' },
    });
    await in_(null, (tx) => tx.flags.set('org.terminology', null, false), { scope: 'platform' });
    try {
      expect((await in_(a.id, (tx) => tx.flags.platformDefaults()))['org.terminology']).toBe(false);
    } finally {
      await in_(null, (tx) => tx.flags.set('org.terminology', null, true), { scope: 'platform' });
    }
    await expect(in_(a.id, (tx) => tx.flags.set('iam.mfa', b.id, false))).rejects.toMatchObject({
      cause: { code: '42501' },
    });
    await in_(b.id, (tx) => tx.flags.set('iam.mfa', b.id, false));
    expect(await in_(a.id, (tx) => tx.flags.tenantOverrides(b.id))).toEqual({});
  });

  it('ADM-05: unknown flag keys stored in the table are ignored when reading', async () => {
    const t = await seedTenant();
    await db.superPool.query(
      `INSERT INTO tenancy.feature_flag (id, tenant_id, key, enabled) VALUES ($1, $2, 'future.flag', true)`,
      [ids.next(), t.id],
    );
    expect(await in_(t.id, (tx) => tx.flags.tenantOverrides(t.id))).toEqual({});
  });
});

describe('ADR-0006 tenancy writes audit and outbox in the same transaction', () => {
  it('ADR-0006: a committed unit of work writes the property, its audit row and outbox event; a rolled back one writes none', async () => {
    const t = await seedTenant();
    const p = unwrap(
      createPropertyFromTemplate(ids.next(), t.id, await template(), {
        name: 'Atomic',
        address,
        timezone: 'Asia/Kolkata',
        currency: 'INR',
      }),
    );
    await expect(
      in_(t.id, async (tx) => {
        await tx.properties.insert(p);
        await tx.audit.record({
          action: 'tenancy.property.created',
          entityType: 'property',
          entityId: p.id,
          tenantId: t.id,
          propertyId: p.id,
          actorUserId: ACTOR,
          actorKind: 'user',
          meta: { requestId: 'r', ip: null, userAgent: null },
        });
        await tx.outbox.append({
          type: 'tenancy.property.created.v1',
          tenantId: t.id,
          propertyId: p.id,
          aggregateId: p.id,
          payload: {},
        });
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(await in_(t.id, (tx) => tx.properties.get(p.id))).toBeNull();
    for (const q of [
      'SELECT count(*)::int AS n FROM audit.audit_log WHERE entity_id = $1',
      'SELECT count(*)::int AS n FROM tenancy.outbox_event WHERE aggregate_id = $1',
    ])
      expect((await db.superPool.query(q, [p.id])).rows[0].n).toBe(0);
    await in_(t.id, async (tx) => {
      await tx.properties.insert(p);
      await tx.audit.record({
        action: 'tenancy.property.created',
        entityType: 'property',
        entityId: p.id,
        tenantId: t.id,
        propertyId: p.id,
        actorUserId: ACTOR,
        actorKind: 'user',
        meta: { requestId: 'r', ip: null, userAgent: null },
      });
      await tx.outbox.append({
        type: 'tenancy.property.created.v1',
        tenantId: t.id,
        propertyId: p.id,
        aggregateId: p.id,
        payload: { a: 1 },
      });
    });
    for (const q of [
      'SELECT count(*)::int AS n FROM audit.audit_log WHERE entity_id = $1',
      'SELECT count(*)::int AS n FROM tenancy.outbox_event WHERE aggregate_id = $1',
    ])
      expect((await db.superPool.query(q, [p.id])).rows[0].n).toBe(1);
  });
});

describe('R68 settings stored before R68 read with the defaults', () => {
  it('R68: a tenant row whose settings lack the issuance limits reads them as 20 per user and 100 per tenant', async () => {
    const t = await seedTenant('Tenant Old Settings');
    await db.superPool.query(`UPDATE tenancy.tenant SET settings = $2 WHERE id = $1`, [
      t.id,
      JSON.stringify({ invitationExpiryDays: 4, mfaRequiredForStaff: false }),
    ]);
    expect((await in_(t.id, (tx) => tx.tenants.get(t.id)))?.settings).toEqual({
      invitationExpiryDays: 4,
      mfaRequiredForStaff: false,
      invitationIssuesPerUserPerHour: 20,
      invitationIssuesPerTenantPerHour: 100,
    });
  });
});
