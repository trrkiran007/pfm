import { UuidV7Schema } from '../common';
import { z } from '../zod';
import { E164Schema, EmailSchema, ListParamsSchema, paginated, VersionSchema } from './shared';
import { RegistryParams } from './registry';

// ---------------- Residency: members and occupancy (MEM-01..09, BR-ACC-02, BR-ACC-04) ----------------

export const IsoDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'must be a date in YYYY-MM-DD form')
  .openapi({ example: '2026-04-01' });

export const MemberStatusSchema = z.enum(['invited', 'active', 'suspended', 'archived']).openapi('MemberStatus');
export const OccupancyTypeSchema = z.enum(['owner', 'tenant_occupant', 'family', 'lessee']).openapi('OccupancyType');

export const NotificationPrefsSchema = z
  .object({ email: z.boolean(), sms: z.boolean(), push: z.boolean() })
  .openapi('NotificationPrefs', { description: 'MEM-01: channels the member accepts.' });

export const MemberSchema = z
  .object({
    id: UuidV7Schema,
    propertyId: UuidV7Schema,
    name: z.string(),
    mobile: E164Schema.nullable(),
    email: EmailSchema.nullable(),
    preferredLanguage: z.string(),
    notificationPrefs: NotificationPrefsSchema,
    memberNo: z.string().nullable(),
    status: MemberStatusSchema,
    version: z.number().int(),
  })
  .openapi('Member');
export const MembersResponse = paginated('Members', MemberSchema);

const ContactFields = {
  name: z.string().min(1).max(120),
  mobile: E164Schema.nullable().optional(),
  email: EmailSchema.nullable().optional(),
  preferredLanguage: z.string().min(2).max(10).optional(),
  notificationPrefs: NotificationPrefsSchema.optional(),
};

export const CreateMemberBody = z
  .object({
    ...ContactFields,
    memberNo: z
      .string()
      .min(1)
      .max(20)
      .nullable()
      .optional()
      .openapi({ description: 'MEM-04: required when the property has no units; generated when omitted.' }),
  })
  .openapi('CreateMember');

/** Staff edits and consumer profile edits (MEM-08) share the contact fields; `version` guards the update. */
export const PatchMemberBody = z
  .object(ContactFields)
  .partial()
  .extend({ version: VersionSchema })
  .openapi('PatchMember');

export const MemberStatusBody = z
  .object({ status: MemberStatusSchema, version: VersionSchema })
  .openapi('MemberStatusChange', { description: 'MEM-09 transition. Archiving never deletes (BR-ACC-04).' });

export const ListMembersQuery = ListParamsSchema.omit({ include: true }).extend({
  q: z
    .string()
    .max(120)
    .optional()
    .openapi({ description: 'Case-insensitive match on name, mobile, email or member number.' }),
  status: MemberStatusSchema.optional(),
});

export const MemberParams = RegistryParams.extend({ memberId: UuidV7Schema });
export const OccupancyParams = RegistryParams.extend({ occupancyId: UuidV7Schema });

export const OccupancySchema = z
  .object({
    id: UuidV7Schema,
    unitId: UuidV7Schema,
    memberId: UuidV7Schema,
    type: OccupancyTypeSchema,
    startDate: IsoDateSchema,
    endDate: IsoDateSchema.nullable(),
    isPrimary: z.boolean(),
    version: z.number().int(),
  })
  .openapi('Occupancy');
export const OccupanciesResponse = z.object({ items: z.array(OccupancySchema) }).openapi('Occupancies');

export const CreateOccupancyBody = z
  .object({
    memberId: UuidV7Schema,
    type: OccupancyTypeSchema,
    startDate: IsoDateSchema,
    endDate: IsoDateSchema.nullable().optional(),
    isPrimary: z.boolean().default(false),
  })
  .openapi('CreateOccupancy');

export const EndOccupancyBody = z
  .object({ endDate: IsoDateSchema, version: VersionSchema })
  .openapi('EndOccupancy', { description: 'MEM-06 move-out: the occupancy ends on this date (exclusive).' });

export const PrimaryContactBody = z
  .object({
    memberId: UuidV7Schema,
    effectiveDate: IsoDateSchema,
    occupancyId: UuidV7Schema.nullable().optional().openapi({
      description: 'Existing occupancy of the new primary to promote; omit to add the member as a new occupancy.',
    }),
    occupancyType: OccupancyTypeSchema.optional(),
  })
  .openapi('PrimaryContactChange');

export const ImportMembersQuery = z.object({
  dryRun: z.enum(['true', 'false']).default('false'),
  invite: z
    .enum(['true', 'false'])
    .default('false')
    .openapi({ description: 'MEM-05: request consumer invitations (sent by the worker).' }),
});

export const MemberImportResultSchema = z
  .object({
    dryRun: z.boolean(),
    total: z.number().int(),
    valid: z.number().int(),
    created: z.number().int(),
    /** M6: invitations requested by this import; identity sends them after the import (MEM-05). */
    invitesQueued: z.number().int(),
    errors: z.array(z.object({ line: z.number().int(), field: z.string().optional(), message: z.string() })),
  })
  .openapi('MemberImportResult', { description: 'Row-level report: `line` is the physical line of the CSV file.' });

// ---------------- Consumer (BR-ACC-02, MEM-08) ----------------

export const MyUnitSchema = z
  .object({
    propertyId: UuidV7Schema,
    unitId: UuidV7Schema,
    unitCode: z.string().nullable(),
    memberId: UuidV7Schema,
    type: OccupancyTypeSchema,
    isPrimary: z.boolean(),
    startDate: IsoDateSchema,
    endDate: IsoDateSchema.nullable(),
  })
  .openapi('MyUnit');
export const MyUnitsResponse = z.object({ items: z.array(MyUnitSchema) }).openapi('MyUnits');

// ---------------- Self-registration: join codes and join requests (IAM-04, OQ-23) ----------------

export const JoinCodeStatusSchema = z.enum(['active', 'disabled']).openapi('JoinCodeStatus');

export const JoinCodeSchema = z
  .object({
    id: UuidV7Schema,
    code: z.string().openapi({ example: 'K7QH2M9PXD4T' }),
    status: JoinCodeStatusSchema,
    version: z.number().int(),
  })
  .openapi('JoinCode', {
    description:
      'IAM-04: the property join code. It is a lookup value for self-registration, not a secret; rotating it stops the previous code.',
  });

export const JoinCodeDisableBody = z.object({ version: VersionSchema }).openapi('JoinCodeDisable');

export const JoinRequestStatusSchema = z.enum(['pending', 'approved', 'rejected']).openapi('JoinRequestStatus');

export const JoinRequestSchema = z
  .object({
    id: UuidV7Schema,
    propertyId: UuidV7Schema,
    unitCode: z.string().nullable(),
    name: z.string(),
    mobile: E164Schema.nullable(),
    email: EmailSchema.nullable(),
    status: JoinRequestStatusSchema,
    rejectionReason: z.string().nullable(),
    version: z.number().int(),
  })
  .openapi('JoinRequest');
export const JoinRequestsResponse = paginated('JoinRequests', JoinRequestSchema);

export const JoinRequestsQuery = ListParamsSchema.omit({ include: true, fields: true }).extend({
  status: JoinRequestStatusSchema.optional(),
});

export const CreateJoinRequestBody = z
  .object({
    code: z.string().min(10).max(32).openapi({ description: 'IAM-04: the property join code (case-insensitive).' }),
    unitCode: z
      .string()
      .min(1)
      .max(40)
      .optional()
      .openapi({ description: 'The unit the requester claims; optional, staff link it on approval.' }),
    name: z.string().min(1).max(120),
    mobile: E164Schema.nullable().optional(),
    email: EmailSchema.nullable().optional(),
  })
  .openapi('CreateJoinRequest', {
    description:
      'Signed-in user; no tenant context is needed. An unknown or disabled code answers a uniform 404 NOT_FOUND. At most five requests per user per property per hour.',
  });

export const JoinRequestParams = RegistryParams.extend({ requestId: UuidV7Schema });

export const ApproveJoinRequestBody = z
  .object({
    version: VersionSchema,
    occupancyType: z
      .enum(['owner', 'tenant_occupant', 'lessee'])
      .default('owner')
      .openapi({ description: 'Occupancy created when the request names a unit.' }),
    startDate: IsoDateSchema.optional().openapi({ description: 'Defaults to the property date today.' }),
  })
  .openapi('ApproveJoinRequest', {
    description:
      'Creates the member linked to the requester, grants the CONSUMER role in the property and, when the request names a unit, the occupancy (primary when the unit has no primary on the start date).',
  });

export const RejectJoinRequestBody = z
  .object({ version: VersionSchema, reason: z.string().min(1).max(500) })
  .openapi('RejectJoinRequest');

export const JoinApprovalResponse = z
  .object({
    joinRequest: JoinRequestSchema,
    memberId: UuidV7Schema,
    occupancyId: UuidV7Schema.nullable(),
  })
  .openapi('JoinApproval');

// ---------------- Family invitations (MEM-07) and residency settings ----------------

export const FamilyInvitationStatusSchema = z
  .enum(['pending', 'approved', 'rejected'])
  .openapi('FamilyInvitationStatus');

export const FamilyInvitationSchema = z
  .object({
    id: UuidV7Schema,
    propertyId: UuidV7Schema,
    unitId: UuidV7Schema,
    inviteeName: z.string(),
    inviteeMobile: E164Schema.nullable(),
    inviteeEmail: EmailSchema.nullable(),
    status: FamilyInvitationStatusSchema,
    version: z.number().int(),
  })
  .openapi('FamilyInvitation');
export const FamilyInvitationsResponse = paginated('FamilyInvitations', FamilyInvitationSchema);

export const FamilyInvitationsQuery = ListParamsSchema.omit({ include: true, fields: true }).extend({
  status: FamilyInvitationStatusSchema.optional(),
});

export const CreateFamilyInvitationBody = z
  .object({
    name: z.string().min(1).max(120),
    mobile: E164Schema.nullable().optional(),
    email: EmailSchema.nullable().optional(),
  })
  .openapi('CreateFamilyInvitation', {
    description:
      'MEM-07: only the unit’s current primary occupant. Flag mem.family_invites; approval follows the property setting.',
  });

export const FamilyInvitationParams = RegistryParams.extend({ invitationId: UuidV7Schema });
export const MyUnitParams = z.object({ unitId: UuidV7Schema });

export const DecideFamilyInvitationBody = z.object({ version: VersionSchema }).openapi('DecideFamilyInvitation');

export const FamilyApprovalResponse = z
  .object({
    invitation: FamilyInvitationSchema,
    memberId: UuidV7Schema.nullable(),
    occupancyId: UuidV7Schema.nullable(),
  })
  .openapi('FamilyApproval');

export const ResidencySettingsSchema = z
  .object({ familyInvitesRequireApproval: z.boolean() })
  .openapi('ResidencySettings', {
    description: 'MEM-07: property setting family_invites_require_approval (default true).',
  });
export const PatchResidencySettingsBody = ResidencySettingsSchema.openapi('PatchResidencySettings');
