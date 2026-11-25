/**
 * BIL-08: the bulk ad-hoc run body, built from the screen's rows. Pure input parsing: money is typed in rupees and sent as
 * integer paise (BR-MNY-01); no amount, tax or total is computed here (API-04). The server enforces the limits again.
 */
import { rupeesToMinor } from './forms';

export const BULK_MAX_TARGETS = 5000;
export const BULK_MAX_LINES = 50;

export type BulkTargetKind = 'unit' | 'member';

/** One bulk line as the screen holds it: a charge head, an amount in rupees, an optional description. */
export interface BulkLineRow {
  chargeHeadId: string;
  amount: string;
  description: string;
}

export interface AdHocPreviewBody {
  kind: 'ad_hoc';
  targets: Array<{ kind: BulkTargetKind; id: string }>;
  lines: Array<{ chargeHeadId: string; amountMinor: number; description?: string }>;
}

export type BuiltBulkBody = { ok: true; body: AdHocPreviewBody } | { ok: false; messageKey: string };

/** BIL-08: the preview body of a bulk ad-hoc run. The first problem is named by its message key and nothing is sent. */
export function buildBulkAdHocBody(
  kind: BulkTargetKind,
  targetIds: readonly string[],
  rows: readonly BulkLineRow[],
): BuiltBulkBody {
  if (targetIds.length === 0) return { ok: false, messageKey: 'billing.bulk.targetsRequired' };
  if (targetIds.length > BULK_MAX_TARGETS) return { ok: false, messageKey: 'billing.bulk.tooManyTargets' };
  if (new Set(targetIds).size !== targetIds.length) return { ok: false, messageKey: 'billing.bulk.duplicateTarget' };
  if (rows.length === 0) return { ok: false, messageKey: 'billing.form.linesRequired' };
  if (rows.length > BULK_MAX_LINES) return { ok: false, messageKey: 'billing.bulk.tooManyLines' };
  const heads = new Set<string>();
  const lines: AdHocPreviewBody['lines'] = [];
  for (const row of rows) {
    if (!row.chargeHeadId) return { ok: false, messageKey: 'billing.form.chargeHeadRequired' };
    if (heads.has(row.chargeHeadId)) return { ok: false, messageKey: 'billing.bulk.duplicateHead' };
    heads.add(row.chargeHeadId);
    const amountMinor = rupeesToMinor(row.amount);
    if (amountMinor === null) return { ok: false, messageKey: 'billing.form.invalidAmount' };
    const description = row.description.trim();
    lines.push(
      description
        ? { chargeHeadId: row.chargeHeadId, amountMinor, description }
        : { chargeHeadId: row.chargeHeadId, amountMinor },
    );
  }
  return {
    ok: true,
    body: { kind: 'ad_hoc', targets: targetIds.map((id) => ({ kind, id })), lines },
  };
}
