import { checkedCursor, type CursorKind } from '@propsquare/platform';
import type { Page, PageRequest } from '@propsquare/application-kernel';
import type {
  CatalogRepository,
  FeatureFlagRepository,
  PropertyFilter,
  PropertyRepository,
  TenantRepository,
  TenantSummary,
} from '@propsquare/application-tenancy';
import {
  isFeatureFlagKey,
  ModuleCodes,
  modulesFrom,
  type FeatureFlagKey,
  type ModuleCode,
  type Plan,
  type Property,
  type PropertyStatus,
  type PropertyTemplate,
  type Tenant,
  type TemplateCode,
  tenantSettingsWithDefaults,
} from '@propsquare/domain-tenancy';
import type { IdGenerator } from '@propsquare/shared-kernel';
import { and, asc, desc, eq, gt, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as s from './schema';

type Db = NodePgDatabase;

const encodeCursor = (parts: string[]) => Buffer.from(parts.join('\u0000')).toString('base64url');
const decodeCursor = (c: string | undefined, kinds: readonly CursorKind[]): string[] | null => {
  if (!c) return null;
  return checkedCursor(Buffer.from(c, 'base64url').toString('utf8').split('\u0000'), kinds);
};
const clampLimit = (n: number) => Math.min(Math.max(Math.trunc(n) || 50, 1), 200);

function toTenant(r: typeof s.tenant.$inferSelect): Tenant {
  return {
    id: r.id,
    legalName: r.legalName,
    planId: r.planId,
    status: r.status as Tenant['status'],
    country: r.country,
    defaultCurrency: r.defaultCurrency,
    defaultTimezone: r.defaultTimezone,
    billingContact: r.billingContact,
    brandColour: r.brandColour,
    logoKey: r.logoKey,
    supportEmail: r.supportEmail,
    supportPhone: r.supportPhone,
    legalAddress: r.legalAddress,
    taxNumber: r.taxNumber,
    // R68: a setting added after the tenant was stored reads as its default.
    settings: tenantSettingsWithDefaults(r.settings),
    version: r.version,
  };
}

export class DrizzleTenantRepository implements TenantRepository {
  constructor(
    private readonly db: Db,
    private readonly actorUserId: string | null,
  ) {}

  async get(id: string) {
    const [r] = await this.db.select().from(s.tenant).where(eq(s.tenant.id, id));
    return r ? toTenant(r) : null;
  }

  async lock(id: string) {
    const [r] = await this.db.select().from(s.tenant).where(eq(s.tenant.id, id)).for('update');
    return r ? toTenant(r) : null;
  }

  async insert(t: Tenant) {
    await this.db.insert(s.tenant).values({ ...t, createdBy: this.actorUserId, updatedBy: this.actorUserId });
  }

  async update(t: Tenant, expectedVersion: number) {
    const { id, ...rest } = t;
    const res = await this.db
      .update(s.tenant)
      .set({ ...rest, updatedAt: new Date(), updatedBy: this.actorUserId })
      .where(and(eq(s.tenant.id, id), eq(s.tenant.version, expectedVersion)))
      .returning({ id: s.tenant.id });
    return res.length === 1;
  }

  async list(page: PageRequest): Promise<Page<TenantSummary>> {
    const limit = clampLimit(page.limit);
    const c = decodeCursor(page.cursor, ['text', 'uuid']);
    const where = c
      ? or(
          gt(s.tenant.legalName, c[0] as string),
          and(eq(s.tenant.legalName, c[0] as string), gt(s.tenant.id, c[1] as string)),
        )
      : undefined;
    const rows = await this.db
      .select({
        id: s.tenant.id,
        legalName: s.tenant.legalName,
        planId: s.tenant.planId,
        status: s.tenant.status,
        country: s.tenant.country,
        createdAt: s.tenant.createdAt,
      })
      .from(s.tenant)
      .where(where)
      .orderBy(asc(s.tenant.legalName), asc(s.tenant.id))
      .limit(limit + 1);
    const items = rows.slice(0, limit).map((r) => ({ ...r, createdAt: r.createdAt.toISOString() }));
    const last = items[items.length - 1];
    return { items, nextCursor: rows.length > limit && last ? encodeCursor([last.legalName, last.id]) : null };
  }

  async summary(id: string): Promise<TenantSummary | null> {
    const [r] = await this.db
      .select({
        id: s.tenant.id,
        legalName: s.tenant.legalName,
        planId: s.tenant.planId,
        status: s.tenant.status,
        country: s.tenant.country,
        createdAt: s.tenant.createdAt,
      })
      .from(s.tenant)
      .where(eq(s.tenant.id, id));
    return r ? { ...r, createdAt: r.createdAt.toISOString() } : null;
  }
}

export class DrizzlePropertyRepository implements PropertyRepository {
  constructor(
    private readonly db: Db,
    private readonly actorUserId: string | null,
  ) {}

  private async withModules(rows: Array<typeof s.property.$inferSelect>): Promise<Property[]> {
    if (rows.length === 0) return [];
    const mods = await this.db
      .select()
      .from(s.propertyModule)
      .where(
        inArray(
          s.propertyModule.propertyId,
          rows.map((r) => r.id),
        ),
      );
    return rows.map((r) => {
      const enabled = mods.filter((m) => m.propertyId === r.id && m.enabled).map((m) => m.moduleCode as ModuleCode);
      return {
        id: r.id,
        tenantId: r.tenantId,
        name: r.name,
        type: r.type as TemplateCode,
        templateId: r.templateId,
        templateVersion: r.templateVersion,
        address: r.address,
        timezone: r.timezone,
        currency: r.currency,
        taxNumber: r.taxNumber,
        settings: r.settings,
        modules: modulesFrom(enabled),
        terminology: r.terminology,
        status: r.status as PropertyStatus,
        version: r.version,
      };
    });
  }

  async get(id: string) {
    const rows = await this.db
      .select()
      .from(s.property)
      .where(and(eq(s.property.id, id), isNull(s.property.deletedAt)));
    return (await this.withModules(rows))[0] ?? null;
  }

  async list(filter: PropertyFilter, page: PageRequest): Promise<Page<Property>> {
    if (filter.ids !== null && filter.ids.length === 0) return { items: [], nextCursor: null };
    const limit = clampLimit(page.limit);
    const c = decodeCursor(page.cursor, ['text', 'uuid']);
    const conds: SQL[] = [isNull(s.property.deletedAt)];
    if (filter.ids !== null) conds.push(inArray(s.property.id, [...filter.ids]));
    if (filter.status) conds.push(eq(s.property.status, filter.status));
    if (c)
      conds.push(
        or(
          gt(s.property.name, c[0] as string),
          and(eq(s.property.name, c[0] as string), gt(s.property.id, c[1] as string)),
        ) as SQL,
      );
    const rows = await this.db
      .select()
      .from(s.property)
      .where(and(...conds))
      .orderBy(asc(s.property.name), asc(s.property.id))
      .limit(limit + 1);
    const items = await this.withModules(rows.slice(0, limit));
    const last = items[items.length - 1];
    return { items, nextCursor: rows.length > limit && last ? encodeCursor([last.name, last.id]) : null };
  }

  async insert(p: Property) {
    await this.db.insert(s.property).values({
      id: p.id,
      tenantId: p.tenantId,
      name: p.name,
      type: p.type,
      templateId: p.templateId,
      templateVersion: p.templateVersion,
      address: p.address,
      timezone: p.timezone,
      currency: p.currency,
      taxNumber: p.taxNumber,
      settings: p.settings,
      terminology: p.terminology,
      status: p.status,
      version: p.version,
      createdBy: this.actorUserId,
      updatedBy: this.actorUserId,
    });
    await this.db
      .insert(s.propertyModule)
      .values(
        ModuleCodes.map((m) => ({ tenantId: p.tenantId, propertyId: p.id, moduleCode: m, enabled: p.modules[m] })),
      );
  }

  async update(p: Property, expectedVersion: number) {
    const res = await this.db
      .update(s.property)
      .set({
        name: p.name,
        address: p.address,
        timezone: p.timezone,
        currency: p.currency,
        taxNumber: p.taxNumber,
        settings: p.settings,
        terminology: p.terminology,
        status: p.status,
        archivedAt: p.status === 'archived' ? sql`COALESCE(${s.property.archivedAt}, now())` : null,
        version: p.version,
        updatedAt: new Date(),
        updatedBy: this.actorUserId,
      })
      .where(and(eq(s.property.id, p.id), eq(s.property.version, expectedVersion)))
      .returning({ id: s.property.id });
    if (res.length !== 1) return false;
    for (const m of ModuleCodes) {
      await this.db
        .insert(s.propertyModule)
        .values({ tenantId: p.tenantId, propertyId: p.id, moduleCode: m, enabled: p.modules[m] })
        .onConflictDoUpdate({
          target: [s.propertyModule.propertyId, s.propertyModule.moduleCode],
          set: { enabled: p.modules[m], updatedAt: new Date() },
        });
    }
    return true;
  }

  async countActive() {
    const [r] = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(s.property)
      .where(and(eq(s.property.status, 'active'), isNull(s.property.deletedAt)));
    return r?.n ?? 0;
  }

  async countActiveForTenant(tenantId: string) {
    const [r] = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(s.property)
      .where(and(eq(s.property.tenantId, tenantId), eq(s.property.status, 'active'), isNull(s.property.deletedAt)));
    return r?.n ?? 0;
  }
}

const toPlan = (r: typeof s.plan.$inferSelect): Plan => ({
  id: r.id,
  code: r.code,
  name: r.name,
  limits: r.limits,
  enabledChannels: r.enabledChannels,
});
const toTemplate = (r: typeof s.propertyTemplate.$inferSelect): PropertyTemplate => ({
  id: r.id,
  code: r.code as TemplateCode,
  version: r.version,
  name: r.name,
  release: r.release as PropertyTemplate['release'],
  settings: r.settings,
});

export class DrizzleCatalogRepository implements CatalogRepository {
  constructor(private readonly db: Db) {}

  async plans() {
    return (await this.db.select().from(s.plan).orderBy(asc(s.plan.code))).map(toPlan);
  }
  async plan(id: string) {
    const [r] = await this.db.select().from(s.plan).where(eq(s.plan.id, id));
    return r ? toPlan(r) : null;
  }
  async planByCode(code: string) {
    const [r] = await this.db.select().from(s.plan).where(eq(s.plan.code, code));
    return r ? toPlan(r) : null;
  }
  async templates() {
    const rows = await this.db
      .select()
      .from(s.propertyTemplate)
      .orderBy(asc(s.propertyTemplate.code), desc(s.propertyTemplate.version));
    const latest = new Map<string, typeof s.propertyTemplate.$inferSelect>();
    for (const r of rows) if (!latest.has(r.code)) latest.set(r.code, r);
    return [...latest.values()].map(toTemplate);
  }
  async latestTemplate(code: TemplateCode) {
    const [r] = await this.db
      .select()
      .from(s.propertyTemplate)
      .where(eq(s.propertyTemplate.code, code))
      .orderBy(desc(s.propertyTemplate.version))
      .limit(1);
    return r ? toTemplate(r) : null;
  }
}

export class DrizzleFeatureFlagRepository implements FeatureFlagRepository {
  constructor(
    private readonly db: Db,
    private readonly ids: IdGenerator,
  ) {}

  private async read(where: SQL | undefined) {
    const rows = await this.db.select().from(s.featureFlag).where(where);
    const out: Partial<Record<FeatureFlagKey, boolean>> = {};
    for (const r of rows) if (isFeatureFlagKey(r.key)) out[r.key] = r.enabled;
    return out;
  }

  platformDefaults() {
    return this.read(isNull(s.featureFlag.tenantId));
  }
  tenantOverrides(tenantId: string) {
    return this.read(eq(s.featureFlag.tenantId, tenantId));
  }

  async set(key: FeatureFlagKey, tenantId: string | null, enabled: boolean | null) {
    const match = and(
      tenantId === null ? isNull(s.featureFlag.tenantId) : eq(s.featureFlag.tenantId, tenantId),
      eq(s.featureFlag.key, key),
    );
    if (enabled === null) {
      await this.db.delete(s.featureFlag).where(match);
      return;
    }
    const updated = await this.db
      .update(s.featureFlag)
      .set({ enabled, updatedAt: new Date() })
      .where(match)
      .returning({ id: s.featureFlag.id });
    if (updated.length === 0)
      await this.db.insert(s.featureFlag).values({ id: this.ids.next(), tenantId, key, enabled });
  }
}
