import { UuidV7Schema } from '../common';
import { z } from '../zod';
import { ListParamsSchema, paginated, VersionSchema } from './shared';

/**
 * Property registry contract (PRP-01..14, PRK-01..08, PRK-10). Areas are decimal strings with at most
 * two places (the database keeps integer hundredths). Node areas are in square feet.
 */

const AreaText = z
  .string()
  .regex(/^\d{1,9}(\.\d{1,2})?$/, 'must be a decimal number with at most two places')
  .openapi({ example: '1250.50' });
const FloorRange = z
  .string()
  .max(20)
  .regex(/^[BG0-9]+\.\.[BG0-9]+$/, 'use a range such as B2..20')
  .openapi({ example: 'B2..20', description: 'Floor range, inclusive, in physical order (B2, B1, G, 1 … 20).' });
const FloorLabel = z
  .string()
  .max(4)
  .regex(/^(B[1-9]\d?|G|[1-9]\d?)$/i)
  .openapi({ example: 'B8' });

export const NodeKindSchema = z
  .enum(['basement', 'podium', 'residential_floor', 'amenity_floor', 'refuge_floor', 'terrace', 'other'])
  .openapi('NodeKind');
export const UnitKindSchema = z.enum(['flat', 'parking', 'other']).openapi('UnitKind');
export const UnitStatusSchema = z.enum(['occupied', 'vacant', 'blocked']).openapi('UnitStatus');
export const AreaUomSchema = z.enum(['sqft', 'sqm']).openapi('AreaUom');
export const VehicleSchema = z.enum(['car', 'two_wheeler']).openapi('VehicleType');
export const LockReasonSchema = z
  .enum(['reserved', 'sold_separately', 'visitor', 'management_held'])
  .openapi('LockReason');

// ---------------- Structure (PRP-01, PRP-09..13) ----------------

const LevelItem = z.object({ level: z.number().int().min(1).max(6), name: z.string().min(1).max(60) });
export const StructureLevelsBody = z.object({ levels: z.array(LevelItem).max(6) }).openapi('SetStructureLevels');
export const StructureLevelsResponse = z.object({ levels: z.array(LevelItem) }).openapi('StructureLevels');

export const StructureNodeSchema = z
  .object({
    id: UuidV7Schema,
    parentId: UuidV7Schema.nullable(),
    level: z.number().int().min(1).max(6),
    name: z.string(),
    kind: NodeKindSchema,
    sortIndex: z.number().int().nullable().openapi({ description: 'PRP-10 physical order (B8 = -8, G = 0).' }),
    displayLabel: z.string().nullable(),
    path: z.string(),
    area: AreaText.nullable().openapi({ description: 'Area recorded on this node (sq ft).' }),
    rolledUpArea: AreaText.openapi({ description: 'PRP-13: this node plus all descendants (sq ft).' }),
    version: z.number().int(),
  })
  .openapi('StructureNode');
export const StructureNodesResponse = z.object({ items: z.array(StructureNodeSchema) }).openapi('StructureNodes');

export const StructureNodeQuery = ListParamsSchema.pick({ fields: true }).extend({
  parentId: UuidV7Schema.optional(),
  level: z.coerce.number().int().min(1).max(6).optional(),
});

export const CreateStructureNodeBody = z
  .object({
    parentId: UuidV7Schema.nullable().optional(),
    name: z.string().min(1).max(120),
    kind: NodeKindSchema.optional(),
    floorLabel: FloorLabel.optional().openapi({ description: 'Makes this a floor with a sort index (PRP-10).' }),
    area: AreaText.nullable().optional(),
  })
  .openapi('CreateStructureNode');

export const PatchStructureNodeBody = z
  .object({
    name: z.string().min(1).max(120).optional(),
    kind: NodeKindSchema.optional(),
    area: AreaText.nullable().optional(),
    version: VersionSchema,
  })
  .openapi('PatchStructureNode');

const UnitPlanBody = z.object({
  unitTypeId: UuidV7Schema,
  pattern: z.string().min(1).max(60).openapi({ example: 'A-{floor:02}{nn}' }),
  positionsPerFloor: z.number().int().min(1).max(999),
  skipPositions: z.array(z.number().int().min(1).max(999)).max(999).optional(),
});

/** PRP-12: `preview` writes nothing; `apply` creates the floors and units in one transaction. */
export const GenerateStructureBody = z
  .object({
    mode: z.enum(['preview', 'apply']),
    towerNodeId: UuidV7Schema,
    floors: FloorRange,
    skipFloors: z.array(FloorLabel).max(200).optional(),
    kind: NodeKindSchema.optional(),
    units: UnitPlanBody.nullable().optional(),
  })
  .openapi('GenerateStructure');

const CodeRow = z.object({ code: z.string(), floorLabel: z.string(), position: z.number().int() });
export const GenerateStructureResponse = z
  .object({
    floorsToCreate: z.array(z.string()),
    floorsExisting: z.array(z.string()),
    skippedBasementFloors: z.array(z.string()).openapi({ description: 'No flats on a basement (PRP-11).' }),
    codes: z.array(CodeRow),
    collisions: z.array(z.object({ code: z.string(), reason: z.string() })),
    created: z.object({ floors: z.number().int(), units: z.number().int() }).optional(),
  })
  .openapi('GenerateStructureResult');

// ---------------- Units and unit types (PRP-02, PRP-03, PRP-05, PRP-06, PRP-07, PRP-14) ----------------

export const UnitTypeSchema = z
  .object({
    id: UuidV7Schema,
    name: z.string(),
    kind: UnitKindSchema,
    defaultFeePlanId: UuidV7Schema.nullable().openapi({ description: 'Reserved for I4 (PRP-03).' }),
    version: z.number().int(),
  })
  .openapi('UnitType');
export const UnitTypesResponse = z.object({ items: z.array(UnitTypeSchema) }).openapi('UnitTypes');
export const CreateUnitTypeBody = z
  .object({
    name: z.string().min(1).max(60),
    kind: UnitKindSchema,
    defaultFeePlanId: UuidV7Schema.nullable().optional(),
  })
  .openapi('CreateUnitType');
export const PatchUnitTypeBody = z
  .object({
    name: z.string().min(1).max(60).optional(),
    kind: UnitKindSchema.optional(),
    defaultFeePlanId: UuidV7Schema.nullable().optional(),
    version: VersionSchema,
  })
  .openapi('PatchUnitType');

const CustomValue = z.union([z.string().max(200), z.number(), z.boolean(), z.null()]);
export const CustomAttributesSchema = z
  .record(CustomValue)
  .openapi('CustomAttributes', { description: 'PRP-02: at most ten keys.' });

export const UnitSchema = z
  .object({
    id: UuidV7Schema,
    code: z.string(),
    unitTypeId: UuidV7Schema,
    structureNodeId: UuidV7Schema.nullable(),
    area: AreaText.nullable(),
    areaUom: z.enum(['sqft', 'sqm']).nullable(),
    bedrooms: z.number().int().nullable(),
    status: UnitStatusSchema,
    customAttributes: CustomAttributesSchema,
    parentUnitId: UuidV7Schema.nullable(),
    version: z.number().int(),
  })
  .openapi('Unit');
export const UnitsResponse = paginated('Units', UnitSchema);

/** PRP-07: occupants come from residency; dues, payment, booking and communication sections fill in from I4–I7. */
export const UnitOccupantSchema = z
  .object({
    occupancyId: UuidV7Schema,
    memberId: UuidV7Schema,
    memberName: z.string(),
    type: z.enum(['owner', 'tenant_occupant', 'family', 'lessee']),
    isPrimary: z.boolean(),
    startDate: z.string(),
    endDate: z.string().nullable(),
  })
  .openapi('UnitOccupant');

/** PRP-07: one invoice of the unit; the number is display data only (ADR-0008), never a lookup key. */
export const UnitInvoiceSchema = z
  .object({
    id: UuidV7Schema,
    unitId: UuidV7Schema,
    number: z.string().nullable(),
    status: z.string(),
    issueDate: z.string().openapi({ format: 'date' }),
    dueDate: z.string().openapi({ format: 'date' }),
    totalMinor: z.number().int(),
    amountPaidMinor: z.number().int(),
    isOverdue: z.boolean(),
  })
  .openapi('UnitInvoice');

export const UnitDetailSchema = UnitSchema.extend({
  /** M3/PRP-07: false when the caller may not read residency (member:read); occupants is then empty. */
  occupantsVisible: z.boolean(),
  occupants: z.array(UnitOccupantSchema),
  /** PRP-07: false when the caller may not read invoices (invoice:read) or billing is off; invoices is then empty. */
  invoicesVisible: z.boolean(),
  /** m5 (PRP-07): true when the unit has more invoices than the list shows (the property's stored limit, most recent first). */
  invoicesHasMore: z.boolean(),
  invoices: z.array(UnitInvoiceSchema),
  payments: z.array(z.record(z.unknown())),
  bookings: z.array(z.record(z.unknown())),
  /** R63 / OQ-462 (fix pass): retired; always empty for one release. Use the unit communication log. */
  communications: z.array(z.record(z.unknown())).openapi({
    deprecated: true,
    description:
      'Deprecated (R63, OQ-462): always empty, kept for one release. The unit communication log is GET /properties/{propertyId}/messages?unitId={unitId} (listPropertyMessages).',
  }),
}).openapi('UnitDetail');

export const ListUnitsQuery = ListParamsSchema.omit({ include: true }).extend({
  code: z.string().max(40).optional().openapi({ description: 'Code prefix, case-insensitive (PRP-06).' }),
  occupantName: z
    .string()
    .max(120)
    .optional()
    .openapi({ description: 'Units with an active occupant whose name contains this text (PRP-06).' }),
  structureNodeId: UuidV7Schema.optional().openapi({ description: 'The node and every node below it (PRP-06).' }),
  unitTypeId: UuidV7Schema.optional(),
  status: UnitStatusSchema.optional(),
});

export const CreateUnitBody = z
  .object({
    code: z.string().min(1).max(40),
    unitTypeId: UuidV7Schema,
    structureNodeId: UuidV7Schema.nullable(),
    area: AreaText.nullable().optional(),
    areaUom: z.enum(['sqft', 'sqm']).nullable().optional(),
    bedrooms: z.number().int().min(0).max(10).nullable().optional(),
    status: UnitStatusSchema.optional(),
    customAttributes: z.record(CustomValue).optional(),
    parentUnitId: UuidV7Schema.nullable().optional(),
  })
  .openapi('CreateUnit');

export const PatchUnitBody = z
  .object({
    code: z.string().min(1).max(40).optional(),
    unitTypeId: UuidV7Schema.optional(),
    structureNodeId: UuidV7Schema.nullable().optional(),
    area: AreaText.nullable().optional(),
    areaUom: z.enum(['sqft', 'sqm']).nullable().optional(),
    bedrooms: z.number().int().min(0).max(10).nullable().optional(),
    status: UnitStatusSchema.optional(),
    customAttributes: z.record(CustomValue).optional(),
    parentUnitId: UuidV7Schema.nullable().optional(),
    version: VersionSchema,
  })
  .openapi('PatchUnit');

export const ImportResultSchema = z
  .object({
    dryRun: z.boolean(),
    total: z.number().int(),
    valid: z.number().int(),
    created: z.number().int(),
    errors: z.array(z.object({ line: z.number().int(), field: z.string().optional(), message: z.string() })),
  })
  .openapi('ImportResult', { description: 'Row-level report: `line` is the physical line of the CSV file.' });

// ---------------- Parking (PRK-01..08, PRK-10) ----------------

export const ParkingSpaceSchema = z
  .object({
    unitId: UuidV7Schema,
    code: z.string(),
    locationNodeId: UuidV7Schema,
    covered: z.boolean(),
    vehicle: VehicleSchema,
    sizeLabel: z.string().nullable(),
    ev: z.boolean(),
    accessible: z.boolean(),
    tandem: z.boolean(),
    tandemPairKey: z.string().nullable().openapi({ description: 'M1: spaces sharing a key form one tandem pair.' }),
    servingTowerIds: z.array(UuidV7Schema),
    status: z.enum(['assignable', 'locked', 'allotted']),
    lockReason: z.enum(['reserved', 'sold_separately', 'visitor', 'management_held']).nullable(),
    version: z.number().int(),
  })
  .openapi('ParkingSpace');
export const ParkingSpacesResponse = paginated('ParkingSpaces', ParkingSpaceSchema);

export const ListSpacesQuery = ListParamsSchema.pick({ limit: true, cursor: true }).extend({
  status: z.enum(['assignable', 'locked', 'allotted']).optional(),
  servingTowerId: UuidV7Schema.optional(),
});

export const GenerateSpacesBody = z
  .object({
    mode: z.enum(['preview', 'apply']),
    towerNodeIds: z.array(UuidV7Schema).min(1).max(6).openapi({ description: 'Default serving towers (PRK-02).' }),
    levels: z
      .string()
      .max(20)
      .regex(/^B[1-9]\d?\.\.B[1-9]\d?$/, 'use a basement range such as B2..B1')
      .openapi({ example: 'B2..B1' }),
    skipLevels: z.array(FloorLabel).max(20).optional(),
    unitTypeId: UuidV7Schema,
    pattern: z.string().min(1).max(60).openapi({ example: 'P-{floor}{nn}' }),
    positionsPerLevel: z.number().int().min(1).max(999),
    skipPositions: z.array(z.number().int().min(1).max(999)).max(999).optional(),
    defaults: z
      .object({
        covered: z.boolean().optional(),
        vehicle: VehicleSchema.optional(),
        ev: z.boolean().optional(),
        accessible: z.boolean().optional(),
        tandem: z.boolean().optional(),
      })
      .optional(),
  })
  .openapi('GenerateParkingSpaces');

export const GenerateSpacesResponse = z
  .object({
    codes: z.array(CodeRow),
    collisions: z.array(z.object({ code: z.string(), reason: z.string() })),
    skippedNonBasementFloors: z.array(z.string()),
    created: z.number().int().optional(),
  })
  .openapi('GenerateParkingSpacesResult');

export const PatchSpaceBody = z
  .object({
    lock: z
      .object({ reason: LockReasonSchema })
      .nullable()
      .optional()
      .openapi({ description: 'Lock with a reason; null unlocks.' }),
    unlock: z.boolean().optional(),
    attributes: z
      .object({
        covered: z.boolean().optional(),
        vehicle: VehicleSchema.optional(),
        sizeLabel: z.string().max(40).nullable().optional(),
        ev: z.boolean().optional(),
        accessible: z.boolean().optional(),
        tandem: z.boolean().optional(),
        tandemPairKey: z.string().min(1).max(40).nullable().optional(),
      })
      .optional(),
    servingTowerIds: z.array(UuidV7Schema).min(1).max(6).optional(),
    version: VersionSchema,
  })
  .openapi('PatchParkingSpace');

export const EntitlementRowSchema = z
  .object({
    scope: z.enum(['unit_type', 'unit']),
    scopeId: UuidV7Schema,
    spaces: z.number().int().min(0).max(10),
    requiresAccessible: z.boolean(),
    requiresEv: z.boolean(),
  })
  .openapi('ParkingEntitlement');
export const EntitlementsBody = z
  .object({ entitlements: z.array(EntitlementRowSchema).max(500) })
  .openapi('SetParkingEntitlements');
export const EntitlementsResponse = z
  .object({ entitlements: z.array(EntitlementRowSchema) })
  .openapi('ParkingEntitlements');

export const AllotmentSchema = z
  .object({
    id: UuidV7Schema,
    spaceUnitId: UuidV7Schema,
    unitId: UuidV7Schema,
    drawRunId: UuidV7Schema.nullable(),
    source: z.enum(['manual', 'draw', 'import', 'swap', 'transfer']),
    reason: z.string().nullable(),
    allottedAt: z.string().datetime(),
    releasedAt: z.string().datetime().nullable(),
    releaseReason: z.string().nullable(),
    version: z.number().int(),
  })
  .openapi('ParkingAllotment');
export const AllotmentsResponse = paginated('ParkingAllotments', AllotmentSchema);
export const ListAllotmentsQuery = ListParamsSchema.pick({ limit: true, cursor: true }).extend({
  activeOnly: z.enum(['true', 'false']).default('true'),
  unitId: UuidV7Schema.optional(),
});

export const CreateAllotmentBody = z
  .object({ spaceUnitId: UuidV7Schema, unitId: UuidV7Schema, reason: z.string().max(300).nullable().optional() })
  .openapi('CreateParkingAllotment');
export const ReleaseAllotmentBody = z
  .object({
    reason: z.string().min(1).max(300),
    transferToUnitId: UuidV7Schema.nullable()
      .optional()
      .openapi({ description: 'Resale transfer: the space moves to this flat in the same step.' }),
  })
  .openapi('ReleaseParkingAllotment');
export const SwapAllotmentsBody = z
  .object({
    firstAllotmentId: UuidV7Schema,
    secondAllotmentId: UuidV7Schema,
    reason: z.string().min(1).max(300),
  })
  .openapi('SwapParkingAllotments');
export const SwapAllotmentsResponse = z
  .object({ items: z.array(AllotmentSchema) })
  .openapi('SwapParkingAllotmentsResult');

export const DrawRunSchema = z
  .object({
    id: UuidV7Schema,
    status: z.enum(['previewed', 'confirmed']),
    algorithm: z.string(),
    seed: z.number().int(),
    rules: z.object({ towerIds: z.array(UuidV7Schema), excludedUnitIds: z.array(UuidV7Schema) }),
    result: z
      .record(z.unknown())
      .openapi({ description: 'Allotments, per-tower shortfalls, unmatched flats, leftover spaces and canConfirm.' }),
    excludedUnitIds: z.array(UuidV7Schema),
    createdAt: z.string().datetime(),
    confirmedAt: z.string().datetime().nullable(),
  })
  .openapi('ParkingDraw');

export const PreviewDrawBody = z
  .object({
    towerIds: z.array(UuidV7Schema).min(1).max(6),
    seed: z
      .number()
      .int()
      .min(0)
      .max(4294967295)
      .nullable()
      .optional()
      .openapi({ description: 'Omit for a fresh seed; store it to reproduce the draw (BR-PRK-06).' }),
    excludedUnitIds: z.array(UuidV7Schema).max(1000).optional(),
  })
  .openapi('PreviewParkingDraw');

export const ConfirmDrawBody = z
  .object({ excludedUnitIds: z.array(UuidV7Schema).max(1000).optional() })
  .openapi('ConfirmParkingDraw', { description: 'Flats staff exclude to clear shortfalls (BR-PRK-05).' });

/** Path params shared by the routes. */
export const RegistryParams = z.object({ propertyId: UuidV7Schema });
export const NodeParams = RegistryParams.extend({ nodeId: UuidV7Schema });
export const UnitParams = RegistryParams.extend({ unitId: UuidV7Schema });
export const UnitTypeParams = RegistryParams.extend({ unitTypeId: UuidV7Schema });
export const AllotmentParams = RegistryParams.extend({ allotmentId: UuidV7Schema });
export const DrawParams = RegistryParams.extend({ runId: UuidV7Schema });

export const ImportQuery = z.object({ dryRun: z.enum(['true', 'false']).default('false') });
