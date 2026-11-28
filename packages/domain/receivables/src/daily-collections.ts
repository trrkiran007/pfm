import {
  domainError,
  err,
  localDateInZone,
  ok,
  type DomainError,
  type LocalDate,
  type Result,
} from '@propsquare/shared-kernel';
import type { PaymentState } from './payment-machine';
import { receiptCancelCause, type ReceiptCancelCause } from './payment-reversal';

/**
 * I5 slice 7 (PAY-10, OQ-99; BR-MNY-01, BR-MNY-06; ADR-0011 with Addenda A to D, ADR-0015 addenda E and F): the daily collection
 * summary of a property, for cash handover, by mode and by collector and as the cross table of both. Pure, integer only
 * (bigint paise); the facts are read elsewhere and passed in.
 *
 * The inclusion rule, one per state:
 * - collected (positive): a payment whose receipt was issued on the day. A receipt is issued on the property-local posting
 *   day (ADR-0015 E): an offline or online `success` when it posts (at record, at the confirmation that releases it, or at the
 *   verified capture), a cheque when it is `received` (BR-PAY-05: the provisional receipt, the physical handover of the
 *   cheque; it stays on that day through `deposited` and `cleared`). Its later state never moves it off its day.
 * - reversed (negative, a separate line): a payment whose receipt was cancelled on the day, cause `payment_reversed` (PAY-07)
 *   or `cheque_bounced` (PAY-05): the day the reversal or the bounce posted, never by editing the original day.
 * - pending (shown apart, never in a total): a payment in `pending_confirmation` recorded on the day (BR-PAY-06, BR-PAY-07):
 *   no receipt, no money yet (ADR-0011 ruling 1).
 * - not shown: `rejected`, `failed`, `initiated` and a pending payment of another day (no receipt, no money).
 *
 * The collector is the staff member who recorded an offline payment; an online payment is collected by the gateway (no
 * user), whoever opened its order; an offline payment with no recorder is `unattributed`.
 */
export const COLLECTION_MODES = ['cash', 'cheque', 'bank_transfer', 'upi', 'demand_draft', 'online'] as const;
export type CollectionMode = (typeof COLLECTION_MODES)[number];

export type CollectorRef =
  | { readonly kind: 'staff'; readonly userId: string }
  | { readonly kind: 'gateway' }
  | { readonly kind: 'unattributed' };

/** One payment as the summary needs it: its receipt's issue day and cancellation instant, when it has a receipt. */
export interface CollectionPaymentFact {
  readonly paymentId: string;
  readonly channel: 'offline' | 'online';
  readonly mode: CollectionMode;
  readonly state: PaymentState;
  readonly amountMinor: bigint;
  /** The staff user who recorded it (offline); ignored for an online payment. */
  readonly recordedBy: string | null;
  /** When the payment row was recorded (decides the day of a pending payment). */
  readonly recordedAt: Date;
  readonly receipt: { readonly issueDate: LocalDate; readonly cancelledAt: Date | null } | null;
}

export interface CollectionAmount {
  readonly count: number;
  readonly amountMinor: bigint;
}

export interface CollectionFigures {
  readonly collected: CollectionAmount;
  /** Negative: the reversals and bounces that took effect on the day. */
  readonly reversed: CollectionAmount;
  /** collected + reversed; pending is never part of it. */
  readonly netMinor: bigint;
  readonly pending: CollectionAmount;
}

export interface CollectionReversalLine {
  readonly paymentId: string;
  readonly mode: CollectionMode;
  readonly collector: CollectorRef;
  readonly cause: ReceiptCancelCause;
  readonly amountMinor: bigint;
}

export interface CollectionPendingLine {
  readonly paymentId: string;
  readonly mode: CollectionMode;
  readonly collector: CollectorRef;
  readonly amountMinor: bigint;
}

export interface DailyCollections {
  readonly date: LocalDate;
  readonly totals: CollectionFigures;
  /** Every mode, in `COLLECTION_MODES` order, zero when nothing happened. */
  readonly byMode: readonly (CollectionFigures & { readonly mode: CollectionMode })[];
  /** Collectors with anything on the day: staff by user id, then unattributed, then the gateway. */
  readonly byCollector: readonly (CollectionFigures & { readonly collector: CollectorRef })[];
  /** The cross table: one cell per mode and collector with anything, in mode order then collector order. */
  readonly cells: readonly (CollectionFigures & { readonly mode: CollectionMode; readonly collector: CollectorRef })[];
  /** The negative lines, by payment id. */
  readonly reversals: readonly CollectionReversalLine[];
  /** The payments waiting for confirmation, by payment id; never counted. */
  readonly pendingLines: readonly CollectionPendingLine[];
}

export interface DailyCollectionsInput {
  readonly date: LocalDate;
  /** The property's time zone (BR-MNY-06). */
  readonly timeZone: string;
  readonly payments: readonly CollectionPaymentFact[];
}

const collectorOf = (p: CollectionPaymentFact): CollectorRef =>
  p.channel === 'online'
    ? { kind: 'gateway' }
    : p.recordedBy
      ? { kind: 'staff', userId: p.recordedBy }
      : { kind: 'unattributed' };

const collectorKey = (c: CollectorRef): string =>
  c.kind === 'staff' ? `0:${c.userId}` : c.kind === 'unattributed' ? '1:' : '2:';

const ZERO: CollectionAmount = { count: 0, amountMinor: 0n };

interface Mutable {
  collected: CollectionAmount;
  reversed: CollectionAmount;
  pending: CollectionAmount;
}

const add = (a: CollectionAmount, amountMinor: bigint): CollectionAmount => ({
  count: a.count + 1,
  amountMinor: a.amountMinor + amountMinor,
});

const figures = (m: Mutable): CollectionFigures => ({
  collected: m.collected,
  reversed: m.reversed,
  netMinor: m.collected.amountMinor + m.reversed.amountMinor,
  pending: m.pending,
});

const blank = (): Mutable => ({ collected: ZERO, reversed: ZERO, pending: ZERO });
const byId = <T extends { readonly paymentId: string }>(a: T, b: T) =>
  a.paymentId < b.paymentId ? -1 : a.paymentId > b.paymentId ? 1 : 0;

/** PAY-10: the summary of one property-local day; an inconsistent fact is refused rather than guessed at. */
export function summariseDailyCollections(input: DailyCollectionsInput): Result<DailyCollections, DomainError> {
  const totals = blank();
  const modes = new Map<CollectionMode, Mutable>(COLLECTION_MODES.map((m) => [m, blank()]));
  const collectors = new Map<string, { ref: CollectorRef; m: Mutable }>();
  const cells = new Map<string, { mode: CollectionMode; ref: CollectorRef; m: Mutable }>();
  const reversals: CollectionReversalLine[] = [];
  const pendingLines: CollectionPendingLine[] = [];

  const touch = (p: CollectionPaymentFact, ref: CollectorRef, part: keyof Mutable, amountMinor: bigint) => {
    const key = collectorKey(ref);
    const c = collectors.get(key) ?? { ref, m: blank() };
    collectors.set(key, c);
    const cellKey = `${COLLECTION_MODES.indexOf(p.mode)}|${key}`;
    const cell = cells.get(cellKey) ?? { mode: p.mode, ref, m: blank() };
    cells.set(cellKey, cell);
    const mode = modes.get(p.mode)!;
    for (const m of [totals, mode, c.m, cell.m]) m[part] = add(m[part], amountMinor);
  };

  for (const p of input.payments) {
    if (typeof p.amountMinor !== 'bigint' || p.amountMinor <= 0n)
      return err(
        domainError('VALIDATION_FAILED', 'A payment amount must be a positive integer of paise', [
          { paymentId: p.paymentId },
        ]),
      );
    if (!(COLLECTION_MODES as readonly string[]).includes(p.mode))
      return err(domainError('VALIDATION_FAILED', 'Unknown payment mode', [{ paymentId: p.paymentId }]));
    const ref = collectorOf(p);
    if (p.receipt) {
      if (p.receipt.issueDate === input.date) touch(p, ref, 'collected', p.amountMinor);
      if (p.receipt.cancelledAt && localDateInZone(p.receipt.cancelledAt, input.timeZone) === input.date) {
        const cause = receiptCancelCause('cancelled', p.state);
        if (!cause)
          return err(
            domainError('INVALID_STATE', 'A cancelled receipt belongs to a bounced or reversed payment only', [
              { paymentId: p.paymentId, state: p.state },
            ]),
          );
        touch(p, ref, 'reversed', -p.amountMinor);
        reversals.push({ paymentId: p.paymentId, mode: p.mode, collector: ref, cause, amountMinor: -p.amountMinor });
      }
    } else if (p.state === 'pending_confirmation' && localDateInZone(p.recordedAt, input.timeZone) === input.date) {
      touch(p, ref, 'pending', p.amountMinor);
      pendingLines.push({ paymentId: p.paymentId, mode: p.mode, collector: ref, amountMinor: p.amountMinor });
    }
  }

  const sortedCollectors = [...collectors.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const sortedCells = [...cells.entries()].sort(([a], [b]) => {
    const [am, ak] = a.split('|') as [string, string];
    const [bm, bk] = b.split('|') as [string, string];
    return Number(am) - Number(bm) || (ak < bk ? -1 : ak > bk ? 1 : 0);
  });
  return ok({
    date: input.date,
    totals: figures(totals),
    byMode: COLLECTION_MODES.map((mode) => ({ mode, ...figures(modes.get(mode)!) })),
    byCollector: sortedCollectors.map(([, c]) => ({ collector: c.ref, ...figures(c.m) })),
    cells: sortedCells.map(([, c]) => ({ mode: c.mode, collector: c.ref, ...figures(c.m) })),
    reversals: reversals.sort(byId),
    pendingLines: pendingLines.sort(byId),
  });
}
