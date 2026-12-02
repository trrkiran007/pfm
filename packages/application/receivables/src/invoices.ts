import {
  abort,
  abortable,
  appError,
  AppErrorCodes,
  idempotentWrite,
  notFoundLogged,
  type IdempotentResponse,
  type Page,
  type PageRequest,
  type RequestMeta,
} from '@propsquare/application-kernel';
import { isOverdue } from '@propsquare/domain-receivables';
import { domainError, err, localDateInZone, ok, type Actor, type LocalDate } from '@propsquare/shared-kernel';
import { auditDenialAfter, enter, type Entered } from './access';
import { toMinor, type AccountDto, type InvoiceDto, type InvoiceLineDto } from './dto';
import {
  validateCancelInvoice,
  validateCreateInvoice,
  type InvoiceTarget,
  type ValidChargeHeadLine,
  type ValidInvoiceLine,
} from './invoice-input';
import { billToOf, type BillTarget } from './posting-plan';
import { cancelInvoice, postInvoices, type PostingContext, type PostingDraft } from './posting';
import type {
  AccountParty,
  InvoiceFilter,
  InvoiceLineRow,
  InvoiceRow,
  R,
  ReceivablesDeps,
  ReceivablesTx,
} from './ports';

/**
 * m6: a charge head line takes its tax rate, HSN code, ledger code and allocation priority from the head, read inside
 * the posting transaction (the server owns the tax rule). A head that is missing or archived is a validation error.
 */
export async function chargeHeadLines(
  heads: ReceivablesTx['chargeHeads'],
  lines: readonly (ValidInvoiceLine | ValidChargeHeadLine)[],
): Promise<ValidInvoiceLine[]> {
  // m-d: the live heads are read once for the whole request (one listing, CLAUDE.md section 4), never once per line.
  const live = lines.some((l) => l.taxRateBp === undefined)
    ? new Map((await heads.listLive()).map((h) => [h.id, h]))
    : null;
  const resolved: ValidInvoiceLine[] = [];
  for (const [index, line] of lines.entries()) {
    if (line.taxRateBp !== undefined) {
      resolved.push(line);
      continue;
    }
    const head = live?.get(line.chargeHeadId);
    if (!head) {
      abort(
        domainError('VALIDATION_FAILED', 'Validation failed', [
          { field: `lines[${index}].chargeHeadId`, message: 'must name a charge head of this property' },
        ]),
      );
    }
    resolved.push({
      description: line.description ?? head.name,
      hsnSac: head.hsnSac,
      taxRateBp: BigInt(head.taxRateBp),
      amountMinor: line.amountMinor,
      chargeHeadId: head.id,
      ledgerCode: head.ledgerCode,
      allocationPriority: head.allocationPriority,
    });
  }
  return resolved;
}

/** The stored form of an invoice response: the name is never in clear, only sealed (OQ-78, ADR-0014). */
type StoredInvoice = InvoiceDto & { readonly billToSealed: string | null };

/** The shared key of idempotent receivables writes (the key is scoped by tenant and actor, ADR-0007). */
interface IdempotencyKeyInput {
  readonly key: string;
  readonly requestHash: string;
}

/** N1: number lookups a user may make per minute; past it the answer is 429 RATE_LIMITED, as for residency's sensitive lookups. */
export const NUMBER_LOOKUPS_PER_MINUTE = 30;

/**
 * OQ-172 (coordinator default, 2026-11-28): the invoice and the receipt number searches spend one budget per tenant and user (the
 * I4 key named the user only). A recorded constant, not a BRD setting.
 */
export const numberBudgetKey = (tenantId: string, userId: string): string => `number:${tenantId}:${userId}`;

const invoiceScope = (e: Entered, propertyId: string, userId: string) => ({
  tenantId: e.tenantId,
  propertyId,
  userId,
});

const ctxOf = (
  d: ReceivablesDeps,
  e: Entered,
  propertyId: string,
  actor: Actor,
  meta: RequestMeta,
): PostingContext => ({
  tenantId: e.tenantId,
  propertyId,
  timezone: e.timezone,
  actor,
  meta,
  ids: d.ids,
  clock: d.clock,
});

const lineDto = (l: InvoiceLineRow): InvoiceLineDto => ({
  id: l.id,
  position: l.position,
  kind: l.kind,
  description: l.description,
  hsnSac: l.hsnSac,
  taxRateBp: toMinor(l.taxRateBp),
  amountMinor: toMinor(l.amountMinor),
  taxMinor: toMinor(l.taxMinor),
  cgstMinor: toMinor(l.cgstMinor),
  sgstMinor: toMinor(l.sgstMinor),
});

/** The API view of an invoice: amounts in paise, `isOverdue` on the property's day, and the bill-to name opened (OQ-78). */
function toInvoiceDto(
  row: InvoiceRow,
  today: LocalDate,
  billToName: string | null,
  lines?: readonly InvoiceLineRow[],
): InvoiceDto {
  return {
    id: row.id,
    propertyId: row.propertyId,
    accountId: row.accountId,
    number: row.number,
    financialYear: row.financialYear,
    status: row.status,
    // I6 slice 4 (OQ-260 proposed): the released response enum has no `booking` (oasdiff ERR, ignore file unchanged); a booking
    // invoice reads as `ad_hoc` until the owner rules on widening it.
    source: row.source === 'booking' ? 'ad_hoc' : row.source,
    // Fix F11 (owner ruling R19, OQ-260; additive): the booking of a booking invoice.
    ...(row.source === 'booking' && row.bookingReference ? { bookingId: row.bookingReference } : {}),
    issueDate: row.issueDate,
    dueDate: row.dueDate,
    isOverdue: isOverdue(row.dueDate, today, row.status),
    currency: 'INR',
    subtotalMinor: toMinor(row.subtotalMinor),
    taxMinor: toMinor(row.taxMinor),
    roundOffMinor: toMinor(row.roundOffMinor),
    totalMinor: toMinor(row.totalMinor),
    amountPaidMinor: toMinor(row.amountPaidMinor),
    previousBalanceMinor: toMinor(row.previousBalanceMinor),
    billTo: row.billToMemberId ? { memberId: row.billToMemberId, name: billToName } : null,
    collectingEntity: {
      id: row.collectingEntityId,
      legalName: row.entityLegalName,
      taxRegistration: row.entityTaxRegistration,
    },
    cancelledAt: row.cancelledAt ? row.cancelledAt.toISOString() : null,
    cancelReason: row.cancelReason,
    version: row.version,
    ...(lines ? { lines: lines.map(lineDto) } : {}),
  };
}

/**
 * The response as stored: the bill-to name is replaced by null and its sealed value kept beside it (OQ-78), and the free-text
 * cancellation reason is replaced by null (m11). A cancelled invoice is immutable, so a replay reads the same reason back.
 */
function storedOf(dto: InvoiceDto, billToSealed: string | null): StoredInvoice {
  return {
    ...dto,
    cancelReason: null,
    billTo: dto.billTo ? { memberId: dto.billTo.memberId, name: null } : null,
    billToSealed,
  };
}

export class InvoiceService {
  constructor(private readonly d: ReceivablesDeps) {}

  /** The bill-to person and the target's account party, read before any transaction opens (OQ-64, OQ-78). */
  private async partyOf(
    e: Entered,
    actor: Actor,
    propertyId: string,
    target: InvoiceTarget,
    meta: RequestMeta,
    permission: 'invoice:create',
  ): R<{ party: AccountParty; billTo: { memberId: string; name: string } | null; unitLabel: string | null }> {
    const now = this.d.clock.now();
    if (target.kind === 'unit') {
      const [unit] = await this.d.parties.units(e.tenantId, propertyId, [target.id]);
      if (!unit)
        return notFoundLogged(
          this.d.denials,
          actor,
          permission,
          { tenantId: e.tenantId, propertyId, entityType: 'unit', entityId: target.id },
          meta,
        );
      // BR-BIL-04: a blocked unit is never invoiced; the published unit fact decides before any transaction opens.
      if (unit.status === 'blocked')
        return err(appError(AppErrorCodes.UNIT_BLOCKED, 'A blocked unit is never invoiced (BR-BIL-04)'));
      // BR-PRK-08: a parking space is never invoiced on its own; the published unit fact decides before any write.
      if (unit.isParkingSpace)
        return err(
          appError(AppErrorCodes.UNIT_NOT_BILLABLE, 'A parking space is never invoiced on its own (BR-PRK-08)'),
        );
      const occupant = (await this.d.parties.primaryOccupants(e.tenantId, propertyId, [target.id], now))[0];
      const names = await this.namesOf(e, propertyId, occupant ? [occupant.memberId] : []);
      const billTo = billToOf(
        { kind: 'unit', occupantMemberId: occupant?.memberId ?? null } satisfies BillTarget,
        names,
      );
      return ok({ party: { kind: 'unit', id: target.id }, billTo, unitLabel: unit.code });
    }
    const [member] = await this.d.parties.members(e.tenantId, propertyId, [target.id]);
    if (!member || member.status === 'archived')
      return notFoundLogged(
        this.d.denials,
        actor,
        permission,
        { tenantId: e.tenantId, propertyId, entityType: 'member', entityId: target.id },
        meta,
      );
    const billTo = billToOf({ kind: 'member', memberId: target.id }, new Map([[member.id, member.name]]));
    return ok({ party: { kind: 'member', id: target.id }, billTo, unitLabel: null });
  }

  /** OQ-64: display names of the given members; archived members are never billed. */
  private async namesOf(e: Entered, propertyId: string, memberIds: readonly string[]): Promise<Map<string, string>> {
    if (memberIds.length === 0) return new Map();
    const members = await this.d.parties.members(e.tenantId, propertyId, memberIds);
    return new Map(members.filter((m) => m.status !== 'archived').map((m) => [m.id, m.name] as const));
  }

  /** The view of one stored invoice, its bill-to name opened from the subject key in this transaction. */
  private async viewOf(
    tx: ReceivablesTx,
    row: InvoiceRow,
    today: LocalDate,
    lines?: readonly InvoiceLineRow[],
  ): Promise<InvoiceDto> {
    const name =
      row.billToMemberId && row.billToSealed
        ? await tx.billTo.open(row.billToMemberId, row.billToSealed, row.id)
        : null;
    return toInvoiceDto(row, today, name, lines);
  }

  /** A replayed response, with its name opened from the sealed form (the first result, never current state). */
  private async fromStored(tx: ReceivablesTx, stored: StoredInvoice): Promise<InvoiceDto> {
    const { billToSealed, ...stored0 } = stored;
    // m11: a cancelled invoice never changes again, so its reason is read back from the row (the first result).
    const dto: InvoiceDto =
      stored0.status === 'cancelled'
        ? { ...stored0, cancelReason: (await tx.invoices.get(stored0.id))?.cancelReason ?? null }
        : stored0;
    if (!dto.billTo || billToSealed === null) return dto;
    const name = await tx.billTo.open(dto.billTo.memberId, billToSealed, dto.id);
    return { ...dto, billTo: { memberId: dto.billTo.memberId, name } };
  }

  /** BIL-08: an ad-hoc invoice for one unit or one member, posted at once (issue = the property's day). */
  async create(
    actor: Actor,
    propertyId: string,
    input: unknown,
    idem: IdempotencyKeyInput,
    meta: RequestMeta,
  ): R<IdempotentResponse<InvoiceDto>> {
    const e = await enter(this.d, actor, propertyId, 'invoice:create', meta, { type: 'invoice' });
    if (!e.ok) return e;
    const checked = validateCreateInvoice(input);
    if (!checked.ok) return checked;
    const scope = invoiceScope(e.value, propertyId, actor.userId);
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
      const replayed = await this.d.uow.run(scope, (tx) =>
        this.fromStored(tx, stored.response as StoredInvoice).then((body) => body),
      );
      return ok({ status: stored.statusCode, body: replayed, replayed: true });
    }
    const party = await this.partyOf(e.value, actor, propertyId, checked.value.target, meta, 'invoice:create');
    if (!party.ok) return party;
    const draft: Omit<PostingDraft, 'lines'> = {
      party: party.value.party,
      billTo: party.value.billTo,
      unitLabel: party.value.unitLabel,
    };
    const ctx = ctxOf(this.d, e.value, propertyId, actor, meta);
    return abortable(() =>
      this.d.uow.run(scope, async (tx) => {
        const today = localDateInZone(this.d.clock.now(), e.value.timezone);
        let fresh: InvoiceDto | null = null;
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
            const lines = await chargeHeadLines(tx.chargeHeads, checked.value.lines);
            const [posted] = await postInvoices(tx, ctx, [{ ...draft, lines }]);
            if (!posted) throw new Error('posting returned no invoice');
            fresh = await this.viewOf(tx, posted.invoice, today);
            return { status: 201, body: storedOf(fresh, posted.invoice.billToSealed) };
          },
        );
        const body = written.replayed
          ? await this.fromStored(tx, written.body as StoredInvoice)
          : (fresh as InvoiceDto | null);
        if (!body) throw new Error('the invoice response was not built');
        return ok({ status: written.status, body, replayed: written.replayed });
      }),
    );
  }

  /** BR-ACC-01 / API-08: one invoice of the property, its lines on request (`include=lines`). */
  async get(actor: Actor, propertyId: string, id: string, includeLines: boolean, meta: RequestMeta): R<InvoiceDto> {
    const e = await enter(this.d, actor, propertyId, 'invoice:read', meta, { type: 'invoice', id });
    if (!e.ok) return e;
    return auditDenialAfter(this.d, actor, 'invoice:read', e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run(invoiceScope(e.value, propertyId, actor.userId), async (tx) => {
          const row = await tx.invoices.get(id);
          if (!row) return deny({ type: 'invoice', id });
          const today = localDateInZone(this.d.clock.now(), e.value.timezone);
          const lines = includeLines ? ((await tx.invoices.linesOf([id])).get(id) ?? []) : undefined;
          return ok(await this.viewOf(tx, row, today, lines));
        }),
      ),
    );
  }

  /** API-08: a keyset page of the property's invoices, filtered by account and state. */
  async list(
    actor: Actor,
    propertyId: string,
    request: PageRequest,
    filter: InvoiceFilter,
    meta: RequestMeta,
    includeLines = false,
  ): R<Page<InvoiceDto>> {
    const e = await enter(this.d, actor, propertyId, 'invoice:read', meta, { type: 'invoice' });
    if (!e.ok) return e;
    if (filter.number !== undefined) {
      const hit = await this.d.numberLookups.hit(
        numberBudgetKey(e.value.tenantId, actor.userId),
        NUMBER_LOOKUPS_PER_MINUTE,
        60,
      );
      if (!hit.allowed)
        return err(
          appError(AppErrorCodes.RATE_LIMITED, 'Too many number lookups; try again later', [
            { window: '1m', limit: NUMBER_LOOKUPS_PER_MINUTE },
          ]),
        );
    }
    return this.d.uow.run(invoiceScope(e.value, propertyId, actor.userId), async (tx) => {
      const today = localDateInZone(this.d.clock.now(), e.value.timezone);
      const page = await tx.invoices.page(request, { ...filter, today });
      const lines = includeLines ? await tx.invoices.linesOf(page.items.map((row) => row.id)) : null;
      // m2: the bill-to names of the page are opened in one batch (one key read per member).
      const sealed = page.items.flatMap((row) =>
        row.billToMemberId && row.billToSealed
          ? [{ memberId: row.billToMemberId, sealed: row.billToSealed, labelId: row.id }]
          : [],
      );
      const names = sealed.length > 0 ? await tx.billTo.openMany(sealed) : new Map<string, string | null>();
      const items: InvoiceDto[] = page.items.map((row) =>
        toInvoiceDto(row, today, names.get(row.id) ?? null, lines?.get(row.id)),
      );
      return ok({ items, nextCursor: page.nextCursor });
    });
  }

  /** BIL-10: cancels a posted unpaid invoice with a reason; the number is kept (Idempotency-Key, version checked). */
  async cancel(
    actor: Actor,
    propertyId: string,
    id: string,
    input: unknown,
    idem: IdempotencyKeyInput,
    meta: RequestMeta,
  ): R<IdempotentResponse<InvoiceDto>> {
    const e = await enter(this.d, actor, propertyId, 'invoice:delete', meta, { type: 'invoice', id });
    if (!e.ok) return e;
    const checked = validateCancelInvoice(input);
    if (!checked.ok) return checked;
    const scope = invoiceScope(e.value, propertyId, actor.userId);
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
      const replayed = await this.d.uow.run(scope, (tx) => this.fromStored(tx, stored.response as StoredInvoice));
      return ok({ status: stored.statusCode, body: replayed, replayed: true });
    }
    const ctx = ctxOf(this.d, e.value, propertyId, actor, meta);
    return auditDenialAfter(this.d, actor, 'invoice:delete', e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run(scope, async (tx) => {
          const today = localDateInZone(this.d.clock.now(), e.value.timezone);
          let fresh: InvoiceDto | null = null;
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
              const outcome = await cancelInvoice(tx, ctx, id, checked.value);
              if (!outcome) return deny({ type: 'invoice', id });
              fresh = await this.viewOf(tx, outcome.invoice, today);
              return { status: 200, body: storedOf(fresh, outcome.invoice.billToSealed) };
            },
          );
          const body = written.replayed
            ? await this.fromStored(tx, written.body as StoredInvoice)
            : (fresh as InvoiceDto | null);
          if (!body) throw new Error('the invoice response was not built');
          return ok({ status: written.status, body, replayed: written.replayed });
        }),
      ),
    );
  }
}

/** OQ-86 / BIL-03: the billable accounts of the property and their balances (BR-MNY-04: caches of the ledger). */
export class AccountService {
  constructor(private readonly d: ReceivablesDeps) {}

  private toDto(row: {
    id: string;
    propertyId: string;
    unitId: string | null;
    memberId: string | null;
    balanceMinor: bigint;
    advanceBalanceMinor: bigint;
    version: number;
  }): AccountDto {
    return {
      id: row.id,
      propertyId: row.propertyId,
      unitId: row.unitId,
      memberId: row.memberId,
      balanceMinor: toMinor(row.balanceMinor),
      advanceBalanceMinor: toMinor(row.advanceBalanceMinor),
      currency: 'INR',
      version: row.version,
    };
  }

  async list(actor: Actor, propertyId: string, request: PageRequest, meta: RequestMeta): R<Page<AccountDto>> {
    const e = await enter(this.d, actor, propertyId, 'invoice:read', meta, { type: 'billable_account' });
    if (!e.ok) return e;
    return this.d.uow.run(invoiceScope(e.value, propertyId, actor.userId), async (tx) => {
      const page = await tx.accounts.page(request);
      return ok({ items: page.items.map((row) => this.toDto(row)), nextCursor: page.nextCursor });
    });
  }

  async get(actor: Actor, propertyId: string, id: string, meta: RequestMeta): R<AccountDto> {
    const e = await enter(this.d, actor, propertyId, 'invoice:read', meta, { type: 'billable_account', id });
    if (!e.ok) return e;
    return auditDenialAfter(this.d, actor, 'invoice:read', e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run(invoiceScope(e.value, propertyId, actor.userId), async (tx) => {
          const row = await tx.accounts.get(id);
          if (!row) return deny({ type: 'billable_account', id });
          return ok(this.toDto(row));
        }),
      ),
    );
  }
}
