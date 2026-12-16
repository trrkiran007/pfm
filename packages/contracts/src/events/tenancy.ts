import { z } from '../zod';

/**
 * Tenancy's `tenancy.property.updated.v1`, written by every property update in the transaction of the change (the timezone among
 * the fields). I7 slice 8 fix (R57): Communications consumes it to move quiet-hours holds to the end in the property's current
 * zone. The payload Tenancy writes today (version and status) is described here for its consumers, parsed leniently: keys a later
 * additive change brings are ignored.
 */
export const TENANCY_PROPERTY_UPDATED_V1 = 'tenancy.property.updated.v1';
export const PropertyUpdatedPayloadSchema = z
  .object({
    version: z.number().int().min(0),
    status: z.string().max(40),
  })
  .passthrough();
export type PropertyUpdatedPayload = z.infer<typeof PropertyUpdatedPayloadSchema>;
