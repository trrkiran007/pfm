import {
  boolean,
  customType,
  date,
  integer,
  pgSchema,
  smallint,
  text,
  timestamp,
  uuid,
  bigint,
} from 'drizzle-orm/pg-core';

/** Drizzle mapping of the `receivables` schema. Migrations 0029 and 0030 are authoritative (CLAUDE.md section 6). */
export const receivablesSchema = pgSchema('receivables');

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' });

export const collectingEntity = receivablesSchema.table('collecting_entity', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id').notNull(),
  legalName: text('legal_name').notNull(),
  taxRegistration: text('tax_registration'),
  effectiveFrom: date('effective_from', { mode: 'string' }).notNull(),
  effectiveTo: date('effective_to', { mode: 'string' }),
  cancelledAt: ts('cancelled_at'),
  accountLast4: text('account_last4').notNull(),
  kekVersion: integer('kek_version').notNull(),
  wrappedDek: bytea('wrapped_dek').notNull(),
  bankSealed: bytea('bank_sealed').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
  deletedAt: ts('deleted_at'),
  version: integer('version').notNull(),
});

export const propertyBilling = receivablesSchema.table('property_billing', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id').notNull(),
  cycle: text('cycle').notNull(),
  invoiceDay: smallint('invoice_day').notNull(),
  dueOffsetDays: smallint('due_offset_days').notNull(),
  skipVacantUnits: boolean('skip_vacant_units').notNull(),
  roundOffEnabled: boolean('round_off_enabled').notNull(),
  runMode: text('run_mode').notNull(),
  batchSize: integer('batch_size').notNull(),
  proRataEnabled: boolean('pro_rata_enabled').notNull(),
  parkingIncluded: boolean('parking_included').notNull(),
  financialYearStartMonth: smallint('financial_year_start_month').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
  deletedAt: ts('deleted_at'),
  version: integer('version').notNull(),
});

export const numberSeries = receivablesSchema.table('number_series', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id').notNull(),
  collectingEntityId: uuid('collecting_entity_id').notNull(),
  series: text('series').notNull(),
  financialYear: smallint('financial_year').notNull(),
  taxRegistration: text('tax_registration'),
  prefix: text('prefix').notNull(),
  nextNumber: integer('next_number').notNull(),
  firstUsedAt: ts('first_used_at'),
  retiredAt: ts('retired_at'),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
  deletedAt: ts('deleted_at'),
  version: integer('version').notNull(),
});

export const billableAccount = receivablesSchema.table('billable_account', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id').notNull(),
  unitId: uuid('unit_id'),
  memberId: uuid('member_id'),
  balanceMinor: bigint('balance_minor', { mode: 'bigint' }).notNull(),
  advanceBalanceMinor: bigint('advance_balance_minor', { mode: 'bigint' }).notNull(),
});
