/**
 * R-01 (pure): the checks of the nightly reconciliation. A check only reports; nothing here corrects a value (CLAUDE.md
 * section 7: a mismatch alerts and is never auto-corrected).
 */
export type SeriesFinding =
  | { readonly kind: 'series_gap'; readonly missing: number; readonly through?: number }
  | { readonly kind: 'series_duplicate'; readonly sequenceNo: number }
  | { readonly kind: 'series_next_number'; readonly expected: number; readonly actual: number };

/**
 * The sequence numbers of a series (the numbers of its issued documents, cancelled ones included) against its next number.
 * The series starts at `startNumber` (M1: its configured start, 1 when opened); the next number must be the highest number
 * issued plus one, or the start when nothing is issued (BR-MNY-05). A gap is one finding for each run of missing numbers:
 * `missing` is its first number and `through` its last, present only when the run is longer than one number. A number
 * below the start is not part of the series and is not counted.
 */
export function seriesFindings(
  sequenceNos: readonly number[],
  nextNumber: number,
  startNumber = 1,
): SeriesFinding[] {
  const sorted = [...sequenceNos].sort((a, b) => a - b);
  const findings: SeriesFinding[] = [];
  let previous = startNumber - 1;
  for (const n of sorted) {
    if (n < startNumber) continue;
    if (n === previous) {
      // Each duplicated value is reported once, however many times it repeats.
      if (findings.every((f) => f.kind !== 'series_duplicate' || f.sequenceNo !== n))
        findings.push({ kind: 'series_duplicate', sequenceNo: n });
      continue;
    }
    if (n > previous + 1) {
      const missing = previous + 1;
      const through = n - 1;
      findings.push(through > missing ? { kind: 'series_gap', missing, through } : { kind: 'series_gap', missing });
    }
    previous = n;
  }
  const expected = previous + 1;
  if (nextNumber !== expected) findings.push({ kind: 'series_next_number', expected, actual: nextNumber });
  return findings;
}

/** BR-MNY-04: a cached balance (or advance) against the value recomputed from the ledger; null when they agree. */
export function balanceFinding(
  cached: bigint,
  recomputed: bigint,
): { readonly kind: 'balance_mismatch'; readonly expected: string; readonly actual: string } | null {
  if (cached === recomputed) return null;
  return { kind: 'balance_mismatch', expected: recomputed.toString(), actual: cached.toString() };
}
