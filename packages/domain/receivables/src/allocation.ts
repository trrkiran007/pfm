import { domainError, err, ok, type DomainError, type LocalDate, type Result } from '@propsquare/shared-kernel';

/**
 * BR-PAY-04, PAY-06 and OQ-114 (owner ruling 2026-11-26): how an amount settles open invoices. Pure and deterministic.
 * Money is bigint paise (BR-MNY-01).
 *
 * The invoice's settled amount (paid, credited from advance, or provisionally allocated from a cheque under OQ-05) is the
 * single truth, at invoice level, as in I4. Line allocations are only a breakdown of an invoice-level amount and always sum to
 * it. The breakdown comes from one rule: the invoice's lines are put in settlement order (lines with a charge-head priority by
 * priority, then lines without one by position, the round-off line last) and the invoice's settled amount is replayed over
 * them; what each line has left is its open amount. A positive round-off is the last bucket; a negative round-off is netted
 * against the last-settled charges, so no line ever shows a negative share.
 */

/** One line of an invoice as the allocation reads it. */
export interface AllocationLine {
  readonly lineId: string;
  /** I4 invoice_line kind: a charge (positive) or the round-off line (any sign, BR-MNY-02). */
  readonly kind: 'charge' | 'round_off';
  /** The line's position on the invoice (1-based, unique per invoice): the order among lines without a priority. */
  readonly position: number;
  /** The line's charge head, when it has one (ad-hoc and opening lines may not). Not used for ordering. */
  readonly chargeHeadId?: string | null;
  /** The property's charge-head allocation priority: a lower number is settled first (PAY-06). None for round-off. */
  readonly priority?: number | null;
  /** The line's gross amount (amount plus tax), paise. Positive for a charge; may be negative only for round-off. */
  readonly amountMinor: bigint;
}

/** One invoice as the allocation reads it. */
export interface AllocationInvoice {
  readonly invoiceId: string;
  /**
   * The invoice's place in number order (for example its financial year and sequence combined by the caller): a tie-break
   * after the due date (BR-PAY-04). Never an identifier.
   */
  readonly numberOrder: number;
  readonly dueDate: LocalDate;
  /** The invoice total, paise: the sum of its lines. */
  readonly totalMinor: bigint;
  /** Everything already settled on the invoice at invoice level (paid, credited, provisional), 0 to the total. */
  readonly settledMinor: bigint;
  readonly lines: readonly AllocationLine[];
}

/** A line's share of an invoice-level allocation (always positive). */
export interface LineShare {
  readonly lineId: string;
  readonly amountMinor: bigint;
}

/** What one invoice receives: the invoice-level amount and its line breakdown, which sums to it. */
export interface InvoiceAllocation {
  readonly invoiceId: string;
  readonly amountMinor: bigint;
  readonly lines: readonly LineShare[];
}

export interface AllocationResult {
  readonly invoices: readonly InvoiceAllocation[];
  readonly advanceMinor: bigint;
}

/** A line's standing after the replay of the invoice's settled amount, in settlement order. */
export interface LineStanding {
  readonly lineId: string;
  /** What the line carries once a negative round-off is netted (a negative round-off line itself carries zero). */
  readonly dueMinor: bigint;
  readonly settledMinor: bigint;
  readonly openMinor: bigint;
}

export interface ManualInvoiceRequest {
  readonly invoiceId: string;
  readonly amountMinor: bigint;
}

/** The largest amount accepted anywhere in receivables (BR-MNY-01, ADR-0015 Addendum C). */
const MAX_MINOR = 9_007_199_254_740_991n;

const invalid = (field: string, message: string): DomainError =>
  domainError('VALIDATION_FAILED', 'Validation failed', [{ field, message }]);

const isMoney = (v: unknown): v is bigint => typeof v === 'bigint' && v >= 0n && v <= MAX_MINOR;
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const min = (a: bigint, b: bigint): bigint => (a < b ? a : b);

function checkInvoice(x: AllocationInvoice, lineIds: Set<string>): DomainError | null {
  if (!Number.isSafeInteger(x.numberOrder) || x.numberOrder < 0)
    return invalid('numberOrder', 'must be a whole number, zero or more');
  if (!isMoney(x.totalMinor)) return invalid('totalMinor', 'must be a whole number of paise, zero or more');
  if (!isMoney(x.settledMinor) || x.settledMinor > x.totalMinor)
    return invalid('settledMinor', 'must be a whole number of paise from zero to the invoice total');
  const positions = new Set<number>();
  let roundOffs = 0;
  let sum = 0n;
  for (const l of x.lines) {
    if (lineIds.has(l.lineId)) return invalid('lines', 'a line is listed twice');
    lineIds.add(l.lineId);
    if (!Number.isSafeInteger(l.position) || l.position < 1 || positions.has(l.position))
      return invalid('position', 'must be a unique whole number of at least 1 per invoice');
    positions.add(l.position);
    if (typeof l.amountMinor !== 'bigint' || l.amountMinor > MAX_MINOR || l.amountMinor < -MAX_MINOR)
      return invalid('amountMinor', 'must be a whole number of paise');
    const priority = l.priority ?? null;
    if (l.kind === 'charge') {
      if (l.amountMinor <= 0n) return invalid('amountMinor', 'a charge line must be positive');
      if (priority !== null && (!Number.isSafeInteger(priority) || priority < 1))
        return invalid('priority', 'must be a whole number of at least 1, or none');
    } else if (l.kind === 'round_off') {
      roundOffs += 1;
      if (priority !== null) return invalid('priority', 'a round-off line has no priority');
    } else {
      return invalid('kind', 'must be charge or round_off');
    }
    sum += l.amountMinor;
  }
  if (roundOffs > 1) return invalid('lines', 'an invoice has at most one round-off line');
  if (sum !== x.totalMinor) return invalid('lines', 'the lines must sum to the invoice total');
  return null;
}

function checkInvoices(invoices: readonly AllocationInvoice[]): DomainError | null {
  const ids = new Set<string>();
  const lineIds = new Set<string>();
  for (const x of invoices) {
    if (ids.has(x.invoiceId)) return invalid('invoices', 'an invoice is listed twice');
    ids.add(x.invoiceId);
    const bad = checkInvoice(x, lineIds);
    if (bad) return bad;
  }
  return null;
}

/** OQ-114: lines with a priority by priority (then position), then lines without one by position, round-off last. */
function settlementOrder(a: AllocationLine, b: AllocationLine): number {
  const ra = a.kind === 'round_off' ? 1 : 0;
  const rb = b.kind === 'round_off' ? 1 : 0;
  if (ra !== rb) return ra - rb;
  const pa = a.priority ?? null;
  const pb = b.priority ?? null;
  if ((pa === null) !== (pb === null)) return pa === null ? 1 : -1;
  return (pa ?? 0) - (pb ?? 0) || a.position - b.position || cmp(a.lineId, b.lineId);
}

/** The lines in settlement order with what each carries: a negative round-off is netted from the last-settled charges. */
function dues(x: AllocationInvoice): { lineId: string; dueMinor: bigint }[] {
  const ordered = [...x.lines].sort(settlementOrder).map((l) => ({
    lineId: l.lineId,
    dueMinor: l.amountMinor,
  }));
  const last = ordered[ordered.length - 1];
  const roundOff = x.lines.find((l) => l.kind === 'round_off');
  if (roundOff && last && roundOff.amountMinor < 0n) {
    let absorb = -roundOff.amountMinor;
    last.dueMinor = 0n;
    for (let i = ordered.length - 2; i >= 0 && absorb > 0n; i--) {
      const line = ordered[i]!;
      const cut = min(line.dueMinor, absorb);
      line.dueMinor -= cut;
      absorb -= cut;
    }
  }
  return ordered;
}

/** Replays a settled amount over the lines in settlement order: what each line has received. */
function replay(lines: readonly { lineId: string; dueMinor: bigint }[], settledMinor: bigint): bigint[] {
  let left = settledMinor;
  return lines.map((l) => {
    const take = min(l.dueMinor, left);
    left -= take;
    return take;
  });
}

/** The line breakdown of `amountMinor` added to an invoice already settled up to `settledMinor`. */
function breakdown(x: AllocationInvoice, amountMinor: bigint): LineShare[] {
  const lines = dues(x);
  const before = replay(lines, x.settledMinor);
  const after = replay(lines, x.settledMinor + amountMinor);
  const shares: LineShare[] = [];
  lines.forEach((l, i) => {
    const share = after[i]! - before[i]!;
    if (share > 0n) shares.push({ lineId: l.lineId, amountMinor: share });
  });
  return shares;
}

/** OQ-114: each line's due, settled and open amounts after the replay of the invoice's settled amount, in settlement order. */
export function lineStanding(invoice: AllocationInvoice): Result<readonly LineStanding[], DomainError> {
  const bad = checkInvoice(invoice, new Set());
  if (bad) return err(bad);
  const lines = dues(invoice);
  const settled = replay(lines, invoice.settledMinor);
  return ok(
    lines.map((l, i) => ({
      lineId: l.lineId,
      dueMinor: l.dueMinor,
      settledMinor: settled[i]!,
      openMinor: l.dueMinor - settled[i]!,
    })),
  );
}

/**
 * BR-PAY-04: the order an amount is allocated in: oldest due date first, then number order, then id. Exported so a reader of the
 * allocation (the preview, I5 slice 8 fix m3) shows the invoices in this order without a second copy of it.
 */
export function allocationOrder(a: AllocationInvoice, b: AllocationInvoice): number {
  return cmp(a.dueDate, b.dueDate) || a.numberOrder - b.numberOrder || cmp(a.invoiceId, b.invoiceId);
}

/** BR-PAY-04: a copy of the invoices in allocation order (the input is not changed). */
export function inAllocationOrder<T extends AllocationInvoice>(invoices: readonly T[]): T[] {
  return [...invoices].sort(allocationOrder);
}

/**
 * BR-PAY-04 / PAY-06 / OQ-114: an amount allocated oldest due date first, then number order; each invoice receives at most its
 * open amount (total less settled), broken down over its lines by the settlement rule. The remainder is advance.
 */
export function allocate(
  amountMinor: bigint,
  invoices: readonly AllocationInvoice[],
): Result<AllocationResult, DomainError> {
  if (!isMoney(amountMinor)) return err(invalid('amount', 'must be a whole number of paise, zero or more'));
  const bad = checkInvoices(invoices);
  if (bad) return err(bad);
  let left = amountMinor;
  const out: InvoiceAllocation[] = [];
  for (const x of inAllocationOrder(invoices)) {
    if (left === 0n) break;
    const take = min(x.totalMinor - x.settledMinor, left);
    if (take === 0n) continue;
    out.push({ invoiceId: x.invoiceId, amountMinor: take, lines: breakdown(x, take) });
    left -= take;
  }
  return ok({ invoices: out, advanceMinor: left });
}

/**
 * PAY-06 / OQ-114: a manual allocation by staff, validated at invoice level. Each invoice is named once and receives a positive
 * amount no larger than its open amount; the total may not exceed the payment. Each invoice-level amount is broken down over
 * its lines by the same settlement rule. The remainder is advance.
 */
export function validateManualAllocation(input: {
  readonly amountMinor: bigint;
  readonly invoices: readonly AllocationInvoice[];
  readonly requested: readonly ManualInvoiceRequest[];
}): Result<AllocationResult, DomainError> {
  if (!isMoney(input.amountMinor)) return err(invalid('amount', 'must be a whole number of paise, zero or more'));
  const bad = checkInvoices(input.invoices);
  if (bad) return err(bad);
  const byId = new Map(input.invoices.map((x) => [x.invoiceId, x] as const));
  const seen = new Set<string>();
  let total = 0n;
  const out: InvoiceAllocation[] = [];
  for (const r of input.requested) {
    const x = byId.get(r.invoiceId);
    if (!x) return err(invalid('invoiceId', 'is not an open invoice of the payer'));
    if (seen.has(r.invoiceId)) return err(invalid('invoiceId', 'is listed more than once'));
    seen.add(r.invoiceId);
    if (!isMoney(r.amountMinor) || r.amountMinor === 0n)
      return err(invalid('amount', 'must be a positive whole number of paise'));
    if (r.amountMinor > x.totalMinor - x.settledMinor)
      return err(invalid('amount', 'is more than the open amount of the invoice'));
    total += r.amountMinor;
    out.push({ invoiceId: r.invoiceId, amountMinor: r.amountMinor, lines: breakdown(x, r.amountMinor) });
  }
  if (total > input.amountMinor) return err(invalid('amount', 'the allocations are more than the payment'));
  return ok({ invoices: out, advanceMinor: input.amountMinor - total });
}
