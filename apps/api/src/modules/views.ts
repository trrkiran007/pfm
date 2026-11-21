import type { Plan, Property, PropertyTemplate, Tenant } from '@propsquare/domain-tenancy';
import type { UploadSigner } from '@propsquare/application-tenancy';

/** Response mappers: domain → contract DTOs (never return domain objects directly, CLAUDE.md §4). */
export const planView = (p: Plan) => ({
  id: p.id,
  code: p.code,
  name: p.name,
  limits: p.limits,
  enabledChannels: [...p.enabledChannels],
});

export const templateView = (t: PropertyTemplate) => ({
  id: t.id,
  code: t.code,
  version: t.version,
  name: t.name,
  release: t.release,
  settings: t.settings as unknown as Record<string, unknown>,
});

export async function tenantView(t: Tenant, uploads: UploadSigner) {
  return {
    id: t.id,
    legalName: t.legalName,
    planId: t.planId,
    status: t.status,
    country: t.country,
    defaultCurrency: t.defaultCurrency,
    defaultTimezone: t.defaultTimezone,
    billingContact: t.billingContact,
    brandColour: t.brandColour,
    logoKey: t.logoKey,
    logoUrl: t.logoKey ? await uploads.presignDownload(t.logoKey, 900) : null,
    supportEmail: t.supportEmail,
    supportPhone: t.supportPhone,
    legalAddress: t.legalAddress,
    taxNumber: t.taxNumber,
    settings: t.settings,
    version: t.version,
  };
}

/** API-08: base fields always; `include` embeds modules, settings, terminology. */
export function propertyView(p: Property, include: Set<string>) {
  return {
    id: p.id,
    name: p.name,
    type: p.type,
    templateVersion: p.templateVersion,
    address: p.address,
    timezone: p.timezone,
    currency: p.currency,
    taxNumber: p.taxNumber,
    status: p.status,
    version: p.version,
    ...(include.has('modules') ? { modules: p.modules } : {}),
    ...(include.has('settings') ? { settings: p.settings as unknown as Record<string, unknown> } : {}),
    ...(include.has('terminology') ? { terminology: p.terminology as Record<string, string> } : {}),
  };
}
