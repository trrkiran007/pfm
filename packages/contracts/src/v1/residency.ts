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
  invite: z.enum(['true', 'false']).default('false').openapi({ description: 'MEM-05: send consumer invitations.' }),
});

export const MemberImportResultSchema = z
  .object({
    dryRun: z.boolean(),
    total: z.number().int(),
    valid: z.number().int(),
    created: z.number().int(),
    invitesSent: z.number().int(),
    inviteFailures: z.number().int(),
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
