/**
 * I5 slice 9 (PAY-11, OQ-99, BR-MNY-01, NFR-13): matching a gateway settlement report to our captured online payments. Pure and
 * integer only (bigint paise). A `payment` line is matched by its gateway payment id; its gross amount is compared with what we
 * ordered (the payment's amount plus any convenience fee the payer bore, PAY-09). Lines of other types are ignored; our payments
 * that no line names are missing. Nothing here changes a payment: the caller records the outcomes and alerts on the flagged ones,
 * and never corrects anything automatically.
 */

export const SETTLEMENT_OUTCOMES = [
  'matched',
  'amount_mismatch',
  'unknown',
  'missing',
  'duplicate_line',
  'ignored',
] as const;
export type SettlementOutcome = (typeof SETTLEMENT_OUTCOMES)[number];

/** NFR-13: the outcomes that are flagged for staff and alerted. */
export const FLAGGED_SETTLEMENT_OUTCOMES = ['amount_mismatch', 'unknown', 'missing', 'duplicate_line'] as const;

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

/** PAY-11: the outcome of every line, in file order, then every payment of ours no line named. */
export function matchSettlement(input: {
  readonly lines: readonly SettlementLine[];
  readonly payments: readonly SettlementPayment[];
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
      results.push({ ...base, paymentId: null, outcome: 'ignored', expectedMinor: null });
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
  for (const p of input.payments)
    if (!seen.has(p.gatewayPaymentId))
      results.push({
        lineNo: null,
        gatewayPaymentId: p.gatewayPaymentId,
        paymentId: p.paymentId,
        outcome: 'missing',
        reportedMinor: null,
        expectedMinor: p.expectedMinor,
      });
  const counts = Object.fromEntries(SETTLEMENT_OUTCOMES.map((o) => [o, 0])) as Record<SettlementOutcome, number>;
  for (const r of results) counts[r.outcome] += 1;
  const flagged = FLAGGED_SETTLEMENT_OUTCOMES.reduce((sum, o) => sum + counts[o], 0);
  return { results, counts, flagged };
}
