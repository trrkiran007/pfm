import { UuidV7Schema } from '../common';
import { z } from '../zod';
import { InvitationResponse } from './auth';
import { AddressSchema, ContextSchema, EmailSchema, E164Schema, paginated, RoleSchema, VersionSchema } from './shared';

/** Unregistered copy for nullable uses, so the `Address` component itself stays non-null. */
const OptionalAddress = z.object(AddressSchema.shape);

// ---------------- Me ----------------

export const GrantSchema = z
  .object({ role: RoleSchema, tenantId: UuidV7Schema, propertyId: UuidV7Schema.nullable() })
  .openapi('Grant');

export const MeResponse = z
  .object({
    user: z.object({
      id: UuidV7Schema,
      displayName: z.string().nullable(),
      email: z.string().nullable(),
      mobile: z.string().nullable(),
      emailVerified: z.boolean(),
      mobileVerified: z.boolean(),
      hasPassword: z.boolean(),
      mfaEnabled: z.boolean(),
    }),
    context: ContextSchema,
    grants: z.array(GrantSchema),
    isPlatformAdmin: z.boolean(),
  })
  .openapi('Me');

export const ContextsResponse = z
  .object({
    contexts: z.array(
      z.object({
        tenant: z.object({ id: UuidV7Schema, name: z.string() }),
        tenantWide: z.boolean(),
        roles: z.array(RoleSchema),
        properties: z.array(z.object({ id: UuidV7Schema, name: z.string(), status: z.string() })),
      }),
    ),
    platformAdmin: z.boolean(),
  })
  .openapi('Contexts');

export const SessionResponse = z
  .object({
    id: UuidV7Schema,
    deviceId: UuidV7Schema,
    current: z.boolean(),
    createdAt: z.string(),
    lastUsedAt: z.string(),
    tenantId: UuidV7Schema.nullable(),
  })
  .openapi('Session');
export const SessionsResponse = z.object({ items: z.array(SessionResponse) }).openapi('Sessions');

export const DeviceResponse = z
  .object({
    id: UuidV7Schema,
    platform: z.string(),
    appVersion: z.string().nullable(),
    name: z.string().nullable(),
    createdAt: z.string(),
    lastSeenAt: z.string(),
  })
  .openapi('Device');
export const DevicesResponse = z.object({ items: z.array(DeviceResponse) }).openapi('Devices');

export const ChangePasswordBody = z
  .object({ currentPassword: z.string().max(128).optional(), newPassword: z.string().min(10).max(128) })
  .openapi('ChangePassword');

// ---------------- Platform (ADM-05) ----------------

export const PlanLimitsSchema = z
  .object({
    properties: z.number().int().nullable(),
    units: z.number().int().nullable(),
    members: z.number().int().nullable(),
    staffUsers: z.number().int().nullable(),
    monthlyNotifications: z.number().int().nullable(),
  })
  .openapi('PlanLimits', { description: 'null = unlimited' });

export const PlanResponse = z
  .object({
    id: UuidV7Schema,
    code: z.string(),
    name: z.string(),
    limits: PlanLimitsSchema,
    enabledChannels: z.array(z.string()),
  })
  .openapi('Plan');
export const PlansResponse = z.object({ items: z.array(PlanResponse) }).openapi('Plans');

export const TemplateResponse = z
  .object({
    id: UuidV7Schema,
    code: z.string(),
    version: z.number().int(),
    name: z.string(),
    release: z.enum(['MVP', 'R1']),
    settings: z.record(z.unknown()),
  })
  .openapi('PropertyTemplate');
export const TemplatesResponse = z.object({ items: z.array(TemplateResponse) }).openapi('PropertyTemplates');

export const BillingContactSchema = z
  .object({ name: z.string().min(1).max(200), email: EmailSchema, phone: E164Schema.nullish() })
  .openapi('BillingContact');

export const ProvisionTenantBody = z
  .object({
    legalName: z.string().min(1).max(200),
    planCode: z.string().min(1).max(40),
    country: z.string().regex(/^[A-Z]{2}$/),
    defaultCurrency: z.string().regex(/^[A-Z]{3}$/),
    defaultTimezone: z.string().min(1).max(64),
    billingContact: BillingContactSchema,
    firstAdmin: z.object({ email: EmailSchema.optional(), mobile: E164Schema.optional() }),
  })
  .openapi('ProvisionTenant');

export const TenantSummaryResponse = z
  .object({
    id: UuidV7Schema,
    legalName: z.string(),
    planId: UuidV7Schema,
    status: z.string(),
    country: z.string(),
    createdAt: z.string(),
  })
  .openapi('TenantSummary');
export const TenantSummariesResponse = paginated('TenantSummaries', TenantSummaryResponse);

export const UsageSchema = z
  .object({
    properties: z.number().int(),
    units: z.number().int(),
    members: z.number().int(),
    staffUsers: z.number().int(),
    monthlyNotifications: z.number().int(),
  })
  .openapi('Usage');

export const PlatformTenantDetailResponse = z
  .object({
    tenant: TenantSummaryResponse,
    plan: PlanResponse.nullable(),
    limits: PlanLimitsSchema.nullable(),
    usage: UsageSchema,
  })
  .openapi('PlatformTenantDetail');

export const ProvisionTenantResponse = z
  .object({
    tenant: TenantSummaryResponse,
    invitation: z.object({ ok: z.boolean(), invitationId: UuidV7Schema.nullable(), errorCode: z.string().nullable() }),
  })
  .openapi('ProvisionTenantResult');

export const FlagsResponse = z.object({ flags: z.record(z.boolean()) }).openapi('FeatureFlags');
export const SetFlagBody = z
  .object({ key: z.string().min(1).max(60), enabled: z.boolean().nullable(), tenantId: UuidV7Schema.nullish() })
  .openapi('SetFeatureFlag', {
    description: 'tenantId set = tenant override (enabled null removes it); absent = platform default.',
  });

// ---------------- Tenant (ORG-02, ORG-06) ----------------

const TenantSettingsFields = z.object({
  invitationExpiryDays: z.number().int().min(1).max(90),
  mfaRequiredForStaff: z.boolean(),
  // R68 (I7 exit, S-M1): the hourly limits on invitation issuance (a new invitation or an in-person share).
  invitationIssuesPerUserPerHour: z.number().int().min(1).max(1000).openapi({
    description:
      'R68 (NFR-07): invitation links one staff user may issue in an hour (create or in-person share); default 20. Over it the issuing request is 429 RATE_LIMITED.',
    example: 20,
  }),
  invitationIssuesPerTenantPerHour: z.number().int().min(1).max(10000).openapi({
    description:
      'R68 (NFR-07): invitation links the whole tenant may issue in an hour (create or in-person share); default 100. Over it the issuing request is 429 RATE_LIMITED.',
    example: 100,
  }),
});
export const TenantSettingsSchema = TenantSettingsFields.openapi('TenantSettings');
/**
 * R68: the settings a PATCH may change, each optional. Before R68 the PATCH body pointed at TenantSettings itself, so the document
 * showed every setting as required in a PATCH (the server always took a partial); this named partial documents what it accepts.
 */
export const TenantSettingsPatchSchema = TenantSettingsFields.partial().openapi('TenantSettingsPatch');

export const TenantResponse = z
  .object({
    id: UuidV7Schema,
    legalName: z.string(),
    planId: UuidV7Schema,
    status: z.string(),
    country: z.string(),
    defaultCurrency: z.string(),
    defaultTimezone: z.string(),
    billingContact: BillingContactSchema,
    brandColour: z.string().nullable(),
    logoKey: z.string().nullable(),
    logoUrl: z.string().nullable().openapi({ description: 'API-07: short-lived signed download link.' }),
    supportEmail: z.string().nullable(),
    supportPhone: z.string().nullable(),
    legalAddress: OptionalAddress.nullable(),
    taxNumber: z.string().nullable(),
    settings: TenantSettingsSchema,
    version: VersionSchema,
  })
  .openapi('Tenant');

export const PatchTenantBody = z
  .object({
    version: VersionSchema,
    legalName: z.string().min(1).max(200).optional(),
    brandColour: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/)
      .nullish(),
    logoKey: z.string().max(300).nullish(),
    supportEmail: EmailSchema.nullish(),
    supportPhone: E164Schema.nullish(),
    legalAddress: OptionalAddress.nullish(),
    taxNumber: z.string().max(15).nullish(),
    billingContact: BillingContactSchema.optional(),
    settings: TenantSettingsPatchSchema.optional(),
  })
  .openapi('PatchTenant');

export const LogoUploadBody = z
  .object({ contentType: z.enum(['image/png', 'image/jpeg', 'image/webp']) })
  .openapi('LogoUploadRequest');
export const LogoUploadResponse = z
  .object({
    key: z.string(),
    url: z.string(),
    fields: z.record(z.string()),
    expiresAt: z.string(),
    maxBytes: z.number().int(),
  })
  .openapi('SignedUpload', {
    description:
      'API-07: POST the file as multipart form-data to `url` with `fields`, then PATCH /tenant with `logoKey`.',
  });

export const TenantUsageResponse = z
  .object({ plan: PlanResponse, limits: PlanLimitsSchema, usage: UsageSchema })
  .openapi('TenantUsage');

export const AssignmentSchema = z
  .object({ id: UuidV7Schema, role: RoleSchema, propertyId: UuidV7Schema.nullable(), status: z.string() })
  .openapi('RoleAssignment');
export const TenantUserResponse = z
  .object({
    userId: UuidV7Schema,
    displayName: z.string().nullable(),
    email: z.string().nullable(),
    mobile: z.string().nullable(),
    assignments: z.array(AssignmentSchema),
  })
  .openapi('TenantUser');
export const TenantUsersResponse = paginated('TenantUsers', TenantUserResponse);

export const InviteBody = z
  .object({
    email: EmailSchema.optional(),
    mobile: E164Schema.optional(),
    role: RoleSchema,
    propertyIds: z.array(UuidV7Schema).max(50).default([]),
  })
  .openapi('InviteUser');
export const InvitationsResponse = paginated('Invitations', InvitationResponse);

export const DeactivateResponse = z
  .object({ revokedAssignments: z.number().int(), revokedSessions: z.number().int() })
  .openapi('DeactivateResult');

// ---------------- Properties (ORG-03..08) ----------------

export const ModulesSchema = z.record(z.boolean()).openapi('PropertyModules');

export const PropertyResponse = z
  .object({
    id: UuidV7Schema,
    name: z.string(),
    type: z.string(),
    templateVersion: z.number().int(),
    address: AddressSchema,
    timezone: z.string(),
    currency: z.string(),
    taxNumber: z.string().nullable(),
    status: z.enum(['active', 'archived']),
    version: VersionSchema,
    modules: ModulesSchema.optional().openapi({ description: 'Embedded with include=modules.' }),
    settings: z.record(z.unknown()).optional().openapi({ description: 'Embedded with include=settings.' }),
    terminology: z.record(z.string()).optional().openapi({ description: 'Embedded with include=terminology.' }),
  })
  .openapi('Property');
export const PropertiesResponse = paginated('Properties', PropertyResponse);

export const CreatePropertyBody = z
  .object({
    templateCode: z.enum(['RESIDENTIAL_COMMUNITY', 'CLUBHOUSE_GYM']),
    name: z.string().min(1).max(200),
    address: AddressSchema,
    timezone: z.string().min(1).max(64),
    currency: z.string().regex(/^[A-Z]{3}$/),
    taxNumber: z.string().max(15).nullish(),
  })
  .openapi('CreateProperty');

export const PatchPropertyBody = z
  .object({
    version: VersionSchema,
    name: z.string().min(1).max(200).optional(),
    address: AddressSchema.optional(),
    timezone: z.string().min(1).max(64).optional(),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/)
      .optional(),
    taxNumber: z.string().max(15).nullish(),
  })
  .openapi('PatchProperty');

export const PatchSettingsBody = z
  .object({ version: VersionSchema, settings: z.record(z.unknown()) })
  .openapi('PatchPropertySettings');
export const PatchModulesBody = z
  .object({ version: VersionSchema, modules: z.record(z.boolean()) })
  .openapi('PatchPropertyModules');
export const PatchTerminologyBody = z
  .object({ version: VersionSchema, terminology: z.record(z.string().max(40).nullable()) })
  .openapi('PatchTerminology');
export const ArchiveBody = z.object({ version: VersionSchema }).openapi('ArchiveProperty');

export const PropertySettingsResponse = z
  .object({ version: VersionSchema, settings: z.record(z.unknown()) })
  .openapi('PropertySettings');
export const PropertyModulesResponse = z
  .object({ version: VersionSchema, modules: ModulesSchema })
  .openapi('PropertyModulesState');
export const PropertyTerminologyResponse = z
  .object({ version: VersionSchema, terminology: z.record(z.string()) })
  .openapi('PropertyTerminology');

// ---------------- Audit (ADM-01, ADM-02) ----------------

export const AuditRecordResponse = z
  .object({
    id: UuidV7Schema,
    propertyId: UuidV7Schema.nullable(),
    actorUserId: UuidV7Schema.nullable(),
    actorKind: z.string(),
    action: z.string(),
    entityType: z.string(),
    entityId: UuidV7Schema.nullable(),
    requestId: z.string().nullable(),
    ip: z.string().nullable(),
    before: z.record(z.unknown()).nullable(),
    after: z.record(z.unknown()).nullable(),
    occurredAt: z.string().datetime(),
  })
  .openapi('AuditRecord');
export const AuditRecordsResponse = paginated('AuditRecords', AuditRecordResponse);

export const AuditQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().max(500).optional(),
  actorUserId: UuidV7Schema.optional(),
  entityType: z.string().max(60).optional(),
  entityId: UuidV7Schema.optional(),
  action: z.string().max(120).optional(),
  propertyId: UuidV7Schema.optional(),
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
});
