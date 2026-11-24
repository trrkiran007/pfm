import {
  compareLocalDate,
  daysBetween,
  domainError,
  err,
  ok,
  type DomainError,
  type LocalDate,
  type Result,
} from '@propsquare/shared-kernel';
import type { LedgerEntryType } from './ledger';

/**
 * BIL-13: a statement is the ledger of one account between two property-local dates. Pure and deterministic: the rows are
 * the ledger rows of the account in sequence order, and every balance is either read from a row or recomputed from the
 * rows before it (BR-MNY-04). A cached or tampered balance refuses the statement; it is never repaired here.
 */

/** BIL-13 bounded range: at most 366 days, both ends inclusive. A longer range is refused (INVALID_STATE). */
export const MAX_STATEMENT_DAYS = 366;

/** One ledger row as read for a statement. `businessDate` is the property-local date given by the writer (BR-MNY-06). */
export interface StatementEntry {
  readonly seq: number;
  readonly businessDate: LocalDate;
  readonly entryType: LedgerEntryType;
  readonly balanceDelta: bigint;
  readonly advanceDelta: bigint;
  readonly balanceAfter: bigint;
  readonly advanceAfter: bigint;
  readonly refType: string;
  readonly refId: string;
}

export interface StatementBalances {
  readonly balance: bigint;
  readonly advance: bigint;
}

export interface StatementLine extends StatementEntry {
  readonly runningBalance: bigint;
  readonly runningAdvance: bigint;
}

export interface Statement {
  readonly from: LocalDate;
  readonly to: LocalDate;
  /** The position after the last row dated before `from` (zero when there is none). */
  readonly opening: StatementBalances;
  /** The rows dated from `from` to `to` inclusive, in ledger order. */
  readonly lines: readonly StatementLine[];
  /** The position after the last row dated on or before `to` (zero when there is none). */
  readonly closing: StatementBalances;
}

const ZERO: StatementBalances = { balance: 0n, advance: 0n };

/**
 * `entries` must be the account's whole ledger (every row, not only the range), so the opening position is recomputed
 * from the rows before `from`. Rows are taken in sequence order whatever order the caller gives.
 */
export function buildStatement(input: {
  readonly from: LocalDate;
  readonly to: LocalDate;
  readonly entries: readonly StatementEntry[];
}): Result<Statement, DomainError> {
  const { from, to } = input;
  if (compareLocalDate(from, to) > 0)
    return err(domainError('INVALID_STATE', 'The statement starts after it ends (BIL-13)'));
  if (daysBetween(from, to) + 1 > MAX_STATEMENT_DAYS)
    return err(
      domainError('INVALID_STATE', `A statement covers at most ${MAX_STATEMENT_DAYS} days (BIL-13)`, [
        { maxDays: MAX_STATEMENT_DAYS },
      ]),
    );

  const rows = [...input.entries].sort((a, b) => a.seq - b.seq);

  // BR-MNY-04: every cached balance must equal the running recomputation; the statement is refused at the first
  // disagreement and nothing is repaired here.
  let balance = 0n;
  let advance = 0n;
  const after: StatementBalances[] = [];
  for (const row of rows) {
    balance += row.balanceDelta;
    advance += row.advanceDelta;
    if (balance < 0n || advance < 0n || balance !== row.balanceAfter || advance !== row.advanceAfter)
      return err(
        domainError('INVALID_STATE', 'A ledger row disagrees with the recomputed balance (BR-MNY-04)', [
          { seq: row.seq },
        ]),
      );
    after.push({ balance, advance });
  }

  // The opening position is the one after the last row before `from`; the closing one after the last row up to `to`.
  let opening: StatementBalances = ZERO;
  let closing: StatementBalances = ZERO;
  const lines: StatementLine[] = [];
  rows.forEach((row, i) => {
    const position = after[i] as StatementBalances;
    const beforeFrom = compareLocalDate(row.businessDate, from) < 0;
    const upToTo = compareLocalDate(row.businessDate, to) <= 0;
    if (beforeFrom) opening = position;
    if (upToTo) closing = position;
    if (!beforeFrom && upToTo)
      lines.push({ ...row, runningBalance: position.balance, runningAdvance: position.advance });
  });
  return ok({ from, to, opening, lines, closing });
}
