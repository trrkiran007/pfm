import { localDateInZone } from '@propsquare/shared-kernel';
import type { ReceivablesDeps } from './ports';
import { toMinor } from './dto';

/** PRP-07: one invoice of a unit as the unit detail shows it. The number is display data only (ADR-0008). */
export interface UnitInvoiceView {
  readonly id: string;
  readonly unitId: string;
  readonly number: string | null;
  readonly status: string;
  readonly issueDate: string;
  readonly dueDate: string;
  readonly totalMinor: number;
  readonly amountPaidMinor: number;
  /** BR-BIL-06: a posted or partly paid invoice is overdue from the day after its due date, in the property's timezone. */
  readonly isOverdue: boolean;
}

/**
 * PRP-07: the published query of receivables that property-registry's unit detail reads (ADR-0005), batched by unit ids. It
 * is read-only and may be stale; it answers no invoice of another tenant or property, and no draft.
 */
export class UnitInvoiceQuery {
  constructor(private readonly d: ReceivablesDeps) {}

  async invoicesOfUnits(tenantId: string, propertyId: string, unitIds: readonly string[]): Promise<UnitInvoiceView[]> {
    if (unitIds.length === 0) return [];
    const property = await this.d.properties.find(tenantId, propertyId);
    if (!property) return [];
    const today = localDateInZone(this.d.clock.now(), property.timezone);
    return this.d.uow.run({ tenantId, propertyId, userId: null }, async (tx) => {
      const rows = await tx.invoices.ofUnits(unitIds);
      return rows.map(({ unitId, row }) => ({
        id: row.id,
        unitId,
        number: row.number,
        status: row.status,
        issueDate: row.issueDate,
        dueDate: row.dueDate,
        totalMinor: toMinor(row.totalMinor),
        amountPaidMinor: toMinor(row.amountPaidMinor),
        isOverdue: (row.status === 'posted' || row.status === 'partially_paid') && today > row.dueDate,
      }));
    });
  }
}
