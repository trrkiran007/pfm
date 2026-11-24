import {
  activeTenant,
  abortable,
  appError,
  AppErrorCodes,
  type IdempotentResponse,
  type Page,
  type PageRequest,
  type RequestMeta,
} from '@propsquare/application-kernel';
import { DEFAULT_SIGNED_LINK_SECONDS } from '@propsquare/domain-receivables';
import { err, ok, type Actor } from '@propsquare/shared-kernel';
import { auditDenialAfter, enter } from './access';
import { canViewAccount, type ConsumerFacts } from './consumer-access';
import { toMinor, type AccountDto } from './dto';
import { consumerExportGate, type StatementExportDto, type StatementExportService } from './statement-exports';
import { checkRange, statementInTx, type StatementDto, type StatementRange } from './statements';
import type { InvoiceLineRow, InvoiceRow, R, ReceivablesDeps, ReceivablesObjectStore } from './ports';
import { presignDocumentLink, type SignedDocumentLink } from './document-links';

/** BR-ACC-02: residency's facts about the signed-in consumer in one property, read in one batched call per request. */
export interface ConsumerFactsPort {
  consumerFacts(input: { tenantId: string; propertyId: string; userId: string; asOf: Date }): Promise<ConsumerFacts>;
}

/** OQ-78: what a consumer sees of an invoice: its display number, dates, amounts and state; no bill-to contact, no bank. */
export interface ConsumerInvoiceDto {
  readonly id: string;
  readonly propertyId: string;
  readonly accountId: string;
  /** Display data only (ADR-0008): never a lookup key. */
  readonly number: string;
  readonly status: string;
  readonly issueDate: string;
  readonly dueDate: string;
  readonly unitLabel: string | null;
  readonly subtotalMinor: number;
  readonly taxMinor: number;
  readonly roundOffMinor: number;
  readonly totalMinor: number;
  readonly previousBalanceMinor: number;
  readonly amountPaidMinor: number;
  readonly currency: 'INR';
  readonly lines?: readonly {
    readonly position: number;
    readonly kind: string;
    readonly description: string;
    readonly hsnSac: string | null;
    readonly amountMinor: number;
    readonly taxMinor: number;
  }[];
}

const accountView = (row: {
  id: string;
  propertyId: string;
  unitId: string | null;
  memberId: string | null;
  balanceMinor: bigint;
  advanceBalanceMinor: bigint;
  version: number;
}): AccountDto => ({
  id: row.id,
  propertyId: row.propertyId,
  unitId: row.unitId,
  memberId: row.memberId,
  balanceMinor: toMinor(row.balanceMinor),
  advanceBalanceMinor: toMinor(row.advanceBalanceMinor),
  currency: 'INR',
  version: row.version,
});

const invoiceView = (row: InvoiceRow, lines?: readonly InvoiceLineRow[]): ConsumerInvoiceDto => ({
  id: row.id,
  propertyId: row.propertyId,
  accountId: row.accountId,
  number: row.number ?? '',
  status: row.status,
  issueDate: row.issueDate,
  dueDate: row.dueDate,
  unitLabel: row.unitLabel ?? null,
  subtotalMinor: toMinor(row.subtotalMinor),
  taxMinor: toMinor(row.taxMinor),
  roundOffMinor: toMinor(row.roundOffMinor),
  totalMinor: toMinor(row.totalMinor),
  previousBalanceMinor: toMinor(row.previousBalanceMinor),
  amountPaidMinor: toMinor(row.amountPaidMinor),
  currency: 'INR',
  ...(lines
    ? {
        lines: lines.map((l) => ({
          position: l.position,
          kind: l.kind,
          description: l.description,
          hsnSac: l.hsnSac,
          amountMinor: toMinor(l.amountMinor),
          taxMinor: toMinor(l.taxMinor),
        })),
      }
    : {}),
});

/**
 * I4 slice 7 part 4 (BR-ACC-02, OQ-78, BIL-07, BIL-13, ADR-0008): the consumer's reads of accounts, invoices, their PDFs and
 * statements. The consumer's grant is invoice:read with the own scope; which accounts are theirs is decided by residency's facts, in one
 * batched read per request (canViewAccount). An account or invoice that is not theirs is 404 and is logged once.
 */
export class ConsumerDocumentService {
  constructor(
    private readonly d: ReceivablesDeps,
    private readonly facts: ConsumerFactsPort,
    private readonly objects: ReceivablesObjectStore,
    private readonly exports: StatementExportService,
  ) {}

  /** BR-ACC-02: the consumer's entry to a property: the grant must be 'own' there (never an unscoped one). */
  private enterOwn(
    actor: Actor,
    propertyId: string,
    meta: RequestMeta,
    entity: { readonly type: string; readonly id?: string | null },
  ) {
    return enter(this.d, actor, propertyId, 'invoice:read', meta, entity, 'own');
  }

  private async factsFor(actor: Actor, tenantId: string, propertyId: string): Promise<ConsumerFacts> {
    return this.facts.consumerFacts({ tenantId, propertyId, userId: actor.userId, asOf: this.d.clock.now() });
  }

  /** BR-ACC-02: the accounts the consumer may see in the property (own member account, units they occupy now). */
  async listAccounts(actor: Actor, propertyId: string, page: PageRequest, meta: RequestMeta): R<Page<AccountDto>> {
    const e = await this.enterOwn(actor, propertyId, meta, { type: 'billable_account' });
    if (!e.ok) return e;
    const facts = await this.factsFor(actor, e.value.tenantId, propertyId);
    return abortable(() =>
      this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
        const rows = await tx.accounts.visibleTo({ unitIds: [...facts.activeUnitIds], memberId: facts.memberId }, page);
        return ok({ items: rows.items.map(accountView), nextCursor: rows.nextCursor });
      }),
    );
  }

  /** BR-ACC-02: one account the consumer may see; any other is 404 with one denial row. */
  async getAccount(actor: Actor, propertyId: string, accountId: string, meta: RequestMeta): R<AccountDto> {
    const e = await this.enterOwn(actor, propertyId, meta, { type: 'billable_account', id: accountId });
    if (!e.ok) return e;
    const facts = await this.factsFor(actor, e.value.tenantId, propertyId);
    return auditDenialAfter(this.d, actor, 'invoice:read', e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
          const row = await tx.accounts.get(accountId);
          if (!row || !canViewAccount(row, facts)) return deny({ type: 'billable_account', id: accountId });
          return ok(accountView(row));
        }),
      ),
    );
  }

  /** BR-ACC-02 / OQ-78: the invoices of the accounts the consumer may see (no drafts), keyset by id, in one query. */
  async listInvoices(
    actor: Actor,
    propertyId: string,
    page: PageRequest,
    meta: RequestMeta,
  ): R<Page<ConsumerInvoiceDto>> {
    const e = await this.enterOwn(actor, propertyId, meta, { type: 'invoice' });
    if (!e.ok) return e;
    const facts = await this.factsFor(actor, e.value.tenantId, propertyId);
    return abortable(() =>
      this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
        const rows = await tx.invoices.visibleTo({ unitIds: [...facts.activeUnitIds], memberId: facts.memberId }, page);
        return ok({ items: rows.items.map((r) => invoiceView(r)), nextCursor: rows.nextCursor });
      }),
    );
  }

  /** Loads one invoice the consumer may see, or denies it (one row). Shared by the invoice read and its PDF link. */
  private async visibleInvoice(
    actor: Actor,
    propertyId: string,
    invoiceId: string,
    meta: RequestMeta,
    withLines: boolean,
  ): R<{ row: InvoiceRow; lines: readonly InvoiceLineRow[] | undefined; lifetime: number }> {
    const e = await this.enterOwn(actor, propertyId, meta, { type: 'invoice', id: invoiceId });
    if (!e.ok) return e;
    const facts = await this.factsFor(actor, e.value.tenantId, propertyId);
    return auditDenialAfter(this.d, actor, 'invoice:read', e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
          const row = await tx.invoices.get(invoiceId);
          if (!row) return deny({ type: 'invoice', id: invoiceId });
          const account = await tx.accounts.get(row.accountId);
          if (!account || !canViewAccount(account, facts)) return deny({ type: 'invoice', id: invoiceId });
          const lines = withLines ? ((await tx.invoices.linesOf([row.id])).get(row.id) ?? []) : undefined;
          // R1 / API-07: the link lifetime is the property's stored setting, read in this transaction.
          const stored = await tx.settings.get();
          return ok({ row, lines, lifetime: stored?.signedLinkSeconds ?? DEFAULT_SIGNED_LINK_SECONDS });
        }),
      ),
    );
  }

  /** BR-ACC-02 / OQ-78: one invoice the consumer may see; `include=lines` embeds its lines. */
  async getInvoice(
    actor: Actor,
    propertyId: string,
    invoiceId: string,
    withLines: boolean,
    meta: RequestMeta,
  ): R<ConsumerInvoiceDto> {
    const v = await this.visibleInvoice(actor, propertyId, invoiceId, meta, withLines);
    if (!v.ok) return v;
    return ok(invoiceView(v.value.row, v.value.lines));
  }

  /** BIL-07 / API-07: a signed link to the invoice's rendered PDF; 409 while it is not rendered (as for staff). */
  async invoicePdf(actor: Actor, propertyId: string, invoiceId: string, meta: RequestMeta): R<SignedDocumentLink> {
    const v = await this.visibleInvoice(actor, propertyId, invoiceId, meta, false);
    if (!v.ok) return v;
    const key = v.value.row.pdfKey ?? null;
    if (key === null)
      return err(
        appError(AppErrorCodes.INVALID_STATE, 'The invoice PDF is not rendered yet (BIL-07)', [
          { reason: 'pdf_not_rendered' },
        ]),
      );
    return presignDocumentLink(this.objects, key, v.value.lifetime);
  }

  /** BIL-13 / BR-ACC-02: the statement of an account the consumer may see, for a period (the same rules as staff). */
  async statement(
    actor: Actor,
    propertyId: string,
    accountId: string,
    range: StatementRange,
    meta: RequestMeta,
  ): R<StatementDto> {
    const e = await this.enterOwn(actor, propertyId, meta, { type: 'billable_account', id: accountId });
    if (!e.ok) return e;
    const dates = checkRange(range);
    if (!dates.ok) return dates;
    const facts = await this.factsFor(actor, e.value.tenantId, propertyId);
    return auditDenialAfter(this.d, actor, 'invoice:read', e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
          const account = await tx.accounts.get(accountId);
          if (!account || !canViewAccount(account, facts)) return deny({ type: 'billable_account', id: accountId });
          return statementInTx(tx, accountId, dates.value);
        }),
      ),
    );
  }

  /** BIL-13 / ADR-0007: a consumer requests a statement export of their own account (Idempotency-Key as for staff). */
  async requestExport(
    actor: Actor,
    propertyId: string,
    accountId: string,
    range: StatementRange,
    idem: { readonly key: string; readonly requestHash: string },
    meta: RequestMeta,
  ): R<IdempotentResponse<StatementExportDto>> {
    // m6 (fix 3): `enter` runs once per request, inside the export service; only the facts are read here.
    const tid = activeTenant(actor);
    if (!tid.ok) return tid;
    const facts = await this.factsFor(actor, tid.value, propertyId);
    return this.exports.request(actor, propertyId, accountId, range, idem, meta, consumerExportGate(facts));
  }

  /** BIL-13 / API-07: one export of an account the consumer may see. */
  async getExport(
    actor: Actor,
    propertyId: string,
    accountId: string,
    exportId: string,
    meta: RequestMeta,
  ): R<StatementExportDto> {
    // m6 (fix 3): `enter` runs once per request, inside the export service; only the facts are read here.
    const tid = activeTenant(actor);
    if (!tid.ok) return tid;
    const facts = await this.factsFor(actor, tid.value, propertyId);
    return this.exports.get(actor, propertyId, accountId, exportId, meta, consumerExportGate(facts));
  }
}
