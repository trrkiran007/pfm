/**
 * Published interface of the tenancy context (ADR-0005). Other contexts and the API presentation
 * layer depend on THIS file only. Queries are read-only and may be stale.
 */
import type {
  FlagState,
  ModuleCode,
  PlanLimits,
  PropertyStatus,
  TemplateCode,
  TenantSettings,
} from '@propsquare/domain-tenancy';

export interface PropertyBrief {
  readonly id: string;
  readonly tenantId: string;
  readonly name: string;
  readonly type: TemplateCode;
  readonly status: PropertyStatus;
  readonly timezone: string;
  /** The property template has units (flats, parking); residency uses it for member numbers (MEM-04). */
  readonly hasUnits: boolean;
}

export interface TenantBrief {
  readonly id: string;
  readonly legalName: string;
  readonly status: string;
  readonly brandColour: string | null;
}

export interface TenancyQueries {
  getPlanLimits(tenantId: string): Promise<PlanLimits | null>;
  getTenantSettings(tenantId: string): Promise<TenantSettings | null>;
  getTenantBrief(tenantId: string): Promise<TenantBrief | null>;
  getProperties(tenantId: string, propertyIds: readonly string[] | null): Promise<PropertyBrief[]>;
  /** ORG-04 guard: false for unknown properties and archived properties' write paths are checked separately. */
  isModuleEnabled(tenantId: string, propertyId: string, module: ModuleCode): Promise<boolean>;
  getFlags(tenantId: string): Promise<FlagState>;
}

export type { FlagState, ModuleCode, PlanLimits, PropertyStatus, TemplateCode, TenantSettings };
