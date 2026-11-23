import { abort, auditBy, must, type RequestMeta } from '@propsquare/application-kernel';
import {
  dueDateFor,
  financialYearCode,
  formatNumber,
  invoiceMachine,
  invoiceTotals,
  nextLedgerEntry,
  ReceivablesErrorCodes,
  seriesStartYear,
  type InvoiceState,
  type SeriesKind,
} from '@propsquare/domain-receivables';
import {
  domainError,
  financialYearOf,
  localDateInZone,
  type Actor,
  type Clock,
  type IdGenerator,
  type LocalDate,
} from '@propsquare/shared-kernel';
import type { ValidInvoiceLine } from './invoice-input';
import { INVOICE_CANCELLED, INVOICE_POSTED, type InvoiceCancelledPayload, type InvoicePostedPayload } from './events';
import { resolveIssuer, type EntityWindow } from './posting-plan';
import type {
  AccountParty,
  AccountRow,
  CollectingEntityRow,
  InvoiceLineRow,
  InvoiceRow,
  NumberSeriesRow,
  ReceivablesTx,
} from './ports';

/**
 * The posting engine (ADR-0007, ADR-0015, addendum B). One transaction, in this order, and nothing else:
 *   1. the posting gate FOR SHARE (an entity change takes it FOR UPDATE, OQ-67);
 *   2. the issuing entity, from the rows just read (a pending change refuses);
 *   3. the accounts of the parties FOR UPDATE, ascending id;
 *   4. the invoices, lines, credit (none before slice 3) and ledger rows, computed in memory;
 *   5. the registration lock only when the year's series must be opened, then the series row FOR UPDATE, last.
 * No cross-context call and no I/O beyond the database happens here: the parties are read before the transaction.
 */

export interface PostingContext {
  readonly tenantId: string;
  readonly propertyId: string;
  /** The property's timezone: the issue date and every ledger row's business date are its local days (BR-MNY-06). */
  readonly timezone: string;
  readonly actor: Actor;
  readonly meta: RequestMeta;
  readonly ids: IdGenerator;
  readonly clock: Clock;
}

export interface PostingDraft {
  readonly party: AccountParty;
  readonly lines: readonly ValidInvoiceLine[];
  /** OQ-64 / OQ-78: the bill-to person, read before the transaction; null for a vacant unit. */
  readonly billTo: { readonly memberId: string; readonly name: string } | null;
}

export interface PostedInvoice {
  readonly invoice: InvoiceRow;
  readonly lines: readonly InvoiceLineRow[];
  readonly billToName: string | null;
}

const partyKey = (p: AccountParty) => `${p.kind}:${p.id}`;

/** The invoice series of an entity for a financial year: open already, or opened now from the latest prefix (OQ-84). */
async function invoiceSeriesFor(
  tx: ReceivablesTx,
  ctx: PostingContext,
  entity: CollectingEntityRow,
  startYear: number,
): Promise<NumberSeriesRow> {
  const kind: SeriesKind = 'invoice';
  const live = await tx.series.listForProperty();
  const ofEntity = live.filter((r) => r.collectingEntityId === entity.id && r.series === kind);
  const open = ofEntity.find((r) => r.financialYear === startYear);
  if (open) return open;
  const latest = ofEntity.reduce<NumberSeriesRow | null>(
    (best, r) => (best === null || r.financialYear > best.financialYear ? r : best),
    null,
  );
  if (!latest) abort(domainError('INVALID_STATE', 'The collecting entity has no invoice series to carry forward'));
  // ADR-0015 addendum B: the registration lock is taken only when a series must be created, and before its row.
  await tx.prefixes.lockHolders(entity.taxRegistration);
  await tx.series.insertIfAbsent({
    id: ctx.ids.next(),
    tenantId: ctx.tenantId,
    propertyId: ctx.propertyId,
    collectingEntityId: entity.id,
    series: kind,
    financialYear: startYear,
    taxRegistration: entity.taxRegistration,
    prefix: latest.prefix,
    nextNumber: 1,
    firstUsedAt: null,
    retiredAt: null,
    version: 1,
  });
  const after = (await tx.series.listForProperty()).find(
    (r) => r.collectingEntityId === entity.id && r.series === kind && r.financialYear === startYear,
  );
  if (!after) abort(domainError('INVALID_STATE', 'The invoice series of this financial year could not be opened'));
  return after;
}

/** BIL-05 / BIL-08 / ADR-0015: posts the drafts as invoices in one transaction, locking in the order above. */
export async function postInvoices(
  tx: ReceivablesTx,
  ctx: PostingContext,
  drafts: readonly PostingDraft[],
): Promise<PostedInvoice[]> {
  // 1. The gate: no entity has ever been set up when the gate row does not exist (NO_COLLECTING_ENTITY).
  const gate = await tx.settings.lockGateForShare();
  if (!gate)
    abort(
      domainError(ReceivablesErrorCodes.NO_COLLECTING_ENTITY, 'No collecting entity is in force for this property'),
    );
  const settings = gate.settings;
  const now = ctx.clock.now();
  const today: LocalDate = localDateInZone(now, ctx.timezone);

  // 2. The issuing entity on the issue date (OQ-67, BR-RWA-01).
  const entities = await tx.entities.listForProperty();
  const windows: EntityWindow[] = entities.map((e) => ({
    id: e.id,
    effectiveFrom: e.effectiveFrom,
    effectiveTo: e.effectiveTo,
    cancelled: e.cancelledAt !== null,
  }));
  const issuer = must(resolveIssuer(windows, today));
  const entity = entities.find((e) => e.id === issuer.id);
  if (!entity) abort(domainError('INVALID_STATE', 'The issuing collecting entity is missing'));
  // OQ-70: a taxed line needs the issuing entity's tax registration. Untaxed lines still post without one.
  const taxed = drafts.some((d) => d.lines.some((l) => l.taxRateBp > 0n));
  if (taxed && entity.taxRegistration === null)
    abort(
      domainError(
        ReceivablesErrorCodes.TAX_REGISTRATION_REQUIRED,
        'The issuing collecting entity has no tax registration, so it cannot post taxed lines (OQ-70)',
      ),
    );

  // 3. The accounts, ascending id (ADR-0015). Each account's running state is kept in memory for the drafts that follow.
  const locked = await tx.accounts.lockParties(drafts.map((d) => d.party));
  const accounts = new Map<string, AccountRow>();
  for (const row of locked)
    accounts.set(partyKey({ kind: row.unitId ? 'unit' : 'member', id: row.unitId ?? row.memberId ?? '' }), row);

  // 4. Totals, ledger rows and balances for every draft, in memory, before any number is taken (BR-MNY-01, m1). A
  // balance beyond 2^53-1 or a total the lines cannot state exactly is refused here, so nothing is written and no
  // sequence is used.
  const startYear = seriesStartYear(financialYearOf(today, settings.financialYearStartMonth));
  const fyCode = financialYearCode(startYear, settings.financialYearStartMonth);
  const dueDate = dueDateFor(today, settings.dueOffsetDays);
  const planned = drafts.map((draft) => {
    const key = partyKey(draft.party);
    const account = accounts.get(key);
    if (!account) abort(domainError('INVALID_STATE', 'The account of a party could not be locked'));
    const totals = must(invoiceTotals(draft.lines, settings.roundOffEnabled));
    const next = must(
      nextLedgerEntry(
        { seq: account.ledgerSeq, balance: account.balanceMinor, advance: account.advanceBalanceMinor },
        { balanceDelta: totals.totalMinor, advanceDelta: 0n },
      ),
    );
    // The next draft of the same account starts from this balance.
    accounts.set(key, {
      ...account,
      balanceMinor: next.balanceAfter,
      advanceBalanceMinor: next.advanceAfter,
      ledgerSeq: next.seq,
    });
    return { draft, account, totals, next, id: ctx.ids.next() };
  });

  // 5. Bill-to names are sealed before the first number is taken (M1): a key row that another transaction is writing
  // then waits outside the series lock. OQ-78: a shredded subject key seals to null and the invoice bills to nobody.
  const sealedBillTo = new Map<string, { readonly sealed: string | null; readonly billTo: PostingDraft['billTo'] }>();
  for (const p of planned) {
    const sealed = p.draft.billTo ? await tx.billTo.seal(p.draft.billTo.memberId, p.draft.billTo.name, p.id) : null;
    sealedBillTo.set(p.id, { sealed, billTo: p.draft.billTo && sealed !== null ? p.draft.billTo : null });
  }

  // 6. The series row, last: opened for the year if absent, then locked by each allocation in turn.
  const series = await invoiceSeriesFor(tx, ctx, entity, startYear);
  const posted: PostedInvoice[] = [];
  for (const p of planned) {
    const { sealed, billTo } = sealedBillTo.get(p.id) ?? { sealed: null, billTo: null };
    const allocated = await tx.numbering.allocate(series.id, now);
    const number = must(
      formatNumber({ prefix: allocated.prefix, financialYearCode: fyCode, sequence: allocated.sequence }),
    );
    const next = p.next;
    const invoice: InvoiceRow = {
      id: p.id,
      tenantId: ctx.tenantId,
      propertyId: ctx.propertyId,
      accountId: p.account.id,
      numberSeriesId: series.id,
      sequenceNo: allocated.sequence,
      number,
      financialYear: startYear,
      collectingEntityId: entity.id,
      entityLegalName: entity.legalName,
      entityTaxRegistration: entity.taxRegistration,
      source: 'ad_hoc',
      status: 'posted',
      issueDate: today,
      dueDate,
      subtotalMinor: p.totals.subtotalMinor,
      taxMinor: p.totals.taxMinor,
      roundOffMinor: p.totals.roundOffMinor,
      totalMinor: p.totals.totalMinor,
      amountPaidMinor: 0n,
      previousBalanceMinor: p.account.balanceMinor,
      billToMemberId: billTo?.memberId ?? null,
      billToSealed: sealed,
      cancelledAt: null,
      cancelReason: null,
      createdAt: now,
      version: 1,
    };
    const lines: InvoiceLineRow[] = p.totals.lines.map((l, i) => ({
      id: ctx.ids.next(),
      invoiceId: p.id,
      position: i + 1,
      kind: 'charge',
      description: p.draft.lines[i]?.description ?? '',
      hsnSac: p.draft.lines[i]?.hsnSac ?? null,
      taxRateBp: l.taxRateBp,
      amountMinor: l.amountMinor,
      taxMinor: l.taxMinor,
      cgstMinor: l.cgstMinor,
      sgstMinor: l.sgstMinor,
    }));
    if (p.totals.roundOffMinor !== 0n)
      lines.push({
        id: ctx.ids.next(),
        invoiceId: p.id,
        position: lines.length + 1,
        kind: 'round_off',
        description: 'Rounding to the rupee',
        hsnSac: null,
        taxRateBp: 0n,
        amountMinor: p.totals.roundOffMinor,
        taxMinor: 0n,
        cgstMinor: 0n,
        sgstMinor: 0n,
      });
    await tx.invoices.insert(invoice, lines);
    await tx.ledger.append({
      accountId: p.account.id,
      seq: next.seq,
      businessDate: today,
      entryType: 'invoice_posted',
      balanceDelta: p.totals.totalMinor,
      advanceDelta: 0n,
      balanceAfter: next.balanceAfter,
      advanceAfter: next.advanceAfter,
      refId: p.id,
    });
    await tx.accounts.advance(p.account.id, {
      balance: next.balanceAfter,
      advance: next.advanceAfter,
      ledgerSeq: next.seq,
    });
    await tx.audit.record({
      action: 'receivables.invoice.posted',
      entityType: 'invoice',
      entityId: p.id,
      tenantId: ctx.tenantId,
      propertyId: ctx.propertyId,
      ...auditBy(ctx.actor, ctx.meta),
      after: {
        number,
        status: 'posted',
        accountId: p.account.id,
        totalMinor: p.totals.totalMinor.toString(),
        issueDate: today,
        dueDate,
      },
    });
    const payload: InvoicePostedPayload = {
      invoiceId: p.id,
      accountId: p.account.id,
      collectingEntityId: entity.id,
      issueDate: today,
      dueDate,
      subtotalMinor: p.totals.subtotalMinor.toString(),
      taxMinor: p.totals.taxMinor.toString(),
      roundOffMinor: p.totals.roundOffMinor.toString(),
      totalMinor: p.totals.totalMinor.toString(),
      state: 'posted',
    };
    await tx.outbox.append({
      type: INVOICE_POSTED,
      tenantId: ctx.tenantId,
      propertyId: ctx.propertyId,
      aggregateId: p.id,
      payload,
    });
    posted.push({ invoice, lines, billToName: billTo?.name ?? null });
  }
  return posted;
}

export interface CancelOutcome {
  readonly invoice: InvoiceRow;
  readonly lines: readonly InvoiceLineRow[];
}

/**
 * BIL-10 / BR-BIL-08 / ADR-0015: cancels a posted unpaid invoice. Order: the gate FOR SHARE, the account FOR UPDATE, the
 * invoice FOR UPDATE. It never touches a number series, so the number stays used. An invoice with any allocation
 * (payment or net credit) is INVOICE_HAS_ALLOCATIONS. Returns null when the invoice is not in this property.
 */
export async function cancelInvoice(
  tx: ReceivablesTx,
  ctx: PostingContext,
  invoiceId: string,
  input: { readonly reason: string; readonly version: number },
): Promise<CancelOutcome | null> {
  await tx.settings.lockGateForShare();
  const found = await tx.invoices.get(invoiceId);
  if (!found) return null;
  const account = await tx.accounts.get(found.accountId, { forUpdate: true });
  if (!account) abort(domainError('INVALID_STATE', 'The account of the invoice is missing'));
  const invoice = await tx.invoices.get(invoiceId, { forUpdate: true });
  if (!invoice) return null;
  if (invoice.version !== input.version)
    abort(domainError('VERSION_CONFLICT', 'The record was changed by someone else; reload and retry'));
  const applied = await tx.invoices.appliedCredit(invoiceId);
  if (invoice.amountPaidMinor > 0n || applied > 0n)
    abort(
      domainError(
        ReceivablesErrorCodes.INVOICE_HAS_ALLOCATIONS,
        'An invoice with a payment or applied credit cannot be cancelled; reverse the allocation first (BR-BIL-08)',
      ),
    );
  const target = must(invoiceMachine.transition(invoice.status as InvoiceState, 'cancelled'));
  const now = ctx.clock.now();
  const today = localDateInZone(now, ctx.timezone);
  const owed = invoice.totalMinor;
  const next = must(
    nextLedgerEntry(
      { seq: account.ledgerSeq, balance: account.balanceMinor, advance: account.advanceBalanceMinor },
      { balanceDelta: -owed, advanceDelta: 0n },
    ),
  );
  await tx.ledger.append({
    accountId: account.id,
    seq: next.seq,
    businessDate: today,
    entryType: 'invoice_cancelled',
    balanceDelta: -owed,
    advanceDelta: 0n,
    balanceAfter: next.balanceAfter,
    advanceAfter: next.advanceAfter,
    refId: invoiceId,
  });
  await tx.accounts.advance(account.id, {
    balance: next.balanceAfter,
    advance: next.advanceAfter,
    ledgerSeq: next.seq,
  });
  const updated: InvoiceRow = {
    ...invoice,
    status: target,
    cancelledAt: now,
    cancelReason: input.reason,
    version: invoice.version + 1,
  };
  const saved = await tx.invoices.update(updated, invoice.version);
  if (!saved) abort(domainError('VERSION_CONFLICT', 'The record was changed by someone else; reload and retry'));
  await tx.audit.record({
    action: 'receivables.invoice.cancelled',
    entityType: 'invoice',
    entityId: invoiceId,
    tenantId: ctx.tenantId,
    propertyId: ctx.propertyId,
    ...auditBy(ctx.actor, ctx.meta),
    before: { status: invoice.status },
    // m11 / ADR-0014: the reason is free text; the audit row keeps its length, never its words.
    after: { status: 'cancelled', reasonLength: input.reason.length },
  });
  const payload: InvoiceCancelledPayload = {
    invoiceId,
    accountId: account.id,
    totalMinor: owed.toString(),
    state: 'cancelled',
  };
  await tx.outbox.append({
    type: INVOICE_CANCELLED,
    tenantId: ctx.tenantId,
    propertyId: ctx.propertyId,
    aggregateId: invoiceId,
    payload,
  });
  const lines = await tx.invoices.linesOf([invoiceId]);
  return { invoice: updated, lines: lines.get(invoiceId) ?? [] };
}
