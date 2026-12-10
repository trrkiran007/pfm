/**
 * Published interface of the tenancy context (ADR-0005). Other contexts and the API presentation
 * layer depend on THIS file only. Queries are read-only and may be stale.
 */
import type {
  Address,
  DefaultChargeHead,
  FlagState,
  ModuleCode,
  PlanLimits,
  PropertyStatus,
  TemplateCode,
  TenantSettings,
} from '@propsquare/domain-tenancy';

/** I4 slice 4 (BIL-01): what billing copies at a property's first billing setup. */
export interface BillingProfile {
  readonly timezone: string;
  /** The template's default charge heads in template order; empty when the template has none. */
  readonly defaultChargeHeads: readonly DefaultChargeHead[];
}

export interface PropertyBrief {
  readonly id: string;
  readonly tenantId: string;
  readonly name: string;
  readonly type: TemplateCode;
  readonly status: PropertyStatus;
  readonly timezone: string;
  /** The property template has units (flats, parking); residency uses it for member numbers (MEM-04). */
  readonly hasUnits: boolean;
  /** I5 slice 6 (RCT-03, additive): the property's postal address, printed on receipts. */
  readonly address?: Address;
}

export interface TenantBrief {
  readonly id: string;
  readonly legalName: string;
  readonly status: string;
  readonly brandColour: string | null;
}

/**
 * I7 slice 1 (COM-08, ORG-05, ORG-07): what Communications needs of a property for its templates: the notification types its
 * template copied (COM-08 offers only those), its status (an archived property sends nothing new), its timezone (merge values)
 * and its terminology labels (merge fields).
 */
export interface PropertyMessagingFacts {
  readonly id: string;
  readonly name: string;
  readonly status: PropertyStatus;
  readonly timezone: string;
  readonly notificationTypes: readonly string[];
  readonly terminology: Readonly<Record<string, string>>;
}

export interface TenancyQueries {
  getPlanLimits(tenantId: string): Promise<PlanLimits | null>;
  getTenantSettings(tenantId: string): Promise<TenantSettings | null>;
  getTenantBrief(tenantId: string): Promise<TenantBrief | null>;
  getProperties(tenantId: string, propertyIds: readonly string[] | null): Promise<PropertyBrief[]>;
  /** ORG-04 guard: false for unknown properties and archived properties' write paths are checked separately. */
  isModuleEnabled(tenantId: string, propertyId: string, module: ModuleCode): Promise<boolean>;
  getFlags(tenantId: string): Promise<FlagState>;
  /** I4 slice 4 (BIL-01): the property's timezone and template charge heads; null for an unknown property. */
  getBillingProfile(tenantId: string, propertyId: string): Promise<BillingProfile | null>;
  /** I5 slice 6 (RCT-05, OQ-108): the notification channels the tenant's plan enables, in plan order; none when unknown. */
  getEnabledChannels(tenantId: string): Promise<readonly string[]>;
  /** I7 slice 1 (COM-08): the messaging facts of these properties of the tenant, in one read; unknown ids are absent. */
  getPropertyMessagingFacts(tenantId: string, propertyIds: readonly string[]): Promise<PropertyMessagingFacts[]>;
}

export type {
  Address,
  DefaultChargeHead,
  FlagState,
  ModuleCode,
  PlanLimits,
  PropertyStatus,
  TemplateCode,
  TenantSettings,
};
