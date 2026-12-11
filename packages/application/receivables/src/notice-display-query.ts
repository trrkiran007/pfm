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
}

export interface ReceiptNoticeFact {
  readonly id: string;
  readonly number: string;
  readonly amountMinor: string;
  readonly date: string;
  readonly unitId: string | null;
}

export interface PaymentNoticeFact {
  readonly id: string;
  readonly amountMinor: string;
  readonly date: string;
  readonly unitId: string | null;
}

export interface NoticeDisplayQueries {
  invoices(tenantId: string, propertyId: string, ids: readonly string[]): Promise<InvoiceNoticeFact[]>;
  receipts(tenantId: string, propertyId: string, ids: readonly string[]): Promise<ReceiptNoticeFact[]>;
  payments(tenantId: string, propertyId: string, ids: readonly string[]): Promise<PaymentNoticeFact[]>;
}

export function createNoticeDisplayQueries(uow: ReceivablesUnitOfWork): NoticeDisplayQueries {
  const read = async <R extends { propertyId: string; accountId: string }, F>(
    tenantId: string,
    propertyId: string,
    ids: readonly string[],
    get: (tx: Parameters<Parameters<ReceivablesUnitOfWork['run']>[1]>[0], id: string) => Promise<R | null>,
    keep: (row: R) => boolean,
    map: (row: R, unitId: string | null) => F,
  ): Promise<F[]> => {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return [];
    return uow.run({ tenantId, propertyId, userId: null }, async (tx) => {
      const rows: R[] = [];
      for (const id of unique) {
        const r = await get(tx, id);
        if (r && r.propertyId === propertyId && keep(r)) rows.push(r);
      }
      const accounts = rows.length ? await tx.accounts.getMany([...new Set(rows.map((r) => r.accountId))]) : [];
      const unitOf = new Map(accounts.map((a) => [a.id, a.unitId] as const));
      return rows.map((r) => map(r, unitOf.get(r.accountId) ?? null));
    });
  };
  return {
    invoices: (tenantId, propertyId, ids) =>
      read(
        tenantId,
        propertyId,
        ids,
        (tx, id) => tx.invoices.get(id),
        (r) => r.status !== 'draft' && r.number !== null,
        (r, unitId) => ({
          id: r.id,
          number: r.number,
          totalMinor: r.totalMinor.toString(),
          balanceMinor: (r.totalMinor - r.amountPaidMinor).toString(),
          dueDate: r.dueDate,
          unitId,
        }),
      ),
    receipts: (tenantId, propertyId, ids) =>
      read(
        tenantId,
        propertyId,
        ids,
        (tx, id) => tx.receipts.get(id),
        () => true,
        (r, unitId) => ({
          id: r.id,
          number: r.number,
          amountMinor: r.amountMinor.toString(),
          date: r.issueDate,
          unitId,
        }),
      ),
    payments: (tenantId, propertyId, ids) =>
      read(
        tenantId,
        propertyId,
        ids,
        (tx, id) => tx.payments.get(id),
        () => true,
        (r, unitId) => ({ id: r.id, amountMinor: r.amountMinor.toString(), date: r.paymentDate, unitId }),
      ),
  };
}
