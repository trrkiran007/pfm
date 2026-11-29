import { addDays, type LocalDate } from '@propsquare/shared-kernel';

/**
 * I5 slice 9 (PAY-11, OQ-99, BR-MNY-01, NFR-13): matching a gateway settlement report to our captured online payments. Pure and
 * integer only (bigint paise). A `payment` line is matched by its gateway payment id; its gross amount is compared with what we
 * ordered (the payment's amount plus any convenience fee the payer bore, PAY-09). Our payments that no line names are missing.
 * Nothing here changes a payment: the caller records the outcomes and alerts on the flagged ones, and never corrects anything
 * automatically.
 *
 * Fix pass (owner rulings 2026-11-29): R6, the import period means settlement days; a capture of day C settles on C + lag (a
 * stored per-property lag, default 5 days, R9), so an unnamed payment captured after (periodTo - lag) is `awaiting_settlement`
 * (neither flagged nor alerted) and only an older one is `missing`. R7, only `payment` lines are matched; `settlement` and
 * `transfer` totals pass (`ignored`); every other line (refund, adjustment, dispute, chargeback, or a type the gateway adds
 * later) is `non_payment_entry`, flagged and alerted.
 */

export const SETTLEMENT_OUTCOMES = [
  'matched',
  'amount_mismatch',
  'unknown',
  'missing',
  'duplicate_line',
  'ignored',
  // I5 slice 9 fix (R6, R7): appended.
  'awaiting_settlement',
  'non_payment_entry',
] as const;
export type SettlementOutcome = (typeof SETTLEMENT_OUTCOMES)[number];

/** NFR-13: the outcomes that are flagged for staff and alerted. */
export const FLAGGED_SETTLEMENT_OUTCOMES = [
  'amount_mismatch',
  'unknown',
  'missing',
  'duplicate_line',
  'non_payment_entry',
] as const;

/** R7: the report's total lines that pass unmatched and unflagged (a settlement or transfer total). */
export const PASSING_SETTLEMENT_ENTRY_TYPES = ['settlement', 'transfer'] as const;

/**
 * R6: the settlement lag of a property when none is stored, and the largest accepted. R9 (2026-11-29): 5 calendar days, since
 * Razorpay's standard T+3 counts working days (migration 0089 sets the same column default).
 */
export const DEFAULT_SETTLEMENT_LAG_DAYS = 5;
export const MAX_SETTLEMENT_LAG_DAYS = 30;

export const isSettlementLagDays = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= MAX_SETTLEMENT_LAG_DAYS;

/**
 * R6: the captures a report of settlement days [periodFrom, periodTo] should name, for a lag of `lagDays`: the captures from
 * (periodFrom - lag) to (periodTo - lag); the captures from `awaitingFrom` (periodTo - lag + 1) to periodTo settle after the
 * period and are awaiting. `capturedTo` is periodTo: those later captures are read so they can be shown as awaiting.
 */
export function settlementWindow(
  periodFrom: LocalDate,
  periodTo: LocalDate,
  lagDays: number,
): { readonly capturedFrom: LocalDate; readonly capturedTo: LocalDate; readonly awaitingFrom: LocalDate } {
  if (!isSettlementLagDays(lagDays))
    throw new RangeError(`the settlement lag must be 0 to ${MAX_SETTLEMENT_LAG_DAYS} days`);
  return {
    capturedFrom: addDays(periodFrom, -lagDays),
    capturedTo: periodTo,
    awaitingFrom: addDays(periodTo, 1 - lagDays),
  };
}

/** One parsed line of the report (the parser lives in infrastructure). */
export interface SettlementLine {
  /** The 1-based row of the line in the file. */
  readonly lineNo: number;
  /** The report's entry type (Razorpay `type`: payment, refund, adjustment, transfer, ...). */
  readonly type: string;
  readonly gatewayPaymentId: string | null;
  /** The gross amount captured, paise. */
  readonly amountMinor: bigint;
  /** The gateway's fee and the tax on it, paise (recorded, not matched). */
  readonly feeMinor: bigint;
  readonly taxMinor: bigint;
}

/** One of our captured online payments the report should name. */
export interface SettlementPayment {
  readonly paymentId: string;
  readonly gatewayPaymentId: string;
  /** The order amount: the payment's amount plus the payer-borne convenience fee (PAY-09). */
  readonly expectedMinor: bigint;
  /** R6: the property-local day of the capture (decides awaiting against `awaitingFrom`). */
  readonly capturedOn?: LocalDate;
}

export interface SettlementMatch {
  readonly lineNo: number | null;
  readonly gatewayPaymentId: string | null;
  readonly paymentId: string | null;
  readonly outcome: SettlementOutcome;
  readonly reportedMinor: bigint | null;
  readonly expectedMinor: bigint | null;
}

export interface SettlementMatching {
  readonly results: readonly SettlementMatch[];
  readonly counts: Readonly<Record<SettlementOutcome, number>>;
  readonly flagged: number;
}

function money(name: string, v: unknown): bigint {
  if (typeof v !== 'bigint') throw new TypeError(`${name} must be a bigint of paise (BR-MNY-01)`);
  return v;
}

/**
 * PAY-11: the outcome of every line, in file order, then every payment of ours no line named (R6: awaiting when captured on or
 * after `awaitingFrom`, otherwise missing; without a boundary every unnamed payment is missing).
 */
export function matchSettlement(input: {
  readonly lines: readonly SettlementLine[];
  readonly payments: readonly SettlementPayment[];
  readonly awaitingFrom?: LocalDate | null;
}): SettlementMatching {
  const ours = new Map<string, SettlementPayment>();
  for (const p of input.payments) {
    money('expectedMinor', p.expectedMinor);
    ours.set(p.gatewayPaymentId, p);
  }
  const seen = new Set<string>();
  const results: SettlementMatch[] = [];
  for (const l of input.lines) {
    const reported = money('amountMinor', l.amountMinor);
    money('feeMinor', l.feeMinor);
    money('taxMinor', l.taxMinor);
    const base = { lineNo: l.lineNo, gatewayPaymentId: l.gatewayPaymentId, reportedMinor: reported };
    if (l.type !== 'payment') {
      const passes = (PASSING_SETTLEMENT_ENTRY_TYPES as readonly string[]).includes(l.type);
      results.push({
        ...base,
        paymentId: null,
        outcome: passes ? 'ignored' : 'non_payment_entry',
        expectedMinor: null,
      });
      continue;
    }
    const id = l.gatewayPaymentId;
    const mine = id === null ? undefined : ours.get(id);
    if (id !== null && seen.has(id)) {
      results.push({
        ...base,
        paymentId: mine?.paymentId ?? null,
        outcome: 'duplicate_line',
        expectedMinor: mine?.expectedMinor ?? null,
      });
      continue;
    }
    if (id !== null) seen.add(id);
    if (!mine) {
      results.push({ ...base, paymentId: null, outcome: 'unknown', expectedMinor: null });
      continue;
    }
    results.push({
      ...base,
      paymentId: mine.paymentId,
      outcome: mine.expectedMinor === reported ? 'matched' : 'amount_mismatch',
      expectedMinor: mine.expectedMinor,
    });
  }
  const awaitingFrom = input.awaitingFrom ?? null;
  const awaiting = (p: SettlementPayment) =>
    awaitingFrom !== null && p.capturedOn !== undefined && p.capturedOn >= awaitingFrom;
  for (const p of input.payments)
    if (!seen.has(p.gatewayPaymentId))
      results.push({
        lineNo: null,
        gatewayPaymentId: p.gatewayPaymentId,
        paymentId: p.paymentId,
        outcome: awaiting(p) ? 'awaiting_settlement' : 'missing',
        reportedMinor: null,
        expectedMinor: p.expectedMinor,
      });
  const counts = Object.fromEntries(SETTLEMENT_OUTCOMES.map((o) => [o, 0])) as Record<SettlementOutcome, number>;
  for (const r of results) counts[r.outcome] += 1;
  const flagged = FLAGGED_SETTLEMENT_OUTCOMES.reduce((sum, o) => sum + counts[o], 0);
  return { results, counts, flagged };
}
