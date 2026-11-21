import {
  abortable,
  activeTenant,
  appError,
  AppErrorCodes,
  auditBy,
  guard,
  must,
  notFoundLogged,
  type Page,
  type PageRequest,
  type RequestMeta,
} from '@propsquare/application-kernel';
import {
  applyTerminologyPatch,
  archiveProperty,
  brandingPrefix,
  checkPlanLimit,
  createPropertyFromTemplate,
  createTenant,
  FEATURE_DISABLED,
  isFeatureFlagKey,
  isTemplateCode,
  resolveFlags,
  setModules,
  setTerminology,
  TENANT_PII_FIELDS,
  updateProperty,
  updateSettings,
  updateTenantProfile,
  validateTerminologyPatch,
  type FeatureFlagKey,
  type FlagState,
  type ModuleCode,
  type NewPropertyInput,
  type NewTenantInput,
  type Plan,
  type PlanLimits,
  type Property,
  type PropertyPatch,
  type PropertyTemplate,
  type Tenant,
  type TenantProfilePatch,
  type TemplateCode,
  type TemplateSettings,
  type Usage,
} from '@propsquare/domain-tenancy';
import {
  authorizePlatform,
  coveringGrants,
  domainError,
  err,
  isTenantWideRole,
  ok,
  type Actor,
  type DomainError,
  type Result,
} from '@propsquare/shared-kernel';
import { TenancyEvents } from './events';
import type { TenancyDeps, TenancyTx, TenantSummary } from './ports';

type R<T> = Promise<Result<T, DomainError>>;

const versionConflict = () =>
  appError(AppErrorCodes.VERSION_CONFLICT, 'The record was changed by someone else; reload and retry');
const LOGO_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
const LOGO_MAX_BYTES = 2 * 1024 * 1024;

export interface ProvisionTenantInput extends Omit<NewTenantInput, 'planId'> {
  readonly planCode: string;
  readonly firstAdmin: { readonly email?: string | null; readonly mobile?: string | null };
}

export interface ProvisionResult {
  readonly tenant: Tenant;
  readonly invitation: Result<{ invitationId: string }, DomainError>;
}

/**
 * Tenancy use cases (ORG-01..08, ADM-05). Every method authorises in the application layer
 * (BR-ACC-01) before touching data, and every write records an audit entry and an outbox event in
 * the same transaction.
 */
export class TenancyService {
  constructor(private readonly d: TenancyDeps) {}

  // ---------------- Platform console (ADM-05, ORG-01) ----------------

  /** ORG-01: create a tenant and invite its first tenant admin. */
  async provisionTenant(actor: Actor, input: ProvisionTenantInput, meta: RequestMeta): R<ProvisionResult> {
    const allowed = authorizePlatform(actor, 'platform.tenant:create');
    if (!allowed.ok) return allowed;
    if (!input.firstAdmin?.email && !input.firstAdmin?.mobile) {
      return err(
        domainError(AppErrorCodes.VALIDATION_FAILED, 'Validation failed', [
          { field: 'firstAdmin', message: 'needs an email or a mobile number' },
        ]),
      );
    }
    const tenantId = this.d.ids.next();
    const created = await abortable(() =>
      // Writes run under the NEW tenant's context (ADR-0012): RLS checks still apply.
      this.d.uow.run({ tenantId, userId: actor.userId }, async (tx) => {
        const plan = await tx.catalog.planByCode(input.planCode);
        if (!plan)
          return err(
            domainError(AppErrorCodes.VALIDATION_FAILED, 'Validation failed', [
              { field: 'planCode', message: 'is not a known plan' },
            ]),
          );
        const tenant = must(createTenant(tenantId, { ...input, planId: plan.id }));
        await tx.tenants.insert(tenant);
        await tx.audit.record({
          ...auditBy(actor, meta),
          actorKind: 'platform_admin',
          action: 'tenancy.tenant.created',
          entityType: 'tenant',
          entityId: tenant.id,
          tenantId: tenant.id,
          propertyId: null,
          after: tenantAudit(tenant),
          pii: { subjectId: tenant.id, fields: [...TENANT_PII_FIELDS] },
        });
        await tx.outbox.append({
          type: TenancyEvents.TenantProvisioned,
          tenantId: tenant.id,
          propertyId: null,
          aggregateId: tenant.id,
          payload: { planCode: plan.code, country: tenant.country },
        });
        return ok(tenant);
      }),
    );
    if (!created.ok) return created;
    // Separate context's command in its own transaction (ADR-0005); failure is reported, retryable.
    const invitation = await this.d.inviter.inviteFirstTenantAdmin({
      tenantId,
      email: input.firstAdmin.email ?? null,
      mobile: input.firstAdmin.mobile ?? null,
      invitedByUserId: actor.userId,
      requestId: meta.requestId,
    });
    return ok({ tenant: created.value, invitation });
  }

  async listTenants(actor: Actor, page: PageRequest): R<Page<TenantSummary>> {
    const allowed = authorizePlatform(actor, 'platform.tenant:read');
    if (!allowed.ok) return allowed;
    return ok(
      await this.d.uow.run({ tenantId: null, userId: actor.userId, scope: 'platform' }, (tx) => tx.tenants.list(page)),
    );
  }

  /** Platform view of one tenant with usage against plan (ADM-05). */
  async platformTenantDetail(
    actor: Actor,
    tenantId: string,
  ): R<{ tenant: TenantSummary; plan: Plan | null; usage: Usage; limits: PlanLimits | null }> {
    const allowed = authorizePlatform(actor, 'platform.tenant:read');
    if (!allowed.ok) return allowed;
    const found = await this.d.uow.run({ tenantId: null, userId: actor.userId, scope: 'platform' }, async (tx) => {
      const t = await tx.tenants.summary(tenantId);
      if (!t) return null;
      const plan = await tx.catalog.plan(t.planId);
      const properties = await tx.properties.countActiveForTenant(tenantId);
      return { t, plan, properties };
    });
    if (!found) return err(domainError(AppErrorCodes.NOT_FOUND, 'Not found'));
    const usage = await this.usageFor(tenantId, found.properties);
    return ok({
      tenant: found.t,
      plan: found.plan,
      usage,
      limits: found.plan?.limits ?? null,
    });
  }

  async listPlans(actor: Actor): R<Plan[]> {
    if (!actor.isPlatformAdmin && !actor.grants.some((g) => g.role === 'TENANT_ADMIN'))
      return err(domainError(AppErrorCodes.NOT_FOUND, 'Not found'));
    return ok(
      await this.d.uow.run({ tenantId: actor.activeTenantId, userId: actor.userId }, (tx) => tx.catalog.plans()),
    );
  }

  /** Templates available to tenant admins creating properties (ORG-03) and to the console. */
  async listTemplates(actor: Actor): R<PropertyTemplate[]> {
    if (!actor.isPlatformAdmin && !actor.grants.some((g) => g.role === 'TENANT_ADMIN'))
      return err(domainError(AppErrorCodes.NOT_FOUND, 'Not found'));
    return ok(
      await this.d.uow.run({ tenantId: actor.activeTenantId, userId: actor.userId }, (tx) => tx.catalog.templates()),
    );
  }

  async platformFlags(actor: Actor): R<FlagState> {
    const allowed = authorizePlatform(actor, 'platform.feature_flag:read');
    if (!allowed.ok) return allowed;
    return ok(
      await this.d.uow.run({ tenantId: null, userId: actor.userId, scope: 'platform' }, async (tx) =>
        resolveFlags(await tx.flags.platformDefaults(), {}),
      ),
    );
  }

  /** ADM-05: set a platform default, or a tenant override (tenantId) — null removes the override. */
  async setFlag(
    actor: Actor,
    key: string,
    enabled: boolean | null,
    tenantId: string | null,
    meta: RequestMeta,
  ): R<FlagState> {
    const allowed = authorizePlatform(actor, 'platform.feature_flag:update');
    if (!allowed.ok) return allowed;
    if (!isFeatureFlagKey(key))
      return err(
        domainError(AppErrorCodes.VALIDATION_FAILED, 'Validation failed', [
          { field: 'key', message: 'is not a known flag' },
        ]),
      );
    if (tenantId === null && enabled === null)
      return err(
        domainError(AppErrorCodes.VALIDATION_FAILED, 'Validation failed', [
          { field: 'enabled', message: 'platform defaults need true or false' },
        ]),
      );
    // Platform defaults (tenant_id NULL) are writable only in platform scope (ADR-0012); a tenant override
    // runs under that tenant's context.
    const flags = await this.d.uow.run(
      { tenantId, userId: actor.userId, ...(tenantId === null ? { scope: 'platform' as const } : {}) },
      async (tx) => {
        if (tenantId && !(await tx.tenants.get(tenantId))) return null;
        await tx.flags.set(key, tenantId, enabled);
        await tx.audit.record({
          ...auditBy(actor, meta),
          actorKind: 'platform_admin',
          action: 'tenancy.feature-flag.set',
          entityType: 'feature_flag',
          entityId: null,
          tenantId,
          propertyId: null,
          after: { key, enabled, tenantId },
        });
        return resolveFlags(
          await tx.flags.platformDefaults(),
          tenantId ? await tx.flags.tenantOverrides(tenantId) : {},
        );
      },
    );
    // M2: an unknown tenant is NOT_FOUND, never a silent success.
    return flags ? ok(flags) : err(domainError(AppErrorCodes.NOT_FOUND, 'Not found'));
  }

  // ---------------- Tenant profile (ORG-02, ORG-06) ----------------

  async getTenant(actor: Actor, meta: RequestMeta): R<Tenant> {
    const tid = activeTenant(actor);
    if (!tid.ok) return tid;
    const g = await guard(
      this.d.denials,
      actor,
      'tenant.settings:read',
      { tenantId: tid.value, entityType: 'tenant', entityId: tid.value },
      meta,
    );
    if (!g.ok) return g;
    const t = await this.d.uow.run({ tenantId: tid.value, userId: actor.userId }, (tx) => tx.tenants.get(tid.value));
    return t
      ? ok(t)
      : notFoundLogged(
          this.d.denials,
          actor,
          'tenant.settings:read',
          { tenantId: tid.value, entityType: 'tenant', entityId: tid.value },
          meta,
        );
  }

  async updateTenant(actor: Actor, patch: TenantProfilePatch, expectedVersion: number, meta: RequestMeta): R<Tenant> {
    const tid = activeTenant(actor);
    if (!tid.ok) return tid;
    const g = await guard(
      this.d.denials,
      actor,
      'tenant.settings:update',
      { tenantId: tid.value, entityType: 'tenant', entityId: tid.value },
      meta,
    );
    if (!g.ok) return g;
    return abortable(() =>
      this.d.uow.run({ tenantId: tid.value, userId: actor.userId }, async (tx) => {
        const before = await tx.tenants.get(tid.value);
        if (!before) return err(domainError(AppErrorCodes.NOT_FOUND, 'Not found'));
        if (before.version !== expectedVersion) return err(versionConflict());
        const after = must(updateTenantProfile(before, patch));
        if (!(await tx.tenants.update(after, expectedVersion))) return err(versionConflict());
        await tx.audit.record({
          ...auditBy(actor, meta),
          action: 'tenancy.tenant.updated',
          entityType: 'tenant',
          entityId: after.id,
          tenantId: after.id,
          propertyId: null,
          before: tenantAudit(before),
          after: tenantAudit(after),
          pii: { subjectId: after.id, fields: [...TENANT_PII_FIELDS] },
        });
        await tx.outbox.append({
          type: TenancyEvents.TenantUpdated,
          tenantId: after.id,
          propertyId: null,
          aggregateId: after.id,
          payload: { version: after.version },
        });
        return ok(after);
      }),
    );
  }

  /** API-07: signed upload for the tenant logo; the client then PATCHes `logoKey`. */
  async requestLogoUpload(
    actor: Actor,
    contentType: string,
    meta: RequestMeta,
  ): R<{ key: string; url: string; fields: Record<string, string>; expiresAt: string; maxBytes: number }> {
    const tid = activeTenant(actor);
    if (!tid.ok) return tid;
    const g = await guard(
      this.d.denials,
      actor,
      'tenant.settings:update',
      { tenantId: tid.value, entityType: 'tenant', entityId: tid.value },
      meta,
    );
    if (!g.ok) return g;
    if (!(LOGO_TYPES as readonly string[]).includes(contentType)) {
      return err(
        domainError(AppErrorCodes.VALIDATION_FAILED, 'Validation failed', [
          { field: 'contentType', message: `must be one of ${LOGO_TYPES.join(', ')}` },
        ]),
      );
    }
    const ext = contentType.split('/')[1];
    const key = `${brandingPrefix(tid.value)}${this.d.ids.next()}.${ext}`;
    const signed = await this.d.uploads.presignUpload({
      key,
      contentType,
      maxBytes: LOGO_MAX_BYTES,
      expiresInSeconds: 600,
    });
    return ok({ key, ...signed, maxBytes: LOGO_MAX_BYTES });
  }

  /** ORG-06: plan limits and current usage, visible to the tenant admin. */
  async getUsage(actor: Actor, meta: RequestMeta): R<{ plan: Plan; limits: PlanLimits; usage: Usage }> {
    const tid = activeTenant(actor);
    if (!tid.ok) return tid;
    const g = await guard(
      this.d.denials,
      actor,
      'tenant.settings:read',
      { tenantId: tid.value, entityType: 'tenant', entityId: tid.value },
      meta,
    );
    if (!g.ok) return g;
    const found = await this.d.uow.run({ tenantId: tid.value, userId: actor.userId }, async (tx) => {
      const t = await tx.tenants.get(tid.value);
      const plan = t ? await tx.catalog.plan(t.planId) : null;
      return plan ? { plan, properties: await tx.properties.countActive() } : null;
    });
    if (!found) return err(domainError(AppErrorCodes.NOT_FOUND, 'Not found'));
    return ok({ plan: found.plan, limits: found.plan.limits, usage: await this.usageFor(tid.value, found.properties) });
  }

  // ---------------- Properties (ORG-03, ORG-04, ORG-05, ORG-07, ORG-08) ----------------

  async createProperty(actor: Actor, templateCode: string, input: NewPropertyInput, meta: RequestMeta): R<Property> {
    const tid = activeTenant(actor);
    if (!tid.ok) return tid;
    const g = await guard(
      this.d.denials,
      actor,
      'property:create',
      { tenantId: tid.value, entityType: 'property' },
      meta,
    );
    if (!g.ok) return g;
    if (!isTemplateCode(templateCode)) {
      return err(
        domainError(AppErrorCodes.VALIDATION_FAILED, 'Validation failed', [
          { field: 'templateCode', message: 'is not a known template' },
        ]),
      );
    }
    return abortable(() =>
      this.d.uow.run({ tenantId: tid.value, userId: actor.userId }, async (tx) => {
        // Lock the tenant row so concurrent creates cannot both pass the limit (ORG-06).
        const tenant = await tx.tenants.lock(tid.value);
        if (!tenant) return err(domainError(AppErrorCodes.NOT_FOUND, 'Not found'));
        const plan = await tx.catalog.plan(tenant.planId);
        if (plan) must(checkPlanLimit(plan.limits, 'properties', await tx.properties.countActive()));
        const template = await tx.catalog.latestTemplate(templateCode as TemplateCode);
        if (!template)
          return err(
            domainError(AppErrorCodes.VALIDATION_FAILED, 'Validation failed', [
              { field: 'templateCode', message: 'is not available' },
            ]),
          );
        const property = must(createPropertyFromTemplate(this.d.ids.next(), tenant.id, template, input));
        await tx.properties.insert(property);
        await tx.audit.record({
          ...auditBy(actor, meta),
          action: 'tenancy.property.created',
          entityType: 'property',
          entityId: property.id,
          tenantId: tenant.id,
          propertyId: property.id,
          after: propertyAudit(property),
        });
        await tx.outbox.append({
          type: TenancyEvents.PropertyCreated,
          tenantId: tenant.id,
          propertyId: property.id,
          aggregateId: property.id,
          payload: {
            type: property.type,
            templateVersion: property.templateVersion,
            timezone: property.timezone,
            currency: property.currency,
          },
        });
        return ok(property);
      }),
    );
  }

  /** ORG-08: the properties the actor may see — all for tenant-wide roles, granted ones otherwise. */
  async listProperties(actor: Actor, page: PageRequest, status?: 'active' | 'archived'): R<Page<Property>> {
    const tid = activeTenant(actor);
    if (!tid.ok) return tid;
    const grants = coveringGrants(actor, { tenantId: tid.value });
    if (grants.length === 0) return err(domainError(AppErrorCodes.NOT_FOUND, 'Not found'));
    const ids = grants.some((x) => isTenantWideRole(x.role))
      ? null
      : [...new Set(grants.map((x) => x.propertyId).filter((x): x is string => !!x))];
    return ok(
      await this.d.uow.run({ tenantId: tid.value, userId: actor.userId }, (tx) =>
        tx.properties.list({ ids, ...(status ? { status } : {}) }, page),
      ),
    );
  }

  async getProperty(actor: Actor, propertyId: string, meta: RequestMeta): R<Property> {
    return this.loadProperty(actor, propertyId, 'property:read', meta);
  }

  async updateProperty(
    actor: Actor,
    propertyId: string,
    patch: PropertyPatch,
    expectedVersion: number,
    meta: RequestMeta,
  ): R<Property> {
    return this.mutateProperty(
      actor,
      propertyId,
      'property:update',
      expectedVersion,
      meta,
      'tenancy.property.updated',
      (p) => updateProperty(p, patch),
    );
  }

  async updatePropertySettings(
    actor: Actor,
    propertyId: string,
    patch: Partial<TemplateSettings>,
    expectedVersion: number,
    meta: RequestMeta,
  ): R<Property> {
    return this.mutateProperty(
      actor,
      propertyId,
      'property:update',
      expectedVersion,
      meta,
      'tenancy.property.settings-updated',
      (p) => updateSettings(p, patch),
    );
  }

  /** ORG-04: tenant admin or property manager toggles modules. */
  async setPropertyModules(
    actor: Actor,
    propertyId: string,
    patch: Partial<Record<ModuleCode, boolean>>,
    expectedVersion: number,
    meta: RequestMeta,
  ): R<Property> {
    return this.mutateProperty(
      actor,
      propertyId,
      'property:update',
      expectedVersion,
      meta,
      'tenancy.property.modules-changed',
      (p) => setModules(p, patch),
      TenancyEvents.ModulesChanged,
    );
  }

  /** ORG-05 (flag org.terminology): property manager edits the terminology dictionary. */
  async setPropertyTerminology(
    actor: Actor,
    propertyId: string,
    patch: Readonly<Record<string, unknown>>,
    expectedVersion: number,
    meta: RequestMeta,
  ): R<Property> {
    const flag = await this.requireFlag(actor, 'org.terminology');
    if (!flag.ok) return flag;
    const v = validateTerminologyPatch(patch);
    if (!v.ok) return v;
    return this.mutateProperty(
      actor,
      propertyId,
      'property:update',
      expectedVersion,
      meta,
      'tenancy.property.terminology-changed',
      (p) => setTerminology(p, applyTerminologyPatch(p.terminology, v.value)),
    );
  }

  /** ORG-07 (flag org.property_archive): tenant admin archives a property. */
  async archiveProperty(actor: Actor, propertyId: string, expectedVersion: number, meta: RequestMeta): R<Property> {
    const flag = await this.requireFlag(actor, 'org.property_archive');
    if (!flag.ok) return flag;
    return this.mutateProperty(
      actor,
      propertyId,
      'property:delete',
      expectedVersion,
      meta,
      'tenancy.property.archived',
      archiveProperty,
      TenancyEvents.PropertyArchived,
    );
  }

  async effectiveFlags(tenantId: string): Promise<FlagState> {
    return this.d.uow.run({ tenantId }, async (tx) =>
      resolveFlags(await tx.flags.platformDefaults(), await tx.flags.tenantOverrides(tenantId)),
    );
  }

  // ---------------- internals ----------------

  private async requireFlag(actor: Actor, key: FeatureFlagKey): R<true> {
    if (!actor.activeTenantId) return err(domainError(AppErrorCodes.NOT_FOUND, 'Not found'));
    const flags = await this.effectiveFlags(actor.activeTenantId);
    return flags[key] ? ok(true) : err(domainError(FEATURE_DISABLED, 'This feature is not enabled'));
  }

  private async loadProperty(
    actor: Actor,
    propertyId: string,
    permission: 'property:read',
    meta: RequestMeta,
  ): R<Property> {
    const tid = activeTenant(actor);
    if (!tid.ok) return tid;
    const target = { tenantId: tid.value, propertyId, entityType: 'property', entityId: propertyId };
    const g = await guard(this.d.denials, actor, permission, target, meta);
    if (!g.ok) return g;
    const p = await this.d.uow.run({ tenantId: tid.value, userId: actor.userId }, (tx) =>
      tx.properties.get(propertyId),
    );
    return p ? ok(p) : notFoundLogged(this.d.denials, actor, permission, target, meta);
  }

  private async mutateProperty(
    actor: Actor,
    propertyId: string,
    permission: 'property:update' | 'property:delete',
    expectedVersion: number,
    meta: RequestMeta,
    action: string,
    change: (p: Property) => Result<Property, DomainError>,
    event: string = TenancyEvents.PropertyUpdated,
  ): R<Property> {
    const tid = activeTenant(actor);
    if (!tid.ok) return tid;
    const target = { tenantId: tid.value, propertyId, entityType: 'property', entityId: propertyId };
    const g = await guard(this.d.denials, actor, permission, target, meta);
    if (!g.ok) return g;
    const result = await abortable(() =>
      this.d.uow.run({ tenantId: tid.value, propertyId, userId: actor.userId }, async (tx: TenancyTx) => {
        const before = await tx.properties.get(propertyId);
        if (!before) return err(domainError(AppErrorCodes.NOT_FOUND, 'Not found'));
        if (before.version !== expectedVersion) return err(versionConflict());
        const after = must(change(before));
        if (!(await tx.properties.update(after, expectedVersion))) return err(versionConflict());
        await tx.audit.record({
          ...auditBy(actor, meta),
          action,
          entityType: 'property',
          entityId: propertyId,
          tenantId: tid.value,
          propertyId,
          before: propertyAudit(before),
          after: propertyAudit(after),
        });
        await tx.outbox.append({
          type: event,
          tenantId: tid.value,
          propertyId,
          aggregateId: propertyId,
          payload: { version: after.version, status: after.status },
        });
        return ok(after);
      }),
    );
    if (!result.ok && result.error.code === 'NOT_FOUND')
      return notFoundLogged(this.d.denials, actor, permission, target, meta);
    return result;
  }

  private async usageFor(tenantId: string, properties: number): Promise<Usage> {
    const [staffUsers, units, members] = await Promise.all([
      this.d.staffCounter.countActiveStaff(tenantId),
      this.d.peopleCounter.countUnits(tenantId),
      this.d.peopleCounter.countMembers(tenantId),
    ]);
    // Notification metering arrives with Communications (I7, BR-COM-06).
    return { properties, staffUsers, units, members, monthlyNotifications: 0 };
  }
}

const tenantAudit = (t: Tenant) => ({
  legalName: t.legalName,
  planId: t.planId,
  status: t.status,
  country: t.country,
  defaultCurrency: t.defaultCurrency,
  defaultTimezone: t.defaultTimezone,
  billingContact: t.billingContact,
  brandColour: t.brandColour,
  logoKey: t.logoKey,
  supportEmail: t.supportEmail,
  supportPhone: t.supportPhone,
  legalAddress: t.legalAddress,
  taxNumber: t.taxNumber,
  settings: t.settings,
  version: t.version,
});

const propertyAudit = (p: Property) => ({
  name: p.name,
  type: p.type,
  templateVersion: p.templateVersion,
  address: p.address,
  timezone: p.timezone,
  currency: p.currency,
  taxNumber: p.taxNumber,
  modules: p.modules,
  terminology: p.terminology,
  status: p.status,
  version: p.version,
});
