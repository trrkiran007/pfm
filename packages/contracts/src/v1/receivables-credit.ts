import { ReadParamsSchema } from './shared';
import { UuidV7Schema } from '../common';
import { z } from '../zod';
import { ReceivablesParams } from './receivables';

/**
 * Receivables contract, I4 slice 3: the reversal of a credit application (OQ-62, BR-BIL-08) and the opening-balance
 * import (BIL-11, OQ-02, OQ-74). Amounts are integer paise (BR-MNY-01). The import file is CSV, never JSON. No document
 * number is a path, lookup key or body field here (ADR-0008); a row result names a row, a field, a stable code and ids.
 */

export const CreditItemParams = ReceivablesParams.extend({ applicationId: UuidV7Schema });

/** OQ-62: the reason is kept in the audit as its length only (ADR-0014); it is required. */
export const ReverseCreditBody = z
  .object({ reason: z.string().trim().min(1).max(300) })
  .strict()
  .openapi('ReverseCredit');

export const CreditApplicationView = z
  .object({
    id: UuidV7Schema,
    accountId: UuidV7Schema,
    lotId: UuidV7Schema,
    invoiceId: UuidV7Schema,
    reversesId: UuidV7Schema.nullable(),
    amountMinor: z.number().int(),
    createdAt: z.string().openapi({ format: 'date-time' }),
  })
  .openapi('CreditApplication');

export const LotItemParams = ReceivablesParams.extend({ lotId: UuidV7Schema });

/** OQ-74 / OQ-62: the reason is kept in the audit as its length only (ADR-0014); it is required. */
export const ReverseLotBody = z
  .object({ reason: z.string().trim().min(1).max(300) })
  .strict()
  .openapi('ReverseLot');

/** OQ-74: the opening advance returned to its account, in the ledger's sign. */
export const LotReversalView = z
  .object({
    id: UuidV7Schema,
    accountId: UuidV7Schema,
    lotId: UuidV7Schema,
    amountMinor: z.number().int(),
    createdAt: z.string().openapi({ format: 'date-time' }),
  })
  .openapi('LotReversal');

export const OpeningImportItemParams = ReceivablesParams.extend({ importId: UuidV7Schema });

/**
 * m3 / API-08 / R4: the row results are left out unless `include=rows` asks for them. Any other include value is ignored,
 * as the sibling invoice reads ignore unknown values (the read is not refused for a name it does not offer).
 */
export const OpeningImportReadQuery = ReadParamsSchema.extend({
  include: z
    .string()
    .max(200)
    .optional()
    .openapi({
      description: 'API-08: `rows` embeds the row results; they are left out by default. Other values are ignored.',
    }),
});

/** BIL-11: `dryRun=true` validates and writes nothing but the import record; a commit needs an Idempotency-Key. */
export const OpeningImportQuery = z.object({ dryRun: z.enum(['true', 'false']).default('false') });

/** R1 / D1: `row` is the data-row number (the header not counted); `line` is the physical line of the row in the file. */
export const OpeningRowView = z
  .object({
    row: z.number().int(),
    line: z.number().int(),
    status: z.enum(['valid', 'loaded', 'rejected']),
    kind: z.enum(['due', 'advance']).optional(),
    field: z.string().optional(),
    code: z.string().optional(),
    invoiceId: UuidV7Schema.optional(),
    creditLotId: UuidV7Schema.optional(),
  })
  .openapi('OpeningRow');

export const OpeningImportView = z
  .object({
    id: UuidV7Schema,
    mode: z.enum(['dry_run', 'commit']),
    businessDate: z.string().openapi({ format: 'date' }),
    rowCount: z.number().int(),
    loadedCount: z.number().int(),
    rejectedCount: z.number().int(),
    loadedTotalMinor: z.number().int(),
    createdAt: z.string().openapi({ format: 'date-time' }),
    rows: z.array(OpeningRowView).optional(),
  })
  .openapi('OpeningImport');
