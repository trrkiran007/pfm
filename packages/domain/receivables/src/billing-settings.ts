import { domainError, err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';
import { ReceivablesErrorCodes } from './errors';

/** BIL-04: billing cycles per property (OQ-63: the property cycle is authoritative). */
export const CYCLES = ['monthly', 'quarterly', 'half_yearly', 'yearly'] as const;
export type Cycle = (typeof CYCLES)[number];

/** BIL-06: scheduled runs wait for approval or post on the invoice date, per property. */
export const RUN_MODES = ['wait_for_approval', 'auto_post'] as const;
export type RunMode = (typeof RUN_MODES)[number];

export interface BillingSettings {
  readonly cycle: Cycle;
  /** Day of the period's first month on which the invoice is issued (OQ-63). */
  readonly invoiceDay: number;
  /** Days after the issue date on which the invoice falls due (OQ-66: due = issue + offset). */
  readonly dueOffsetDays: number;
  readonly skipVacantUnits: boolean;
  readonly roundOffEnabled: boolean;
  readonly runMode: RunMode;
  /** NFR-02: accounts posted per transaction. */
  readonly batchSize: number;
  /** BIL-14 (P1, flag bil.pro_rata): pro-rata for move-ins only (OQ-75). */
  readonly proRataEnabled: boolean;
  /** PRK-09 (P1, flag prk.billing): parking included in the plan (OQ-76). */
  readonly parkingIncluded: boolean;
  /** ADM-04 / BR-MNY-05: financial-year start month of the property (April by default). */
  readonly financialYearStartMonth: number;
}

/**
 * Defaults stored as data (CLAUDE.md section 1.12). The BRD gives no default invoice day, due offset, batch size or
 * parking mode; the values below are the owner's rulings in OQ-81 (limits are enforced in mergeBillingSettings).
 */
export const DEFAULT_BILLING_SETTINGS: BillingSettings = Object.freeze({
  cycle: 'monthly',
  invoiceDay: 1,
  dueOffsetDays: 15,
  skipVacantUnits: false,
  roundOffEnabled: false,
  runMode: 'wait_for_approval',
  batchSize: 100,
  proRataEnabled: false,
  parkingIncluded: true,
  financialYearStartMonth: 4,
});

const CYCLE_MONTHS: Readonly<Record<Cycle, number>> = {
  monthly: 1,
  quarterly: 3,
  half_yearly: 6,
  yearly: 12,
};

export const cycleMonths = (cycle: Cycle): number => CYCLE_MONTHS[cycle];

const invalid = (field: string, message: string): DomainError =>
  domainError('VALIDATION_FAILED', 'Validation failed', [{ field, message }]);

const isInt = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

/** Merges a partial patch into the current settings and validates the result (every field, not only the patch). */
export function mergeBillingSettings(
  current: BillingSettings,
  patch: Partial<Record<keyof BillingSettings, unknown>>,
): Result<BillingSettings, DomainError> {
  // C6: a key that is present with the value undefined is "not named": it leaves the stored value as it is.
  const next = { ...current } as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) if (value !== undefined) next[key] = value;
  if (!(CYCLES as readonly string[]).includes(next.cycle as string))
    return err(invalid('cycle', 'is not a billing cycle'));
  if (!isInt(next.invoiceDay, 1, 28)) return err(invalid('invoiceDay', 'must be a day from 1 to 28'));
  if (!isInt(next.dueOffsetDays, 0, 90))
    return err(invalid('dueOffsetDays', 'must be a whole number of days from 0 to 90'));
  for (const flag of ['skipVacantUnits', 'roundOffEnabled', 'proRataEnabled', 'parkingIncluded'] as const) {
    if (typeof next[flag] !== 'boolean') return err(invalid(flag, 'must be true or false'));
  }
  if (!(RUN_MODES as readonly string[]).includes(next.runMode as string))
    return err(invalid('runMode', 'must be wait_for_approval or auto_post'));
  if (!isInt(next.batchSize, 1, 1000)) return err(invalid('batchSize', 'must be a whole number from 1 to 1000'));
  if (!isInt(next.financialYearStartMonth, 1, 12))
    return err(invalid('financialYearStartMonth', 'must be a month from 1 to 12'));
  return ok({
    cycle: next.cycle as Cycle,
    invoiceDay: next.invoiceDay as number,
    dueOffsetDays: next.dueOffsetDays as number,
    skipVacantUnits: next.skipVacantUnits as boolean,
    roundOffEnabled: next.roundOffEnabled as boolean,
    runMode: next.runMode as RunMode,
    batchSize: next.batchSize as number,
    proRataEnabled: next.proRataEnabled as boolean,
    parkingIncluded: next.parkingIncluded as boolean,
    financialYearStartMonth: next.financialYearStartMonth as number,
  });
}

/** ADM-04 / OQ-68: the start month locks once any series of the property has issued a number. */
export function changeFinancialYearStart(input: {
  from: number;
  to: number;
  anySeriesUsed: boolean;
}): Result<true, DomainError> {
  if (input.from !== input.to && input.anySeriesUsed)
    return err(
      domainError(
        ReceivablesErrorCodes.NUMBER_SERIES_IN_USE,
        'Numbers were already issued in this property; its financial year start is locked',
      ),
    );
  return ok(true);
}
