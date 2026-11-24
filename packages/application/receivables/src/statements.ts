import { abortable, appError, AppErrorCodes, type RequestMeta } from '@propsquare/application-kernel';
import {
  buildStatement,
  MAX_STATEMENT_DAYS,
  type Statement,
  type StatementEntry,
} from '@propsquare/domain-receivables';
import {
  err,
  isLocalDate,
  ok,
  parseLocalDate,
  type Actor,
  type DomainError,
  type LocalDate,
  type Result,
} from '@propsquare/shared-kernel';
import { auditDenialAfter, enter } from './access';
import { toMinor } from './dto';
import type { R, ReceivablesDeps, ReceivablesTx } from './ports';

/** BIL-13: the statement range as the caller sends it: two property-local dates, both ends inclusive. */
export interface StatementRange {
  readonly from: string;
  readonly to: string;
}

/** BIL-13 API view: amounts in paise; every line carries its running balance (BR-MNY-04). */
export interface StatementLineDto {
  readonly seq: number;
  readonly businessDate: string;
  readonly entryType: string;
  readonly refType: string;
  readonly refId: string;
  readonly balanceDeltaMinor: number;
  readonly advanceDeltaMinor: number;
  readonly runningBalanceMinor: number;
  readonly runningAdvanceMinor: number;
}

export interface StatementDto {
  readonly accountId: string;
  readonly from: string;
  readonly to: string;
  readonly currency: 'INR';
  readonly opening: { readonly balanceMinor: number; readonly advanceMinor: number };
  readonly lines: readonly StatementLineDto[];
  readonly closing: { readonly balanceMinor: number; readonly advanceMinor: number };
}

/** The range is checked here so the caller gets a 400; the domain's own bound is the backstop (BIL-13). */
export function checkRange(range: StatementRange): Result<{ from: LocalDate; to: LocalDate }, DomainError> {
  if (!isLocalDate(range.from) || !isLocalDate(range.to))
    return err(appError(AppErrorCodes.VALIDATION_FAILED, 'from and to are dates as YYYY-MM-DD'));
  const from = parseLocalDate(range.from);
  const to = parseLocalDate(range.to);
  if (from > to) return err(appError(AppErrorCodes.VALIDATION_FAILED, 'from must not be after to (BIL-13)'));
  const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
  if (days > MAX_STATEMENT_DAYS)
    return err(
      appError(AppErrorCodes.VALIDATION_FAILED, `A statement covers at most ${MAX_STATEMENT_DAYS} days (BIL-13)`, [
        { field: 'to', maxDays: MAX_STATEMENT_DAYS },
      ]),
    );
  return ok({ from, to });
}

const money = (v: bigint) => toMinor(v);

export function toDto(accountId: string, statement: Statement): StatementDto {
  return {
    accountId,
    from: statement.from,
    to: statement.to,
    currency: 'INR',
    opening: { balanceMinor: money(statement.opening.balance), advanceMinor: money(statement.opening.advance) },
    lines: statement.lines.map((l) => ({
      seq: l.seq,
      businessDate: l.businessDate,
      entryType: l.entryType,
      refType: l.refType,
      refId: l.refId,
      balanceDeltaMinor: money(l.balanceDelta),
      advanceDeltaMinor: money(l.advanceDelta),
      runningBalanceMinor: money(l.runningBalance),
      runningAdvanceMinor: money(l.runningAdvance),
    })),
    closing: { balanceMinor: money(statement.closing.balance), advanceMinor: money(statement.closing.advance) },
  };
}

/**
 * BIL-13 / BR-MNY-04: the statement of one account, rebuilt from its ledger in the caller's transaction. A ledger row that
 * disagrees with its recomputed balance refuses the statement (INVALID_STATE).
 */
export async function statementInTx(
  tx: ReceivablesTx,
  accountId: string,
  dates: { readonly from: LocalDate; readonly to: LocalDate },
): Promise<Result<StatementDto, DomainError>> {
  const rows = await tx.ledger.list(accountId);
  const entries: StatementEntry[] = rows.map((r) => ({
    seq: r.seq,
    businessDate: r.businessDate,
    entryType: r.entryType,
    balanceDelta: r.balanceDelta,
    advanceDelta: r.advanceDelta,
    balanceAfter: r.balanceAfter,
    advanceAfter: r.advanceAfter,
    refType: r.refType,
    refId: r.refId,
  }));
  const built = buildStatement({ from: dates.from, to: dates.to, entries });
  if (!built.ok) return err(appError(AppErrorCodes.INVALID_STATE, built.error.message));
  return ok(toDto(accountId, built.value));
}

/** BIL-13: the statement of one billable account between two property-local dates, read in one transaction. */
export class StatementService {
  constructor(private readonly d: ReceivablesDeps) {}

  async get(
    actor: Actor,
    propertyId: string,
    accountId: string,
    range: StatementRange,
    meta: RequestMeta,
  ): R<StatementDto> {
    const e = await enter(this.d, actor, propertyId, 'invoice:read', meta, { type: 'billable_account', id: accountId });
    if (!e.ok) return e;
    const dates = checkRange(range);
    if (!dates.ok) return dates;
    return auditDenialAfter(this.d, actor, 'invoice:read', e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
          const account = await tx.accounts.get(accountId);
          if (!account) return deny({ type: 'billable_account', id: accountId });
          return statementInTx(tx, accountId, dates.value);
        }),
      ),
    );
  }
}
