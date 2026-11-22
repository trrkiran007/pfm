/** Event types of the receivables context (ADR-0006, CLAUDE.md section 9). Payloads carry ids, dates and states only. */
export const COLLECTING_ENTITY_CHANGED = 'receivables.collecting-entity.changed.v1';

/** Change kinds carried by `collecting-entity.changed.v1`. */
export type CollectingEntityChange = 'created' | 'scheduled' | 'updated' | 'cancelled';

export interface CollectingEntityChangedPayload extends Record<string, unknown> {
  readonly collectingEntityId: string;
  readonly change: CollectingEntityChange;
  readonly effectiveFrom: string;
  readonly effectiveTo: string | null;
}
