import { bigint, boolean, customType, integer, jsonb, pgSchema, smallint, text, timestamp, uuid } from 'drizzle-orm/pg-core';

/** Drizzle mapping of the `bookings` schema. Migration 0022 is authoritative (CLAUDE.md section 6). */
export const bookingsSchema = pgSchema('bookings');

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/** tstzrange: written and read through SQL (tstzrange(...) and lower()/upper()); never parsed in TypeScript. */
const tstzrange = customType<{ data: string; driverData: string }>({ dataType: () => 'tstzrange' });

export const amenity = bookingsSchema.table('amenity', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id').notNull(),
  name: text('name').notNull(),
  category: text('category').notNull(),
  description: text('description'),
  locationText: text('location_text'),
  capacity: integer('capacity').notNull(),
  rulesText: text('rules_text'),
  status: text('status').notNull(),
  mode: text('mode').notNull(),
  approvalMode: text('approval_mode').notNull(),
  slotMinutes: integer('slot_minutes').notNull(),
  bufferMinutes: integer('buffer_minutes').notNull(),
  structureNodeId: uuid('structure_node_id'),
  photos: jsonb('photos').$type<string[]>().notNull(),
  eligibility: jsonb('eligibility').$type<Record<string, unknown>>().notNull(),
  limits: jsonb('limits').$type<Record<string, unknown>>().notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
  deletedAt: ts('deleted_at'),
  version: integer('version').notNull(),
});

export const amenitySchedule = bookingsSchema.table('amenity_schedule', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id').notNull(),
  amenityId: uuid('amenity_id').notNull(),
  weekday: smallint('weekday').notNull(),
  openMinute: smallint('open_minute').notNull(),
  closeMinute: smallint('close_minute').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  createdBy: uuid('created_by'),
});

export const amenityBlackout = bookingsSchema.table('amenity_blackout', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id').notNull(),
  amenityId: uuid('amenity_id').notNull(),
  period: tstzrange('period').notNull(),
  reason: text('reason').notNull(),
  closure: boolean('closure').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
  version: integer('version').notNull(),
});

export const amenityPriceRule = bookingsSchema.table('amenity_price_rule', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id').notNull(),
  amenityId: uuid('amenity_id').notNull(),
  kind: text('kind').notNull(),
  basis: text('basis').notNull(),
  amountMinor: bigint('amount_minor', { mode: 'bigint' }).notNull(),
  depositMinor: bigint('deposit_minor', { mode: 'bigint' }).notNull(),
  weekdays: smallint('weekdays').array(),
  fromMinute: smallint('from_minute'),
  toMinute: smallint('to_minute'),
  currency: text('currency').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
  version: integer('version').notNull(),
});

export const cancellationPolicy = bookingsSchema.table('cancellation_policy', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id').notNull(),
  amenityId: uuid('amenity_id').notNull(),
  tiers: jsonb('tiers').$type<Array<{ hoursBefore: number; refundPercent: number }>>().notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
  version: integer('version').notNull(),
});

/** The columns the slice 1-2 reads need. Slice 3 adds the write paths and the remaining columns. */
export const booking = bookingsSchema.table('booking', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id').notNull(),
  amenityId: uuid('amenity_id').notNull(),
  startsAt: ts('starts_at').notNull(),
  blockedDuring: tstzrange('blocked_during').notNull(),
  headCount: integer('head_count').notNull(),
  exclusive: boolean('exclusive').notNull(),
  status: text('status').notNull(),
  holdExpiresAt: ts('hold_expires_at'),
});

export const propertySetting = bookingsSchema.table('property_setting', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id').notNull(),
  reminderOffsetsHours: smallint('reminder_offsets_hours').array().notNull(),
  graceMinutes: integer('grace_minutes').notNull(),
  holdMinutes: integer('hold_minutes').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
  version: integer('version').notNull(),
});
