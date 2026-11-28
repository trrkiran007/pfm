import { UuidSchema } from '../common';
import { z } from '../zod';

/**
 * I5 slice 9 (RCT-07, ADR-0006; Q-12 behind rct.duplicate_reprint): the events of a duplicate receipt copy, registered apart from
 * the committed lists (additive only). Ids and the kind only: never a number, a name or a key.
 */
export const RECEIPT_REPRINT_REQUESTED_V1 = 'receivables.receipt.reprint-requested.v1';
export const RECEIPT_REPRINT_RENDERED_V1 = 'receivables.receipt.reprint-rendered.v1';

const CopyPayload = z
  .object({
    reprintId: UuidSchema,
    receiptId: UuidSchema,
    /** A re-print is collected by staff; a re-send goes to the payer through the notification port. */
    kind: z.enum(['print', 'resend']),
  })
  .strict();

/** Staff asked for a copy; the worker renders it from the receipt's persisted facts, marked "Duplicate". */
export const ReceiptReprintRequestedPayloadSchema = CopyPayload;
/** The copy was rendered under its own key; the notifier delivers a re-send. */
export const ReceiptReprintRenderedPayloadSchema = CopyPayload;
export type ReceiptReprintPayload = z.infer<typeof CopyPayload>;

export const RECEIPT_COPY_EVENT_SCHEMAS = {
  [RECEIPT_REPRINT_REQUESTED_V1]: ReceiptReprintRequestedPayloadSchema,
  [RECEIPT_REPRINT_RENDERED_V1]: ReceiptReprintRenderedPayloadSchema,
} as const;

/**
 * I5 slice 9 fix (PAY-11, coordinator default C6, NFR-13): a settlement import with a flagged outcome, written in the import's
 * transaction; its consumer raises the unmatched alert once (inbox), so a crash cannot lose it. Ids and counts only.
 */
export const SETTLEMENT_UNMATCHED_V1 = 'receivables.settlement.unmatched.v1';

const Count = z.number().int().min(0);
export const SettlementUnmatchedPayloadSchema = z
  .object({
    importId: UuidSchema,
    collectingEntityId: UuidSchema,
    flagged: z.number().int().min(1),
    counts: z
      .object({ amountMismatch: Count, unknown: Count, missing: Count, duplicateLine: Count, nonPaymentEntry: Count })
      .strict(),
  })
  .strict();
export type SettlementUnmatchedPayload = z.infer<typeof SettlementUnmatchedPayloadSchema>;

export const SETTLEMENT_ALERT_EVENT_SCHEMAS = {
  [SETTLEMENT_UNMATCHED_V1]: SettlementUnmatchedPayloadSchema,
} as const;
