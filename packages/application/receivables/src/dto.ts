import { compareLocalDate, financialYearOf, type LocalDate } from '@propsquare/shared-kernel';
import {
  DEFAULT_BILLING_SETTINGS,
  financialYearLabel,
  maskBankDetails,
  seriesStartYear,
  type BankDetails,
  type BillingSettings,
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
