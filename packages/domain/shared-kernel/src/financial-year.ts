import type { LocalDate } from './local-date';

/**
 * Financial year containing a date. BR-MNY-05: number series are per financial year, default
 * April to March (startMonth = 4). Label format: "2026-27"; for a January start: "2026".
 */
export interface FinancialYear {
  readonly label: string;
  readonly start: LocalDate;
  /** Inclusive last day. */
  readonly end: LocalDate;
}

export function financialYearOf(date: LocalDate, startMonth = 4): FinancialYear {
  if (!Number.isInteger(startMonth) || startMonth < 1 || startMonth > 12) {
    throw new RangeError('startMonth must be an integer 1..12');
  }
  const [y, m] = date.split('-').map(Number) as [number, number];
  const startYear = m >= startMonth ? y : y - 1;
  const pad = (n: number) => String(n).padStart(2, '0');
  const start = `${startYear}-${pad(startMonth)}-01` as LocalDate;
  const endMonth = startMonth === 1 ? 12 : startMonth - 1;
  const endYear = startMonth === 1 ? startYear : startYear + 1;
  const lastDay = new Date(Date.UTC(endYear, endMonth, 0)).getUTCDate();
  const end = `${endYear}-${pad(endMonth)}-${pad(lastDay)}` as LocalDate;
  const label = startMonth === 1 ? String(startYear) : `${startYear}-${String(endYear % 100).padStart(2, '0')}`;
  return { label, start, end };
}
