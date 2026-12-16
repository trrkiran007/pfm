import { defineStateMachine, domainError, err, type DomainError, type Result } from '@propsquare/shared-kernel';
import { ModuleCodes, moduleDependencyIssues, modulesFrom, type ModuleCode, type ModuleState } from './modules';
import {
  copyTemplateSettings,
  MvpTemplateCodes,
  type PropertyTemplate,
  type TemplateCode,
  type TemplateSettings,
} from './template';
import type { Terminology } from './terminology';
import {
  checkAddress,
  checkPattern,
  checkText,
  checkTimeZone,
  CURRENCY_RE,
  GSTIN_RE,
  Issues,
  type Address,
} from './validation';

export type PropertyStatus = 'active' | 'archived';

/** ORG-07: archive is one-way in MVP. */
export const PropertyStateMachine = defineStateMachine<PropertyStatus>('property', {
  active: ['archived'],
  archived: [],
});

export interface Property {
  readonly id: string;
  readonly tenantId: string;
  readonly name: string;
  readonly type: TemplateCode;
  readonly templateId: string;
  readonly templateVersion: number;
  readonly address: Address;
  readonly timezone: string;
  readonly currency: string;
  readonly taxNumber: string | null;
  /** Copied from the template at creation; edited per property afterwards. */
  readonly settings: TemplateSettings;
  readonly modules: ModuleState;
  readonly terminology: Terminology;
  readonly status: PropertyStatus;
  readonly version: number;
}

export interface NewPropertyInput {
  readonly name: string;
  readonly address: Address;
  readonly timezone: string;
  readonly currency: string;
  readonly taxNumber?: string | null;
}

export const PROPERTY_ARCHIVED = 'PROPERTY_ARCHIVED';

/** ORG-03: create a property from a template; template settings are copied, not linked. */
export function createPropertyFromTemplate(
  id: string,
  tenantId: string,
  template: PropertyTemplate,
  input: NewPropertyInput,
): Result<Property, DomainError> {
  const issues = new Issues();
  if (!MvpTemplateCodes.includes(template.code)) issues.add('templateCode', 'is not available yet');
  checkText(issues, 'name', input.name, { required: true, max: 200 });
  checkAddress(issues, 'address', input.address, true);
  checkTimeZone(issues, 'timezone', input.timezone);
  checkPattern(issues, 'currency', input.currency, CURRENCY_RE, 'must be an ISO 4217 code', true);
  checkPattern(issues, 'taxNumber', input.taxNumber, GSTIN_RE, 'must be a valid GSTIN');
  const settings = copyTemplateSettings(template.settings);
  return issues.result<Property>({
    id,
    tenantId,
    name: input.name?.trim(),
    type: template.code,
    templateId: template.id,
    templateVersion: template.version,
    address: input.address,
    timezone: input.timezone,
    currency: input.currency,
    taxNumber: input.taxNumber ?? null,
    settings,
    modules: modulesFrom(settings.modules),
    terminology: { ...settings.terminology },
    status: 'active',
    version: 1,
  });
}

function assertActive(p: Property): Result<Property, DomainError> | null {
  return p.status === 'archived' ? err(domainError(PROPERTY_ARCHIVED, 'Archived properties are read-only')) : null;
}

export interface PropertyPatch {
  readonly name?: string;
  readonly address?: Address;
  readonly timezone?: string;
  readonly currency?: string;
  readonly taxNumber?: string | null;
}

export function updateProperty(p: Property, patch: PropertyPatch): Result<Property, DomainError> {
  const archived = assertActive(p);
  if (archived) return archived;
  const issues = new Issues();
  if (patch.name !== undefined) checkText(issues, 'name', patch.name, { required: true, max: 200 });
  if (patch.address !== undefined) checkAddress(issues, 'address', patch.address, true);
  if (patch.timezone !== undefined) checkTimeZone(issues, 'timezone', patch.timezone);
  if (patch.currency !== undefined)
    checkPattern(issues, 'currency', patch.currency, CURRENCY_RE, 'must be an ISO 4217 code', true);
  checkPattern(issues, 'taxNumber', patch.taxNumber, GSTIN_RE, 'must be a valid GSTIN');
  return issues.result<Property>({
    ...p,
    name: patch.name?.trim() ?? p.name,
    address: patch.address ?? p.address,
    timezone: patch.timezone ?? p.timezone,
    currency: patch.currency ?? p.currency,
    taxNumber: patch.taxNumber === undefined ? p.taxNumber : patch.taxNumber,
    version: p.version + 1,
  });
}

/** ORG-04: enable/disable modules; dependencies must stay satisfied. */
export function setModules(
  p: Property,
  patch: Readonly<Partial<Record<ModuleCode, boolean>>>,
): Result<Property, DomainError> {
  const archived = assertActive(p);
  if (archived) return archived;
  const issues = new Issues();
  for (const [k, v] of Object.entries(patch)) {
    if (!(ModuleCodes as readonly string[]).includes(k)) issues.add(`modules.${k}`, 'is not a known module');
    else if (typeof v !== 'boolean') issues.add(`modules.${k}`, 'must be true or false');
  }
  const next = { ...p.modules, ...patch } as ModuleState;
  for (const d of moduleDependencyIssues(next)) issues.add(`modules.${d.module}`, `requires the ${d.requires} module`);
  return issues.result<Property>({ ...p, modules: next, version: p.version + 1 });
}

export function setTerminology(p: Property, terminology: Terminology): Result<Property, DomainError> {
  return assertActive(p) ?? { ok: true, value: { ...p, terminology, version: p.version + 1 } };
}

/**
 * Settings edits merge top-level keys. Module-specific keys are validated by their modules as they
 * arrive (I2+); in I1 only the template-shaped keys exist.
 */
export function updateSettings(p: Property, patch: Readonly<Partial<TemplateSettings>>): Result<Property, DomainError> {
  const archived = assertActive(p);
  if (archived) return archived;
  const issues = new Issues();
  const allowed = new Set(Object.keys(p.settings));
  for (const k of Object.keys(patch)) if (!allowed.has(k)) issues.add(`settings.${k}`, 'is not a known setting');
  if (patch.modules !== undefined || patch.terminology !== undefined)
    issues.add('settings', 'use the modules and terminology endpoints');
  // R14 m9 (OQ-340, COM-08): the notification types a property offers are driven by its template and plan, never by a client.
  if (patch.notificationTypes !== undefined)
    issues.add('settings.notificationTypes', 'is driven by the property template and cannot be changed');
  return issues.result<Property>({ ...p, settings: { ...p.settings, ...patch }, version: p.version + 1 });
}

/** ORG-07: archived properties are read-only and excluded from invoice runs and notifications. */
export function archiveProperty(p: Property): Result<Property, DomainError> {
  const t = PropertyStateMachine.transition(p.status, 'archived');
  return t.ok ? { ok: true, value: { ...p, status: 'archived', version: p.version + 1 } } : t;
}
