import { abort, auditBy, must } from '@propsquare/application-kernel';
import {
  bounceChargePlan,
  bounceReversal,
  checkChequeStatusDate,
  chequeStatusTransition,
  chequeStepEffects,
  nextLedgerEntry,
  paymentMoneyInEffect,
  provisionalClearing,
  receiptMachine,
  validateManualAllocation,
  type AllocationReversal,
  type ChequeStatusTarget,
  type PaymentEffects,
} from '@propsquare/domain-receivables';
import { domainError, type LocalDate } from '@propsquare/shared-kernel';
import { versionConflict } from './access';
import {
  CHEQUE_BOUNCED,
  PAYMENT_SUCCEEDED,
  RECEIPT_CANCELLED,
  RECEIPT_ISSUED,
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
  ChequeStatusChangeRow,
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
}

/** OQ-103: what the bounce charge is raised against, read before the transaction opens (OQ-64, OQ-78). */
export interface ChequeBillingParty {
  readonly party: AccountParty;
  readonly billTo: { readonly memberId: string; readonly name: string } | null;
  readonly unitLabel: string | null;
  /** BR-BIL-04 / BR-PRK-08: a blocked unit or a parking space is never invoiced. */
  readonly billable: boolean;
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
    const occupant = (await d.parties.primaryOccupants(tenantId, propertyId, [account.unitId], now))[0];
    const members = occupant ? await d.parties.members(tenantId, propertyId, [occupant.memberId]) : [];
    const names = new Map(members.filter((m) => m.status !== 'archived').map((m) => [m.id, m.name] as const));
    return {
      party: { kind: 'unit', id: account.unitId },
      billTo: billToOf({ kind: 'unit', occupantMemberId: occupant?.memberId ?? null }, names),
      unitLabel: unit?.code ?? null,
      billable: !!unit && unit.status !== 'blocked' && !unit.isParkingSpace,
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
  // ADR-0015: the payer's open invoices FOR UPDATE ascending id; a clearance replays their paid amount only.
  const open = await tx.payments.openInvoicesOf(account.id);
  const chosen = validateManualAllocation({
    amountMinor: payment.amountMinor,
    invoices: open.map((o) => allocationInvoiceOf(o.invoice, o.lines)),
    requested: clearing.requested,
  });
  if (!chosen.ok)
    abort(
      domainError('INVALID_STATE', 'The cheque’s provisional allocation no longer fits its invoices (OQ-05)', [
        { reason: 'provisional_allocation_stale' },
      ]),
    );
  const reversed = reversalRows(ctx, payment, account, rows, clearing.reversals);
  if (reversed.length > 0) await tx.payments.insertAllocations(reversed);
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

interface BounceOutcome {
  readonly moneyReversed: boolean;
  readonly reversedMinor: bigint;
  readonly advanceMinor: bigint;
  readonly invoices: {
    readonly invoiceId: string;
    readonly amountMinor: bigint;
    readonly state: 'posted' | 'partially_paid';
  }[];
}

/**
 * PAY-05 / E2E-04 / RCT-06: the exact reversal of a bounced cheque. With its money in effect: reversal rows, the invoices
 * reopened (locked ascending id), the overpayment lot reversed whole, one `cheque_bounced` ledger row; otherwise the provisional
 * allocations are reversed and nothing financial changes.
 */
async function reverseBounce(
  tx: ReceivablesTx,
  ctx: PostingContext,
  gate: PostingGate,
  payment: PaymentRow,
  account: AccountRow,
): Promise<BounceOutcome> {
  const rows = (await tx.payments.allocationsOf([payment.id])).get(payment.id) ?? [];
  const moneyInEffect = paymentMoneyInEffect({
    mode: payment.mode,
    state: payment.state,
    posted: payment.postedAt !== null,
    creditOnReceipt: payment.creditOnReceipt ?? null,
  });
  // ADR-0015: the invoices the cheque settled, FOR UPDATE in ascending id, after the account and the payment row.
  const touched = moneyInEffect ? [...new Set(liveAllocationRows(rows).map((r) => r.invoiceId))].sort() : [];
  const invoices: InvoiceRow[] = [];
  for (const id of touched) {
    const invoice = await tx.invoices.get(id, { forUpdate: true });
    if (invoice) invoices.push(invoice);
  }
  const lots = moneyInEffect ? (await tx.payments.overpaymentLotsOf(payment.id)).filter((l) => !l.reversed) : [];
  const reversal = must(
    bounceReversal({
      amountMinor: payment.amountMinor,
      moneyInEffect,
      allocations: allocationFacts(rows),
      invoices: invoices.map((i) => ({
        invoiceId: i.id,
        totalMinor: i.totalMinor,
        paidMinor: i.amountPaidMinor,
        state: i.status,
      })),
      lots: lots.map((l) => ({ lotId: l.lotId, originalMinor: l.originalMinor, remainingMinor: l.remainingMinor })),
    }),
  );
  const reversed = reversalRows(ctx, payment, account, rows, reversal.reversals);
  if (reversed.length > 0) await tx.payments.insertAllocations(reversed);
  // ADR-0011: each invoice goes back through the invoice machine (one allocation per invoice and payment, 0050).
  const byId = new Map(invoices.map((i) => [i.id, i] as const));
  for (const r of reversal.invoices) {
    const invoice = byId.get(r.invoiceId);
    if (!invoice) abort(domainError('INVALID_STATE', 'A reopened invoice is missing'));
    const next: InvoiceRow = {
      ...invoice,
      status: r.stateAfter,
      amountPaidMinor: r.paidAfterMinor,
      version: invoice.version + 1,
    };
    if (!(await tx.invoices.update(next, invoice.version))) abort(versionConflict());
    byId.set(r.invoiceId, next);
  }
  for (const lot of reversal.lotReversals)
    await tx.credit.insertLotReversal({
      id: ctx.ids.next(),
      accountId: account.id,
      lotId: lot.lotId,
      amountMinor: lot.amountMinor,
      // The lot reversal names its cause; the staff's bounce reason stays on the cheque's history (never in the audit log).
      reason: 'Cheque bounced (PAY-05)',
    });
  if (reversal.ledger) {
    const next = must(
      nextLedgerEntry(
        { seq: account.ledgerSeq, balance: account.balanceMinor, advance: account.advanceBalanceMinor },
        reversal.ledger,
      ),
    );
    await tx.ledger.append({
      accountId: account.id,
      seq: next.seq,
      businessDate: gate.today,
      entryType: 'cheque_bounced',
      refType: 'payment',
      balanceDelta: reversal.ledger.balanceDelta,
      advanceDelta: reversal.ledger.advanceDelta,
      balanceAfter: next.balanceAfter,
      advanceAfter: next.advanceAfter,
      refId: payment.id,
    });
    await tx.accounts.advance(account.id, {
      balance: next.balanceAfter,
      advance: next.advanceAfter,
      ledgerSeq: next.seq,
    });
  }
  return {
    moneyReversed: moneyInEffect,
    reversedMinor: reversal.reversedMinor,
    advanceMinor: reversal.advanceMinor,
    invoices: reversal.invoices.map((r) => ({
      invoiceId: r.invoiceId,
      amountMinor: r.amountMinor,
      state: r.stateAfter === 'partially_paid' ? 'partially_paid' : 'posted',
    })),
  };
}

/**
 * OQ-103 / PAY-05: the bounce charge, as an ad-hoc invoice posted in the bounce transaction (the I4 posting engine, its own
 * series row last). The configured head is re-checked live now (slice 1 note m10); none when unset; a blocked unit is never
 * invoiced (BR-BIL-04).
 */
async function raiseBounceCharge(
  tx: ReceivablesTx,
  ctx: PostingContext,
  billing: ChequeBillingParty | null,
): Promise<{
  readonly outcome: NonNullable<ChequeStatusChangeRow['bounceChargeOutcome']>;
  readonly invoiceId: string | null;
}> {
  const settings = (await tx.paymentSettings.get())?.settings ?? null;
  if (!settings) return { outcome: 'none', invoiceId: null };
  const live = new Set((await tx.chargeHeads.listLive()).map((h) => h.id));
  const plan = bounceChargePlan(settings, live);
  if (plan.kind === 'none') return { outcome: 'none', invoiceId: null };
  if (plan.kind === 'skipped') return { outcome: plan.reason, invoiceId: null };
  if (!billing || !billing.billable) return { outcome: 'unit_not_billable', invoiceId: null };
  const lines = await chargeHeadLines(tx.chargeHeads, [
    { chargeHeadId: plan.chargeHeadId, description: null, amountMinor: plan.amountMinor },
  ]);
  const draft: PostingDraft = {
    party: billing.party,
    lines,
    billTo: billing.billTo,
    unitLabel: billing.unitLabel,
  };
  const [posted] = await postInvoices(tx, ctx, [draft]);
  if (!posted) abort(domainError('INVALID_STATE', 'The bounce charge was not posted'));
  return { outcome: 'charged', invoiceId: posted.invoice.id };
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
  let bounce: BounceOutcome | null = null;
  if (step.allocations === 'clear_provisional') cleared = await clearProvisional(tx, ctx, gate, payment, account);
  if (target === 'bounced') bounce = await reverseBounce(tx, ctx, gate, payment, account);

  // OQ-06 / RCT-06: the receipt moves along its machine; a cancelled receipt keeps its number (BR-MNY-05).
  let receipt: ReceiptRow | null = null;
  let receiptBefore: ReceiptRow['state'] | null = null;
  if (step.receipt) {
    receipt = (await tx.receipts.ofPayments([payment.id])).get(payment.id) ?? null;
    if (!receipt) abort(domainError('INVALID_STATE', 'The cheque has no receipt (BR-PAY-08)'));
    receiptBefore = receipt.state;
    const moved = must(receiptMachine.transition(receipt.state, step.receipt));
    const cancelledAt = moved === 'cancelled' ? now : null;
    if (!(await tx.receipts.setState(receipt.id, { state: moved, cancelledAt }, receipt.version)))
      abort(versionConflict());
    receipt = { ...receipt, state: moved, version: receipt.version + 1 };
  }

  const moved: PaymentRow = { ...payment, state: target, version: payment.version + 1 };
  if (!(await tx.payments.update(moved, payment.version))) abort(versionConflict());

  // OQ-103: the bounce charge is the last write that locks (its invoice series row).
  const charge = target === 'bounced' ? await raiseBounceCharge(tx, ctx, input.billing) : null;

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
            bounceCharge: charge?.outcome ?? 'none',
            bounceChargeInvoiceId: charge?.invoiceId ?? null,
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
      payload: succeededPayload(moved, account, gate.entity.id, cleared, receipt.id),
    });
  if (receipt && receipt.state === 'issued') {
    const issued: ReceiptIssuedPayload = {
      receiptId: receipt.id,
      paymentId: payment.id,
      accountId: account.id,
      state: 'issued',
      amountMinor: payment.amountMinor.toString(),
      issueDate: receipt.issueDate,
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
    };
    await tx.outbox.append({
      type: RECEIPT_CANCELLED,
      tenantId: ctx.tenantId,
      propertyId: ctx.propertyId,
      aggregateId: receipt.id,
      payload: cancelled,
    });
  }
  return moved;
}
