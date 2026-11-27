import {
  compareLocalDate,
  domainError,
  err,
  ok,
  type DomainError,
  type LocalDate,
  type Result,
} from '@propsquare/shared-kernel';
import type { ManualInvoiceRequest } from './allocation';
import { settlementOf } from './credit';
import { invoiceMachine, type InvoiceState } from './invoice-machine';
import type { LedgerDelta } from './ledger';
import {
  CHEQUE_PAYMENT_STATES,
  chequePaymentMachine,
  decisionTransition,
  type ChequePaymentState,
  type DecidablePayment,
  type PaymentState,
} from './payment-machine';
import type { ReceiptState } from './receipt-machine';

/**
 * I5 slice 3 (PAY-05, BR-PAY-05, RCT-06, E2E-04, OQ-05, OQ-06, OQ-07, OQ-103, OQ-112; ADR-0011 ruling 3 and Addendum A): the
 * cheque path decided purely. The posting transaction reads the rows under its locks (ADR-0015 with addendum E), calls these
 * and writes what they return. Money is bigint paise (BR-MNY-01).
 */

const invalidState = (message: string, details: Readonly<Record<string, unknown>>[] = []): DomainError =>
  domainError('INVALID_STATE', message, details);
const invalidField = (field: string, message: string): DomainError =>
  domainError('VALIDATION_FAILED', 'Validation failed', [{ field, message }]);

const isChequeState = (state: string): state is ChequePaymentState =>
  (CHEQUE_PAYMENT_STATES as readonly string[]).includes(state);

/**
 * ADR-0011 / OQ-112 (slice 2 fix gap, architect m9): the state a staff decision (confirm or reject) moves a payment to. A cheque
 * goes through the cheque machine (`pending_confirmation` -> `received` | `rejected`); every other payment keeps the slice 2
 * dispatch (`decisionTransition`), unchanged. Anything else is INVALID_STATE.
 */
export function paymentDecisionTransition(
  payment: DecidablePayment,
  decision: 'confirm' | 'reject',
): Result<PaymentState, DomainError> {
  if (payment.channel !== 'offline' || payment.mode !== 'cheque') return decisionTransition(payment, decision);
  if (!isChequeState(payment.state)) return err(invalidState(`A cheque cannot be in ${payment.state}`));
  return chequePaymentMachine.transition(payment.state, decision === 'confirm' ? 'received' : 'rejected');
}

/** PAY-05: the states the cheque status route moves a cheque to. */
export const CHEQUE_STATUS_TARGETS = ['deposited', 'cleared', 'bounced'] as const;
export type ChequeStatusTarget = (typeof CHEQUE_STATUS_TARGETS)[number];

/**
 * PAY-05 / ADR-0011: the cheque status route moves a cheque only along `received` -> `deposited` -> `cleared` | `bounced`. A
 * target outside the three is VALIDATION_FAILED; a payment that is not a cheque, or a step the machine does not allow, is
 * INVALID_STATE (409).
 */
export function chequeStatusTransition(
  payment: DecidablePayment,
  target: ChequeStatusTarget,
): Result<ChequeStatusTarget, DomainError> {
  if (!(CHEQUE_STATUS_TARGETS as readonly string[]).includes(target))
    return err(invalidField('status', 'must be deposited, cleared or bounced'));
  if (payment.channel !== 'offline' || payment.mode !== 'cheque')
    return err(invalidState('Only a cheque has a cheque status'));
  if (!isChequeState(payment.state)) return err(invalidState(`A cheque cannot be in ${payment.state}`));
  const moved = chequePaymentMachine.transition(payment.state, target);
  if (!moved.ok) return moved;
  return ok(target);
}

/** What one cheque step does to the allocations, the money and the receipt (OQ-05). */
export interface ChequeStepEffects {
  readonly allocations:
    | 'none'
    | 'record_provisional'
    | 'record_effective'
    | 'clear_provisional'
    | 'reverse_provisional'
    | 'reverse_effective';
  /** `takes_effect`: invoice states, paid amounts, one ledger row and the overpayment lot; `reversed`: their exact reversal. */
  readonly money: 'none' | 'takes_effect' | 'reversed';
  /** The state the receipt moves to (created `provisional` at received), or null when it does not change. */
  readonly receipt: ReceiptState | null;
  /** Architect m6: `payment.succeeded.v1` is emitted exactly when the money takes effect. */
  readonly paymentSucceeded: boolean;
}

/**
 * BR-PAY-05 / OQ-05 / ADR-0011 ruling 3: the effects of a cheque step by the "credit on receipt" setting in force when the
 * cheque was received. Off: allocations are provisional at `received` and take effect at `cleared`; on: they take effect at
 * `received` and `cleared` changes nothing financial. `deposited` has no effect. A bounce reverses what took effect.
 */
export function chequeStepEffects(
  step: 'received' | 'deposited' | 'cleared' | 'bounced',
  creditOnReceipt: boolean,
): ChequeStepEffects {
  switch (step) {
    case 'received':
      return creditOnReceipt
        ? { allocations: 'record_effective', money: 'takes_effect', receipt: 'provisional', paymentSucceeded: true }
        : { allocations: 'record_provisional', money: 'none', receipt: 'provisional', paymentSucceeded: false };
    case 'deposited':
      return { allocations: 'none', money: 'none', receipt: null, paymentSucceeded: false };
    case 'cleared':
      return creditOnReceipt
        ? { allocations: 'none', money: 'none', receipt: 'issued', paymentSucceeded: false }
        : { allocations: 'clear_provisional', money: 'takes_effect', receipt: 'issued', paymentSucceeded: true };
    case 'bounced':
      return creditOnReceipt
        ? { allocations: 'reverse_effective', money: 'reversed', receipt: 'cancelled', paymentSucceeded: false }
        : { allocations: 'reverse_provisional', money: 'none', receipt: 'cancelled', paymentSucceeded: false };
  }
}

/**
 * BR-MNY-04 / R-01 / OQ-05: whether a payment's money is in effect now (its allocations, ledger row and advance lot stand). A
 * non-cheque payment: once posted. A cheque: at received or deposited only with credit on receipt, once cleared always, never
 * once bounced or before it is received. A reversed payment (I5 slice 5, PAY-07): never.
 */
export function paymentMoneyInEffect(p: {
  readonly mode: string;
  readonly state: PaymentState;
  readonly posted: boolean;
  readonly creditOnReceipt: boolean | null;
}): boolean {
  // I5 slice 5 (PAY-07): a reversed payment's money was reversed exactly; none of it is in effect any more.
  if (p.state === 'reversed') return false;
  if (p.mode !== 'cheque') return p.posted;
  if (p.state === 'received' || p.state === 'deposited') return p.creditOnReceipt === true;
  return p.state === 'cleared';
}

/** One allocation row of a payment as stored (append-only): positive, or a reversal (negative, naming what it reverses). */
export interface PaymentAllocationFact {
  readonly id: string;
  readonly invoiceId: string;
  readonly amountMinor: bigint;
  readonly provisional: boolean;
  readonly reversesId: string | null;
}

/** One new reversal row: the negative of the allocation it reverses, of the same kind. */
export interface AllocationReversal {
  readonly reversesId: string;
  readonly invoiceId: string;
  readonly amountMinor: bigint;
  readonly provisional: boolean;
}

/** An invoice a reversal reopens, read under its row lock. */
export interface ReopenedInvoice {
  readonly invoiceId: string;
  readonly totalMinor: bigint;
  readonly paidMinor: bigint;
  readonly state: InvoiceState;
}

/** An overpayment lot of the payment that is not reversed yet, read under the account lock. */
export interface PaymentLotFact {
  readonly lotId: string;
  readonly originalMinor: bigint;
  readonly remainingMinor: bigint;
}

export interface InvoiceReopening {
  readonly invoiceId: string;
  readonly amountMinor: bigint;
  readonly paidAfterMinor: bigint;
  readonly stateAfter: InvoiceState;
}

export interface BounceReversal {
  readonly reversals: readonly AllocationReversal[];
  readonly invoices: readonly InvoiceReopening[];
  readonly lotReversals: readonly { readonly lotId: string; readonly amountMinor: bigint }[];
  /** What the reversed allocations held, paise. */
  readonly reversedMinor: bigint;
  /** What the reversed lots held, paise. */
  readonly advanceMinor: bigint;
  /** One ledger row restoring the dues and removing the advance; null when the money had not taken effect. */
  readonly ledger: LedgerDelta | null;
}

/** The live allocations: original rows (not reversals) that no reversal row names. */
function liveAllocations(rows: readonly PaymentAllocationFact[]): PaymentAllocationFact[] {
  const reversed = new Set(rows.filter((r) => r.reversesId !== null).map((r) => r.reversesId as string));
  return rows.filter((r) => r.reversesId === null && !reversed.has(r.id));
}

const reversalOf = (a: PaymentAllocationFact): AllocationReversal => ({
  reversesId: a.id,
  invoiceId: a.invoiceId,
  amountMinor: -a.amountMinor,
  provisional: a.provisional,
});

/**
 * PAY-05 / E2E-04 / RCT-06 / BR-MNY-03 / BR-MNY-04: a bounce reverses exactly what the cheque did, append-only. With the money
 * in effect (credit on receipt): every live effective allocation gets a reversal row, its invoice goes back through the invoice
 * machine (`paid` / `partially_paid` -> `partially_paid` / `posted`), every overpayment lot of the cheque is reversed whole,
 * and one ledger delta restores the dues and removes the advance; reversals plus lots must equal the payment. Without it, only
 * the live provisional allocations are reversed and nothing financial changes. OQ-126: a lot a later invoice already used is made
 * whole first by `lotCreditReversal` (`bounceWithCredit` composes the two); a lot still used here is INVALID_STATE
 * `advance_applied`, an invariant the caller never reaches.
 */
export function bounceReversal(input: {
  readonly amountMinor: bigint;
  readonly moneyInEffect: boolean;
  readonly allocations: readonly PaymentAllocationFact[];
  readonly invoices: readonly ReopenedInvoice[];
  readonly lots: readonly PaymentLotFact[];
}): Result<BounceReversal, DomainError> {
  const live = liveAllocations(input.allocations);
  if (live.some((a) => a.provisional === input.moneyInEffect))
    return err(
      invalidState(
        input.moneyInEffect
          ? 'A provisional allocation is still live although the money took effect (OQ-05)'
          : 'An effective allocation is live although the money has not taken effect (OQ-05)',
      ),
    );
  const reversals = live.map(reversalOf);
  const reversedMinor = live.reduce((sum, a) => sum + a.amountMinor, 0n);
  if (!input.moneyInEffect)
    return ok({ reversals, invoices: [], lotReversals: [], reversedMinor, advanceMinor: 0n, ledger: null });

  const byId = new Map(input.invoices.map((i) => [i.invoiceId, i] as const));
  const paid = new Map<string, bigint>();
  const reopened: InvoiceReopening[] = [];
  for (const a of live) {
    const invoice = byId.get(a.invoiceId);
    if (!invoice) return err(invalidState('An invoice the cheque settled was not read for its reversal'));
    if (invoice.state !== 'paid' && invoice.state !== 'partially_paid')
      return err(invalidState('Only a paid or partially paid invoice can be reopened by a bounce (ADR-0011)'));
    const before = paid.get(a.invoiceId) ?? invoice.paidMinor;
    const after = before - a.amountMinor;
    if (after < 0n) return err(invalidState('A reversal would make an invoice’s paid amount negative (BR-MNY-04)'));
    paid.set(a.invoiceId, after);
    reopened.push({
      invoiceId: a.invoiceId,
      amountMinor: a.amountMinor,
      paidAfterMinor: after,
      stateAfter: invoice.state,
    });
  }
  const invoices: InvoiceReopening[] = [];
  for (const r of reopened) {
    const invoice = byId.get(r.invoiceId) as ReopenedInvoice;
    const settled = settlementOf(invoice.totalMinor, r.paidAfterMinor);
    if (!settled.ok) return settled;
    const moved =
      settled.value === invoice.state ? ok(invoice.state) : invoiceMachine.transition(invoice.state, settled.value);
    if (!moved.ok) return moved;
    invoices.push({ ...r, stateAfter: moved.value });
  }

  if (input.lots.some((l) => l.remainingMinor !== l.originalMinor))
    return err(
      invalidState('The advance from this cheque was already used by an invoice; reverse that application first', [
        { reason: 'advance_applied' },
      ]),
    );
  const lotReversals = input.lots.map((l) => ({ lotId: l.lotId, amountMinor: l.originalMinor }));
  const advanceMinor = lotReversals.reduce((sum, l) => sum + l.amountMinor, 0n);
  if (reversedMinor + advanceMinor !== input.amountMinor)
    return err(invalidState('The reversed allocations and advance must add up to the cheque (BR-MNY-04)'));
  return ok({
    reversals,
    invoices,
    lotReversals,
    reversedMinor,
    advanceMinor,
    ledger: { balanceDelta: reversedMinor, advanceDelta: -advanceMinor },
  });
}

/**
 * OQ-05: at clearance (credit on receipt off) the cheque's live provisional allocations are reversed (append-only, provisional
 * rows) and requested again as effective invoice-level amounts, which the posting re-validates against the invoices under
 * their locks. A live effective allocation means the money already took effect (INVALID_STATE).
 */
export function provisionalClearing(
  allocations: readonly PaymentAllocationFact[],
): Result<{ readonly reversals: AllocationReversal[]; readonly requested: ManualInvoiceRequest[] }, DomainError> {
  const live = liveAllocations(allocations);
  if (live.some((a) => !a.provisional))
    return err(invalidState('The cheque’s allocations already took effect (OQ-05)'));
  return ok({
    reversals: live.map(reversalOf),
    requested: live.map((a) => ({ invoiceId: a.invoiceId, amountMinor: a.amountMinor })),
  });
}

/**
 * PAY-05: the date a cheque was deposited, cleared or bounced: a property-local day no later than today and no earlier than the
 * cheque's previous date (the payment date, or the last status date). VALIDATION_FAILED on `date` otherwise. OQ-129: these two
 * checks are input validation only; there is no post-dated-cheque or three-month stale-cheque rule.
 */
export function checkChequeStatusDate(input: {
  readonly date: LocalDate;
  readonly today: LocalDate;
  readonly notBefore: LocalDate;
}): Result<LocalDate, DomainError> {
  if (compareLocalDate(input.date, input.today) > 0) return err(invalidField('date', 'cannot be in the future'));
  if (compareLocalDate(input.date, input.notBefore) < 0)
    return err(invalidField('date', 'cannot be before the payment date or the cheque’s previous status date'));
  return ok(input.date);
}

export type BounceChargePlan =
  | { readonly kind: 'none' }
  | { readonly kind: 'skipped'; readonly reason: 'charge_head_inactive' }
  | { readonly kind: 'charge'; readonly chargeHeadId: string; readonly amountMinor: bigint };

/**
 * OQ-103 / PAY-05 (slice 1 note m10): the bounce charge of a property: none when unset; the configured head must still be live
 * at bounce time (otherwise it is skipped, never charged under an archived head); else one charge of the fixed amount.
 */
export function bounceChargePlan(
  settings: { readonly bounceChargeHeadId: string | null; readonly bounceChargeMinor: bigint | null },
  liveHeadIds: ReadonlySet<string>,
): BounceChargePlan {
  if (settings.bounceChargeHeadId === null || settings.bounceChargeMinor === null) return { kind: 'none' };
  if (!liveHeadIds.has(settings.bounceChargeHeadId)) return { kind: 'skipped', reason: 'charge_head_inactive' };
  return { kind: 'charge', chargeHeadId: settings.bounceChargeHeadId, amountMinor: settings.bounceChargeMinor };
}

/** BR-PAY-05 / RCT-06 / OQ-06: the watermark a receipt carries: "Subject to Realisation" while provisional, "Cancelled". */
export type ReceiptWatermark = 'subject_to_realisation' | 'cancelled';

export function receiptWatermark(state: ReceiptState): ReceiptWatermark | null {
  if (state === 'provisional') return 'subject_to_realisation';
  if (state === 'cancelled') return 'cancelled';
  return null;
}

/** PAY-04: a cheque number is 1 to 20 letters, digits or hyphens. */
export const CHEQUE_NUMBER_RE = /^[A-Za-z0-9-]{1,20}$/;

export function isChequeNumber(value: unknown): value is string {
  return typeof value === 'string' && CHEQUE_NUMBER_RE.test(value);
}

// ---------- I5 slice 3 fix pass (OQ-126 to OQ-133; architect M1, M3, m2, m3, m4) ----------

/** OQ-126: one live credit application of a cheque's overpayment lot (positive, not reversed), read under the account lock. */
export interface LotApplicationFact {
  readonly id: string;
  readonly lotId: string;
  readonly invoiceId: string;
  readonly amountMinor: bigint;
  /** When it was applied (ISO instant); the reversal goes newest first. */
  readonly appliedAt: string;
}

export interface CreditApplicationReversal {
  readonly reversesId: string;
  readonly lotId: string;
  readonly invoiceId: string;
  /** The negative of the application (OQ-62). */
  readonly amountMinor: bigint;
}

export interface LotCreditReversal {
  /** Newest application first. */
  readonly reversals: readonly CreditApplicationReversal[];
  /** One row per invoice, ascending id: what the credit had paid on it and where it stands after. */
  readonly invoices: readonly InvoiceReopening[];
  readonly appliedMinor: bigint;
  /** The lots made whole again (what they held before any application). */
  readonly lots: readonly PaymentLotFact[];
  /** The dues come back and the advance returns to its lots (OQ-62: equal deltas). */
  readonly ledger: LedgerDelta;
}

const byIdAsc = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Reopens invoices by the amounts given, through the invoice machine (ADR-0011 Addendum B). */
function reopenInvoices(
  amounts: ReadonlyMap<string, bigint>,
  invoices: readonly ReopenedInvoice[],
  what: string,
): Result<InvoiceReopening[], DomainError> {
  const byId = new Map(invoices.map((i) => [i.invoiceId, i] as const));
  const out: InvoiceReopening[] = [];
  for (const invoiceId of [...amounts.keys()].sort(byIdAsc)) {
    const amount = amounts.get(invoiceId) as bigint;
    const invoice = byId.get(invoiceId);
    if (!invoice) return err(invalidState(`An invoice ${what} was not read for its reversal`));
    if (invoice.state !== 'paid' && invoice.state !== 'partially_paid')
      return err(invalidState('Only a paid or partially paid invoice can be reopened by a bounce (ADR-0011)'));
    const after = invoice.paidMinor - amount;
    if (after < 0n) return err(invalidState('A reversal would make an invoice’s paid amount negative (BR-MNY-04)'));
    const settled = settlementOf(invoice.totalMinor, after);
    if (!settled.ok) return settled;
    const moved =
      settled.value === invoice.state ? ok(invoice.state) : invoiceMachine.transition(invoice.state, settled.value);
    if (!moved.ok) return moved;
    out.push({ invoiceId, amountMinor: amount, paidAfterMinor: after, stateAfter: moved.value });
  }
  return ok(out);
}

/**
 * OQ-126 / ADR-0011 Addendum B / ADR-0015 Addendum C: before a bounced cheque's overpayment lot is reversed, every live
 * application of that lot to a later invoice is reversed, newest first, append-only: each invoice goes back through the invoice
 * machine and the amount returns to the lot, so the lot is whole again. The applications must account exactly for what each lot
 * lost (BR-MNY-04); an invoice not read under its lock, or one not paid or partially paid, is INVALID_STATE.
 */
export function lotCreditReversal(input: {
  readonly lots: readonly PaymentLotFact[];
  readonly applications: readonly LotApplicationFact[];
  readonly invoices: readonly ReopenedInvoice[];
}): Result<LotCreditReversal, DomainError> {
  const lots = new Map(input.lots.map((l) => [l.lotId, l] as const));
  const used = new Map<string, bigint>();
  for (const a of input.applications) {
    if (!lots.has(a.lotId)) return err(invalidState('A credit application names a lot that is not this cheque’s'));
    if (a.amountMinor <= 0n) return err(invalidState('Only an applied credit can be reversed (OQ-62)'));
    used.set(a.lotId, (used.get(a.lotId) ?? 0n) + a.amountMinor);
  }
  for (const l of input.lots)
    if ((used.get(l.lotId) ?? 0n) !== l.originalMinor - l.remainingMinor)
      return err(invalidState('The lot’s applications do not account for what it lost (BR-MNY-04)'));
  const newestFirst = [...input.applications].sort((a, b) =>
    a.appliedAt !== b.appliedAt ? (a.appliedAt < b.appliedAt ? 1 : -1) : byIdAsc(b.id, a.id),
  );
  const reversals = newestFirst.map((a) => ({
    reversesId: a.id,
    lotId: a.lotId,
    invoiceId: a.invoiceId,
    amountMinor: -a.amountMinor,
  }));
  const perInvoice = new Map<string, bigint>();
  for (const a of input.applications) perInvoice.set(a.invoiceId, (perInvoice.get(a.invoiceId) ?? 0n) + a.amountMinor);
  const invoices = reopenInvoices(perInvoice, input.invoices, 'the cheque’s lot paid');
  if (!invoices.ok) return invoices;
  const appliedMinor = input.applications.reduce((sum, a) => sum + a.amountMinor, 0n);
  return ok({
    reversals,
    invoices: invoices.value,
    appliedMinor,
    lots: input.lots.map((l) => ({ ...l, remainingMinor: l.originalMinor })),
    ledger: { balanceDelta: appliedMinor, advanceDelta: appliedMinor },
  });
}

/** One invoice a bounce leaves changed, after the credit reversal and the allocation reversal both (written once). */
export interface BouncedInvoice {
  readonly invoiceId: string;
  readonly paidAfterMinor: bigint;
  readonly stateAfter: InvoiceState;
}

/**
 * OQ-126 / PAY-05 / E2E-04 / BR-MNY-04: the whole bounce, pure. First the lot's credit applications are reversed (the lot made
 * whole), then the cheque's allocations and its lots (`bounceReversal`, reading each invoice as the credit reversal left it).
 * `invoices` is the final state of every invoice touched (ascending id, each written once); `ledger` is one combined delta (the
 * dues the allocations and the credit had paid come back, the advance loses what the lots still held), or null when the money
 * had not taken effect.
 */
export function bounceWithCredit(input: {
  readonly amountMinor: bigint;
  readonly moneyInEffect: boolean;
  readonly allocations: readonly PaymentAllocationFact[];
  readonly lots: readonly PaymentLotFact[];
  readonly applications: readonly LotApplicationFact[];
  readonly invoices: readonly ReopenedInvoice[];
}): Result<
  {
    readonly credit: LotCreditReversal;
    readonly bounce: BounceReversal;
    readonly invoices: readonly BouncedInvoice[];
    readonly ledger: LedgerDelta | null;
  },
  DomainError
> {
  if (!input.moneyInEffect && (input.lots.length > 0 || input.applications.length > 0))
    return err(invalidState('A cheque whose money is not in effect has no lot to reverse (OQ-05)'));
  const credit = lotCreditReversal({ lots: input.lots, applications: input.applications, invoices: input.invoices });
  if (!credit.ok) return credit;
  const afterCredit = new Map(input.invoices.map((i) => [i.invoiceId, i] as const));
  for (const r of credit.value.invoices) {
    const before = afterCredit.get(r.invoiceId) as ReopenedInvoice;
    afterCredit.set(r.invoiceId, { ...before, paidMinor: r.paidAfterMinor, state: r.stateAfter });
  }
  const bounce = bounceReversal({
    amountMinor: input.amountMinor,
    moneyInEffect: input.moneyInEffect,
    allocations: input.allocations,
    invoices: [...afterCredit.values()],
    lots: credit.value.lots,
  });
  if (!bounce.ok) return bounce;
  const final = new Map<string, BouncedInvoice>();
  for (const r of credit.value.invoices)
    final.set(r.invoiceId, { invoiceId: r.invoiceId, paidAfterMinor: r.paidAfterMinor, stateAfter: r.stateAfter });
  for (const r of bounce.value.invoices)
    final.set(r.invoiceId, { invoiceId: r.invoiceId, paidAfterMinor: r.paidAfterMinor, stateAfter: r.stateAfter });
  const ledger = bounce.value.ledger
    ? {
        balanceDelta: bounce.value.ledger.balanceDelta + credit.value.ledger.balanceDelta,
        advanceDelta: bounce.value.ledger.advanceDelta + credit.value.ledger.advanceDelta,
      }
    : null;
  return {
    ok: true,
    value: {
      credit: credit.value,
      bounce: bounce.value,
      invoices: [...final.keys()].sort(byIdAsc).map((id) => final.get(id) as BouncedInvoice),
      ledger,
    },
  };
}

/** OQ-103 / OQ-127 / OQ-131 / OQ-133: what happened to the bounce charge, as recorded on the cheque's history. */
export const BOUNCE_CHARGE_OUTCOMES = [
  'none',
  'charged',
  'charge_head_inactive',
  'unit_not_billable',
  'member_archived',
  'party_mismatch',
  'charge_not_postable',
  'waived',
] as const;
export type BounceChargeOutcome = (typeof BOUNCE_CHARGE_OUTCOMES)[number];

/** OQ-133: what the published unit and member facts say about the account's party (read before the transaction). */
export type BounceParty = 'billable' | 'unit_not_billable' | 'member_archived' | 'party_mismatch';

export type BounceChargeDecision =
  | { readonly kind: 'none' }
  | { readonly kind: 'skipped'; readonly outcome: Exclude<BounceChargeOutcome, 'none' | 'charged'> }
  | { readonly kind: 'charge'; readonly chargeHeadId: string; readonly amountMinor: bigint };

interface BounceChargeSettings {
  readonly bounceChargeHeadId: string | null;
  readonly bounceChargeMinor: bigint | null;
}

const chargeConfigured = (s: BounceChargeSettings): boolean =>
  s.bounceChargeHeadId !== null && s.bounceChargeMinor !== null;

/** OQ-133 (architect m3): residency and the registry are read only when a charge is configured and not waived. */
export function readsBounceParty(settings: BounceChargeSettings, waive: boolean): boolean {
  return chargeConfigured(settings) && !waive;
}

/**
 * OQ-103 / OQ-131 / OQ-133 / slice 1 note m10: the bounce charge of one bounce. None when the property has none configured; a
 * waiver of a configured charge is `waived` (audited); a head that is no longer live is `charge_head_inactive`; then the party
 * read before the transaction decides (a blocked unit or a parking space, an archived member, or a party that no longer
 * matches the account, or was not read, is skipped under its own label); otherwise one charge of the fixed amount.
 */
export function bounceChargeDecision(input: {
  readonly settings: BounceChargeSettings;
  readonly liveHeadIds: ReadonlySet<string>;
  readonly waive: boolean;
  readonly party: BounceParty | null;
}): BounceChargeDecision {
  const plan = bounceChargePlan(input.settings, input.liveHeadIds);
  if (plan.kind === 'none') return plan;
  if (input.waive) return { kind: 'skipped', outcome: 'waived' };
  if (plan.kind === 'skipped') return { kind: 'skipped', outcome: plan.reason };
  const party = input.party ?? 'party_mismatch';
  if (party !== 'billable') return { kind: 'skipped', outcome: party };
  return plan;
}

/**
 * OQ-132 / OQ-05: at clearance each provisional amount is cut to what its invoice still has open (`openMinor`: total less what
 * is paid and what other cheques hold provisionally); an invoice no longer open takes nothing. What is cut is reported and goes
 * to advance with the rest of the cheque.
 */
export function clearanceFit(
  requested: readonly ManualInvoiceRequest[],
  open: readonly { readonly invoiceId: string; readonly openMinor: bigint }[],
): { readonly fitted: ManualInvoiceRequest[]; readonly unplacedMinor: bigint } {
  const openById = new Map(open.map((o) => [o.invoiceId, o.openMinor] as const));
  const fitted: ManualInvoiceRequest[] = [];
  let unplacedMinor = 0n;
  for (const r of requested) {
    const room = openById.get(r.invoiceId) ?? 0n;
    const amount = r.amountMinor < room ? r.amountMinor : room > 0n ? room : 0n;
    unplacedMinor += r.amountMinor - amount;
    if (amount > 0n) fitted.push({ invoiceId: r.invoiceId, amountMinor: amount });
  }
  return { fitted, unplacedMinor };
}

/**
 * OQ-130: the key two cheques are compared by: the bank trimmed, lower-cased and its inner spaces collapsed, and the cheque
 * number trimmed and lower-cased. None without both.
 */
export function chequeDuplicateKeyOf(
  bankName: string | null,
  chequeNumber: string | null,
): { readonly bank: string; readonly number: string } | null {
  if (bankName === null || chequeNumber === null) return null;
  const bank = bankName.trim().replace(/\s+/g, ' ').toLowerCase();
  const number = chequeNumber.trim().toLowerCase();
  return bank.length > 0 && number.length > 0 ? { bank, number } : null;
}

/**
 * OQ-128: the realisation marker of `payment.succeeded.v1`: a cheque whose money takes effect before it clears (credit on
 * receipt) is `subject_to_realisation` (its consumers also handle `cheque.bounced.v1` as compensation); everything else `final`.
 */
export function paymentRealisation(p: {
  readonly mode: string;
  readonly state: PaymentState;
}): 'final' | 'subject_to_realisation' {
  return p.mode === 'cheque' && (p.state === 'received' || p.state === 'deposited')
    ? 'subject_to_realisation'
    : 'final';
}

/**
 * Architect m4 (R-01, OQ-06): the receipt state a payment's state implies, for the nightly check. A cheque received or deposited
 * has a provisional receipt, a cleared one an issued receipt, a bounced one a cancelled receipt; a posted non-cheque payment an
 * issued receipt. Null where the state implies none yet (waiting, rejected). I5 slice 5 (PAY-07, RCT-06, BR-PAY-08): a reversed
 * payment keeps its receipt, cancelled.
 */
export function expectedReceiptState(p: { readonly mode: string; readonly state: PaymentState }): ReceiptState | null {
  if (p.state === 'reversed') return 'cancelled';
  if (p.mode === 'cheque') {
    if (p.state === 'received' || p.state === 'deposited') return 'provisional';
    if (p.state === 'cleared') return 'issued';
    if (p.state === 'bounced') return 'cancelled';
    return null;
  }
  return p.state === 'success' ? 'issued' : null;
}
