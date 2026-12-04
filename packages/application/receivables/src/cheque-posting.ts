import { abort, auditBy, must, UseCaseAbort } from '@propsquare/application-kernel';
import { releaseBooking } from './booking-reservations';
import {
  bounceAllowedWithReversal,
  bounceChargeDecision,
  bounceWithCredit,
  checkChequeStatusDate,
  invoiceMachine,
  refundLotReapplication,
  settlementOf,
  type InvoiceState,
  clearanceFit,
  chequeStatusTransition,
  chequeStepEffects,
  nextLedgerEntry,
  paymentMoneyInEffect,
  provisionalClearing,
  receiptMachine,
  validateManualAllocation,
  type AllocationReversal,
  type BounceChargeOutcome,
  type BounceParty,
  type ChequeStatusTarget,
  type PaymentEffects,
  type PaymentLedgerEntryType,
} from '@propsquare/domain-receivables';
import { domainError, type LocalDate } from '@propsquare/shared-kernel';
import { versionConflict } from './access';
import {
  CHEQUE_BOUNCE_CHARGE_SKIPPED,
  CHEQUE_BOUNCED,
  PAYMENT_SUCCEEDED,
  RECEIPT_CANCELLED,
  RECEIPT_ISSUED,
  type ChequeBounceChargeSkippedPayload,
  type ChequeBouncedPayload,
  type ReceiptCancelledPayload,
  type ReceiptIssuedPayload,
} from './events';
import { chargeHeadLines } from './invoices';
import {
  allocationFacts,
  allocationInvoiceOf,
  liveAllocationRows,
  succeededPayload,
  writeEffectiveMoney,
} from './payment-money';
import { billToOf } from './posting-plan';
import { postInvoices, type PostingContext, type PostingGate, type PostingDraft } from './posting';
import type {
  AccountParty,
  AccountRow,
  InvoiceRow,
  PaymentAllocationRow,
  PaymentRow,
  ReceiptRow,
  ReceivablesDeps,
  ReceivablesTx,
} from './ports';

/**
 * I5 slice 3 (PAY-05, BR-PAY-05, RCT-06, E2E-04, OQ-05, OQ-06, OQ-103; ADR-0011 ruling 3, ADR-0015 with addendum E): a cheque's
 * status after it is received. One transaction in the ADR-0015 order: the idempotency claim, the posting gate FOR SHARE, the
 * payer's account FOR UPDATE, the payment row FOR UPDATE, the invoices the step touches FOR UPDATE ascending id, the receipt row,
 * and (a bounce charge) the invoice series row last. Every ledger row is dated on the posting day.
 */

export interface ChequeStatusInput {
  readonly version: number;
  /** PAY-05: deposited, cleared or bounced. */
  readonly status: unknown;
  /** The property-local day it happened. */
  readonly date: unknown;
  /** PAY-05: the bounce reason, 1 to 500 characters after trimming; refused on another status. */
  readonly reason?: unknown;
  /** OQ-131: waive the configured bounce charge for this bounce (boolean, audited); refused on another status. */
  readonly waiveCharge?: unknown;
}

/** OQ-103: what the bounce charge is raised against, read before the transaction opens (OQ-64, OQ-78). */
export interface ChequeBillingParty {
  readonly party: AccountParty;
  readonly billTo: { readonly memberId: string; readonly name: string } | null;
  readonly unitLabel: string | null;
  /** BR-BIL-04 / BR-PRK-08: a blocked unit or a parking space is never invoiced. */
  readonly billable: boolean;
  /** OQ-133: why the party is not billable, as its own label (`billable` when it is). */
  readonly state: BounceParty;
}

/**
 * OQ-103 / OQ-64 / OQ-78: the party of an account and its bill-to person for the bounce charge, from the published unit and
 * member facts; read before any transaction (never a second connection inside one).
 */
export async function chequeBillingParty(
  d: ReceivablesDeps,
  tenantId: string,
  propertyId: string,
  account: AccountRow,
  now: Date,
): Promise<ChequeBillingParty> {
  if (account.unitId) {
    const [unit] = await d.parties.units(tenantId, propertyId, [account.unitId]);
    const billable = !!unit && unit.status !== 'blocked' && !unit.isParkingSpace;
    const occupant = (await d.parties.primaryOccupants(tenantId, propertyId, [account.unitId], now))[0];
    const members = occupant ? await d.parties.members(tenantId, propertyId, [occupant.memberId]) : [];
    const names = new Map(members.filter((m) => m.status !== 'archived').map((m) => [m.id, m.name] as const));
    return {
      party: { kind: 'unit', id: account.unitId },
      billTo: billToOf({ kind: 'unit', occupantMemberId: occupant?.memberId ?? null }, names),
      unitLabel: unit?.code ?? null,
      billable,
      state: billable ? 'billable' : 'unit_not_billable',
    };
  }
  const memberId = account.memberId ?? '';
  const [member] = await d.parties.members(tenantId, propertyId, [memberId]);
  const live = member && member.status !== 'archived';
  return {
    party: { kind: 'member', id: memberId },
    billTo: live ? billToOf({ kind: 'member', memberId }, new Map([[member.id, member.name]])) : null,
    unitLabel: null,
    billable: !!live,
    state: live ? 'billable' : 'member_archived',
  };
}

/** The reversal rows of a step: each the negative of what it reverses, with its line breakdown negated (append-only). */
function reversalRows(
  ctx: PostingContext,
  payment: PaymentRow,
  account: AccountRow,
  rows: readonly PaymentAllocationRow[],
  reversals: readonly AllocationReversal[],
): PaymentAllocationRow[] {
  const byId = new Map(rows.map((r) => [r.id, r] as const));
  const now = ctx.clock.now();
  return reversals.map((r) => ({
    id: ctx.ids.next(),
    paymentId: payment.id,
    accountId: account.id,
    invoiceId: r.invoiceId,
    amountMinor: r.amountMinor,
    lines: (byId.get(r.reversesId)?.lines ?? []).map((l) => ({ lineId: l.lineId, amountMinor: -l.amountMinor })),
    provisional: r.provisional,
    reversesId: r.reversesId,
    createdAt: now,
  }));
}

/**
 * OQ-05: a cheque clears with credit on receipt off: its live provisional allocations are reversed (provisional rows) and
 * written again as effective allocations, re-validated against the open invoices under their locks; the invoices, one
 * `allocation_cleared` ledger row and the overpayment lot follow (`writeEffectiveMoney`).
 */
async function clearProvisional(
  tx: ReceivablesTx,
  ctx: PostingContext,
  gate: PostingGate,
  payment: PaymentRow,
  account: AccountRow,
): Promise<PaymentEffects> {
  const rows = (await tx.payments.allocationsOf([payment.id])).get(payment.id) ?? [];
  const clearing = must(provisionalClearing(allocationFacts(rows)));
  // ADR-0015: the payer's open invoices FOR UPDATE ascending id, before the cheque's provisional rows are reversed.
  const open = await tx.payments.openInvoicesOf(account.id);
  const reversed = reversalRows(ctx, payment, account, rows, clearing.reversals);
  if (reversed.length > 0) await tx.payments.insertAllocations(reversed);
  // OQ-132: with its own rows reversed, what other cheques still hold provisionally is not open to this one; each amount is
  // cut to what its invoice still has open and the rest goes to advance (audited). Unreachable today; never stuck.
  const held = await tx.payments.provisionalOutstanding(open.map((o) => o.invoice.id));
  const invoices = open.map((o) => allocationInvoiceOf(o.invoice, o.lines, held.get(o.invoice.id) ?? 0n));
  const fit = clearanceFit(
    clearing.requested,
    invoices.map((i) => ({ invoiceId: i.invoiceId, openMinor: i.totalMinor - i.settledMinor })),
  );
  const chosen = validateManualAllocation({ amountMinor: payment.amountMinor, invoices, requested: fit.fitted });
  if (!chosen.ok)
    abort(
      domainError('INVALID_STATE', 'The cheque’s provisional allocation no longer fits its invoices (OQ-05)', [
        { reason: 'provisional_allocation_stale' },
      ]),
    );
  if (fit.unplacedMinor > 0n)
    await tx.audit.record({
      action: 'receivables.cheque.clearance.reallocated',
      entityType: 'payment',
      entityId: payment.id,
      tenantId: ctx.tenantId,
      propertyId: ctx.propertyId,
      ...auditBy(ctx.actor, ctx.meta),
      before: {
        requested: clearing.requested.map((r) => ({ invoiceId: r.invoiceId, amountMinor: r.amountMinor.toString() })),
      },
      after: {
        fitted: fit.fitted.map((r) => ({ invoiceId: r.invoiceId, amountMinor: r.amountMinor.toString() })),
        toAdvanceMinor: fit.unplacedMinor.toString(),
      },
    });
  const money = await writeEffectiveMoney(
    tx,
    ctx,
    gate.today,
    payment,
    account,
    chosen.value,
    open,
    'allocation_cleared',
  );
  return money.effects;
}

interface ReopenedLine {
  readonly invoiceId: string;
  readonly amountMinor: bigint;
  readonly state: 'posted' | 'partially_paid';
}

/** I6 slice 8 fix F10 (arch m5): the audit action of a debt left on a `deposit_release` lot (ids and paise only). */
export const DEPOSIT_RELEASE_DEBT_ACTION = 'receivables.booking.deposit_release_debt';

/** I5 slice 5 (PAY-07): the money reversal of a bounce or of an approved payment reversal, as written. */
/** I6 slice 5 fix F1 (OQ-217, OQ-210): a reopened booking invoice its refund lot could not settle in full (ids and paise). */
export interface RefundDebt {
  readonly invoiceId: string;
  readonly lotId: string;
  /**
   * I6 slice 8 fix F10 (arch m5, NFR-13): the origin of the lot the debt is left on: a booking refund (slice 5) or a released
   * deposit (slice 8). Each has its own audit action and alert name.
   */
  readonly origin: 'booking_refund' | 'deposit_release';
  readonly appliedMinor: bigint;
  readonly debtMinor: bigint;
}

export interface MoneyReversal {
  /** F1: the reopened booking invoices whose refund lot no longer covered them (spent meanwhile); alerted by the caller. */
  readonly refundDebts?: readonly RefundDebt[];
  readonly moneyReversed: boolean;
  readonly reversedMinor: bigint;
  readonly advanceMinor: bigint;
  readonly invoices: ReopenedLine[];
  /** OQ-126: the credit of the lot that later invoices had used, reversed first, and those invoices. */
  readonly creditReversedMinor: bigint;
  readonly creditInvoices: ReopenedLine[];
}

const reopenedState = (state: string): 'posted' | 'partially_paid' =>
  state === 'partially_paid' ? 'partially_paid' : 'posted';

/** I5 slice 5 (PAY-07): what a money reversal is for: its ledger entry type and the causes named on its credit and lot rows. */
export interface MoneyReversalCause {
  readonly entryType: Extract<PaymentLedgerEntryType, 'cheque_bounced' | 'payment_reversed'>;
  readonly creditReason: string;
  readonly lotReason: string;
}

const BOUNCE_CAUSE: MoneyReversalCause = {
  entryType: 'cheque_bounced',
  creditReason: 'Cheque bounced (PAY-05, OQ-126)',
  lotReason: 'Cheque bounced (PAY-05)',
};

/**
 * PAY-05 / E2E-04 / RCT-06 / OQ-126: the exact reversal of a bounced cheque. With its money in effect: the live credit
 * applications of its lot are reversed newest first (append-only rows, OQ-62), then its allocations (reversal rows) and its lot
 * (reversed whole); every invoice touched (the union of the cheque's and the credited ones, locked once in ascending id after
 * the account and the payment row) is reopened through the invoice machine once, from its final state; one `cheque_bounced`
 * ledger row carries the combined delta (ADR-0015 addendum F). Otherwise the provisional allocations are reversed and nothing
 * financial changes.
 * I5 slice 5 (PAY-07): an approved payment reversal is the same exact reversal of money in effect, under its own `cause` (a
 * `payment_reversed` ledger row and its own reasons on the credit and lot rows).
 */
export async function reversePaymentMoney(
  tx: ReceivablesTx,
  ctx: PostingContext,
  gate: PostingGate,
  payment: PaymentRow,
  account: AccountRow,
  cause: MoneyReversalCause = BOUNCE_CAUSE,
): Promise<MoneyReversal> {
  const rows = (await tx.payments.allocationsOf([payment.id])).get(payment.id) ?? [];
  const moneyInEffect = paymentMoneyInEffect({
    mode: payment.mode,
    state: payment.state,
    posted: payment.postedAt !== null,
    creditOnReceipt: payment.creditOnReceipt ?? null,
  });
  // Read under the account lock: the lots of the cheque and what later invoices took from them (OQ-126).
  const lots = moneyInEffect ? (await tx.payments.overpaymentLotsOf(payment.id)).filter((l) => !l.reversed) : [];
  const applications = lots.length > 0 ? await tx.credit.liveApplicationsOfLots(lots.map((l) => l.lotId)) : [];
  // ADR-0015 / OQ-126: the union of the invoices the cheque settled and those its lot paid, FOR UPDATE once, ascending id.
  const touched = moneyInEffect
    ? [
        ...new Set([...liveAllocationRows(rows).map((r) => r.invoiceId), ...applications.map((a) => a.invoiceId)]),
      ].sort()
    : [];
  const invoices: InvoiceRow[] = [];
  for (const id of touched) {
    const invoice = await tx.invoices.get(id, { forUpdate: true });
    if (invoice) invoices.push(invoice);
  }
  const result = must(
    bounceWithCredit({
      amountMinor: payment.amountMinor,
      moneyInEffect,
      allocations: allocationFacts(rows),
      lots: lots.map((l) => ({ lotId: l.lotId, originalMinor: l.originalMinor, remainingMinor: l.remainingMinor })),
      applications: applications.map((a) => ({
        id: a.id,
        lotId: a.lotId,
        invoiceId: a.invoiceId,
        amountMinor: a.amountMinor,
        appliedAt: a.createdAt.toISOString(),
      })),
      invoices: invoices.map((i) => ({
        invoiceId: i.id,
        totalMinor: i.totalMinor,
        paidMinor: i.amountPaidMinor,
        state: i.status,
      })),
    }),
  );
  // OQ-126 / OQ-62: the credit returns to the lot first, newest application first (append-only reversal rows).
  for (const r of result.credit.reversals)
    await tx.credit.insertApplication(
      {
        id: ctx.ids.next(),
        accountId: account.id,
        lotId: r.lotId,
        invoiceId: r.invoiceId,
        reversesId: r.reversesId,
        amountMinor: r.amountMinor,
      },
      cause.creditReason,
    );
  const reversed = reversalRows(ctx, payment, account, rows, result.bounce.reversals);
  if (reversed.length > 0) await tx.payments.insertAllocations(reversed);
  // ADR-0011 Addendum B: each invoice goes back through the invoice machine once, to its final state.
  const byId = new Map(invoices.map((i) => [i.id, i] as const));
  const finalState = new Map<string, string>();
  /** F1: each touched invoice as it stands after the reversal (for the refund lot's settlement below). */
  const after = new Map(invoices.map((i) => [i.id, i] as const));
  for (const r of result.invoices) {
    const invoice = byId.get(r.invoiceId);
    if (!invoice) abort(domainError('INVALID_STATE', 'A reopened invoice is missing'));
    finalState.set(r.invoiceId, r.stateAfter);
    if (r.stateAfter === invoice.status && r.paidAfterMinor === invoice.amountPaidMinor) continue;
    const next: InvoiceRow = {
      ...invoice,
      status: r.stateAfter,
      amountPaidMinor: r.paidAfterMinor,
      version: invoice.version + 1,
    };
    if (!(await tx.invoices.update(next, invoice.version))) abort(versionConflict());
    after.set(next.id, next);
  }
  // Fix F4 (architect m2, OQ-217): a reversed booking payment's lot is reserved for its booking no longer (released once, in
  // this transaction, reason `reversed`), whatever order Bookings sees the success and the reversal in.
  if (payment.purpose === 'booking' && payment.bookingReference)
    await releaseBooking(tx, payment.bookingReference, 'reversed', (r) => r.paymentId === payment.id);
  for (const lot of result.bounce.lotReversals)
    await tx.credit.insertLotReversal({
      id: ctx.ids.next(),
      accountId: account.id,
      lotId: lot.lotId,
      amountMinor: lot.amountMinor,
      // The lot reversal names its cause; the staff's reason stays on the cheque's history or the reversal request (never in
      // the audit log).
      reason: cause.lotReason,
    });
  let state = { seq: account.ledgerSeq, balance: account.balanceMinor, advance: account.advanceBalanceMinor };
  if (result.ledger) {
    const next = must(nextLedgerEntry(state, result.ledger));
    // ADR-0015 addendum F: one combined row for the allocations, the credit reversal and the lot reversal.
    await tx.ledger.append({
      accountId: account.id,
      seq: next.seq,
      businessDate: gate.today,
      entryType: cause.entryType,
      refType: 'payment',
      balanceDelta: result.ledger.balanceDelta,
      advanceDelta: result.ledger.advanceDelta,
      balanceAfter: next.balanceAfter,
      advanceAfter: next.advanceAfter,
      refId: payment.id,
    });
    await tx.accounts.advance(account.id, {
      balance: next.balanceAfter,
      advance: next.advanceAfter,
      ledgerSeq: next.seq,
    });
    state = { seq: next.seq, balance: next.balanceAfter, advance: next.advanceAfter };
  }
  const refundDebts = await settleFromRefundLots(tx, ctx, gate, account, state, [...after.values()]);
  return {
    refundDebts,
    moneyReversed: moneyInEffect,
    reversedMinor: result.bounce.reversedMinor,
    advanceMinor: result.bounce.advanceMinor,
    invoices: result.bounce.invoices.map((r) => ({
      invoiceId: r.invoiceId,
      amountMinor: r.amountMinor,
      state: reopenedState(finalState.get(r.invoiceId) ?? r.stateAfter),
    })),
    creditReversedMinor: result.credit.appliedMinor,
    creditInvoices: result.credit.invoices.map((r) => ({
      invoiceId: r.invoiceId,
      amountMinor: r.amountMinor,
      state: reopenedState(finalState.get(r.invoiceId) ?? r.stateAfter),
    })),
  };
}

/**
 * I6 slice 5 fix F1 (OQ-217, OQ-210, BR-BIL-05, BR-MNY-04; ADR-0015): a booking invoice this reversal reopened that was refunded
 * (it has a `booking_refund` lot) is settled again from that lot first, in the reversal transaction, under the locks it already
 * holds (the gate, the account, the payment, the touched invoices): the lot was credit the reversed money paid for. Its unspent
 * remainder is applied (one credit application, one `credit_applied` row, the invoice through its machine); what the lot can no
 * longer cover (spent meanwhile) stays owed, audited and answered for the caller's alert (ids only). A lot on another account is
 * not touched here: the whole open balance is reported.
 */
async function settleFromRefundLots(
  tx: ReceivablesTx,
  ctx: PostingContext,
  gate: PostingGate,
  account: AccountRow,
  start: { seq: number; balance: bigint; advance: bigint },
  touched: readonly InvoiceRow[],
): Promise<RefundDebt[]> {
  const refundLotOf = tx.credit.bookingRefundLotOf;
  const depositLotOf = tx.credit.depositReleaseLotOf;
  if (!refundLotOf && !depositLotOf) return [];
  const debts: RefundDebt[] = [];
  let state = start;
  for (const touchedInvoice of [...touched].sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0))) {
    let invoice = touchedInvoice;
    if (invoice.status !== 'posted' && invoice.status !== 'partially_paid') continue;
    // I6 slice 8 (BKG-12, R13, BR-MNY-04): the unspent deposit-release credit is taken back first, then the refund lot (slice 5).
    const deposit = depositLotOf ? await depositLotOf.call(tx.credit, invoice.id) : null;
    const refund = refundLotOf ? await refundLotOf.call(tx.credit, invoice.id) : null;
    const lotIds = [deposit, refund].filter((x): x is string => x !== null);
    for (const [index, lotId] of lotIds.entries()) {
      const origin = lotId === deposit ? 'deposit_release' : 'booking_refund';
      const last = index === lotIds.length - 1;
      const lots = (await tx.credit.lotsOfMany([account.id])).get(account.id) ?? [];
      const lot = lots.find((l) => l.id === lotId);
      const plan = must(
        refundLotReapplication({
          lotRemainingMinor: lot ? lot.remainingMinor : 0n,
          invoiceTotalMinor: invoice.totalMinor,
          invoicePaidMinor: invoice.amountPaidMinor,
        }),
      );
      if (plan.appliedMinor > 0n) {
        const applicationId = ctx.ids.next();
        await tx.credit.insertApplication(
          {
            id: applicationId,
            accountId: account.id,
            lotId,
            invoiceId: invoice.id,
            reversesId: null,
            amountMinor: plan.appliedMinor,
          },
          null,
        );
        const step = must(
          nextLedgerEntry(state, { balanceDelta: -plan.appliedMinor, advanceDelta: -plan.appliedMinor }),
        );
        await tx.ledger.append({
          accountId: account.id,
          seq: step.seq,
          businessDate: gate.today,
          entryType: 'credit_applied',
          refType: 'credit_application',
          balanceDelta: -plan.appliedMinor,
          advanceDelta: -plan.appliedMinor,
          balanceAfter: step.balanceAfter,
          advanceAfter: step.advanceAfter,
          refId: applicationId,
        });
        await tx.accounts.advance(account.id, {
          balance: step.balanceAfter,
          advance: step.advanceAfter,
          ledgerSeq: step.seq,
        });
        state = { seq: step.seq, balance: step.balanceAfter, advance: step.advanceAfter };
        const paid = invoice.amountPaidMinor + plan.appliedMinor;
        // CLAUDE.md section 12: the settlement moves through the invoice machine, never by assignment.
        const settled = must(settlementOf(invoice.totalMinor, paid));
        const status =
          settled === invoice.status
            ? invoice.status
            : must(invoiceMachine.transition(invoice.status as InvoiceState, settled));
        const next = { ...invoice, status, amountPaidMinor: paid, version: invoice.version + 1 };
        if (!(await tx.invoices.update(next, invoice.version))) abort(versionConflict());
        invoice = next;
      }
      if (last && plan.debtMinor > 0n) {
        await tx.audit.record({
          // F10 (arch m5): a debt left on a released deposit's lot is named as such, never as a refund debt.
          action: origin === 'deposit_release' ? DEPOSIT_RELEASE_DEBT_ACTION : 'receivables.booking.refund_debt',
          entityType: 'invoice',
          entityId: invoice.id,
          tenantId: ctx.tenantId,
          propertyId: ctx.propertyId,
          ...auditBy(ctx.actor, ctx.meta),
          after: {
            invoiceId: invoice.id,
            lotId,
            appliedMinor: plan.appliedMinor.toString(),
            debtMinor: plan.debtMinor.toString(),
          },
        });
        debts.push({
          invoiceId: invoice.id,
          lotId,
          origin,
          appliedMinor: plan.appliedMinor,
          debtMinor: plan.debtMinor,
        });
      }
    }
  }
  return debts;
}

/** OQ-127: a lock wait or a version race stays a retryable 409; any other refusal of the charge's posting is recorded. */
const RETRYABLE = new Set<string>(['CONFLICT', 'VERSION_CONFLICT']);

interface ChargeResult {
  readonly outcome: BounceChargeOutcome;
  readonly invoiceId: string | null;
  readonly errorCode: string | null;
}

/**
 * OQ-103 / OQ-127 / OQ-131 / OQ-133 / PAY-05: the bounce charge, as an ad-hoc invoice posted in the bounce transaction (the I4
 * posting engine, its own series row last). The configured head is re-checked live now (slice 1 note m10); none when unset;
 * `waived` when staff waived it; a party that is not billable is skipped under its own label. The posting runs inside a
 * savepoint: when it refuses (a taxed head without a tax registration, an exhausted series), the savepoint rolls back, the
 * bounce still commits and the outcome is `charge_not_postable` with the error code (OQ-127). A lock timeout or a version race
 * is rethrown, a retryable 409.
 */
async function raiseBounceCharge(
  tx: ReceivablesTx,
  ctx: PostingContext,
  billing: ChequeBillingParty | null,
  waive: boolean,
): Promise<ChargeResult> {
  const settings = (await tx.paymentSettings.get())?.settings ?? null;
  if (!settings) return { outcome: 'none', invoiceId: null, errorCode: null };
  const live = new Set((await tx.chargeHeads.listLive()).map((h) => h.id));
  const decision = bounceChargeDecision({ settings, liveHeadIds: live, waive, party: billing?.state ?? null });
  if (decision.kind === 'none') return { outcome: 'none', invoiceId: null, errorCode: null };
  if (decision.kind === 'skipped') return { outcome: decision.outcome, invoiceId: null, errorCode: null };
  const party = billing as ChequeBillingParty;
  try {
    const invoiceId = await tx.savepoint(async () => {
      const lines = await chargeHeadLines(tx.chargeHeads, [
        { chargeHeadId: decision.chargeHeadId, description: null, amountMinor: decision.amountMinor },
      ]);
      const draft: PostingDraft = { party: party.party, lines, billTo: party.billTo, unitLabel: party.unitLabel };
      const [posted] = await postInvoices(tx, ctx, [draft]);
      if (!posted) abort(domainError('INVALID_STATE', 'The bounce charge was not posted'));
      return posted.invoice.id;
    });
    return { outcome: 'charged', invoiceId, errorCode: null };
  } catch (e) {
    if (e instanceof UseCaseAbort && !RETRYABLE.has(e.error.code))
      return { outcome: 'charge_not_postable', invoiceId: null, errorCode: e.error.code };
    throw e;
  }
}

/**
 * PAY-05: moves a cheque to `deposited`, `cleared` or `bounced` with its effects, inside the caller's transaction, after the
 * caller took the gate, the account and the payment row (in that order) and checked the version. Returns the payment as moved.
 */
export async function changeChequeStatus(
  tx: ReceivablesTx,
  ctx: PostingContext,
  gate: PostingGate,
  payment: PaymentRow,
  account: AccountRow,
  input: {
    readonly status: ChequeStatusTarget;
    readonly date: LocalDate;
    readonly reason: string | null;
    readonly billing: ChequeBillingParty | null;
    /** OQ-131: the configured bounce charge is waived for this bounce. */
    readonly waiveCharge?: boolean;
  },
): Promise<PaymentRow> {
  const target = must(chequeStatusTransition(payment, input.status));
  // Architect M3 (F3): a cheque moves only under the entity it was recorded with (a change is blocked while it is unsettled).
  if (payment.collectingEntityId !== gate.entity.id)
    abort(
      domainError('INVALID_STATE', 'The collecting entity changed since this cheque was recorded', [
        { reason: 'entity_changed' },
      ]),
    );
  const history = (await tx.payments.statusHistoryOf([payment.id])).get(payment.id) ?? [];
  const notBefore = history.reduce<LocalDate>(
    (latest, h) => (h.statusDate > latest ? h.statusDate : latest),
    payment.paymentDate,
  );
  const date = must(checkChequeStatusDate({ date: input.date, today: gate.today, notBefore }));
  const step = chequeStepEffects(target, payment.creditOnReceipt === true);
  const now = ctx.clock.now();

  let cleared: PaymentEffects | null = null;
  let bounce: MoneyReversal | null = null;
  if (target === 'bounced') {
    // I5 slice 5 (PAY-05, PAY-07): a reversal request waiting for a decision blocks a bounce of the same cheque.
    const requests = (await tx.payments.reversalRequestsOf([payment.id])).get(payment.id) ?? [];
    must(bounceAllowedWithReversal(requests.some((r) => r.decision === null)));
  }
  if (step.allocations === 'clear_provisional') cleared = await clearProvisional(tx, ctx, gate, payment, account);
  if (target === 'bounced') bounce = await reversePaymentMoney(tx, ctx, gate, payment, account);

  const moved: PaymentRow = { ...payment, state: target, version: payment.version + 1 };
  if (!(await tx.payments.update(moved, payment.version))) abort(versionConflict());

  // OQ-103: the bounce charge takes its invoice series row, the last lock of the posting (ADR-0015).
  const charge =
    target === 'bounced' ? await raiseBounceCharge(tx, ctx, input.billing, input.waiveCharge === true) : null;

  // OQ-06 / RCT-06: the receipt moves along its machine; a cancelled receipt keeps its number (BR-MNY-05). ADR-0015 addendum
  // E and F: the receipt row is written after the payment row and the series rows (here, the bounce charge's).
  let receipt: ReceiptRow | null = null;
  let receiptBefore: ReceiptRow['state'] | null = null;
  if (step.receipt) {
    receipt = (await tx.receipts.ofPayments([payment.id])).get(payment.id) ?? null;
    if (!receipt) abort(domainError('INVALID_STATE', 'The cheque has no receipt (BR-PAY-08)'));
    receiptBefore = receipt.state;
    const moved = must(receiptMachine.transition(receipt.state, step.receipt));
    const cancelledAt = moved === 'cancelled' ? now : null;
    // OQ-173: a bounce's cancellation is dated with the posting gate's day (the business date of its ledger entries).
    const cancelledOn = moved === 'cancelled' ? gate.today : null;
    if (!(await tx.receipts.setState(receipt.id, { state: moved, cancelledAt, cancelledOn }, receipt.version)))
      abort(versionConflict());
    receipt = { ...receipt, state: moved, version: receipt.version + 1 };
  }

  await tx.payments.insertStatusChange({
    id: ctx.ids.next(),
    paymentId: payment.id,
    fromState: payment.state,
    toState: target,
    statusDate: date,
    reason: input.reason,
    bounceChargeOutcome: charge?.outcome ?? null,
    bounceChargeInvoiceId: charge?.invoiceId ?? null,
    createdBy: ctx.actor.userId,
    createdAt: now,
  });
  await tx.audit.record({
    action: `receivables.cheque.${target}`,
    entityType: 'payment',
    entityId: payment.id,
    tenantId: ctx.tenantId,
    propertyId: ctx.propertyId,
    ...auditBy(ctx.actor, ctx.meta),
    before: { state: payment.state },
    // ADR-0014: ids, dates and paise only; the bounce reason is free text and only its length is kept.
    after: {
      state: target,
      statusDate: date,
      ...(cleared
        ? { allocatedMinor: cleared.allocatedMinor.toString(), advanceMinor: cleared.advanceMinor.toString() }
        : {}),
      ...(bounce
        ? {
            moneyReversed: bounce.moneyReversed,
            reversedMinor: bounce.reversedMinor.toString(),
            advanceReversedMinor: bounce.advanceMinor.toString(),
            invoices: bounce.invoices.map((i) => i.invoiceId),
            creditReversedMinor: bounce.creditReversedMinor.toString(),
            creditInvoices: bounce.creditInvoices.map((i) => i.invoiceId),
            bounceCharge: charge?.outcome ?? 'none',
            bounceChargeInvoiceId: charge?.invoiceId ?? null,
            ...(charge?.errorCode ? { bounceChargeErrorCode: charge.errorCode } : {}),
            waiveCharge: input.waiveCharge === true,
          }
        : {}),
      ...(input.reason !== null ? { reasonLength: input.reason.length } : {}),
    },
  });
  if (receipt)
    await tx.audit.record({
      action: receipt.state === 'cancelled' ? 'receivables.receipt.cancelled' : 'receivables.receipt.issued',
      entityType: 'receipt',
      entityId: receipt.id,
      tenantId: ctx.tenantId,
      propertyId: ctx.propertyId,
      ...auditBy(ctx.actor, ctx.meta),
      before: { state: receiptBefore },
      after: { state: receipt.state, number: receipt.number },
    });

  // Architect m6: the money of a cheque cleared with credit on receipt off takes effect now.
  if (cleared && receipt)
    await tx.outbox.append({
      type: PAYMENT_SUCCEEDED,
      tenantId: ctx.tenantId,
      propertyId: ctx.propertyId,
      aggregateId: payment.id,
      payload: succeededPayload(moved, account, gate.entity.id, cleared, receipt.id, gate.today),
    });
  if (receipt && receipt.state === 'issued') {
    const issued: ReceiptIssuedPayload = {
      receiptId: receipt.id,
      paymentId: payment.id,
      accountId: account.id,
      state: 'issued',
      amountMinor: payment.amountMinor.toString(),
      issueDate: receipt.issueDate,
      receiptVersion: receipt.version,
    };
    await tx.outbox.append({
      type: RECEIPT_ISSUED,
      tenantId: ctx.tenantId,
      propertyId: ctx.propertyId,
      aggregateId: receipt.id,
      payload: issued,
    });
  }
  if (bounce && receipt) {
    const bounced: ChequeBouncedPayload = {
      paymentId: payment.id,
      accountId: account.id,
      collectingEntityId: payment.collectingEntityId,
      bouncedOn: date,
      amountMinor: payment.amountMinor.toString(),
      moneyReversed: bounce.moneyReversed,
      reversedMinor: bounce.reversedMinor.toString(),
      advanceReversedMinor: bounce.advanceMinor.toString(),
      invoices: bounce.invoices.map((i) => ({
        invoiceId: i.invoiceId,
        amountMinor: i.amountMinor.toString(),
        state: i.state,
      })),
      receiptId: receipt.id,
      bounceChargeInvoiceId: charge?.invoiceId ?? null,
      creditReversedMinor: bounce.creditReversedMinor.toString(),
      creditInvoices: bounce.creditInvoices.map((i) => ({
        invoiceId: i.invoiceId,
        amountMinor: i.amountMinor.toString(),
        state: i.state,
      })),
    };
    await tx.outbox.append({
      type: CHEQUE_BOUNCED,
      tenantId: ctx.tenantId,
      propertyId: ctx.propertyId,
      aggregateId: payment.id,
      payload: bounced,
    });
    const cancelled: ReceiptCancelledPayload = {
      receiptId: receipt.id,
      paymentId: payment.id,
      accountId: account.id,
      state: 'cancelled',
      amountMinor: payment.amountMinor.toString(),
      cancelledOn: gate.today,
      cause: 'cheque_bounced',
      receiptVersion: receipt.version,
    };
    await tx.outbox.append({
      type: RECEIPT_CANCELLED,
      tenantId: ctx.tenantId,
      propertyId: ctx.propertyId,
      aggregateId: receipt.id,
      payload: cancelled,
    });
  }
  // OQ-127 / OQ-133 (NFR-13): a configured charge that did not post is an alert, never silent.
  if (charge && SKIP_ALERTS.has(charge.outcome)) {
    const skipped: ChequeBounceChargeSkippedPayload = {
      paymentId: payment.id,
      accountId: account.id,
      outcome: charge.outcome as ChequeBounceChargeSkippedPayload['outcome'],
      errorCode: charge.errorCode,
    };
    await tx.outbox.append({
      type: CHEQUE_BOUNCE_CHARGE_SKIPPED,
      tenantId: ctx.tenantId,
      propertyId: ctx.propertyId,
      aggregateId: payment.id,
      payload: skipped,
    });
  }
  return moved;
}

const SKIP_ALERTS = new Set<BounceChargeOutcome>([
  'charge_head_inactive',
  'unit_not_billable',
  'member_archived',
  'party_mismatch',
  'charge_not_postable',
]);
