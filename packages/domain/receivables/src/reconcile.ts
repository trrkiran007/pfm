/**
 * R-01 (pure): the checks of the nightly reconciliation. A check only reports; nothing here corrects a value (CLAUDE.md
 * section 7: a mismatch alerts and is never auto-corrected).
 */
export type SeriesFinding =
  | { readonly kind: 'series_gap'; readonly missing: number }
  | { readonly kind: 'series_duplicate'; readonly sequenceNo: number }
  | { readonly kind: 'series_next_number'; readonly expected: number; readonly actual: number };

/**
 * The sequence numbers of a series (the numbers of its issued documents, cancelled ones included) against its next number.
 * Numbers start at 1; the next number must be the last number plus one (BR-MNY-05).
 */
export function seriesFindings(sequenceNos: readonly number[], nextNumber: number): SeriesFinding[] {
  const sorted = [...sequenceNos].sort((a, b) => a - b);
  const findings: SeriesFinding[] = [];
  let previous = 0;
  for (const n of sorted) {
    if (n === previous) {
      // Each duplicated value is reported once, however many times it repeats.
      if (findings.every((f) => f.kind !== 'series_duplicate' || f.sequenceNo !== n))
        findings.push({ kind: 'series_duplicate', sequenceNo: n });
      continue;
    }
    for (let missing = previous + 1; missing < n; missing++) findings.push({ kind: 'series_gap', missing });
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
