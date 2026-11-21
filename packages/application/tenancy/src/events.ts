/** Events published by the tenancy context (ADR-0006). Payloads change additively only. */
export const TenancyEvents = {
  TenantProvisioned: 'tenancy.tenant.provisioned.v1',
  TenantUpdated: 'tenancy.tenant.updated.v1',
  PropertyCreated: 'tenancy.property.created.v1',
  PropertyUpdated: 'tenancy.property.updated.v1',
  PropertyArchived: 'tenancy.property.archived.v1',
  ModulesChanged: 'tenancy.property-modules.changed.v1',
} as const;
