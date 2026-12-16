import type { ReceivablesUnitOfWork } from './ports';

/**
 * I7 slice 3 (COM-01, COM-05 merge fields; ADR-0018): what a notice shows about Receivables' records, read when the notice is
 * rendered (never stored by Communications). The display number is a display field only (ADR-0008); amounts are paise strings.
 * Records of another property, drafts and unknown ids are absent. Read-only and possibly stale (CLAUDE.md section 5). One
 * transaction per call under the caller's tenant and property; the ids of a call are de-duplicated.
 */
export interface InvoiceNoticeFact {
  readonly id: string;
  readonly number: string | null;
  readonly totalMinor: string;
  readonly balanceMinor: string;
  readonly dueDate: string;
  readonly unitId: string | null;
  /** R22 / OQ-369: the account's member when the account has no unit (a membership account); null otherwise. */
  readonly accountMemberId: string | null;
}

export interface ReceiptNoticeFact {
  readonly id: string;
  readonly number: string;
  readonly amountMinor: string;
  readonly date: string;
  readonly unitId: string | null;
  readonly accountMemberId: string | null;
}

export interface PaymentNoticeFact {
  readonly id: string;
  readonly amountMinor: string;
  readonly date: string;
  readonly unitId: string | null;
  readonly accountMemberId: string | null;
}

export interface NoticeDisplayQueries {
  invoices(tenantId: string, propertyId: string, ids: readonly string[]): Promise<InvoiceNoticeFact[]>;
  receipts(tenantId: string, propertyId: string, ids: readonly string[]): Promise<ReceiptNoticeFact[]>;
  payments(tenantId: string, propertyId: string, ids: readonly string[]): Promise<PaymentNoticeFact[]>;
}

export function createNoticeDisplayQueries(uow: ReceivablesUnitOfWork): NoticeDisplayQueries {
  const read = async <R extends { id: string; propertyId: string; accountId: string }, F>(
    tenantId: string,
    propertyId: string,
    ids: readonly string[],
    getMany: (tx: Parameters<Parameters<ReceivablesUnitOfWork['run']>[1]>[0], ids: readonly string[]) => Promise<R[]>,
    keep: (row: R) => boolean,
    map: (row: R, account: { unitId: string | null; accountMemberId: string | null }) => F,
  ): Promise<F[]> => {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return [];
    return uow.run({ tenantId, propertyId, userId: null }, async (tx) => {
      // R25 m1: one batched read per kind, no row lock (a display read never blocks a posting).
      const byId = new Map((await getMany(tx, unique)).map((r) => [r.id, r] as const));
      const rows = unique.flatMap((id) => {
        const r = byId.get(id);
        return r && r.propertyId === propertyId && keep(r) ? [r] : [];
      });
      const accounts = rows.length ? await tx.accounts.getMany([...new Set(rows.map((r) => r.accountId))]) : [];
      const accountOf = new Map(accounts.map((a) => [a.id, a] as const));
      return rows.map((r) => {
        const a = accountOf.get(r.accountId);
        const unitId = a?.unitId ?? null;
        return map(r, { unitId, accountMemberId: unitId === null ? (a?.memberId ?? null) : null });
      });
    });
  };
  return {
    invoices: (tenantId, propertyId, ids) =>
      read(
        tenantId,
        propertyId,
        ids,
        (tx, list) => tx.invoices.getMany(list),
        (r) => r.status !== 'draft' && r.number !== null,
        (r, account) => ({
          id: r.id,
          number: r.number,
          totalMinor: r.totalMinor.toString(),
          balanceMinor: (r.totalMinor - r.amountPaidMinor).toString(),
          dueDate: r.dueDate,
          ...account,
        }),
      ),
    receipts: (tenantId, propertyId, ids) =>
      read(
        tenantId,
        propertyId,
        ids,
        (tx, list) => tx.receipts.getMany(list),
        () => true,
        (r, account) => ({
          id: r.id,
          number: r.number,
          amountMinor: r.amountMinor.toString(),
          date: r.issueDate,
          ...account,
        }),
      ),
    payments: (tenantId, propertyId, ids) =>
      read(
        tenantId,
        propertyId,
        ids,
        (tx, list) => tx.payments.getMany(list),
        () => true,
        (r, account) => ({ id: r.id, amountMinor: r.amountMinor.toString(), date: r.paymentDate, ...account }),
      ),
  };
}
