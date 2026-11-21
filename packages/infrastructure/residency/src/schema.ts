import { boolean, date, integer, jsonb, pgSchema, text, timestamp, uuid } from 'drizzle-orm/pg-core';

/** Drizzle mapping of the `residency` schema. Migrations 0011 and 0013 are authoritative. */
export const residency = pgSchema('residency');

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const member = residency.table('member', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id').notNull(),
  name: text('name').notNull(),
  mobile: text('mobile'),
  email: text('email'),
  preferredLanguage: text('preferred_language').notNull(),
  notificationPrefs: jsonb('notification_prefs').$type<{ email: boolean; sms: boolean; push: boolean }>().notNull(),
  memberNo: text('member_no'),
  status: text('status').notNull(),
  userId: uuid('user_id'),
  invitationId: uuid('invitation_id'),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
  version: integer('version').notNull(),
});

export const occupancy = residency.table('occupancy', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id').notNull(),
  unitId: uuid('unit_id').notNull(),
  memberId: uuid('member_id')
    .notNull()
    .references(() => member.id),
  type: text('type').notNull(),
  startDate: date('start_date', { mode: 'string' }).notNull(),
  endDate: date('end_date', { mode: 'string' }),
  isPrimary: boolean('is_primary').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
  version: integer('version').notNull(),
});

export const joinCode = residency.table('join_code', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id').notNull(),
  code: text('code').notNull(),
  status: text('status').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  version: integer('version').notNull(),
});

export const joinRequest = residency.table('join_request', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id').notNull(),
  userId: uuid('user_id').notNull(),
  joinCodeId: uuid('join_code_id')
    .notNull()
    .references(() => joinCode.id),
  unitCode: text('unit_code'),
  name: text('name').notNull(),
  mobile: text('mobile'),
  email: text('email'),
  status: text('status').notNull(),
  rejectionReason: text('rejection_reason'),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  decidedBy: uuid('decided_by'),
  version: integer('version').notNull(),
});

export const familyInvitation = residency.table('family_invitation', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id').notNull(),
  unitId: uuid('unit_id').notNull(),
  invitedByMemberId: uuid('invited_by_member_id')
    .notNull()
    .references(() => member.id),
  inviteeName: text('invitee_name').notNull(),
  inviteeMobile: text('invitee_mobile'),
  inviteeEmail: text('invitee_email'),
  status: text('status').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  decidedBy: uuid('decided_by'),
  version: integer('version').notNull(),
});

export const propertySetting = residency.table('property_setting', {
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id').notNull(),
  key: text('key').notNull(),
  value: jsonb('value').$type<unknown>().notNull(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  updatedBy: uuid('updated_by'),
});

export const inboxEvent = residency.table('inbox_event', {
  consumer: text('consumer').notNull(),
  eventId: uuid('event_id').notNull(),
  tenantId: uuid('tenant_id').notNull(),
  processedAt: ts('processed_at').notNull().defaultNow(),
});
