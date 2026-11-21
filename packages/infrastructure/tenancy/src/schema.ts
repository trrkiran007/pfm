import type {
  Address,
  BillingContact,
  PlanLimits,
  TemplateSettings,
  TenantSettings,
  Terminology,
} from '@propsquare/domain-tenancy';
import { boolean, char, integer, jsonb, pgSchema, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';

/** Drizzle mapping of the `tenancy` schema. The SQL migrations (0004, 0006) are authoritative. */
export const tenancy = pgSchema('tenancy');

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const plan = tenancy.table('plan', {
  id: uuid('id').primaryKey(),
  code: text('code').notNull(),
  name: text('name').notNull(),
  limits: jsonb('limits').$type<PlanLimits>().notNull(),
  enabledChannels: text('enabled_channels').array().notNull(),
  createdAt: ts('created_at').notNull(),
});

export const propertyTemplate = tenancy.table('property_template', {
  id: uuid('id').primaryKey(),
  code: text('code').notNull(),
  version: integer('version').notNull(),
  name: text('name').notNull(),
  release: text('release').notNull(),
  settings: jsonb('settings').$type<TemplateSettings>().notNull(),
  createdAt: ts('created_at').notNull(),
});

export const tenant = tenancy.table('tenant', {
  id: uuid('id').primaryKey(),
  legalName: text('legal_name').notNull(),
  planId: uuid('plan_id').notNull(),
  status: text('status').notNull(),
  country: char('country', { length: 2 }).notNull(),
  defaultCurrency: char('default_currency', { length: 3 }).notNull(),
  defaultTimezone: text('default_timezone').notNull(),
  billingContact: jsonb('billing_contact').$type<BillingContact>().notNull(),
  brandColour: text('brand_colour'),
  logoKey: text('logo_key'),
  supportEmail: text('support_email'),
  supportPhone: text('support_phone'),
  legalAddress: jsonb('legal_address').$type<Address>(),
  taxNumber: text('tax_number'),
  settings: jsonb('settings').$type<TenantSettings>().notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
  deletedAt: ts('deleted_at'),
  version: integer('version').notNull(),
});

export const property = tenancy.table('property', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  name: text('name').notNull(),
  type: text('type').notNull(),
  templateId: uuid('template_id').notNull(),
  templateVersion: integer('template_version').notNull(),
  address: jsonb('address').$type<Address>().notNull(),
  timezone: text('timezone').notNull(),
  currency: char('currency', { length: 3 }).notNull(),
  taxNumber: text('tax_number'),
  settings: jsonb('settings').$type<TemplateSettings>().notNull(),
  terminology: jsonb('terminology').$type<Terminology>().notNull(),
  status: text('status').notNull(),
  archivedAt: ts('archived_at'),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
  deletedAt: ts('deleted_at'),
  version: integer('version').notNull(),
});

export const propertyModule = tenancy.table(
  'property_module',
  {
    tenantId: uuid('tenant_id').notNull(),
    propertyId: uuid('property_id').notNull(),
    moduleCode: text('module_code').notNull(),
    enabled: boolean('enabled').notNull(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.propertyId, t.moduleCode] })],
);

export const featureFlag = tenancy.table('feature_flag', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id'),
  key: text('key').notNull(),
  enabled: boolean('enabled').notNull(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});
