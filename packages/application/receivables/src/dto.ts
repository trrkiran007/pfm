import { compareLocalDate, financialYearOf, type LocalDate } from '@propsquare/shared-kernel';
import {
  DEFAULT_BILLING_SETTINGS,
  MAX_MONEY_PAISE,
  financialYearLabel,
  maskBankDetails,
  seriesStartYear,
  type BankDetails,
  type BillingSettings,
  type InvoiceState,
  type MaskedBankDetails,
} from '@propsquare/domain-receivables';
import type { CollectingEntityRow, NumberSeriesRow } from './ports';

export type EntityStatus = 'in_force' | 'scheduled' | 'ended' | 'cancelled';

export interface CollectingEntityDto {
  readonly id: string;
  readonly propertyId: string;
  readonly legalName: string;
  readonly taxRegistration: string | null;
  readonly effectiveFrom: LocalDate;
  readonly effectiveTo: LocalDate | null;
  readonly status: EntityStatus;
  /** True once a number series of the entity has issued a number (the entity cannot be edited). */
  readonly used: boolean;
  readonly bank: MaskedBankDetails;
  readonly version: number;
}

/** OQ-136 (b): an entity edit's answer; the warning is present only when the edit removed the registration under a taxed head. */
export interface CollectingEntityEditDto extends CollectingEntityDto {
  readonly bounceChargeNotPostable?: { readonly chargeHeadId: string };
}

/** Status on `today` (property-local). An entity is in force from its start until its end (exclusive). */
export function statusOf(
  row: Pick<CollectingEntityRow, 'effectiveFrom' | 'effectiveTo' | 'cancelledAt'>,
  today: LocalDate,
): EntityStatus {
  if (row.cancelledAt) return 'cancelled';
  if (compareLocalDate(row.effectiveFrom, today) > 0) return 'scheduled';
  if (row.effectiveTo && compareLocalDate(row.effectiveTo, today) <= 0) return 'ended';
  return 'in_force';
}

export function toEntityDto(
  row: CollectingEntityRow,
  bank: BankDetails,
  used: boolean,
  today: LocalDate,
): CollectingEntityDto {
  return {
    id: row.id,
    propertyId: row.propertyId,
    legalName: row.legalName,
    taxRegistration: row.taxRegistration,
    effectiveFrom: row.effectiveFrom,
    effectiveTo: row.effectiveTo,
    status: statusOf(row, today),
    used,
    bank: maskBankDetails(bank),
    version: row.version,
  };
}

export interface NumberSeriesDto {
  readonly id: string;
  readonly collectingEntityId: string;
  readonly series: NumberSeriesRow['series'];
  /** Start year of the financial year, e.g. 2026 for FY 2026-27. */
  readonly financialYear: number;
  readonly financialYearLabel: string;
  readonly prefix: string;
  readonly nextNumber: number;
  readonly used: boolean;
  readonly version: number;
}

/** OQ-82: the label follows the property's financial-year start month (a January start is one calendar year). */
export function toSeriesDto(
  row: NumberSeriesRow,
  startMonth: number = DEFAULT_BILLING_SETTINGS.financialYearStartMonth,
): NumberSeriesDto {
  return {
    id: row.id,
    collectingEntityId: row.collectingEntityId,
    series: row.series,
    financialYear: row.financialYear,
    financialYearLabel: financialYearLabel(row.financialYear, startMonth),
    prefix: row.prefix,
    nextNumber: row.nextNumber,
    used: row.firstUsedAt !== null,
    version: row.version,
  };
}

export interface BillingSettingsDto extends BillingSettings {
  readonly version: number;
}

export const DEFAULT_SETTINGS_DTO = (): BillingSettingsDto => ({ ...DEFAULT_BILLING_SETTINGS, version: 1 });

/** The property's start month: the stored one, or the stored default until the property has a row (OQ-68). */
export const startMonthOf = (stored: { readonly settings: BillingSettings } | null): number =>
  (stored?.settings ?? DEFAULT_BILLING_SETTINGS).financialYearStartMonth;

/** Start year of the financial year of `date` for a property start month (BR-MNY-05). */
export const startYearOn = (date: LocalDate, startMonth: number): number =>
  seriesStartYear(financialYearOf(date, startMonth));

/** BIL-07 / BIL-09: one invoice as the API shows it. Amounts are integer paise; `number` is display data only (ADR-0008). */
export interface InvoiceLineDto {
  readonly id: string;
  readonly position: number;
  readonly kind: 'charge' | 'round_off';
  readonly description: string;
  readonly hsnSac: string | null;
  readonly taxRateBp: number;
  readonly amountMinor: number;
  readonly taxMinor: number;
  readonly cgstMinor: number;
  readonly sgstMinor: number;
}

export interface InvoiceDto {
  readonly id: string;
  readonly propertyId: string;
  readonly accountId: string;
  readonly number: string | null;
  readonly financialYear: number | null;
  readonly status: InvoiceState;
  readonly source: 'ad_hoc' | 'opening' | 'recurring';
  /** Fix F11 (owner ruling R19, OQ-260): the booking of a booking invoice; absent otherwise. */
  readonly bookingId?: string;
  readonly issueDate: LocalDate;
  readonly dueDate: LocalDate;
  /** BR-BIL-06: computed on read in the property's day; never stored. */
  readonly isOverdue: boolean;
  readonly currency: 'INR';
  readonly subtotalMinor: number;
  readonly taxMinor: number;
  readonly roundOffMinor: number;
  readonly totalMinor: number;
  readonly amountPaidMinor: number;
  readonly previousBalanceMinor: number;
  /** OQ-78: the bill-to person; the name is opened from its subject key, null for a vacant unit or once shredded. */
  readonly billTo: { readonly memberId: string; readonly name: string | null } | null;
  readonly collectingEntity: {
    readonly id: string;
    readonly legalName: string;
    readonly taxRegistration: string | null;
  };
  readonly cancelledAt: string | null;
  readonly cancelReason: string | null;
  readonly version: number;
  /** API-08 `include=lines`. */
  readonly lines?: readonly InvoiceLineDto[];
}

export interface AccountDto {
  readonly id: string;
  readonly propertyId: string;
  readonly unitId: string | null;
  readonly memberId: string | null;
  /** BR-MNY-04: unpaid dues (the cached balance, equal to the ledger recomputation). */
  readonly balanceMinor: number;
  /** BR-MNY-04: unapplied credit, kept apart from dues (OQ-71). */
  readonly advanceBalanceMinor: number;
  readonly currency: 'INR';
  readonly version: number;
}

/**
 * BR-MNY-01: an amount, total or balance leaves the API as an integer of paise. Above 2^53-1 a JSON integer cannot state
 * the value exactly, so it is refused here rather than rounded. The domain refuses such values before they are stored.
 */
export const toMinor = (v: bigint): number => {
  if (v > MAX_MONEY_PAISE || v < -MAX_MONEY_PAISE) throw new RangeError('money beyond 2^53-1 paise (BR-MNY-01)');
  return Number(v);
};

/** BR-MNY-04 / ADR-0015: one credit application or reversal, as the staff API answers it (paise, ids and dates only). */
export interface CreditApplicationDto {
  readonly id: string;
  readonly accountId: string;
  readonly lotId: string;
  readonly invoiceId: string;
  readonly reversesId: string | null;
  readonly amountMinor: number;
  readonly createdAt: string;
}

/** BIL-11: the outcome of one row. A dry run reports `valid` rows; a commit reports `loaded` or `rejected` ones. */
export interface OpeningRowResultDto {
  /** The data-row number (1-based, the header not counted). */
  readonly row: number;
  /** R1 / D1: the physical line of the row in the file (the header is line 1; blank and quoted lines are counted). */
  readonly line: number;
  readonly status: 'valid' | 'loaded' | 'rejected';
  readonly kind?: 'due' | 'advance';
  readonly field?: string;
  readonly code?: string;
  readonly invoiceId?: string;
  readonly creditLotId?: string;
}

/** BIL-11: an opening import. `loadedCount` is what a commit loaded and what a dry run would load. */
export interface OpeningImportDto {
  readonly id: string;
  readonly mode: 'dry_run' | 'commit';
  readonly businessDate: string;
  readonly rowCount: number;
  readonly loadedCount: number;
  readonly rejectedCount: number;
  readonly loadedTotalMinor: number;
  readonly createdAt: string;
  readonly rows: readonly OpeningRowResultDto[];
}

/** I4 slice 5 (BIL-05): the count of items of a run by state. */
export interface InvoiceRunCountsDto {
  readonly items: number;
  readonly ready: number;
  readonly posted: number;
  readonly skipped: number;
  readonly exception: number;
}

/** I4 slice 5 (BIL-05): a run as the API states it. `dangling` is answered by a preview only (m11). */
export interface InvoiceRunDto {
  readonly id: string;
  readonly propertyId: string;
  readonly kind: 'recurring' | 'ad_hoc';
  readonly state: 'previewed' | 'awaiting_approval' | 'posting' | 'posted' | 'failed' | 'discarded';
  readonly periodStart: string | null;
  readonly periodEnd: string | null;
  readonly cycle: 'monthly' | 'quarterly' | 'half_yearly' | 'yearly' | null;
  readonly issueDate: string | null;
  readonly dueDate: string | null;
  readonly batchSize: number;
  readonly snapshotHash: string;
  readonly counts: InvoiceRunCountsDto;
  readonly currency: 'INR';
  /** The previewed total of the ready items (A1). */
  readonly totalMinor: number;
  /** The sum of the posted invoices, recomputed from the items (A1). */
  readonly postedTotalMinor: number;
  readonly failureCode: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly version: number;
  readonly dangling?: readonly {
    readonly assignmentId: string;
    readonly targetType: string;
    readonly targetId: string;
  }[];
  readonly items?: readonly InvoiceRunItemDto[];
}

/** I4 slice 5 (BIL-05): one account subject of a run. */
export interface InvoiceRunItemDto {
  readonly id: string;
  readonly position: number;
  readonly subjectKind: 'unit' | 'member';
  readonly subjectId: string;
  readonly accountId: string | null;
  readonly state: 'ready' | 'posted' | 'skipped' | 'exception';
  readonly code: string | null;
  readonly warnings: readonly string[];
  readonly feePlanId: string | null;
  readonly feePlanVersion: number | null;
  readonly totalMinor: number;
  readonly invoiceId: string | null;
}
