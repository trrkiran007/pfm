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
