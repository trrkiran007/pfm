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
 * I5 slice 7 (PAY-10, OQ-99; BR-MNY-01, BR-MNY-06; ADR-0011 with Addenda A to D, ADR-0015 addenda E and F; fix pass: OQ-167 to
 * OQ-169, OQ-171, OQ-173): the daily collection summary of a property, for cash handover, by mode and by collector and as the
 * cross table of both. Pure, integer only (bigint paise); the facts are read elsewhere and passed in.
 *
 * The inclusion rule, one per state:
 * - collected (positive): a payment whose receipt was issued on the day. A receipt is issued on the property-local posting
 *   day (ADR-0015 E): an offline or online `success` when it posts (at record, at the confirmation that releases it, or at the
 *   verified capture), a cheque when it is `received` (BR-PAY-05: the provisional receipt, the physical handover of the
 *   cheque). Its later state never moves it off its day.
 * - subject to realisation (OQ-167): the cheques inside collected, shown again as their own figure in every row; a part of
 *   collected, never added to it. The day keeps them whatever follows (deposited, cleared or bounced).
 * - reversed (negative, a separate line): a payment whose receipt was cancelled on the day, cause `payment_reversed` (PAY-07)
 *   or `cheque_bounced` (PAY-05). The day is the stored posting day of the cancellation (`cancelledOn`, the posting gate's
 *   day, OQ-173), never recomputed from an instant; the line keeps the payment's mode and collector (OQ-171).
 * - pending (shown apart, never in a total; OQ-169): a payment that was waiting for confirmation at the end of the day
 *   (BR-PAY-06, BR-PAY-07): its wait began on or before the day and it was neither released (its receipt issued on or before
 *   the day) nor rejected on or before the day. A past day's list is the same after a later decision.
 * - not shown: `rejected` after its rejection day, `failed`, `initiated` (no receipt, no money).
 *
 * The ledger (stated invariant, OQ-167): collected less subject to realisation, plus the reversal lines of the other modes,
 * equals the day's `payment_received` and `payment_reversed` ledger rows of non-cheque payments. A cheque reaches the ledger
 * at received only with credit on receipt on (then its `payment_received` row is on its received day and a bounce's
 * `cheque_bounced` row on the bounce day); with it off, at clearance (a `payment_received` row on the clearance day, which
 * is no collection of that day), and a bounce before clearance has no ledger row. So the cheque figure is left out of the
 * comparison either way.
 *
 * The collector is the staff member who recorded an offline payment; an online payment is collected by the gateway (no
 * user), whoever opened its order; an offline payment with no recorder is `unattributed`. With `collector` given (OQ-168,
 * front desk) only that staff member's own rows are summarised.
 */
export const COLLECTION_MODES = ['cash', 'cheque', 'bank_transfer', 'upi', 'demand_draft', 'online'] as const;
export type CollectionMode = (typeof COLLECTION_MODES)[number];

export type CollectorRef =
  | { readonly kind: 'staff'; readonly userId: string }
  | { readonly kind: 'gateway' }
  | { readonly kind: 'unattributed' };

/** One payment as the summary needs it: its receipt's issue and cancellation days, and its wait for confirmation. */
export interface CollectionPaymentFact {
  readonly paymentId: string;
  readonly channel: 'offline' | 'online';
  readonly mode: CollectionMode;
  readonly state: PaymentState;
  readonly amountMinor: bigint;
  /** The staff user who recorded it (offline); ignored for an online payment. */
  readonly recordedBy: string | null;
  /** OQ-169: when it began waiting for confirmation (recorded so, BR-PAY-06/07); null when it never waited. */
  readonly pendingSince: Date | null;
  /** OQ-169: when its rejection was decided (OQ-07); null when it was not rejected. */
  readonly rejectedAt: Date | null;
  /** The receipt's property-local issue day and, once cancelled, the posting day of the cancellation (OQ-173). */
  readonly receipt: { readonly issueDate: LocalDate; readonly cancelledOn: LocalDate | null } | null;
}

/** Architect m7: the most reversal lines, and the most pending lines, one summary lists (else COLLECTION_LINES_LIMIT). */
export const MAX_COLLECTION_LINES = 1000;

export interface CollectionAmount {
  readonly count: number;
  readonly amountMinor: bigint;
}

export interface CollectionFigures {
  readonly collected: CollectionAmount;
  /** OQ-167: the cheques inside collected (a part of it, never added to it). */
  readonly subjectToRealisation: CollectionAmount;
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
  /** OQ-168: summarise only this staff member's own collections (front desk); omitted, everyone's. */
  readonly collector?: string | undefined;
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
  subjectToRealisation: CollectionAmount;
  reversed: CollectionAmount;
  pending: CollectionAmount;
}

const add = (a: CollectionAmount, amountMinor: bigint): CollectionAmount => ({
  count: a.count + 1,
  amountMinor: a.amountMinor + amountMinor,
});

const figures = (m: Mutable): CollectionFigures => ({
  collected: m.collected,
  subjectToRealisation: m.subjectToRealisation,
  reversed: m.reversed,
  netMinor: m.collected.amountMinor + m.reversed.amountMinor,
  pending: m.pending,
});

const blank = (): Mutable => ({ collected: ZERO, subjectToRealisation: ZERO, reversed: ZERO, pending: ZERO });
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

  const touch = (
    p: CollectionPaymentFact,
    ref: CollectorRef,
    parts: readonly (keyof Mutable)[],
    amountMinor: bigint,
  ) => {
    const key = collectorKey(ref);
    const c = collectors.get(key) ?? { ref, m: blank() };
    collectors.set(key, c);
    const cellKey = `${COLLECTION_MODES.indexOf(p.mode)}|${key}`;
    const cell = cells.get(cellKey) ?? { mode: p.mode, ref, m: blank() };
    cells.set(cellKey, cell);
    const mode = modes.get(p.mode)!;
    for (const m of [totals, mode, c.m, cell.m]) for (const part of parts) m[part] = add(m[part], amountMinor);
  };

  const day = (at: Date) => localDateInZone(at, input.timeZone);
  const inconsistent = (p: CollectionPaymentFact, message: string) =>
    err(domainError('INVALID_STATE', message, [{ paymentId: p.paymentId, state: p.state }]));
  for (const p of input.payments) {
    if (typeof p.amountMinor !== 'bigint' || p.amountMinor <= 0n)
      return err(
        domainError('VALIDATION_FAILED', 'A payment amount must be a positive integer of paise', [
          { paymentId: p.paymentId },
        ]),
      );
    if (!(COLLECTION_MODES as readonly string[]).includes(p.mode))
      return err(domainError('VALIDATION_FAILED', 'Unknown payment mode', [{ paymentId: p.paymentId }]));
    // OQ-169: the wait's history must be whole: a waiting payment has a start and no receipt; only a rejected one, which
    // waited, has a rejection and never a receipt.
    if (p.state === 'pending_confirmation' && (p.pendingSince === null || p.receipt !== null || p.rejectedAt !== null))
      return inconsistent(p, 'A payment waiting for confirmation has a start and no receipt (OQ-169)');
    if (p.rejectedAt !== null && (p.state !== 'rejected' || p.pendingSince === null || p.receipt !== null))
      return inconsistent(p, 'Only a payment that waited and was rejected has a rejection (OQ-07)');
    const ref = collectorOf(p);
    // OQ-168: front desk sees its own collector bucket only.
    if (input.collector !== undefined && !(ref.kind === 'staff' && ref.userId === input.collector)) continue;
    if (p.receipt) {
      if (p.receipt.issueDate === input.date)
        touch(p, ref, p.mode === 'cheque' ? ['collected', 'subjectToRealisation'] : ['collected'], p.amountMinor);
      if (p.receipt.cancelledOn === input.date) {
        const cause = receiptCancelCause('cancelled', p.state);
        if (!cause) return inconsistent(p, 'A cancelled receipt belongs to a bounced or reversed payment only');
        touch(p, ref, ['reversed'], -p.amountMinor);
        reversals.push({ paymentId: p.paymentId, mode: p.mode, collector: ref, cause, amountMinor: -p.amountMinor });
      }
    }
    if (
      p.pendingSince !== null &&
      day(p.pendingSince) <= input.date &&
      !(p.receipt !== null && p.receipt.issueDate <= input.date) &&
      !(p.rejectedAt !== null && day(p.rejectedAt) <= input.date)
    ) {
      touch(p, ref, ['pending'], p.amountMinor);
      pendingLines.push({ paymentId: p.paymentId, mode: p.mode, collector: ref, amountMinor: p.amountMinor });
    }
  }
  if (reversals.length > MAX_COLLECTION_LINES || pendingLines.length > MAX_COLLECTION_LINES)
    return err(
      domainError('COLLECTION_LINES_LIMIT', 'The day has more reversal or pending lines than one summary lists', [
        { limit: MAX_COLLECTION_LINES, reversals: reversals.length, pending: pendingLines.length },
      ]),
    );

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
