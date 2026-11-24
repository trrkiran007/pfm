import { localDateInZone } from '@propsquare/shared-kernel';
import { isOverdue } from '@propsquare/domain-receivables';
import type { ReceivablesDeps } from './ports';
import { toMinor } from './dto';

/** m5 (PRP-07, fix 3): the invoices a unit detail lists by default (the stored setting wins; bounds 1 to 500). */
export const DEFAULT_UNIT_INVOICE_LIMIT = 50;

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

/** m5: the invoices of the units, most recent first, and the units whose list is longer than the stored limit. */
export interface UnitInvoicesPage {
  readonly invoices: UnitInvoiceView[];
  readonly unitsWithMore: string[];
}

/**
 * PRP-07: the published query of receivables that property-registry's unit detail reads (ADR-0005), batched by unit ids. It
 * is read-only and may be stale; it answers no invoice of another tenant or property, and no draft. m5: each unit lists its
 * most recent invoices up to the property's stored limit (default 50), and names the units that have more.
 */
export class UnitInvoiceQuery {
  constructor(private readonly d: ReceivablesDeps) {}

  /** The invoices of the units (the list the detail shows); see pageOfUnits for the has-more answer. */
  async invoicesOfUnits(tenantId: string, propertyId: string, unitIds: readonly string[]): Promise<UnitInvoiceView[]> {
    return (await this.pageOfUnits(tenantId, propertyId, unitIds)).invoices;
  }

  /**
   * m5 (PRP-07): one batched read for the units: each unit's most recent invoices up to the property's stored limit, and the
   * units whose list is longer than that limit. The limit is read in the same statement as the invoices.
   */
  async pageOfUnits(tenantId: string, propertyId: string, unitIds: readonly string[]): Promise<UnitInvoicesPage> {
    if (unitIds.length === 0) return { invoices: [], unitsWithMore: [] };
    const property = await this.d.properties.find(tenantId, propertyId);
    if (!property) return { invoices: [], unitsWithMore: [] };
    const today = localDateInZone(this.d.clock.now(), property.timezone);
    return this.d.uow.run({ tenantId, propertyId, userId: null }, async (tx) => {
      const rows = await tx.invoices.ofUnits(unitIds, DEFAULT_UNIT_INVOICE_LIMIT);
      const invoices: UnitInvoiceView[] = rows.map(({ unitId, row }) => ({
        id: row.id,
        unitId,
        number: row.number,
        status: row.status,
        issueDate: row.issueDate,
        dueDate: row.dueDate,
        totalMinor: toMinor(row.totalMinor),
        amountPaidMinor: toMinor(row.amountPaidMinor),
        isOverdue: isOverdue(row.dueDate, today, row.status as Parameters<typeof isOverdue>[2]),
      }));
      const unitsWithMore = [...new Set(rows.filter((r) => r.unitMore === true).map((r) => r.unitId))];
      return { invoices, unitsWithMore };
    });
  }
}
