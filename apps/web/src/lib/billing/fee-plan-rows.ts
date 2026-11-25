/**
 * The fee-plan line editor's rows. Pure: rows hold what staff typed (rupees as text); conversion to the API shapes goes
 * through forms.ts, which sends integer paise. A stored line loads back as the same rupee text (no float math).
 */
import { buildFeePlanLines, minorToRupeeInput, type BuiltLines, type FeePlanLineRow } from './forms';

export interface LineDraft {
  kind: 'fixed' | 'per_area' | 'per_unit_type';
  chargeHeadId: string;
  unitTypeId: string;
  /** Rupees for fixed and per-unit-type lines, rupees per unit of area for per-area lines. */
  amount: string;
  uom: 'sqft' | 'sqm';
}

export function blankLineDraft(): LineDraft {
  return { kind: 'fixed', chargeHeadId: '', unitTypeId: '', amount: '', uom: 'sqft' };
}

/** A stored line as the API returns it (only the fields the editor reads). */
export interface StoredLine {
  kind: 'fixed' | 'per_area' | 'per_unit_type';
  chargeHeadId: string;
  amountMinor: number | null;
  ratePerUnitMinor: number | null;
  rateUom: string | null;
  unitTypeId: string | null;
}

export function draftsFromLines(lines: readonly StoredLine[]): LineDraft[] {
  return lines.map((line) => {
    const uom: LineDraft['uom'] = line.rateUom === 'sqm' ? 'sqm' : 'sqft';
    if (line.kind === 'per_area') {
      return {
        kind: 'per_area',
        chargeHeadId: line.chargeHeadId,
        unitTypeId: '',
        amount: minorToRupeeInput(line.ratePerUnitMinor ?? 0),
        uom,
      };
    }
    return {
      kind: line.kind,
      chargeHeadId: line.chargeHeadId,
      unitTypeId: line.unitTypeId ?? '',
      amount: minorToRupeeInput(line.amountMinor ?? 0),
      uom,
    };
  });
}

function toRow(draft: LineDraft): FeePlanLineRow {
  if (draft.kind === 'per_area') {
    return { kind: 'per_area', chargeHeadId: draft.chargeHeadId, rate: draft.amount, uom: draft.uom };
  }
  if (draft.kind === 'per_unit_type') {
    return {
      kind: 'per_unit_type',
      chargeHeadId: draft.chargeHeadId,
      unitTypeId: draft.unitTypeId,
      amount: draft.amount,
    };
  }
  return { kind: 'fixed', chargeHeadId: draft.chargeHeadId, amount: draft.amount };
}

/** BIL-02: the drafts as the API's lines, or the first bad row named. */
export function buildPlanLines(drafts: readonly LineDraft[]): BuiltLines {
  return buildFeePlanLines(drafts.map(toRow));
}
