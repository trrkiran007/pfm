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
import { MAX_MONEY_PAISE, nextLedgerEntry } from '@propsquare/domain-receivables';
import {
  compareLocalDate,
  domainError,
  err,
  localDateInZone,
  ok,
  type Actor,
  type CsvRow,
  type LocalDate,
} from '@propsquare/shared-kernel';
import type { ReceivablesTx } from './ports';
import { auditDenialAfter, enter } from './access';
import { toMinor, type OpeningImportDto, type OpeningRowResultDto } from './dto';
import { MAX_OPENING_COMMIT_ROWS, readOpeningCsv, validateOpeningRow, type ValidOpeningRow } from './opening-input';
import { enterPostingGate, postInvoices, type PostingContext, type PostingDraft } from './posting';
import { MAX_CREDIT_REVERSAL_REASON, type IdempotencyKeyInput } from './credit';
import type { AccountParty, OpeningImportRow, R, ReceivablesDeps } from './ports';

/** OQ-85 / ADR-0007: the Idempotency-Key of a commit (it creates money) and the keyed fingerprint of the file. */
export interface OpeningCommitInput {
  readonly fileHash: string;
  readonly idem?: { readonly key: string; readonly requestHash: string };
}

/** The note on an opening due's single line (no tax, no round-off: the total is the amount imported). */
export const OPENING_NOTE = 'Opening balance';

const partyKey = (p: AccountParty) => `${p.kind}:${p.id}`;

/** A row after the facts of other contexts are read (before any transaction opens, I3 B2). */
interface Checked {
  readonly row: number;
  readonly line: number;
  readonly valid?: ValidOpeningRow;
  readonly billTo: { readonly memberId: string; readonly name: string } | null;
  /** BIL-07 / BR-BIL-03: the unit code at this posting (a unit's due only); null for a member. */
  readonly unitLabel?: string | null;
  readonly fault?: { readonly field: string; readonly code: string };
}

/** A row's outcome as it is stored and answered. */
type Outcome = {
  row: number;
  line: number;
  status: OpeningRowResultDto['status'];
  kind?: 'due' | 'advance';
  field?: string;
  code?: string;
  invoiceId?: string;
  creditLotId?: string;
};

const toDto = (row: OpeningImportRow): OpeningImportDto => ({
  id: row.id,
  mode: row.mode,
  businessDate: row.businessDate,
  rowCount: row.rowCount,
  loadedCount: row.loadedCount,
  rejectedCount: row.rejectedCount,
  loadedTotalMinor: toMinor(row.loadedTotalMinor),
  createdAt: row.createdAt.toISOString(),
  rows: row.results as OpeningRowResultDto[],
});

/** BIL-11 / OQ-02 / OQ-74: the opening-balance import, a dry run or a commit of the same file. */
export class OpeningService {
  constructor(private readonly d: ReceivablesDeps) {}

  /** The rows, checked against the published unit and member facts before any transaction opens. */
  private async check(tenantId: string, propertyId: string, rows: readonly CsvRow[]): Promise<Checked[]> {
    const shaped = rows.map((r, i) => ({ row: i + 1, line: r.line, result: validateOpeningRow(i + 1, r.cells) }));
    const valid = shaped.flatMap((s) => (s.result.ok ? [s.result.value] : []));
    const unitIds = [...new Set(valid.filter((v) => v.party.kind === 'unit').map((v) => v.party.id))];
    const memberIds = [...new Set(valid.filter((v) => v.party.kind === 'member').map((v) => v.party.id))];
    const units = unitIds.length ? await this.d.parties.units(tenantId, propertyId, unitIds) : [];
    const unitById = new Map(units.map((u) => [u.id, u] as const));
    const dueUnits = [
      ...new Set(valid.filter((v) => v.kind === 'due' && v.party.kind === 'unit').map((v) => v.party.id)),
    ];
    const occupants = dueUnits.length
      ? await this.d.parties.primaryOccupants(tenantId, propertyId, dueUnits, this.d.clock.now())
      : [];
    const occupantOf = new Map(occupants.map((o) => [o.unitId, o.memberId] as const));
    const allMembers = [...new Set([...memberIds, ...occupants.map((o) => o.memberId)])];
    const members = allMembers.length ? await this.d.parties.members(tenantId, propertyId, allMembers) : [];
    const memberById = new Map(members.map((m) => [m.id, m] as const));
    return shaped.map(({ row, line, result }): Checked => {
      if (!result.ok) return { row, line, billTo: null, fault: { field: result.error.field, code: result.error.code } };
      const v = result.value;
      if (v.party.kind === 'unit') {
        const unit = unitById.get(v.party.id);
        if (!unit) return { row, line, billTo: null, fault: { field: 'unitId', code: 'UNIT_NOT_FOUND' } };
        // BR-PRK-08: a parking space is never invoiced on its own; its opening balance is refused too.
        if (unit.isParkingSpace)
          return { row, line, billTo: null, fault: { field: 'unitId', code: 'UNIT_NOT_BILLABLE' } };
        // OQ-74: a blocked unit may carry an opening due. The bill-to is the occupant as of now (OQ-78), if any.
        const occupant = v.kind === 'due' ? memberById.get(occupantOf.get(unit.id) ?? '') : undefined;
        const billTo =
          occupant && occupant.status !== 'archived' ? { memberId: occupant.id, name: occupant.name } : null;
        return { row, line, valid: v, billTo, unitLabel: unit.code };
      }
      const member = memberById.get(v.party.id);
      if (!member || member.status === 'archived')
        return { row, line, billTo: null, fault: { field: 'memberId', code: 'MEMBER_NOT_BILLABLE' } };
      return { row, line, valid: v, billTo: { memberId: member.id, name: member.name } };
    });
  }

  /** BIL-11: a dry run writes only its import record; a commit loads the valid rows in one transaction. */
  async importFile(
    actor: Actor,
    propertyId: string,
    text: string,
    mode: { readonly dryRun: boolean },
    input: OpeningCommitInput,
    meta: RequestMeta,
  ): R<IdempotentResponse<OpeningImportDto>> {
    const e = await enter(this.d, actor, propertyId, 'invoice:create', meta, { type: 'opening_import' });
    if (!e.ok) return e;
    const { tenantId, timezone } = e.value;
    const file = readOpeningCsv(text);
    if (!file.ok) return file;
    if (!mode.dryRun && !input.idem)
      return err(appError(AppErrorCodes.IDEMPOTENCY_KEY_REQUIRED, 'This request needs an Idempotency-Key header'));
    // M1 / OQ-81: one commit is one transaction, so it loads at most MAX_OPENING_COMMIT_ROWS data rows; a dry run validates the whole file.
    if (!mode.dryRun && file.value.rows.length > MAX_OPENING_COMMIT_ROWS)
      return err(
        appError(
          AppErrorCodes.OPENING_FILE_TOO_LARGE,
          `A commit loads at most ${MAX_OPENING_COMMIT_ROWS} data rows; split the file or validate it with a dry run`,
        ),
      );
    const idem = input.idem;
    if (!mode.dryRun && idem) {
      const stored = await this.d.uow.storedIdempotency({ tenantId, propertyId }, actor.userId, idem.key);
      if (stored && stored.statusCode !== null) {
        if (stored.requestHash !== idem.requestHash)
          return err(
            appError(
              AppErrorCodes.IDEMPOTENCY_KEY_REUSED,
              'This Idempotency-Key was already used for a different request',
            ),
          );
        // m7: the stored response names the import only; its body is read back from the import record.
        const importId = (stored.response as { importId: string }).importId;
        const record = await this.d.uow.run({ tenantId, propertyId, userId: actor.userId }, (tx) =>
          tx.openings.get(importId),
        );
        if (!record) throw new Error('the import of a stored idempotent response is missing');
        return ok({ status: stored.statusCode, body: toDto(record), replayed: true });
      }
    }
    const checked = await this.check(tenantId, propertyId, file.value.rows);
    const ctx: PostingContext = {
      tenantId,
      propertyId,
      timezone,
      actor,
      meta,
      ids: this.d.ids,
      clock: this.d.clock,
    };
    const scope = { tenantId, propertyId, userId: actor.userId };
    const work = async (tx: ReceivablesTx, now: Date): Promise<OpeningImportDto> => {
      // B2 / ADR-0015: the posting gate and the issuing entity are checked before any write, in a dry run and a commit
      // alike, so the two give one verdict (NO_COLLECTING_ENTITY 422, ENTITY_CHANGE_PENDING 409).
      await enterPostingGate(tx, { timezone, clock: this.d.clock });
      const today: LocalDate = localDateInZone(now, timezone);
      const importId = this.d.ids.next();
      const partyOf = new Map<string, AccountParty>();
      for (const r of checked) if (r.valid) partyOf.set(partyKey(r.valid.party), r.valid.party);
      const parties = [...partyOf.values()];
      // ADR-0015: a commit locks the accounts ascending (missing ones are created here); a dry run reads them and writes
      // nothing. Both see the same balances, so the same rows are refused for the same reason (BR-MNY-01).
      const rows = mode.dryRun ? await tx.accounts.peekParties(parties) : await tx.accounts.lockParties(parties);
      const accountIdOf = new Map<string, string>();
      const balanceOf = new Map<string, { balance: bigint; advance: bigint }>();
      for (const row of rows) {
        const key = partyKey(
          row.unitId ? { kind: 'unit', id: row.unitId } : { kind: 'member', id: row.memberId ?? '' },
        );
        accountIdOf.set(key, row.id);
        balanceOf.set(key, { balance: row.balanceMinor, advance: row.advanceBalanceMinor });
      }
      // OQ-74: one active opening set per account, decided under the account locks on a commit.
      const active = await tx.openings.activeSets(parties);
      const outcome: Outcome[] = [];
      const loads: { checked: Checked; valid: ValidOpeningRow }[] = [];
      const overflow: { row: number; line: number; field: string; code: string }[] = [];
      for (const r of checked) {
        if (!r.valid) {
          outcome.push({ row: r.row, line: r.line, status: 'rejected', field: r.fault!.field, code: r.fault!.code });
          continue;
        }
        if (active.has(partyKey(r.valid.party))) {
          const field = r.valid.party.kind === 'unit' ? 'unitId' : 'memberId';
          outcome.push({
            row: r.row,
            line: r.line,
            status: 'rejected',
            kind: r.valid.kind,
            field,
            code: 'OPENING_SET_ACTIVE',
          });
          continue;
        }
        // D2: an advance is a balance already held, so its credit date may not be after the import's business date.
        if (r.valid.kind === 'advance' && compareLocalDate(r.valid.date, today) > 0) {
          outcome.push({
            row: r.row,
            line: r.line,
            status: 'rejected',
            kind: 'advance',
            field: 'date',
            code: 'CREDIT_DATE_IN_FUTURE',
          });
          continue;
        }
        // BR-MNY-01: a balance or advance that would pass 2^53-1 paise refuses its own row, in both modes, before any write.
        const key = partyKey(r.valid.party);
        const slot = balanceOf.get(key) ?? { balance: 0n, advance: 0n };
        const next =
          r.valid.kind === 'due'
            ? { balance: slot.balance + r.valid.amountMinor, advance: slot.advance }
            : { balance: slot.balance, advance: slot.advance + r.valid.amountMinor };
        if (next.balance > MAX_MONEY_PAISE || next.advance > MAX_MONEY_PAISE) {
          overflow.push({ row: r.row, line: r.line, field: 'amountMinor', code: 'AMOUNT_OUT_OF_RANGE' });
          continue;
        }
        balanceOf.set(key, next);
        outcome.push({ row: r.row, line: r.line, status: mode.dryRun ? 'valid' : 'loaded', kind: r.valid.kind });
        loads.push({ checked: r, valid: r.valid });
      }
      // BR-MNY-01 / OQ-74: a row that would pass 2^53-1 paise on its account, or a file whose loaded total would, refuses
      // the whole file with 422 AMOUNT_OUT_OF_RANGE, in a dry run and a commit alike (nothing written, no number taken).
      // The error names each row that crosses the limit (row, field, code); the total is then never stated in a response.
      const fileTotal = loads.reduce((s, l) => s + l.valid.amountMinor, 0n);
      if (overflow.length > 0 || fileTotal > MAX_MONEY_PAISE)
        abort(
          appError(
            AppErrorCodes.AMOUNT_OUT_OF_RANGE,
            'The loaded amounts of this file would pass the largest accepted amount (BR-MNY-01); nothing was loaded',
            overflow,
          ),
        );
      if (!mode.dryRun) {
        // The dues: opening invoices through the posting engine, on the opening series, with their original due dates.
        const dues = loads.filter((l) => l.valid.kind === 'due');
        const drafts: PostingDraft[] = dues.map((l) => ({
          party: l.valid.party,
          lines: [{ description: OPENING_NOTE, hsnSac: null, taxRateBp: 0n, amountMinor: l.valid.amountMinor }],
          billTo: l.checked.billTo,
          unitLabel: l.checked.unitLabel ?? null,
          source: 'opening',
          dueDate: l.valid.date,
        }));
        const posted = dues.length ? await postInvoices(tx, ctx, drafts) : [];
        dues.forEach((l, i) => {
          outcome.find((o) => o.row === l.checked.row)!.invoiceId = posted[i]!.invoice.id;
        });
        // The advances: lots with their credit dates, one ledger row each (OQ-71). They wait for the next invoice. The
        // accounts are read once more after the dues moved their positions (M1: one query), then each advance moves the
        // position it reads, in file order.
        const advances = loads.filter((x) => x.valid.kind === 'advance');
        const accountIds = [...new Set(advances.map((l) => accountIdOf.get(partyKey(l.valid.party)) ?? ''))];
        const current = new Map((await tx.accounts.getMany(accountIds, { forUpdate: true })).map((a) => [a.id, a]));
        for (const l of advances) {
          const accountId = accountIdOf.get(partyKey(l.valid.party));
          const account = accountId ? current.get(accountId) : undefined;
          if (!account) throw new Error('the account of an opening advance is missing');
          const lotId = this.d.ids.next();
          await tx.credit.insertLot({
            id: lotId,
            accountId: account.id,
            creditOn: l.valid.date,
            originalMinor: l.valid.amountMinor,
            origin: 'opening_advance',
            refType: 'opening_import',
            refId: importId,
          });
          // m4: every opening lot is audited with its ids and paise (never a name or a note).
          await tx.audit.record({
            action: 'receivables.advance_lot.opened',
            entityType: 'advance_credit',
            entityId: lotId,
            tenantId,
            propertyId,
            ...auditBy(actor, meta),
            after: {
              accountId: account.id,
              importId,
              amountMinor: l.valid.amountMinor.toString(),
              creditOn: l.valid.date,
            },
          });
          const next = must(
            nextLedgerEntry(
              { seq: account.ledgerSeq, balance: account.balanceMinor, advance: account.advanceBalanceMinor },
              { balanceDelta: 0n, advanceDelta: l.valid.amountMinor },
            ),
          );
          await tx.ledger.append({
            accountId: account.id,
            seq: next.seq,
            businessDate: today,
            entryType: 'opening_advance',
            refType: 'advance_credit',
            balanceDelta: 0n,
            advanceDelta: l.valid.amountMinor,
            balanceAfter: next.balanceAfter,
            advanceAfter: next.advanceAfter,
            refId: lotId,
          });
          await tx.accounts.advance(account.id, {
            balance: next.balanceAfter,
            advance: next.advanceAfter,
            ledgerSeq: next.seq,
          });
          current.set(account.id, {
            ...account,
            balanceMinor: next.balanceAfter,
            advanceBalanceMinor: next.advanceAfter,
            ledgerSeq: next.seq,
          });
          outcome.find((o) => o.row === l.checked.row)!.creditLotId = lotId;
        }
      }
      const loadedTotal = fileTotal;
      const loadedCount = loads.length;
      const record: OpeningImportRow = {
        id: importId,
        mode: mode.dryRun ? 'dry_run' : 'commit',
        fileHash: input.fileHash,
        businessDate: today,
        rowCount: checked.length,
        loadedCount,
        rejectedCount: checked.length - loadedCount,
        loadedTotalMinor: loadedTotal,
        results: outcome,
        createdAt: now,
      };
      await tx.openings.insert(record, actor.userId);
      await tx.audit.record({
        action: mode.dryRun ? 'receivables.opening.dry_run' : 'receivables.opening.imported',
        entityType: 'opening_import',
        entityId: importId,
        tenantId,
        propertyId,
        ...auditBy(actor, meta),
        after: {
          mode: record.mode,
          rowCount: record.rowCount,
          loadedCount: record.loadedCount,
          rejectedCount: record.rejectedCount,
          loadedTotalMinor: loadedTotal.toString(),
        },
      });
      return toDto(record);
    };
    return abortable(() =>
      this.d.uow.run(scope, async (tx) => {
        const now = this.d.clock.now();
        if (mode.dryRun || !idem) return ok({ status: 201, body: await work(tx, now), replayed: false });
        // ADR-0007: the key is claimed before the work, so a racing replay waits for this transaction's result. m7: the
        // stored response is the import id; a first answer is the record just written.
        let made: OpeningImportDto | null = null;
        const written = await idempotentWrite(
          tx.idempotency,
          { key: idem.key, tenantId, actorId: actor.userId, requestHash: idem.requestHash, now },
          async () => {
            made = await work(tx, now);
            return { status: 201, body: { importId: made.id } };
          },
        );
        const body = written.replayed
          ? toDto((await tx.openings.get((written.body as { importId: string }).importId))!)
          : made!;
        return ok({ status: written.status, body, replayed: written.replayed });
      }),
    );
  }

  /** BIL-11: one import of the property with its row results (fields and include are applied by the presentation). */
  async get(actor: Actor, propertyId: string, importId: string, meta: RequestMeta): R<OpeningImportDto> {
    const e = await enter(this.d, actor, propertyId, 'invoice:read', meta, { type: 'opening_import', id: importId });
    if (!e.ok) return e;
    return auditDenialAfter(this.d, actor, 'invoice:read', e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
          const row = await tx.openings.get(importId);
          if (!row) return deny({ type: 'opening_import', id: importId });
          return ok(toDto(row));
        }),
      ),
    );
  }
}

/** OQ-74 / OQ-62: the reversal of one opening advance lot, as the staff API answers it. */
export interface LotReversalDto {
  readonly id: string;
  readonly accountId: string;
  readonly lotId: string;
  /** The advance returned to the account, in the ledger's sign (negative). */
  readonly amountMinor: number;
  readonly createdAt: string;
}

export interface ReverseLotInput {
  readonly reason: string;
}

/**
 * OQ-74 / OQ-62 / ADR-0015: reverses an opening advance lot that has not been used. Order: the posting gate FOR SHARE
 * (B2), the account FOR UPDATE, then the lot read again under that lock. A lot used by any application, reversed already or
 * not an opening lot is 409 INVALID_STATE; nothing is written then. One reversal row and one ledger entry (ref = the
 * reversal) move the advance balance back. Null when the lot is not in this property.
 */
export async function reverseOpeningLot(
  tx: ReceivablesTx,
  ctx: PostingContext,
  lotId: string,
  input: ReverseLotInput,
): Promise<{ id: string; accountId: string; amountMinor: bigint; createdAt: Date } | null> {
  await enterPostingGate(tx, ctx);
  const first = await tx.credit.getLot(lotId);
  if (!first) return null;
  const account = await tx.accounts.get(first.accountId, { forUpdate: true });
  if (!account) abort(appError(AppErrorCodes.INVALID_STATE, 'The account of the advance lot is missing'));
  const lot = await tx.credit.getLot(lotId);
  if (!lot) return null;
  if (lot.origin !== 'opening_advance')
    abort(appError(AppErrorCodes.INVALID_STATE, 'Only an opening advance lot can be reversed here'));
  if (lot.reversed) abort(appError(AppErrorCodes.INVALID_STATE, 'This opening advance lot has already been reversed'));
  if (lot.remainingMinor !== lot.originalMinor)
    abort(
      appError(
        AppErrorCodes.INVALID_STATE,
        'The lot has been used by a posting: reverse its credit applications first (OQ-62)',
      ),
    );
  const now = ctx.clock.now();
  const today = localDateInZone(now, ctx.timezone);
  const amount = lot.originalMinor;
  const next = must(
    nextLedgerEntry(
      { seq: account.ledgerSeq, balance: account.balanceMinor, advance: account.advanceBalanceMinor },
      { balanceDelta: 0n, advanceDelta: -amount },
    ),
  );
  const reversalId = ctx.ids.next();
  await tx.credit.insertLotReversal({
    id: reversalId,
    accountId: account.id,
    lotId,
    amountMinor: amount,
    reason: input.reason,
  });
  await tx.ledger.append({
    accountId: account.id,
    seq: next.seq,
    businessDate: today,
    // ADR-0015 keeps its entry-type list closed: the advance returned to the account is a credit_reversed entry whose
    // reference is the reversal row (one entry per reversal, ref_id unique per account and type).
    entryType: 'credit_reversed',
    refType: 'advance_credit',
    balanceDelta: 0n,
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
  await tx.audit.record({
    action: 'receivables.advance_lot.reversed',
    entityType: 'advance_credit',
    entityId: lotId,
    tenantId: ctx.tenantId,
    propertyId: ctx.propertyId,
    ...auditBy(ctx.actor, ctx.meta),
    before: { amountMinor: amount.toString() },
    // m11 / ADR-0014: the reason is free text; the audit row keeps its length, never its words.
    after: { reversalId, reasonLength: input.reason.length },
  });
  return { id: reversalId, accountId: account.id, amountMinor: -amount, createdAt: now };
}

/** OQ-74 / OQ-62: the reversal of an opening advance lot (invoice:delete; Idempotency-Key; the reason is required). */
export class LotService {
  constructor(private readonly d: ReceivablesDeps) {}

  async reverse(
    actor: Actor,
    propertyId: string,
    lotId: string,
    input: ReverseLotInput,
    idem: IdempotencyKeyInput,
    meta: RequestMeta,
  ): R<IdempotentResponse<LotReversalDto>> {
    const e = await enter(this.d, actor, propertyId, 'invoice:delete', meta, { type: 'advance_credit', id: lotId });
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
      return ok({ status: stored.statusCode, body: stored.response as LotReversalDto, replayed: true });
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
          let fresh: LotReversalDto | null = null;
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
              const row = await reverseOpeningLot(tx, ctx, lotId, input);
              if (!row) return deny({ type: 'advance_credit', id: lotId });
              fresh = {
                id: row.id,
                accountId: row.accountId,
                lotId,
                amountMinor: toMinor(row.amountMinor),
                createdAt: row.createdAt.toISOString(),
              };
              return { status: 200, body: fresh };
            },
          );
          const body = written.replayed ? (written.body as LotReversalDto) : (fresh as LotReversalDto | null);
          if (!body) throw new Error('the lot reversal response was not built');
          return ok({ status: written.status, body, replayed: written.replayed });
        }),
      ),
    );
  }
}
