import {
  abort,
  abortable,
  appError,
  AppErrorCodes,
  auditBy,
  idempotentWrite,
  must,
  type IdempotentResponse,
  type RequestMeta,
} from '@propsquare/application-kernel';
import {
  invoiceMachine,
  nextLedgerEntry,
  reversalAmountOf,
  settlementOf,
  type InvoiceState,
} from '@propsquare/domain-receivables';
import { domainError, err, localDateInZone, ok, type Actor } from '@propsquare/shared-kernel';
import { auditDenialAfter, enter } from './access';
import { INVOICE_SETTLEMENT_CHANGED, type InvoiceSettlementChangedPayload } from './events';
import { toMinor, type CreditApplicationDto } from './dto';
import { enterPostingGate, type PostingContext } from './posting';
import type { CreditApplicationRow, R, ReceivablesDeps, ReceivablesTx } from './ports';

/** OQ-62: a reversal names its reason (1 to 300 characters, free text kept out of the audit row, m11). */
export const MAX_CREDIT_REVERSAL_REASON = 300;

export interface ReverseCreditInput {
  readonly reason: string;
}

export interface IdempotencyKeyInput {
  readonly key: string;
  readonly requestHash: string;
}

/** The API view of an application or a reversal row: paise, ids and dates only. */
export function creditDto(row: CreditApplicationRow): CreditApplicationDto {
  return {
    id: row.id,
    accountId: row.accountId,
    lotId: row.lotId,
    invoiceId: row.invoiceId,
    reversesId: row.reversesId,
    amountMinor: toMinor(row.amountMinor),
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * OQ-62 / ADR-0015 / ADR-0011 addendum B: reverses one live credit application. Order: the posting gate FOR SHARE, the
 * account FOR UPDATE, the invoice FOR UPDATE; the application is then read again under those locks, so a racing reversal
 * or posting is decided by the account lock. The amount returns to the same lot in one ledger row, the invoice moves back
 * to the settlement its allocations now give, and the reversal is audited. Null when the application is not in this
 * property (the caller answers 404 and audits the denial).
 */
export async function reverseCredit(
  tx: ReceivablesTx,
  ctx: PostingContext,
  applicationId: string,
  input: ReverseCreditInput,
): Promise<CreditApplicationRow | null> {
  // B2 / ADR-0015: the gate first (FOR SHARE), then the pending-change and entity checks, before any row is read or written.
  await enterPostingGate(tx, ctx);
  const found = await tx.credit.getApplication(applicationId);
  if (!found) return null;
  const account = await tx.accounts.get(found.accountId, { forUpdate: true });
  if (!account) abort(domainError('INVALID_STATE', 'The account of the credit application is missing'));
  const invoice = await tx.invoices.get(found.invoiceId, { forUpdate: true });
  if (!invoice) abort(domainError('INVALID_STATE', 'The invoice of the credit application is missing'));
  const current = await tx.credit.getApplication(applicationId);
  if (!current) return null;
  const amount = must(reversalAmountOf({ amountMinor: current.amountMinor, reversed: current.reversed }));
  if (invoice.status === 'cancelled')
    abort(domainError('INVALID_STATE', 'The credit application of a cancelled invoice cannot be reversed'));
  const allocated = invoice.amountPaidMinor + amount;
  // m1 / CLAUDE.md section 12: the settlement moves through the invoice state machine, never by assignment.
  const settled = must(settlementOf(invoice.totalMinor, allocated));
  const status =
    settled === invoice.status
      ? invoice.status
      : must(invoiceMachine.transition(invoice.status as InvoiceState, settled));
  const now = ctx.clock.now();
  const today = localDateInZone(now, ctx.timezone);
  // The dues come back and the advance returns to its lot: one ledger row with equal deltas (OQ-71, ADR-0015).
  const next = must(
    nextLedgerEntry(
      { seq: account.ledgerSeq, balance: account.balanceMinor, advance: account.advanceBalanceMinor },
      { balanceDelta: -amount, advanceDelta: -amount },
    ),
  );
  const reversalId = ctx.ids.next();
  const reversal: CreditApplicationRow = {
    id: reversalId,
    accountId: account.id,
    lotId: current.lotId,
    invoiceId: current.invoiceId,
    reversesId: applicationId,
    amountMinor: amount,
    reversed: false,
    createdAt: now,
  };
  await tx.credit.insertApplication(reversal, input.reason);
  await tx.ledger.append({
    accountId: account.id,
    seq: next.seq,
    businessDate: today,
    entryType: 'credit_reversed',
    refType: 'credit_application',
    balanceDelta: -amount,
    advanceDelta: -amount,
    balanceAfter: next.balanceAfter,
    advanceAfter: next.advanceAfter,
    refId: reversalId,
  });
  await tx.accounts.advance(account.id, {
    balance: next.balanceAfter,
    advance: next.advanceAfter,
    ledgerSeq: next.seq,
  });
  const saved = await tx.invoices.update(
    { ...invoice, status, amountPaidMinor: allocated, version: invoice.version + 1 },
    invoice.version,
  );
  if (!saved) abort(domainError('VERSION_CONFLICT', 'The record was changed by someone else; reload and retry'));
  // M3 / ADR-0006: the settlement change leaves in the same transaction; ids, paise and the new state only.
  await tx.outbox.append({
    type: INVOICE_SETTLEMENT_CHANGED,
    tenantId: ctx.tenantId,
    propertyId: ctx.propertyId,
    aggregateId: invoice.id,
    payload: {
      invoiceId: invoice.id,
      accountId: account.id,
      state: status as InvoiceSettlementChangedPayload['state'],
      cause: 'credit_reversal',
      amountPaidMinor: allocated.toString(),
      amountDueMinor: (invoice.totalMinor - allocated).toString(),
    } satisfies InvoiceSettlementChangedPayload,
  });
  await tx.audit.record({
    action: 'receivables.credit.reversed',
    entityType: 'credit_application',
    entityId: reversalId,
    tenantId: ctx.tenantId,
    propertyId: ctx.propertyId,
    ...auditBy(ctx.actor, ctx.meta),
    // m11 / ADR-0014: the reason is free text; the audit row keeps its length, never its words.
    before: { amountMinor: current.amountMinor.toString(), invoiceId: current.invoiceId },
    after: { reversesId: applicationId, reasonLength: input.reason.length, status },
  });
  return reversal;
}

/** OQ-62: the reversal of a credit application, as the staff API answers it (Idempotency-Key, invoice:delete). */
export class CreditService {
  constructor(private readonly d: ReceivablesDeps) {}

  async reverse(
    actor: Actor,
    propertyId: string,
    applicationId: string,
    input: ReverseCreditInput,
    idem: IdempotencyKeyInput,
    meta: RequestMeta,
  ): R<IdempotentResponse<CreditApplicationDto>> {
    const e = await enter(this.d, actor, propertyId, 'invoice:delete', meta, {
      type: 'credit_application',
      id: applicationId,
    });
    if (!e.ok) return e;
    if (
      typeof input.reason !== 'string' ||
      input.reason.trim() === '' ||
      input.reason.length > MAX_CREDIT_REVERSAL_REASON
    )
      return err(
        domainError('VALIDATION_FAILED', 'Validation failed', [
          { field: 'reason', message: `is required and at most ${MAX_CREDIT_REVERSAL_REASON} characters` },
        ]),
      );
    const scope = { tenantId: e.value.tenantId, propertyId, userId: actor.userId };
    const stored = await this.d.uow.storedIdempotency(
      { tenantId: e.value.tenantId, propertyId },
      actor.userId,
      idem.key,
    );
    if (stored && stored.statusCode !== null) {
      if (stored.requestHash !== idem.requestHash)
        return err(
          appError(
            AppErrorCodes.IDEMPOTENCY_KEY_REUSED,
            'This Idempotency-Key was already used for a different request',
          ),
        );
      return ok({ status: stored.statusCode, body: stored.response as CreditApplicationDto, replayed: true });
    }
    const ctx: PostingContext = {
      tenantId: e.value.tenantId,
      propertyId,
      timezone: e.value.timezone,
      actor,
      meta,
      ids: this.d.ids,
      clock: this.d.clock,
    };
    return auditDenialAfter(this.d, actor, 'invoice:delete', e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run(scope, async (tx) => {
          let fresh: CreditApplicationDto | null = null;
          const written = await idempotentWrite(
            tx.idempotency,
            {
              key: idem.key,
              tenantId: e.value.tenantId,
              actorId: actor.userId,
              requestHash: idem.requestHash,
              now: this.d.clock.now(),
            },
            async () => {
              const row = await reverseCredit(tx, ctx, applicationId, input);
              if (!row) return deny({ type: 'credit_application', id: applicationId });
              fresh = creditDto(row);
              return { status: 200, body: fresh };
            },
          );
          const body = written.replayed
            ? (written.body as CreditApplicationDto)
            : (fresh as CreditApplicationDto | null);
          if (!body) throw new Error('the credit reversal response was not built');
          return ok({ status: written.status, body, replayed: written.replayed });
        }),
      ),
    );
  }
}
