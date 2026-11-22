import { z } from '../zod';
import { UuidSchema } from '../common';

/**
 * Payload schemas of the receivables context's outbox events (ADR-0006, CLAUDE.md sections 9 and 10). Identifiers, dates
 * and states only: no names, bank details, tax registrations or document numbers (ADR-0008, ADR-0014). Changes are
 * additive; a breaking change is a new `v<n>`.
 */

const LocalDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'must be a calendar date YYYY-MM-DD')
  .refine((v) => {
    const [y, m, d] = v.split('-').map(Number) as [number, number, number];
    const t = new Date(Date.UTC(y, m - 1, d));
    return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
  }, 'must be a real calendar date');

/** collecting-entity.changed.v1: created, scheduled (a change for the next local day), updated or cancelled (OQ-67). */
export const CollectingEntityChangedPayloadSchema = z.object({
  collectingEntityId: UuidSchema,
  change: z.enum(['created', 'scheduled', 'updated', 'cancelled']),
  effectiveFrom: LocalDate,
  effectiveTo: LocalDate.nullable(),
});
export type CollectingEntityChangedPayload = z.infer<typeof CollectingEntityChangedPayloadSchema>;

export const COLLECTING_ENTITY_CHANGED_V1 = 'receivables.collecting-entity.changed.v1';

/** Every receivables event type with its payload schema; the worker parses each payload before a consumer acts on it. */
export const RECEIVABLES_EVENT_SCHEMAS = {
  [COLLECTING_ENTITY_CHANGED_V1]: CollectingEntityChangedPayloadSchema,
} as const;
