import { z } from '../zod';
import { UuidSchema } from '../common';

/**
 * I5 slice 6 (RCT-01, RCT-05, OQ-12, OQ-108; ADR-0006, CLAUDE.md sections 9 and 10): a receipt's PDF was rendered for one
 * version of the receipt and stored. Written in the transaction that records the render, so the delivery to the payer leaves
 * through the outbox (no dual write). Ids, the state rendered and the versions only: never a number, a name, a storage key, a
 * signed link or the verification token. Producers and tests parse strictly; a consumer parses leniently (OQ-128).
 */
export const RECEIPT_RENDERED_V1 = 'receivables.receipt.rendered.v1';

export const ReceiptRenderedPayloadSchema = z
  .object({
    receiptId: UuidSchema,
    paymentId: UuidSchema,
    accountId: UuidSchema,
    /** The receipt state the PDF shows (provisional, issued or cancelled). */
    state: z.enum(['provisional', 'issued', 'cancelled']),
    /** The receipt row's version the PDF shows (OQ-128): a consumer drops one older than the last it delivered. */
    receiptVersion: z.number().int().min(1),
    /** RCT-04 / OQ-100: the document template version printed, or null when the property had none when it was issued. */
    templateVersion: z.number().int().min(1).nullable(),
  })
  .strict();
export type ReceiptRenderedPayload = z.infer<typeof ReceiptRenderedPayloadSchema>;

/** I5 slice 6: the receipt document events (ADR-0006), registered apart from the committed lists. */
export const RECEIPT_DOCUMENT_EVENT_SCHEMAS = {
  [RECEIPT_RENDERED_V1]: ReceiptRenderedPayloadSchema,
} as const;
