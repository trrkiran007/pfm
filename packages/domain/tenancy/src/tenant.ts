import type { DomainError, Result } from '@propsquare/shared-kernel';
import {
  checkAddress,
  checkPattern,
  checkText,
  checkTimeZone,
  COUNTRY_RE,
  CURRENCY_RE,
  E164_RE,
  EMAIL_RE,
  GSTIN_RE,
  HEX_COLOUR_RE,
  Issues,
  type Address,
} from './validation';

export type TenantStatus = 'active' | 'suspended';

export interface BillingContact {
  readonly name: string;
  readonly email: string;
  readonly phone?: string | null;
}

/** Tenant settings with BRD defaults ("configurable" = stored setting with default, never hard-coded). */
export interface TenantSettings {
  /** IAM-03: invitation expiry, default 7 days. */
  readonly invitationExpiryDays: number;
  /** IAM-08: tenant admin can make 2FA mandatory for staff. */
  readonly mfaRequiredForStaff: boolean;
  /** R68 (S-M1, NFR-07): invitation links one staff user may issue in an hour (create or share), default 20. */
  readonly invitationIssuesPerUserPerHour: number;
  /** R68 (S-M1, NFR-07): invitation links the tenant may issue in an hour, default 100. */
  readonly invitationIssuesPerTenantPerHour: number;
}
export const DEFAULT_TENANT_SETTINGS: TenantSettings = {
  invitationExpiryDays: 7,
  mfaRequiredForStaff: false,
  invitationIssuesPerUserPerHour: 20,
  invitationIssuesPerTenantPerHour: 100,
};

/** R68: stored settings with the default of every setting they do not carry (settings stored before a setting existed). */
export function tenantSettingsWithDefaults(stored: Partial<TenantSettings> | null | undefined): TenantSettings {
  return { ...DEFAULT_TENANT_SETTINGS, ...(stored ?? {}) };
}

const wholeBetween = (v: unknown, min: number, max: number) =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

export interface Tenant {
  readonly id: string;
  readonly legalName: string;
  readonly planId: string;
  readonly status: TenantStatus;
  readonly country: string;
  readonly defaultCurrency: string;
  readonly defaultTimezone: string;
  readonly billingContact: BillingContact;
  readonly brandColour: string | null;
  readonly logoKey: string | null;
  readonly supportEmail: string | null;
  readonly supportPhone: string | null;
  readonly legalAddress: Address | null;
  readonly taxNumber: string | null;
  readonly settings: TenantSettings;
  readonly version: number;
}

export interface NewTenantInput {
  readonly legalName: string;
  readonly planId: string;
  readonly country: string;
  readonly defaultCurrency: string;
  readonly defaultTimezone: string;
  readonly billingContact: BillingContact;
}

/** ORG-01: platform admin creates a tenant. */
export function createTenant(id: string, input: NewTenantInput): Result<Tenant, DomainError> {
  const issues = new Issues();
  checkText(issues, 'legalName', input.legalName, { required: true, max: 200 });
  checkPattern(issues, 'country', input.country, COUNTRY_RE, 'must be an ISO 3166-1 alpha-2 code', true);
  checkPattern(issues, 'defaultCurrency', input.defaultCurrency, CURRENCY_RE, 'must be an ISO 4217 code', true);
  checkTimeZone(issues, 'defaultTimezone', input.defaultTimezone);
  checkText(issues, 'billingContact.name', input.billingContact?.name, { required: true, max: 200 });
  checkPattern(issues, 'billingContact.email', input.billingContact?.email, EMAIL_RE, 'must be an email address', true);
  checkPattern(issues, 'billingContact.phone', input.billingContact?.phone, E164_RE, 'must be an E.164 number');
  return issues.result<Tenant>({
    id,
    legalName: input.legalName?.trim(),
    planId: input.planId,
    status: 'active',
    country: input.country,
    defaultCurrency: input.defaultCurrency,
    defaultTimezone: input.defaultTimezone,
    billingContact: {
      name: input.billingContact?.name?.trim(),
      email: input.billingContact?.email?.trim().toLowerCase(),
      phone: input.billingContact?.phone ?? null,
    },
    brandColour: null,
    logoKey: null,
    supportEmail: null,
    supportPhone: null,
    legalAddress: null,
    taxNumber: null,
    settings: DEFAULT_TENANT_SETTINGS,
    version: 1,
  });
}

export interface TenantProfilePatch {
  readonly legalName?: string;
  readonly brandColour?: string | null;
  readonly logoKey?: string | null;
  readonly supportEmail?: string | null;
  readonly supportPhone?: string | null;
  readonly legalAddress?: Address | null;
  readonly taxNumber?: string | null;
  readonly billingContact?: BillingContact;
  readonly settings?: Partial<TenantSettings>;
}

/**
 * ORG-02: tenant admin edits the profile. `logoKey` must be an object key under this tenant's
 * branding prefix (it comes from a signed upload, API-07).
 */
export function updateTenantProfile(t: Tenant, patch: TenantProfilePatch): Result<Tenant, DomainError> {
  const issues = new Issues();
  if (patch.legalName !== undefined) checkText(issues, 'legalName', patch.legalName, { required: true, max: 200 });
  checkPattern(issues, 'brandColour', patch.brandColour, HEX_COLOUR_RE, 'must be a #RRGGBB colour');
  checkPattern(issues, 'supportEmail', patch.supportEmail, EMAIL_RE, 'must be an email address');
  checkPattern(issues, 'supportPhone', patch.supportPhone, E164_RE, 'must be an E.164 number');
  checkPattern(issues, 'taxNumber', patch.taxNumber, GSTIN_RE, 'must be a valid GSTIN');
  if (patch.legalAddress !== undefined) checkAddress(issues, 'legalAddress', patch.legalAddress, false);
  if (patch.logoKey !== undefined && patch.logoKey !== null && !patch.logoKey.startsWith(brandingPrefix(t.id))) {
    issues.add('logoKey', 'must be an uploaded branding file of this tenant');
  }
  if (patch.billingContact !== undefined) {
    checkText(issues, 'billingContact.name', patch.billingContact.name, { required: true, max: 200 });
    checkPattern(
      issues,
      'billingContact.email',
      patch.billingContact.email,
      EMAIL_RE,
      'must be an email address',
      true,
    );
    checkPattern(issues, 'billingContact.phone', patch.billingContact.phone, E164_RE, 'must be an E.164 number');
  }
  const s = patch.settings;
  if (
    s?.invitationExpiryDays !== undefined &&
    (!Number.isInteger(s.invitationExpiryDays) || s.invitationExpiryDays < 1 || s.invitationExpiryDays > 90)
  ) {
    issues.add('settings.invitationExpiryDays', 'must be a whole number of days between 1 and 90');
  }
  if (s?.mfaRequiredForStaff !== undefined && typeof s.mfaRequiredForStaff !== 'boolean')
    issues.add('settings.mfaRequiredForStaff', 'must be true or false');
  if (s?.invitationIssuesPerUserPerHour !== undefined && !wholeBetween(s.invitationIssuesPerUserPerHour, 1, 1000))
    issues.add('settings.invitationIssuesPerUserPerHour', 'must be a whole number between 1 and 1000');
  if (s?.invitationIssuesPerTenantPerHour !== undefined && !wholeBetween(s.invitationIssuesPerTenantPerHour, 1, 10000))
    issues.add('settings.invitationIssuesPerTenantPerHour', 'must be a whole number between 1 and 10000');
  const pick = <K extends keyof Tenant>(k: K, v: Tenant[K] | undefined): Tenant[K] => (v === undefined ? t[k] : v);
  return issues.result<Tenant>({
    ...t,
    legalName: patch.legalName?.trim() ?? t.legalName,
    brandColour: pick('brandColour', patch.brandColour),
    logoKey: pick('logoKey', patch.logoKey),
    supportEmail: pick('supportEmail', patch.supportEmail?.trim().toLowerCase() ?? patch.supportEmail),
    supportPhone: pick('supportPhone', patch.supportPhone),
    legalAddress: pick('legalAddress', patch.legalAddress),
    taxNumber: pick('taxNumber', patch.taxNumber),
    billingContact: patch.billingContact
      ? {
          ...patch.billingContact,
          email: patch.billingContact.email.trim().toLowerCase(),
          phone: patch.billingContact.phone ?? null,
        }
      : t.billingContact,
    settings: { ...tenantSettingsWithDefaults(t.settings), ...(s ?? {}) },
    version: t.version + 1,
  });
}

/** Object-storage prefix for a tenant's branding uploads (API-07). Keys are UUID based (ADR-0008). */
export const brandingPrefix = (tenantId: string): string => `tenants/${tenantId}/branding/`;

/** Personal data in tenant records, for audit PII separation (ADR-0014). */
export const TENANT_PII_FIELDS = ['billingContact', 'supportEmail', 'supportPhone', 'legalAddress'] as const;
