import type { Role } from '@propsquare/shared-kernel';
import type { ModuleCode } from './modules';
import type { Terminology } from './terminology';

/**
 * Organisation-type template (section 5): a named bundle of settings applied when a property is
 * created. Settings are COPIED into the property (ORG-03), never linked, so later template versions
 * never change existing properties.
 */
export const TemplateCodes = [
  'RESIDENTIAL_COMMUNITY',
  'CLUBHOUSE_GYM',
  'COMMERCIAL_BUILDING',
  'PUBLIC_MALL',
  'ENTERTAINMENT_VENUE',
] as const;
export type TemplateCode = (typeof TemplateCodes)[number];

/** Templates available for new properties in MVP (section 3). The others are R1. */
export const MvpTemplateCodes: readonly TemplateCode[] = ['RESIDENTIAL_COMMUNITY', 'CLUBHOUSE_GYM'];

export type BillingBasis = 'per_unit' | 'per_member' | 'per_unit_area' | 'per_booking';

export interface DefaultChargeHead {
  readonly name: string;
  /** Basis points, e.g. 1800 = 18% (BIL-01). Configurable later per property; never hard-coded in billing. */
  readonly taxRateBp: number;
  readonly taxCode: string | null;
}

export interface TemplateSettings {
  readonly modules: readonly ModuleCode[];
  readonly hasUnits: boolean;
  readonly billingBasis: BillingBasis;
  readonly structureLevels: readonly string[];
  readonly unitTypes: readonly string[];
  readonly defaultChargeHeads: readonly DefaultChargeHead[];
  readonly amenityCategories: readonly string[];
  readonly terminology: Terminology;
  readonly notificationTypes: readonly string[];
  readonly defaultRoles: readonly Role[];
}

export interface PropertyTemplate {
  readonly id: string;
  readonly code: TemplateCode;
  readonly version: number;
  readonly name: string;
  readonly release: 'MVP' | 'R1';
  readonly settings: TemplateSettings;
}

export const isTemplateCode = (v: unknown): v is TemplateCode =>
  typeof v === 'string' && (TemplateCodes as readonly string[]).includes(v);

/** Deep copy so a property's settings share no references with the template (ORG-03 "copied, not linked"). */
export function copyTemplateSettings(t: TemplateSettings): TemplateSettings {
  return JSON.parse(JSON.stringify(t)) as TemplateSettings;
}
