import { domainError, err, ok, type DomainError, type Result, type TenantRole } from '@propsquare/shared-kernel';
import type { AllocationResult } from './allocation';
import { settlementOf } from './credit';
import { invoiceMachine, type InvoiceState } from './invoice-machine';
import type { LedgerDelta } from './ledger';
import { canDecideApproval, type ApprovalDecision, type ApprovalKind } from './payment-approvals';

/**
 * I5 slice 2 (BR-PAY-04, BR-PAY-08, BR-MNY-04, RCT-02, OQ-07, OQ-71, OQ-105, OQ-106): what posting a payment does, decided
 * purely. The posting transaction reads the rows under its locks, calls these and writes what they return. Money is bigint
 * paise (BR-MNY-01).
 */

/**
 * ADR-0015: the ledger entry types of payments. Kept apart from the I4 list (LEDGER_ENTRY_TYPES) so its rule stays as written;
 * the database accepts both lists. `payment_received` is used from slice 2; the others are named now so later slices add no
 * CHECK change (cheque bounce and allocation clearing in slice 3, reversal in slice 5).
 */
export const PAYMENT_LEDGER_ENTRY_TYPES = [
  'payment_received',
  'payment_reversed',
  'cheque_bounced',
  'allocation_cleared',
] as const;
export type PaymentLedgerEntryType = (typeof PAYMENT_LEDGER_ENTRY_TYPES)[number];

/** RCT-02: the number series kind of receipts (one per property, collecting entity and financial year, OQ-01). */
export const RECEIPT_SERIES = 'receipt' as const;
export type ReceiptSeriesKind = typeof RECEIPT_SERIES;

const RECEIPT_PREFIXES: readonly string[] = [
  'RCT',
  ...Array.from({ length: 8 }, (_, i) => `RCT${i + 2}`),
  ...Array.from({ length: 90 }, (_, i) => `RC${i + 10}`),
];

/** OQ-83 pattern: the first default receipt prefix that no series of the registration and year holds; null when none is left. */
export function firstFreeReceiptPrefix(taken: ReadonlySet<string>): string | null {
  return RECEIPT_PREFIXES.find((p) => !taken.has(p)) ?? null;
}

/** One open invoice of the payer as the posting reads it under its lock. */
export interface SettledInvoice {
  readonly invoiceId: string;
  readonly totalMinor: bigint;
  /** Everything already settled at invoice level (payments and applied credit), 0 to the total. */
  readonly paidMinor: bigint;
  readonly state: InvoiceState;
}

/** What one invoice receives and where it ends. */
export interface InvoiceEffect {
  readonly invoiceId: string;
  readonly amountMinor: bigint;
  readonly paidAfterMinor: bigint;
  readonly stateAfter: InvoiceState;
}

export interface PaymentEffects {
  readonly invoices: readonly InvoiceEffect[];
  readonly allocatedMinor: bigint;
  readonly advanceMinor: bigint;
  /** OQ-71: one ledger row, dues down by what was allocated and advance up by the remainder. */
  readonly ledger: LedgerDelta;
}

const MAX_MINOR = 9_007_199_254_740_991n;
const isPaise = (v: unknown, min: bigint): v is bigint => typeof v === 'bigint' && v >= min && v <= MAX_MINOR;
const invalid = (message: string): DomainError => domainError('INVALID_STATE', message);

/**
 * BR-PAY-04 / ADR-0011 / BR-MNY-04: the effects of a payment's allocation (from `allocate` or `validateManualAllocation`) on the
 * payer's open invoices. Every allocated invoice must be one of `invoices`, open (posted or partially paid) and receive no more
 * than is open; allocations plus advance must equal the payment. Each invoice moves through the invoice machine.
 */
export function paymentEffects(input: {
  readonly amountMinor: bigint;
  readonly allocation: AllocationResult;
  readonly invoices: readonly SettledInvoice[];
}): Result<PaymentEffects, DomainError> {
  if (!isPaise(input.amountMinor, 1n))
    return err(domainError('VALIDATION_FAILED', 'A payment is a positive whole number of paise'));
  if (!isPaise(input.allocation.advanceMinor, 0n)) return err(invalid('The advance of a payment cannot be negative'));
  const byId = new Map(input.invoices.map((i) => [i.invoiceId, i] as const));
  const seen = new Set<string>();
  const effects: InvoiceEffect[] = [];
  let allocated = 0n;
  for (const a of input.allocation.invoices) {
    const invoice = byId.get(a.invoiceId);
    if (!invoice) return err(invalid('An allocation names an invoice that is not open for the payer'));
    if (seen.has(a.invoiceId)) return err(invalid('An invoice is allocated twice by one payment'));
    seen.add(a.invoiceId);
    if (invoice.state !== 'posted' && invoice.state !== 'partially_paid')
      return err(invalid('Only a posted or partially paid invoice can take a payment (ADR-0011)'));
    if (!isPaise(a.amountMinor, 1n)) return err(invalid('An allocation is a positive whole number of paise'));
    const paidAfter = invoice.paidMinor + a.amountMinor;
    if (paidAfter > invoice.totalMinor) return err(invalid('An allocation is more than the open amount (BR-MNY-04)'));
    const settled = settlementOf(invoice.totalMinor, paidAfter);
    if (!settled.ok) return settled;
    let stateAfter: InvoiceState = invoice.state;
    if (settled.value !== invoice.state) {
      const moved = invoiceMachine.transition(invoice.state, settled.value);
      if (!moved.ok) return moved;
      stateAfter = moved.value;
    }
    effects.push({ invoiceId: a.invoiceId, amountMinor: a.amountMinor, paidAfterMinor: paidAfter, stateAfter });
    allocated += a.amountMinor;
  }
  if (allocated + input.allocation.advanceMinor !== input.amountMinor)
    return err(invalid('The allocations and the advance must add up to the payment (BR-MNY-04)'));
  return ok({
    invoices: effects,
    allocatedMinor: allocated,
    advanceMinor: input.allocation.advanceMinor,
    ledger: { balanceDelta: -allocated, advanceDelta: input.allocation.advanceMinor },
  });
}

/**
 * OQ-07 / OQ-105 / OQ-106 (and the slice 1 note): the pending approvals this decider may give now, considering every role they
 * hold on the property. The recorder never decides (FORBIDDEN). With `kind`, only that one, which must be pending
 * (INVALID_STATE otherwise). Nothing pending is INVALID_STATE; nothing decidable is FORBIDDEN.
 */
export function decidableApprovals(input: {
  readonly pending: readonly ApprovalKind[];
  readonly deciderRoles: readonly TenantRole[];
  readonly deciderId: string;
  readonly recordedBy: string;
  readonly kind?: ApprovalKind | undefined;
  /** OQ-122: approving (the default) or rejecting; a tenant admin may reject a cash limit, never approve it. */
  readonly decision?: ApprovalDecision | undefined;
}): Result<ApprovalKind[], DomainError> {
  if (input.deciderId === input.recordedBy)
    return err(domainError('FORBIDDEN', 'The person who recorded or requested this cannot approve it'));
  if (input.pending.length === 0) return err(invalid('This payment has no approval waiting'));
  if (input.kind !== undefined && !input.pending.includes(input.kind))
    return err(invalid('This approval is not waiting on this payment'));
  const asked = input.kind !== undefined ? [input.kind] : input.pending;
  const may = asked.filter((kind) =>
    input.deciderRoles.some(
      (role) =>
        canDecideApproval(
          kind,
          { role, userId: input.deciderId },
          { recordedBy: input.recordedBy },
          input.decision ?? 'approve',
        ).ok,
    ),
  );
  if (may.length === 0)
    return err(domainError('FORBIDDEN', 'Your roles cannot give the approvals this payment waits for'));
  return ok(may);
}
