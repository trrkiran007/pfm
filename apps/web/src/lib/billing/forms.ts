/**
 * Input helpers for billing forms. Money is typed in rupees and sent as integer paise (BR-MNY-01); a percentage is
 * typed as a percentage and sent as basis points (BR-MNY-02). String arithmetic only: no float on money. These parse
 * input; they compute no amount, tax or total (API-04).
 */
import { parseRupeesToPaise } from '../money';

/** "18" -> 1800, "18.5" -> 1850, "0.01" -> 1. Null for anything outside 0 to 100 with at most two decimals. */
export function percentToBasisPoints(input: string): number | null {
  const m = /^(\d{1,3})(?:\.(\d{1,2}))?$/.exec(input.trim());
  if (!m) return null;
  const whole = Number(m[1]);
  const fraction = Number((m[2] ?? '').padEnd(2, '0'));
  const bp = whole * 100 + fraction;
  return bp <= 10000 ? bp : null;
}

/** Rupees typed by staff to integer paise. Null for blank, zero, more than two decimals or anything else. */
export function rupeesToMinor(input: string): number | null {
  const paise = parseRupeesToPaise(input);
  if (paise === null || /^0+$/.test(paise)) return null;
  return Number(paise);
}

/** Integer paise to the rupee text of a field, exact (no division). 50000 -> "500.00". */
export function minorToRupeeInput(minor: number): string {
  const digits = String(minor).padStart(3, '0');
  return `${digits.slice(0, -2)}.${digits.slice(-2)}`.replace(/^0+(?=\d\.)/, '');
}

/** HSN or SAC as typed; blank means none. */
export function hsnSacOrNull(input: string): string | null {
  const v = input.trim();
  return v === '' ? null : v;
}

export type FeePlanLineRow =
  | { kind: 'fixed'; chargeHeadId: string; amount: string }
  | { kind: 'per_area'; chargeHeadId: string; rate: string; uom: 'sqft' | 'sqm' }
  | { kind: 'per_unit_type'; chargeHeadId: string; unitTypeId: string; amount: string };

export type FeePlanLineBody =
  | { kind: 'fixed'; chargeHeadId: string; amountMinor: number }
  | { kind: 'per_area'; chargeHeadId: string; ratePerUnitMinor: number; rateUom: 'sqft' | 'sqm' }
  | { kind: 'per_unit_type'; chargeHeadId: string; unitTypeId: string; amountMinor: number };

export type BuiltLines = { ok: true; lines: FeePlanLineBody[] } | { ok: false; rowIndex: number; messageKey: string };

/** BIL-02: each row becomes its API shape with integer paise; the first bad row is named, and nothing is sent. */
export function buildFeePlanLines(rows: readonly FeePlanLineRow[]): BuiltLines {
  if (rows.length === 0) return { ok: false, rowIndex: -1, messageKey: 'billing.form.linesRequired' };
  const lines: FeePlanLineBody[] = [];
  for (const [rowIndex, row] of rows.entries()) {
    if (!row.chargeHeadId) return { ok: false, rowIndex, messageKey: 'billing.form.chargeHeadRequired' };
    if (row.kind === 'fixed') {
      const amountMinor = rupeesToMinor(row.amount);
      if (amountMinor === null) return { ok: false, rowIndex, messageKey: 'billing.form.invalidAmount' };
      lines.push({ kind: 'fixed', chargeHeadId: row.chargeHeadId, amountMinor });
    } else if (row.kind === 'per_area') {
      const ratePerUnitMinor = rupeesToMinor(row.rate);
      if (ratePerUnitMinor === null) return { ok: false, rowIndex, messageKey: 'billing.form.invalidAmount' };
      lines.push({ kind: 'per_area', chargeHeadId: row.chargeHeadId, ratePerUnitMinor, rateUom: row.uom });
    } else {
      if (!row.unitTypeId) return { ok: false, rowIndex, messageKey: 'billing.form.unitTypeRequired' };
      const amountMinor = rupeesToMinor(row.amount);
      if (amountMinor === null) return { ok: false, rowIndex, messageKey: 'billing.form.invalidAmount' };
      lines.push({ kind: 'per_unit_type', chargeHeadId: row.chargeHeadId, unitTypeId: row.unitTypeId, amountMinor });
    }
  }
  return { ok: true, lines };
}
