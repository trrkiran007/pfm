import { domainError, err, ok, type DomainError, type LocalDate, type Result } from '@propsquare/shared-kernel';

/**
 * BR-PAY-04 and PAY-06: how a payment settles open invoice lines. Pure and deterministic. Amounts are integer paise
 * (BR-MNY-01); sums use bigint so no intermediate total can lose precision. The remainder after every open line is advance.
 */

export interface OpenLine {
  readonly lineId: string;
  readonly chargeHeadId: string;
  /** The property's charge-head priority: a lower number is allocated first within an invoice (PAY-06). */
  readonly priority: number;
  readonly openMinor: number;
}

export interface OpenInvoice {
  readonly invoiceId: string;
  /** The displayed number: a tie-break of last resort, after the due date (BR-PAY-04). Never an identifier. */
  readonly invoiceNumber: string;
  readonly dueDate: LocalDate;
  readonly lines: readonly OpenLine[];
}

export interface Allocation {
  readonly invoiceId: string;
  readonly lineId: string;
  readonly amountMinor: number;
}

export interface AllocationResult {
  readonly allocations: readonly Allocation[];
  readonly advanceMinor: number;
}

export interface ManualRequest {
  readonly invoiceId: string;
  readonly lineId: string;
  readonly amountMinor: number;
}

const invalid = (field: string, message: string): DomainError =>
  domainError('VALIDATION_FAILED', 'Validation failed', [{ field, message }]);

const isWhole = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

/** The order in which open lines are settled: due date, invoice number, invoice id, priority, line id. */
function settlementOrder(a: { invoice: OpenInvoice; line: OpenLine }, b: { invoice: OpenInvoice; line: OpenLine }): number {
  return (
    cmp(a.invoice.dueDate, b.invoice.dueDate) ||
    cmp(a.invoice.invoiceNumber, b.invoice.invoiceNumber) ||
    cmp(a.invoice.invoiceId, b.invoice.invoiceId) ||
    a.line.priority - b.line.priority ||
    cmp(a.line.lineId, b.line.lineId)
  );
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function checkInvoices(invoices: readonly OpenInvoice[]): DomainError | null {
  const ids = new Set<string>();
  const lineIds = new Set<string>();
  for (const x of invoices) {
    if (ids.has(x.invoiceId)) return invalid('invoices', 'an invoice is listed twice');
    ids.add(x.invoiceId);
    for (const l of x.lines) {
      if (!isWhole(l.openMinor)) return invalid('openMinor', 'must be a whole number of paise');
      if (lineIds.has(l.lineId)) return invalid('lines', 'a line is listed twice');
      lineIds.add(l.lineId);
    }
  }
  return null;
}

/** BR-PAY-04: oldest due date first; then invoice number order; within an invoice, the charge-head priority. */
export function allocate(amountMinor: number, invoices: readonly OpenInvoice[]): Result<AllocationResult, DomainError> {
  if (!isWhole(amountMinor)) return err(invalid('amount', 'must be a whole number of paise'));
  const bad = checkInvoices(invoices);
  if (bad) return err(bad);
  const ranked = invoices
    .flatMap((invoice) => invoice.lines.map((line) => ({ invoice, line })))
    .sort(settlementOrder);
  let left = BigInt(amountMinor);
  const allocations: Allocation[] = [];
  for (const { invoice, line } of ranked) {
    if (left === 0n) break;
    if (line.openMinor === 0) continue;
    const take = BigInt(line.openMinor) < left ? BigInt(line.openMinor) : left;
    allocations.push({ invoiceId: invoice.invoiceId, lineId: line.lineId, amountMinor: Number(take) });
    left -= take;
  }
  return ok({ allocations, advanceMinor: Number(left) });
}

/**
 * PAY-06: a manual allocation by staff. Each line is named once, belongs to the invoice named with it, and receives a positive
 * whole amount no larger than its open amount; the total may not exceed the payment. The remainder is advance.
 */
export function validateManualAllocation(input: {
  readonly amountMinor: number;
  readonly invoices: readonly OpenInvoice[];
  readonly requested: readonly ManualRequest[];
}): Result<AllocationResult, DomainError> {
  if (!isWhole(input.amountMinor)) return err(invalid('amount', 'must be a whole number of paise'));
  const bad = checkInvoices(input.invoices);
  if (bad) return err(bad);
  const open = new Map<string, { invoiceId: string; openMinor: number }>();
  for (const x of input.invoices)
    for (const l of x.lines) open.set(l.lineId, { invoiceId: x.invoiceId, openMinor: l.openMinor });
  const seen = new Set<string>();
  let total = 0n;
  const allocations: Allocation[] = [];
  for (const r of input.requested) {
    const line = open.get(r.lineId);
    if (!line || line.invoiceId !== r.invoiceId) return err(invalid('lineId', 'is not an open line of that invoice'));
    if (seen.has(r.lineId)) return err(invalid('lineId', 'is listed more than once'));
    seen.add(r.lineId);
    if (!Number.isSafeInteger(r.amountMinor) || r.amountMinor <= 0)
      return err(invalid('amount', 'must be a positive whole number of paise'));
    if (r.amountMinor > line.openMinor) return err(invalid('amount', 'is more than the open amount of the line'));
    total += BigInt(r.amountMinor);
    allocations.push({ invoiceId: r.invoiceId, lineId: r.lineId, amountMinor: r.amountMinor });
  }
  if (total > BigInt(input.amountMinor)) return err(invalid('amount', 'the allocations are more than the payment'));
  return ok({ allocations, advanceMinor: Number(BigInt(input.amountMinor) - total) });
}
