import {
  bigint,
  boolean,
  integer,
  pgSchema,
  primaryKey,
  smallint,
  text,
  timestamp,
  uuid,
  jsonb,
} from 'drizzle-orm/pg-core';

/** Drizzle mapping of the `property_registry` schema. Migration 0009 is authoritative. */
export const registry = pgSchema('property_registry');

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const structureLevel = registry.table('structure_level', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id').notNull(),
  level: smallint('level').notNull(),
  name: text('name').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
  version: integer('version').notNull(),
});

export const structureNode = registry.table('structure_node', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id').notNull(),
  parentId: uuid('parent_id'),
  level: smallint('level').notNull(),
  name: text('name').notNull(),
  sortIndex: integer('sort_index'),
  displayLabel: text('display_label'),
  kind: text('kind').notNull(),
  path: text('path').notNull(),
  areaX100: bigint('area_x100', { mode: 'bigint' }),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
  deletedAt: ts('deleted_at'),
  version: integer('version').notNull(),
});

export const unitType = registry.table('unit_type', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id').notNull(),
  name: text('name').notNull(),
  kind: text('kind').notNull(),
  defaultFeePlanId: uuid('default_fee_plan_id'),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
  deletedAt: ts('deleted_at'),
  version: integer('version').notNull(),
});

export const unit = registry.table('unit', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id').notNull(),
  code: text('code').notNull(),
  unitTypeId: uuid('unit_type_id').notNull(),
  structureNodeId: uuid('structure_node_id'),
  areaX100: bigint('area_x100', { mode: 'bigint' }),
  areaUom: text('area_uom'),
  bedrooms: smallint('bedrooms'),
  status: text('status').notNull(),
  customAttributes: jsonb('custom_attributes').$type<Record<string, unknown>>().notNull(),
  parentUnitId: uuid('parent_unit_id'),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
  deletedAt: ts('deleted_at'),
  version: integer('version').notNull(),
});

export const parkingSpace = registry.table('parking_space', {
  unitId: uuid('unit_id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id').notNull(),
  locationNodeId: uuid('location_node_id').notNull(),
  covered: boolean('covered').notNull(),
  vehicle: text('vehicle').notNull(),
  sizeLabel: text('size_label'),
  ev: boolean('ev').notNull(),
  accessible: boolean('accessible').notNull(),
  tandem: boolean('tandem').notNull(),
  tandemPairKey: text('tandem_pair_key'),
  status: text('status').notNull(),
  lockReason: text('lock_reason'),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
  version: integer('version').notNull(),
});

export const parkingServingTag = registry.table(
  'parking_serving_tag',
  {
    spaceUnitId: uuid('space_unit_id').notNull(),
    towerNodeId: uuid('tower_node_id').notNull(),
    tenantId: uuid('tenant_id').notNull(),
    propertyId: uuid('property_id').notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.spaceUnitId, t.towerNodeId] })],
);

export const parkingEntitlement = registry.table(
  'parking_entitlement',
  {
    tenantId: uuid('tenant_id').notNull(),
    propertyId: uuid('property_id').notNull(),
    scope: text('scope').notNull(),
    scopeId: uuid('scope_id').notNull(),
    spaces: smallint('spaces').notNull(),
    requiresAccessible: boolean('requires_accessible').notNull(),
    requiresEv: boolean('requires_ev').notNull(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    updatedBy: uuid('updated_by'),
  },
  (t) => [primaryKey({ columns: [t.propertyId, t.scope, t.scopeId] })],
);

export const parkingAllotmentRun = registry.table('parking_allotment_run', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id').notNull(),
  status: text('status').notNull(),
  algorithm: text('algorithm').notNull(),
  seed: bigint('seed', { mode: 'number' }).notNull(),
  rules: jsonb('rules').notNull(),
  snapshot: jsonb('snapshot').notNull(),
  result: jsonb('result').notNull(),
  excludedUnitIds: jsonb('excluded_unit_ids').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  createdBy: uuid('created_by'),
  confirmedAt: ts('confirmed_at'),
  confirmedBy: uuid('confirmed_by'),
  version: integer('version').notNull(),
});

export const parkingAllotment = registry.table('parking_allotment', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id').notNull(),
  spaceUnitId: uuid('space_unit_id').notNull(),
  unitId: uuid('unit_id').notNull(),
  drawRunId: uuid('draw_run_id'),
  source: text('source').notNull(),
  reason: text('reason'),
  allottedAt: ts('allotted_at').notNull(),
  releasedAt: ts('released_at'),
  releaseReason: text('release_reason'),
  createdAt: ts('created_at').notNull().defaultNow(),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
  version: integer('version').notNull(),
});
