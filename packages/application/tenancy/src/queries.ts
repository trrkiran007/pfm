import { resolveFlags } from '@propsquare/domain-tenancy';
import type { TenancyUnitOfWork } from './ports';
import type { TenancyQueries } from './public';

/** Implementation of the published queries over the tenancy unit of work (each call: own transaction). */
export function createTenancyQueries(uow: TenancyUnitOfWork): TenancyQueries {
  return {
    async getEnabledChannels(tenantId) {
      return uow.run({ tenantId }, async (tx) => {
        const t = await tx.tenants.get(tenantId);
        const plan = t ? await tx.catalog.plan(t.planId) : null;
        return plan ? [...plan.enabledChannels] : [];
      });
    },
    async getPropertyMessagingFacts(tenantId, propertyIds) {
      if (propertyIds.length === 0) return [];
      return uow.run({ tenantId }, async (tx) => {
        const page = await tx.properties.list({ ids: propertyIds }, { limit: 500 });
        return page.items.map((p) => ({
          id: p.id,
          name: p.name,
          status: p.status,
          timezone: p.timezone,
          notificationTypes: [...(p.settings?.notificationTypes ?? [])],
          terminology: { ...(p.terminology as Readonly<Record<string, string>>) },
        }));
      });
    },
    async getPlanLimits(tenantId) {
      return uow.run({ tenantId }, async (tx) => {
        const t = await tx.tenants.get(tenantId);
        return t ? ((await tx.catalog.plan(t.planId))?.limits ?? null) : null;
      });
    },
    async getTenantSettings(tenantId) {
      return uow.run({ tenantId }, async (tx) => (await tx.tenants.get(tenantId))?.settings ?? null);
    },
    async getTenantBrief(tenantId) {
      return uow.run({ tenantId }, async (tx) => {
        const t = await tx.tenants.get(tenantId);
        return t ? { id: t.id, legalName: t.legalName, status: t.status, brandColour: t.brandColour } : null;
      });
    },
    async getProperties(tenantId, propertyIds) {
      return uow.run({ tenantId }, async (tx) => {
        const page = await tx.properties.list({ ids: propertyIds }, { limit: 500 });
        const hasUnits = new Map((await tx.catalog.templates()).map((t) => [t.code, t.settings.hasUnits]));
        return page.items.map((p) => ({
          id: p.id,
          tenantId: p.tenantId,
          name: p.name,
          type: p.type,
          status: p.status,
          timezone: p.timezone,
          hasUnits: hasUnits.get(p.type) ?? false,
          address: p.address,
        }));
      });
    },
    async isModuleEnabled(tenantId, propertyId, module) {
      return uow.run(
        { tenantId, propertyId },
        async (tx) => (await tx.properties.get(propertyId))?.modules[module] === true,
      );
    },
    async getBillingProfile(tenantId, propertyId) {
      return uow.run({ tenantId, propertyId }, async (tx) => {
        const property = await tx.properties.get(propertyId);
        if (!property) return null;
        const template = (await tx.catalog.templates()).find((t) => t.code === property.type);
        return {
          timezone: property.timezone,
          defaultChargeHeads: template?.settings.defaultChargeHeads ?? [],
        };
      });
    },
    async getFlags(tenantId) {
      return uow.run({ tenantId }, async (tx) =>
        resolveFlags(await tx.flags.platformDefaults(), await tx.flags.tenantOverrides(tenantId)),
      );
    },
  };
}
