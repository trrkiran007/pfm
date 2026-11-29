import {
  boolean,
  customType,
  date,
  integer,
  jsonb,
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
  signedLinkSeconds: integer('signed_link_seconds').notNull(),
  statementExportsPerMemberHour: integer('statement_exports_per_member_hour').notNull(),
  unitInvoiceListLimit: integer('unit_invoice_list_limit').notNull(),
  // I5 slice 1 (migration 0045): the payment settings of the property (PAY-02, BR-PAY-06/07, OQ-103).
  partialPaymentsEnabled: boolean('partial_payments_enabled').notNull().default(false),
  partialMinimumMinor: bigint('partial_minimum_minor', { mode: 'bigint' }),
  creditOnReceipt: boolean('credit_on_receipt').notNull().default(false),
  frontDeskCashLimitMinor: bigint('front_desk_cash_limit_minor', { mode: 'bigint' }).notNull().default(2000000n),
  backdateLimitDays: smallint('backdate_limit_days').notNull().default(30),
  bounceChargeHeadId: uuid('bounce_charge_head_id'),
  bounceChargeMinor: bigint('bounce_charge_minor', { mode: 'bigint' }),
  // I5 slice 4 fix (migration 0069, OQ-141): the validity window of an online order, minutes.
  onlineOrderValidityMinutes: integer('online_order_validity_minutes').notNull().default(1440),
  // I5 slice 9 (migration 0080, PAY-09): the convenience fee rules per online method (JSON object).
  convenienceFees: jsonb('convenience_fees').notNull().default({}),
  // I5 slice 9 fix (PAY-11, R6, migration 0086): days from capture to settlement, 0 to 30.
  settlementLagDays: integer('settlement_lag_days').notNull().default(5),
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
  startNumber: integer('start_number').notNull().default(1),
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

// ---------- I4 slice 4 (migration 0033): charge heads, fee plans, lines and assignments (BIL-01 to BIL-03) ----------

export const chargeHead = receivablesSchema.table('charge_head', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id').notNull(),
  name: text('name').notNull(),
  taxRateBp: integer('tax_rate_bp').notNull(),
  hsnSac: text('hsn_sac'),
  ledgerCode: text('ledger_code'),
  allocationPriority: integer('allocation_priority').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
  deletedAt: ts('deleted_at'),
  version: integer('version').notNull(),
});

export const feePlan = receivablesSchema.table('fee_plan', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id').notNull(),
  name: text('name').notNull(),
  cycle: text('cycle').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
  deletedAt: ts('deleted_at'),
  version: integer('version').notNull(),
});

export const feePlanLine = receivablesSchema.table('fee_plan_line', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id').notNull(),
  feePlanId: uuid('fee_plan_id').notNull(),
  sortOrder: integer('sort_order').notNull(),
  chargeHeadId: uuid('charge_head_id').notNull(),
  kind: text('kind').notNull(),
  amountMinor: bigint('amount_minor', { mode: 'bigint' }),
  ratePerUnitMinor: bigint('rate_per_unit_minor', { mode: 'bigint' }),
  rateUom: text('rate_uom'),
  unitTypeId: uuid('unit_type_id'),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
  deletedAt: ts('deleted_at'),
  version: integer('version').notNull(),
});

export const feePlanAssignment = receivablesSchema.table('fee_plan_assignment', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id').notNull(),
  feePlanId: uuid('fee_plan_id').notNull(),
  targetType: text('target_type').notNull(),
  targetId: uuid('target_id').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
  deletedAt: ts('deleted_at'),
  version: integer('version').notNull(),
});
