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
import { err, localDateInZone, ok, type Actor, type LocalDate } from '@propsquare/shared-kernel';
import type { ReceivablesTx } from './ports';
import { auditDenialAfter, enter } from './access';
import { toMinor, type OpeningImportDto, type OpeningRowResultDto } from './dto';
import {
  MAX_OPENING_COMMIT_ROWS,
  readOpeningCsv,
  validateOpeningRow,
  type ValidOpeningRow,
} from './opening-input';
import { enterPostingGate, postInvoices, type PostingContext, type PostingDraft } from './posting';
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
  readonly valid?: ValidOpeningRow;
  readonly billTo: { readonly memberId: string; readonly name: string } | null;
  readonly fault?: { readonly field: string; readonly code: string };
}

/** A row's outcome as it is stored and answered. */
type Outcome = {
  row: number;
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
  private async check(
    tenantId: string,
    propertyId: string,
    rows: readonly { cells: Readonly<Record<string, string>> }[],
  ): Promise<Checked[]> {
    const shaped = rows.map((r, i) => ({ row: i + 1, result: validateOpeningRow(i + 1, r.cells) }));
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
    return shaped.map(({ row, result }): Checked => {
      if (!result.ok) return { row, billTo: null, fault: { field: result.error.field, code: result.error.code } };
      const v = result.value;
      if (v.party.kind === 'unit') {
        const unit = unitById.get(v.party.id);
        if (!unit) return { row, billTo: null, fault: { field: 'unitId', code: 'UNIT_NOT_FOUND' } };
        // BR-PRK-08: a parking space is never invoiced on its own; its opening balance is refused too.
        if (unit.isParkingSpace) return { row, billTo: null, fault: { field: 'unitId', code: 'UNIT_NOT_BILLABLE' } };
        // OQ-74: a blocked unit may carry an opening due. The bill-to is the occupant as of now (OQ-78), if any.
        const occupant = v.kind === 'due' ? memberById.get(occupantOf.get(unit.id) ?? '') : undefined;
        const billTo =
          occupant && occupant.status !== 'archived' ? { memberId: occupant.id, name: occupant.name } : null;
        return { row, valid: v, billTo };
      }
      const member = memberById.get(v.party.id);
      if (!member || member.status === 'archived')
        return { row, billTo: null, fault: { field: 'memberId', code: 'MEMBER_NOT_BILLABLE' } };
      return { row, valid: v, billTo: { memberId: member.id, name: member.name } };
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
        return ok({ status: stored.statusCode, body: stored.response as OpeningImportDto, replayed: true });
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
        const key = partyKey(row.unitId ? { kind: 'unit', id: row.unitId } : { kind: 'member', id: row.memberId ?? '' });
        accountIdOf.set(key, row.id);
        balanceOf.set(key, { balance: row.balanceMinor, advance: row.advanceBalanceMinor });
      }
      // OQ-74: one active opening set per account, decided under the account locks on a commit.
      const active = await tx.openings.activeSets(parties);
      const outcome: Outcome[] = [];
      const loads: { checked: Checked; valid: ValidOpeningRow }[] = [];
      const overflow: { row: number; field: string; code: string }[] = [];
      for (const r of checked) {
        if (!r.valid) {
          outcome.push({ row: r.row, status: 'rejected', field: r.fault!.field, code: r.fault!.code });
          continue;
        }
        if (active.has(partyKey(r.valid.party))) {
          const field = r.valid.party.kind === 'unit' ? 'unitId' : 'memberId';
          outcome.push({ row: r.row, status: 'rejected', kind: r.valid.kind, field, code: 'OPENING_SET_ACTIVE' });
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
          overflow.push({ row: r.row, field: 'amountMinor', code: 'AMOUNT_OUT_OF_RANGE' });
          continue;
        }
        balanceOf.set(key, next);
        outcome.push({ row: r.row, status: mode.dryRun ? 'valid' : 'loaded', kind: r.valid.kind });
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
          source: 'opening',
          dueDate: l.valid.date,
        }));
        const posted = dues.length ? await postInvoices(tx, ctx, drafts, { series: 'opening' }) : [];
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
        // ADR-0007: the key is claimed before the work, so a racing replay waits for this transaction's result.
        const written = await idempotentWrite(
          tx.idempotency,
          { key: idem.key, tenantId, actorId: actor.userId, requestHash: idem.requestHash, now },
          async () => ({ status: 201, body: await work(tx, now) }),
        );
        return ok({ status: written.status, body: written.body as OpeningImportDto, replayed: written.replayed });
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
