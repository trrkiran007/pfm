import { domainError, err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';
import { ReceivablesErrorCodes } from './errors';
import { MAX_MONEY_PAISE } from './invoice-amounts';

/**
 * The ledger (BR-MNY-03, BR-MNY-04, ADR-0015). Every financial change is one entry that moves dues, advance or both.
 * `recomputeLedger` is the only balance recomputation: the engine, the reconciliation job and the tests all use it.
 */
export const LEDGER_ENTRY_TYPES = [
  'opening_due',
  'opening_advance',
  'invoice_posted',
  'invoice_cancelled',
  'credit_applied',
  'credit_reversed',
] as const;
export type LedgerEntryType = (typeof LEDGER_ENTRY_TYPES)[number];

export interface LedgerDelta {
  readonly balanceDelta: bigint;
  readonly advanceDelta: bigint;
}

export interface LedgerBalances {
  readonly balance: bigint;
  readonly advance: bigint;
}

/** Where an account's ledger stands before the next row: the last sequence and the balances after it. */
export interface LedgerPosition extends LedgerBalances {
  readonly seq: number;
}

function assertDelta(delta: LedgerDelta): void {
  if (typeof delta.balanceDelta !== 'bigint' || typeof delta.advanceDelta !== 'bigint')
    throw new TypeError('ledger deltas are bigint paise (BR-MNY-01)');
}

const emptyEntry = (): DomainError =>
  domainError('INVALID_STATE', 'A ledger row must move dues or advance (BR-MNY-03)');
const negative = (): DomainError =>
  domainError('INVALID_STATE', 'The ledger would make dues or advance negative (BR-MNY-04)');

/** BR-MNY-04: dues and advance recomputed from every row in order; a negative result is refused, never clamped. */
export function recomputeLedger(entries: readonly LedgerDelta[]): Result<LedgerBalances, DomainError> {
  let balance = 0n;
  let advance = 0n;
  for (const entry of entries) {
    assertDelta(entry);
    if (entry.balanceDelta === 0n && entry.advanceDelta === 0n) return err(emptyEntry());
    balance += entry.balanceDelta;
    advance += entry.advanceDelta;
    if (balance < 0n || advance < 0n) return err(negative());
  }
  return ok({ balance, advance });
}

/** BR-MNY-03: the row that follows `current`, with its sequence and the balances after it. */
export function nextLedgerEntry(
  current: LedgerPosition,
  delta: LedgerDelta,
): Result<{ seq: number; balanceAfter: bigint; advanceAfter: bigint }, DomainError> {
  assertDelta(delta);
  if (delta.balanceDelta === 0n && delta.advanceDelta === 0n) return err(emptyEntry());
  const balanceAfter = current.balance + delta.balanceDelta;
  const advanceAfter = current.advance + delta.advanceDelta;
  if (balanceAfter < 0n || advanceAfter < 0n) return err(negative());
  // BR-MNY-01: a balance beyond 2^53-1 paise is refused, never stored or returned rounded.
  if (balanceAfter > MAX_MONEY_PAISE || advanceAfter > MAX_MONEY_PAISE)
    return err(
      domainError(
        ReceivablesErrorCodes.AMOUNT_OUT_OF_RANGE,
        'The balance would pass the largest accepted value (BR-MNY-01)',
      ),
    );
  return ok({ seq: current.seq + 1, balanceAfter, advanceAfter });
}
