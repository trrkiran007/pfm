import { UuidV7Schema } from '../common';
import { z } from '../zod';
import { ReceivablesParams } from './receivables';
import { ListParamsSchema, paginated, ReadParamsSchema, VersionSchema } from './shared';

/**
 * Receivables contract, I4 slice 4: charge heads (BIL-01), fee plans with their lines (BIL-02) and the assignment of a
 * plan to a target (BIL-03). Money is integer paise (CLAUDE.md section 8, BR-MNY-01): a JSON integer no larger than
 * 2^53-1. Ids are UUID v7 in every path and body reference; no document number is accepted here (ADR-0008).
 */

export const ChargeHeadItemParams = ReceivablesParams.extend({ chargeHeadId: UuidV7Schema });
export const FeePlanItemParams = ReceivablesParams.extend({ feePlanId: UuidV7Schema });
export const FeePlanAssignmentItemParams = ReceivablesParams.extend({ assignmentId: UuidV7Schema });

const PaiseSchema = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).openapi({
  description: 'Integer paise, above zero and at most 2^53-1 (BR-MNY-01). Never a decimal.',
  example: 50000,
});

const CycleSchema = z.enum(['monthly', 'quarterly', 'half_yearly', 'yearly']).openapi({
  description: 'OQ-63: the property cycle is authoritative; a plan on another cycle is stored and reports it.',
});

/** BIL-01: a charge head. The HSN/SAC and ledger code may be absent; the domain checks their shape. */
export const CreateChargeHeadBody = z
  .object({
    name: z.string().min(1).max(100),
    taxRateBp: z
      .number()
      .int()
      .min(0)
      .max(10000)
      .openapi({ description: 'Tax rate in basis points (1800 is 18 per cent). Zero is allowed (OQ-70).' }),
    hsnSac: z.string().max(20).nullish().openapi({ description: '4 to 8 letters or digits (ASCII).' }),
    ledgerCode: z
      .string()
      .max(32)
      .nullish()
      .openapi({ description: '1 to 32 letters, digits, dots, hyphens or underscores.' }),
    allocationPriority: z
      .number()
      .int()
      .min(1)
      .max(1000)
      .openapi({ description: 'Unique among the live heads of the property; lower is allocated first.' }),
  })
  .openapi('CreateChargeHeadBody');

export const PatchChargeHeadBody = z
  .object({
    version: VersionSchema,
    name: z.string().min(1).max(100).optional(),
    taxRateBp: z.number().int().min(0).max(10000).optional(),
    hsnSac: z.string().max(20).nullish(),
    ledgerCode: z
      .string()
      .max(32)
      .nullish()
      .openapi({ description: '1 to 32 letters, digits, dots, hyphens or underscores.' }),
    allocationPriority: z.number().int().min(1).max(1000).optional(),
  })
  .openapi('PatchChargeHeadBody', { description: 'Name at least one field; a PATCH naming none is 400.' });

export const ChargeHeadView = z
  .object({
    id: UuidV7Schema,
    name: z.string(),
    taxRateBp: z.number().int(),
    hsnSac: z.string().nullable(),
    ledgerCode: z.string().nullable(),
    allocationPriority: z.number().int(),
    version: z.number().int(),
  })
  .openapi('ChargeHeadView');

export const ChargeHeadList = paginated('ChargeHeadList', ChargeHeadView);

/** BIL-02: a line is a fixed amount, a rate per unit area (paise per area unit), or an amount for one unit type. */
export const FeePlanLineBody = z
  .discriminatedUnion('kind', [
    z.object({ kind: z.literal('fixed'), chargeHeadId: UuidV7Schema, amountMinor: PaiseSchema }),
    z.object({
      kind: z.literal('per_area'),
      chargeHeadId: UuidV7Schema,
      ratePerUnitMinor: PaiseSchema.openapi({ description: 'Paise per area unit of rateUom.' }),
      rateUom: z.enum(['sqft', 'sqm']),
    }),
    z.object({
      kind: z.literal('per_unit_type'),
      chargeHeadId: UuidV7Schema,
      unitTypeId: UuidV7Schema,
      amountMinor: PaiseSchema,
    }),
  ])
  .openapi('FeePlanLineBody');

export const CreateFeePlanBody = z
  .object({
    name: z.string().min(1).max(100),
    cycle: CycleSchema,
    lines: z.array(FeePlanLineBody).min(1).max(50),
  })
  .openapi('CreateFeePlanBody');

export const PatchFeePlanBody = z
  .object({
    version: VersionSchema,
    name: z.string().min(1).max(100).optional(),
    cycle: CycleSchema.optional(),
    lines: z
      .array(FeePlanLineBody)
      .min(1)
      .max(50)
      .optional()
      .openapi({ description: 'Replaces every live line; the replaced lines stay on record.' }),
  })
  .openapi('PatchFeePlanBody', { description: 'Name at least one field; a PATCH naming none is 400.' });

export const FeePlanLineView = z
  .object({
    currency: z
      .literal('INR')
      .openapi({ description: 'The currency of the paise amounts (INR for every property in MVP).' }),
    id: UuidV7Schema,
    sortOrder: z.number().int(),
    kind: z.enum(['fixed', 'per_area', 'per_unit_type']),
    chargeHeadId: UuidV7Schema,
    amountMinor: z.number().int().nullable(),
    ratePerUnitMinor: z.number().int().nullable(),
    rateUom: z.enum(['sqft', 'sqm']).nullable(),
    unitTypeId: UuidV7Schema.nullable(),
  })
  .openapi('FeePlanLineView');

export const FeePlanView = z
  .object({
    currency: z.literal('INR').openapi({ description: 'The currency of the paise amounts on the lines (INR).' }),
    id: UuidV7Schema,
    name: z.string(),
    cycle: CycleSchema,
    version: z.number().int(),
    cycleMatchesProperty: z
      .boolean()
      .openapi({ description: 'OQ-63: false when the plan cycle is not the property cycle.' }),
    lines: z
      .array(FeePlanLineView)
      .optional()
      .openapi({ description: 'Always present on a read; on a list only with include=lines.' }),
  })
  .openapi('FeePlanView');

export const FeePlanList = paginated('FeePlanList', FeePlanView);

/** C2: the include parameter names what it embeds on a fee plan read or list. */
const PlanInclude = z.string().max(200).optional().openapi({
  description:
    'Comma-separated related records to embed. `lines` embeds the fee plan lines (on the list, lines are omitted without include=lines).',
});

export const FeePlanListQuery = ListParamsSchema.extend({ cycle: CycleSchema.optional(), include: PlanInclude });
export const FeePlanReadQuery = ReadParamsSchema.extend({ include: PlanInclude });

/** BIL-03: the target a plan is assigned to. The property default for members targets the property itself (OQ-64). */
export const AssignmentTargetType = z.enum(['unit', 'structure_node', 'unit_type', 'member', 'property_members']);

export const CreateFeePlanAssignmentBody = z
  .object({
    feePlanId: UuidV7Schema,
    targetType: AssignmentTargetType,
    targetId: UuidV7Schema,
  })
  .openapi('CreateFeePlanAssignmentBody');

export const FeePlanAssignmentView = z
  .object({
    id: UuidV7Schema,
    feePlanId: UuidV7Schema,
    targetType: AssignmentTargetType,
    targetId: UuidV7Schema,
    version: z.number().int(),
  })
  .openapi('FeePlanAssignmentView');

export const FeePlanAssignmentList = paginated('FeePlanAssignmentList', FeePlanAssignmentView);

export const FeePlanAssignmentListQuery = ListParamsSchema.extend({
  targetType: AssignmentTargetType.optional(),
  feePlanId: UuidV7Schema.optional(),
});
