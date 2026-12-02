import { abort, auditBy, must, type RequestMeta } from '@propsquare/application-kernel';
import {
  dueDateFor,
  nextRecurringDueDate,
  financialYearCode,
  formatNumber,
  invoiceMachine,
  invoiceTotals,
  allocateCredit,
  allocateBookingCredit,
  nextLedgerEntry,
  ReceivablesErrorCodes,
  settlementOf,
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
  CreditLotRow,
  InvoiceLineRow,
  InvoiceRow,
  NumberSeriesRow,
  ReceivablesTx,
  SettingsRecord,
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
  /** I4 slice 5 (OQ-66): a run fixes its issue date at post; a resume posts with that date, never the day's. */
  readonly issueOn?: LocalDate;
}

export interface PostingDraft {
  readonly party: AccountParty;
  readonly lines: readonly ValidInvoiceLine[];
  /** OQ-64 / OQ-78: the bill-to person, read before the transaction; null for a vacant unit. */
  readonly billTo: { readonly memberId: string; readonly name: string } | null;
  /** BIL-07 / BR-BIL-03: the unit code at this posting; null for a member account. */
  readonly unitLabel?: string | null;
  /** OQ-02: an opening due (no credit, no round-off, numbered on the opening series). Ad-hoc when absent. */
  readonly source?: 'ad_hoc' | 'opening' | 'recurring' | 'booking';
  /** I6 slice 4 (AMN-04, OQ-212): a booking draft names its booking; it is settled from the booking's reserved lots first. */
  readonly bookingId?: string;
  /** I6 slice 4 (OQ-229): a booking draft rounds as its charge snapshot did, whatever the property's setting is now. */
  readonly roundOffEnabled?: boolean;
  /** OQ-02: the original due date of an opening due; an ad-hoc invoice takes the property's offset. */
  readonly dueDate?: LocalDate;
  /**
   * I6 slice 6 (BKG-06, OQ-215, OQ-81): an add-to-invoice booking invoice is due on the property's next recurring due date (the
   * next invoice day after the posting day plus the due offset), from the billing settings read under the posting gate.
   */
  readonly dueRule?: 'next_recurring';
  /** I4 slice 5 (OQ-03): a recurring draft names its plan and period, and the run that posts it. */
  readonly recurring?: { readonly feePlanId: string; readonly periodStart: LocalDate; readonly periodEnd: LocalDate };
  readonly runId?: string;
}

export interface PostedInvoice {
  readonly invoice: InvoiceRow;
  readonly lines: readonly InvoiceLineRow[];
  readonly billToName: string | null;
}

const partyKey = (p: AccountParty) => `${p.kind}:${p.id}`;

/** The invoice source of a draft: a run's recurring draft, an opening due, or an ad-hoc invoice (BIL-05, OQ-02). */
const sourceOf = (draft: PostingDraft, opening: boolean): 'ad_hoc' | 'opening' | 'recurring' | 'booking' =>
  draft.source === 'recurring'
    ? 'recurring'
    : draft.source === 'booking' && draft.bookingId
      ? 'booking'
      : opening
        ? 'opening'
        : 'ad_hoc';

/** The series of an entity for a financial year and kind: open already, or opened now from the latest prefix (OQ-84). */
async function seriesFor(
  tx: ReceivablesTx,
  ctx: PostingContext,
  entity: CollectingEntityRow,
  kind: SeriesKind,
  startYear: number,
): Promise<NumberSeriesRow> {
  const live = await tx.series.listForProperty();
  const ofEntity = live.filter((r) => r.collectingEntityId === entity.id && r.series === kind);
  const open = ofEntity.find((r) => r.financialYear === startYear);
  if (open) return open;
  const latest = ofEntity.reduce<NumberSeriesRow | null>(
    (best, r) => (best === null || r.financialYear > best.financialYear ? r : best),
    null,
  );
  if (!latest) abort(domainError('INVALID_STATE', 'The collecting entity has no series of this kind to carry forward'));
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
    startNumber: 1,
    firstUsedAt: null,
    retiredAt: null,
    version: 1,
  });
  const after = (await tx.series.listForProperty()).find(
    (r) => r.collectingEntityId === entity.id && r.series === kind && r.financialYear === startYear,
  );
  if (!after) abort(domainError('INVALID_STATE', 'The series of this financial year could not be opened'));
  return after;
}

/** The ledger position of an account as the posting computes it: the last sequence and the balances after it. */
const positionOf = (a: AccountRow) => ({ seq: a.ledgerSeq, balance: a.balanceMinor, advance: a.advanceBalanceMinor });

/** The posting gate as a writer enters it: the property's settings, the issuing entity and the property-local day. */
export interface PostingGate {
  readonly settings: SettingsRecord['settings'];
  readonly entity: CollectingEntityRow;
  readonly today: LocalDate;
}

/**
 * B2 / ADR-0015 / OQ-67 / BR-RWA-01: the one gate every writer that creates or moves money passes, before any other write:
 * the gate row FOR SHARE (step 1 of the lock order), the issuing entity on the property-local day, and the refusals
 * NO_COLLECTING_ENTITY (422) and ENTITY_CHANGE_PENDING (409). A dry run and a commit share it, so they give one verdict.
 */
export async function enterPostingGate(
  tx: ReceivablesTx,
  ctx: { readonly timezone: string; readonly clock: Clock; readonly issueOn?: LocalDate },
): Promise<PostingGate> {
  const gate = await tx.settings.lockGateForShare();
  if (!gate)
    abort(
      domainError(ReceivablesErrorCodes.NO_COLLECTING_ENTITY, 'No collecting entity is in force for this property'),
    );
  const today: LocalDate = localDateInZone(ctx.clock.now(), ctx.timezone);
  const entities = await tx.entities.listForProperty();
  const windows: EntityWindow[] = entities.map((e) => ({
    id: e.id,
    effectiveFrom: e.effectiveFrom,
    effectiveTo: e.effectiveTo,
    cancelled: e.cancelledAt !== null,
  }));
  // A9 (m17): the issuer is the entity in force on the run's issue date (a resume posts with that date), else on today.
  const issuer = must(resolveIssuer(windows, ctx.issueOn ?? today, today));
  const entity = entities.find((e) => e.id === issuer.id);
  if (!entity) abort(domainError('INVALID_STATE', 'The issuing collecting entity is missing'));
  return { settings: gate.settings, entity, today };
}

/**
 * I5 slice 4 fix (OQ-142, ADR-0015 addendum E): the posting gate FOR SHARE with the collecting entity a payment was recorded with,
 * whatever entity is in force now. A gateway capture always reaches the ledger under the entity and receipt series its order was
 * opened with. The entity must exist on the property (it is never deleted).
 */
export async function enterPostingGateFor(
  tx: ReceivablesTx,
  ctx: { readonly timezone: string; readonly clock: Clock },
  collectingEntityId: string,
): Promise<PostingGate> {
  const gate = await tx.settings.lockGateForShare();
  if (!gate)
    abort(
      domainError(ReceivablesErrorCodes.NO_COLLECTING_ENTITY, 'No collecting entity is in force for this property'),
    );
  const today: LocalDate = localDateInZone(ctx.clock.now(), ctx.timezone);
  const entity = (await tx.entities.listForProperty()).find((e) => e.id === collectingEntityId);
  if (!entity) abort(domainError('INVALID_STATE', 'The collecting entity of this payment is missing'));
  return { settings: gate.settings, entity, today };
}

/**
 * BIL-05 / BIL-08 / BIL-11 / BIL-12 / ADR-0015: posts the drafts as invoices in one transaction, locking in the order
 * above. An ad-hoc draft takes advance credit oldest first (BIL-12); an opening draft never does (OQ-74) and is numbered
 * on the opening series (the series kind is derived from the drafts' source, OQ-02).
 */
export async function postInvoices(
  tx: ReceivablesTx,
  ctx: PostingContext,
  drafts: readonly PostingDraft[],
  /**
   * I6 slice 4 (OQ-229, OQ-230, ADR-0015 addendum E): a booking invoice posts under the entity its charge snapshot (and its
   * payment) were recorded with, whatever entity is in force; every other posting takes the entity in force.
   */
  opts: { readonly entityId?: string } = {},
): Promise<PostedInvoice[]> {
  // M4 / OQ-02: the series is derived from the source of the drafts, never passed in. A batch mixes neither (each kind has
  // its own series and its own rules), so a mixed batch is refused before any lock is taken.
  const opening = drafts.filter((d) => d.source === 'opening').length;
  if (opening > 0 && opening < drafts.length)
    abort(domainError('INVALID_STATE', 'A posting cannot mix opening and ad-hoc invoices in one batch'));
  const kind: SeriesKind = opening > 0 ? 'opening' : 'invoice';
  // 1-2. The gate and the issuing entity on the issue date (ADR-0015, OQ-67, BR-RWA-01), shared with every writer.
  const {
    settings,
    entity,
    today: gateToday,
  } = opts.entityId
    ? await enterPostingGateFor(tx, { timezone: ctx.timezone, clock: ctx.clock }, opts.entityId)
    : await enterPostingGate(tx, {
        timezone: ctx.timezone,
        clock: ctx.clock,
        issueOn: ctx.issueOn,
      });
  const today = ctx.issueOn ?? gateToday;
  const now = ctx.clock.now();
  // OQ-70: a taxed line needs the issuing entity's tax registration. Untaxed lines still post without one.
  const taxed = drafts.some((d) => d.lines.some((l) => l.taxRateBp > 0n));
  if (taxed && entity.taxRegistration === null)
    abort(
      domainError(
        ReceivablesErrorCodes.TAX_REGISTRATION_REQUIRED,
        'The issuing collecting entity has no tax registration, so it cannot post taxed lines (OQ-70)',
      ),
    );

  // 3. The accounts, ascending id (ADR-0015), and their lots: credit is read under the account's own lock.
  const locked = await tx.accounts.lockParties(drafts.map((d) => d.party));
  const accounts = new Map<string, AccountRow>();
  for (const row of locked)
    accounts.set(partyKey({ kind: row.unitId ? 'unit' : 'member', id: row.unitId ?? row.memberId ?? '' }), row);
  // M1: the lots of every locked account in one read (one query for the id list, not one per account).
  // I6 slice 4 (OQ-212): reserved lots are never ordinary credit; a booking draft reads its own booking's reservations too.
  const reservedFor = drafts.find((d) => d.source === 'booking' && d.bookingId)?.bookingId;
  const lotsById = await tx.credit.lotsOfMany(
    locked.map((row) => row.id),
    reservedFor ? { reservedFor } : {},
  );
  const lots = new Map<string, CreditLotRow[]>();
  for (const row of locked) {
    const key = partyKey({ kind: row.unitId ? 'unit' : 'member', id: row.unitId ?? row.memberId ?? '' });
    lots.set(key, lotsById.get(row.id) ?? []);
  }

  // 4. Totals, credit, ledger rows and balances for every draft, in memory, before any number is taken (BR-MNY-01, m1).
  // A balance beyond 2^53-1 or a total the lines cannot state exactly is refused here, so nothing is written and no
  // sequence is used.
  const startYear = seriesStartYear(financialYearOf(today, settings.financialYearStartMonth));
  const fyCode = financialYearCode(startYear, settings.financialYearStartMonth);
  const planned = drafts.map((draft) => {
    const opening = draft.source === 'opening';
    const key = partyKey(draft.party);
    const account = accounts.get(key);
    if (!account) abort(domainError('INVALID_STATE', 'The account of a party could not be locked'));
    // BR-MNY-02 / BR-BIL-07 (ADR-0015): an opening invoice carries no round-off line, so its total is exactly its dues.
    const totals = must(invoiceTotals(draft.lines, draft.roundOffEnabled ?? (settings.roundOffEnabled && !opening)));
    const id = ctx.ids.next();
    const invoiceNext = must(
      nextLedgerEntry(positionOf(account), { balanceDelta: totals.totalMinor, advanceDelta: 0n }),
    );
    let position = { seq: invoiceNext.seq, balance: invoiceNext.balanceAfter, advance: invoiceNext.advanceAfter };
    // BIL-12: advance lots applied oldest first, never beyond the total; opening dues never take credit (OQ-74).
    const lotsOfAccount = lots.get(key) ?? [];
    const uses = opening
      ? []
      : draft.source === 'booking' && draft.bookingId
        ? // OQ-212: the booking's own reserved lots first, then ordinary credit oldest first (BR-BIL-05).
          must(
            allocateBookingCredit(
              lotsOfAccount.map((l) => ({
                id: l.id,
                creditOn: l.creditOn,
                remainingMinor: l.remainingMinor,
                reservedMinor: l.reservedMinor ?? 0n,
              })),
              totals.totalMinor,
            ),
          )
        : must(
            allocateCredit(
              lotsOfAccount.map((l) => ({ id: l.id, creditOn: l.creditOn, remainingMinor: l.remainingMinor })),
              totals.totalMinor,
            ),
          );
    const credits = uses.map((u) => {
      const applicationId = ctx.ids.next();
      const step = must(nextLedgerEntry(position, { balanceDelta: -u.amountMinor, advanceDelta: -u.amountMinor }));
      position = { seq: step.seq, balance: step.balanceAfter, advance: step.advanceAfter };
      return { applicationId, lotId: u.lotId, amountMinor: u.amountMinor, next: step };
    });
    // The next draft of the same account starts from this position; its lots lose what was used.
    accounts.set(key, {
      ...account,
      balanceMinor: position.balance,
      advanceBalanceMinor: position.advance,
      ledgerSeq: position.seq,
    });
    lots.set(
      key,
      lotsOfAccount.map((l) => {
        const used = uses.find((u) => u.lotId === l.id);
        if (!used) return l;
        // A booking draft uses the reserved part first; the rest of the use comes off the ordinary remainder.
        const fromReserved = (l.reservedMinor ?? 0n) < used.amountMinor ? (l.reservedMinor ?? 0n) : used.amountMinor;
        const ownBooking = draft.source === 'booking' && draft.bookingId;
        return ownBooking
          ? {
              ...l,
              reservedMinor: (l.reservedMinor ?? 0n) - fromReserved,
              remainingMinor: l.remainingMinor - (used.amountMinor - fromReserved),
            }
          : { ...l, remainingMinor: l.remainingMinor - used.amountMinor };
      }),
    );
    const allocated = uses.reduce((sum, u) => sum + u.amountMinor, 0n);
    return { draft, account, totals, invoiceNext, credits, allocated, id, opening };
  });

  // 5. Bill-to names are sealed before the first number is taken (M1): a key row that another transaction is writing
  // then waits outside the series lock. OQ-78: a shredded subject key seals to null and the invoice bills to nobody.
  const sealedBillTo = new Map<string, { readonly sealed: string | null; readonly billTo: PostingDraft['billTo'] }>();
  for (const p of planned) {
    const sealed = p.draft.billTo ? await tx.billTo.seal(p.draft.billTo.memberId, p.draft.billTo.name, p.id) : null;
    sealedBillTo.set(p.id, { sealed, billTo: p.draft.billTo && sealed !== null ? p.draft.billTo : null });
  }

  // 6. The series row, last: opened for the year if absent, then locked by each allocation in turn.
  const series = await seriesFor(tx, ctx, entity, kind, startYear);
  const posted: PostedInvoice[] = [];
  for (const p of planned) {
    const { sealed, billTo } = sealedBillTo.get(p.id) ?? { sealed: null, billTo: null };
    const allocated = await tx.numbering.allocate(series.id, now);
    const number = must(
      formatNumber({ prefix: allocated.prefix, financialYearCode: fyCode, sequence: allocated.sequence }),
    );
    const dueDate =
      p.draft.dueDate ??
      (p.draft.dueRule === 'next_recurring'
        ? nextRecurringDueDate(today, settings)
        : dueDateFor(today, settings.dueOffsetDays));
    const total = p.totals.totalMinor;
    // m1 / CLAUDE.md section 12: every state change of an invoice goes through the state machine.
    const settlement = must(settlementOf(total, p.allocated));
    const settled = settlement === 'posted' ? 'posted' : must(invoiceMachine.transition('posted', settlement));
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
      source: sourceOf(p.draft, p.opening),
      status: 'posted',
      feePlanId: p.draft.recurring?.feePlanId ?? null,
      periodStart: p.draft.recurring?.periodStart ?? null,
      periodEnd: p.draft.recurring?.periodEnd ?? null,
      runId: p.draft.runId ?? null,
      bookingReference: p.draft.source === 'booking' ? (p.draft.bookingId ?? null) : null,
      issueDate: today,
      dueDate,
      subtotalMinor: p.totals.subtotalMinor,
      taxMinor: p.totals.taxMinor,
      roundOffMinor: p.totals.roundOffMinor,
      totalMinor: total,
      amountPaidMinor: 0n,
      previousBalanceMinor: p.account.balanceMinor,
      billToMemberId: billTo?.memberId ?? null,
      billToSealed: sealed,
      unitLabel: p.draft.unitLabel ?? null,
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
      chargeHeadId: p.draft.lines[i]?.chargeHeadId ?? null,
      allocationPriority: p.draft.lines[i]?.allocationPriority ?? null,
      ledgerCode: p.draft.lines[i]?.ledgerCode ?? null,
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
      seq: p.invoiceNext.seq,
      businessDate: today,
      entryType: p.opening ? 'opening_due' : 'invoice_posted',
      refType: 'invoice',
      balanceDelta: total,
      advanceDelta: 0n,
      balanceAfter: p.invoiceNext.balanceAfter,
      advanceAfter: p.invoiceNext.advanceAfter,
      refId: p.id,
    });
    let last = p.invoiceNext;
    await tx.accounts.advance(p.account.id, {
      balance: last.balanceAfter,
      advance: last.advanceAfter,
      ledgerSeq: last.seq,
    });
    // BIL-12: each application is one row and one ledger entry (ref = the application), in the same transaction.
    for (const c of p.credits) {
      await tx.credit.insertApplication(
        {
          id: c.applicationId,
          accountId: p.account.id,
          lotId: c.lotId,
          invoiceId: p.id,
          reversesId: null,
          amountMinor: c.amountMinor,
        },
        null,
      );
      await tx.ledger.append({
        accountId: p.account.id,
        seq: c.next.seq,
        businessDate: today,
        entryType: 'credit_applied',
        refType: 'credit_application',
        balanceDelta: -c.amountMinor,
        advanceDelta: -c.amountMinor,
        balanceAfter: c.next.balanceAfter,
        advanceAfter: c.next.advanceAfter,
        refId: c.applicationId,
      });
      last = c.next;
      await tx.accounts.advance(p.account.id, {
        balance: last.balanceAfter,
        advance: last.advanceAfter,
        ledgerSeq: last.seq,
      });
      await tx.audit.record({
        action: 'receivables.credit.applied',
        entityType: 'credit_application',
        entityId: c.applicationId,
        tenantId: ctx.tenantId,
        propertyId: ctx.propertyId,
        ...auditBy(ctx.actor, ctx.meta),
        after: { invoiceId: p.id, lotId: c.lotId, amountMinor: c.amountMinor.toString() },
      });
    }
    // BIL-12 / ADR-0011: the invoice takes the settlement its allocations give (posted when nothing was allocated).
    const invoiceAfter: InvoiceRow = { ...invoice, status: settled, amountPaidMinor: p.allocated, version: 2 };
    if (p.allocated > 0n) {
      const saved = await tx.invoices.update(invoiceAfter, 1);
      if (!saved) abort(domainError('INVALID_STATE', 'The invoice settlement could not be recorded'));
    }
    await tx.audit.record({
      action: 'receivables.invoice.posted',
      entityType: 'invoice',
      entityId: p.id,
      tenantId: ctx.tenantId,
      propertyId: ctx.propertyId,
      ...auditBy(ctx.actor, ctx.meta),
      after: {
        number,
        status: settled,
        accountId: p.account.id,
        totalMinor: total.toString(),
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
      totalMinor: total.toString(),
      state: 'posted',
      // I6 slice 4: the released event's source enum has no `booking`; a booking invoice leaves it out (it is optional).
      // Fix F11 (owner ruling R19, OQ-260): a booking invoice names its booking instead.
      ...(sourceOf(p.draft, p.opening) === 'booking'
        ? p.draft.bookingId
          ? { bookingId: p.draft.bookingId }
          : {}
        : { source: sourceOf(p.draft, p.opening) as 'ad_hoc' | 'opening' | 'recurring' }),
      creditAppliedMinor: p.allocated.toString(),
      amountDueMinor: (total - p.allocated).toString(),
    };
    await tx.outbox.append({
      type: INVOICE_POSTED,
      tenantId: ctx.tenantId,
      propertyId: ctx.propertyId,
      aggregateId: p.id,
      payload,
    });
    posted.push({
      invoice: p.allocated > 0n ? invoiceAfter : invoice,
      lines,
      billToName: billTo?.name ?? null,
    });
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
  // Fix F9 (architect m8): a booking invoice is settled by its booking; its cancellation is defined with slices 5 and 6.
  if (invoice.source === 'booking')
    abort(
      domainError('INVALID_STATE', 'A booking invoice is not cancelled here', [
        { entity: 'Invoice', reason: 'booking_invoice' },
      ]),
    );
  const applied = await tx.invoices.appliedCredit(invoiceId);
  // I5 slice 2 (BR-BIL-08, OQ-114): any payment allocation, a provisional cheque allocation included, blocks the cancellation.
  if (invoice.amountPaidMinor > 0n || applied > 0n || (await tx.payments.hasAllocations(invoiceId)))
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
    refType: 'invoice',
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
    cancelledOn: today,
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
