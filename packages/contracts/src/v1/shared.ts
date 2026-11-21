import { PageInfoSchema, UuidV7Schema } from '../common';
import { z } from '../zod';

export const E164Schema = z
  .string()
  .regex(/^\+[1-9]\d{7,14}$/, 'must be an E.164 number')
  .openapi({ example: '+919876543210' });
export const EmailSchema = z.string().email().max(254).openapi({ example: 'manager@example.com' });

/** Optimistic concurrency on updates (section 11): a stale version returns 409 VERSION_CONFLICT. */
export const VersionSchema = z
  .number()
  .int()
  .min(1)
  .openapi({ description: 'Current version of the record (optimistic locking).' });

export const RoleSchema = z
  .enum(['TENANT_ADMIN', 'PROPERTY_MANAGER', 'ACCOUNTANT', 'FRONT_DESK', 'AUDITOR', 'CONSUMER'])
  .openapi('TenantRole');

export const DeviceSchema = z
  .object({
    platform: z.enum(['web', 'android', 'ios', 'desktop', 'script']),
    appVersion: z.string().max(40).optional(),
    name: z.string().max(100).optional(),
  })
  .openapi('DeviceInput', { description: 'API-02: the client device, for the device list and per-device sign-out.' });

export const AddressSchema = z
  .object({
    line1: z.string().min(1).max(200),
    line2: z.string().max(200).nullish(),
    city: z.string().min(1).max(100),
    state: z.string().min(1).max(100),
    postalCode: z.string().min(1).max(20),
    country: z.string().regex(/^[A-Z]{2}$/),
  })
  .openapi('Address');

export const ContextSchema = z
  .object({
    tenantId: UuidV7Schema.nullable(),
    propertyId: UuidV7Schema.nullable(),
    scope: z.enum(['tenant', 'platform']),
  })
  .openapi('SessionContext');

/** List envelope: cursor pagination in connection style (section 11). */
export const paginated = <T extends z.ZodTypeAny>(name: string, item: T) =>
  z.object({ items: z.array(item), pageInfo: PageInfoSchema }).openapi(name);

export const ListParamsSchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().max(500).optional(),
  fields: z
    .string()
    .max(500)
    .optional()
    .openapi({ description: 'API-08: comma-separated top-level fields to return.' }),
  include: z.string().max(200).optional().openapi({ description: 'API-08: comma-separated related records to embed.' }),
});

export const ReadParamsSchema = ListParamsSchema.pick({ fields: true, include: true });

export const OkSchema = z.object({ ok: z.literal(true) }).openapi('Ok');
