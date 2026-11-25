import { abort } from '@propsquare/application-kernel';
import { allocateSequence } from '@propsquare/domain-receivables';
import type { PoolClient } from '@propsquare/platform';

export interface AllocatedNumber {
  /** The sequence within the series and financial year; the caller formats it (ADR-0008: display only). */
  readonly sequence: number;
  readonly prefix: string;
  /** Start year of the financial year of the series. */
  readonly financialYear: number;
}

/**
 * D3: the series is missing, retired, or belongs to another tenant or property. The message is the wording the
 * allocation has always used; the code is the domain's NOT_FOUND, which the API answers as 404.
 */
export class NumberSeriesNotFoundError extends Error {
  readonly code = 'NOT_FOUND';
  constructor() {
    super('number series not found');
    this.name = 'NumberSeriesNotFoundError';
  }
}

/**
 * BR-MNY-05 / ADR-0007: takes the next number of a series. The row is locked FOR UPDATE and advanced in the caller's
 * transaction; the caller must be inside one (the client is only handed out by a unit of work). Never a sequence: a
 * rollback gives the number back, so the committed numbers stay consecutive. The first use locks the series' prefix
 * and next number (ADM-04, OQ-68) and is stamped with `now` from the injected clock (m12).
 */
export async function allocateSeriesNumber(
  client: PoolClient,
  input: { tenantId: string; propertyId: string; seriesId: string; now: Date },
): Promise<AllocatedNumber> {
  // D3: both statements name the tenant and the property, so a series of another scope is never read or advanced even
  // where the policies would not apply (the owner pool, a missing context). A missing, retired or foreign series is
  // one domain error, NOT_FOUND.
  const { rows } = await client.query<{ prefix: string; financial_year: number; next_number: number }>(
    `SELECT prefix, financial_year, next_number FROM receivables.number_series
      WHERE id = $1 AND tenant_id = $2 AND property_id = $3 AND retired_at IS NULL FOR UPDATE`,
    [input.seriesId, input.tenantId, input.propertyId],
  );
  const row = rows[0];
  if (!row) throw new NumberSeriesNotFoundError();
  const next = allocateSequence(row.next_number);
  if (!next.ok) abort(next.error);
  await client.query(
    `UPDATE receivables.number_series
        SET next_number = $4, first_used_at = COALESCE(first_used_at, $5), updated_at = now(),
            updated_by = platform.current_user_id(), version = version + 1
      WHERE id = $1 AND tenant_id = $2 AND property_id = $3`,
    // m12: the first use is stamped with the caller's clock (the same instant the posting records), not the database's.
    [input.seriesId, input.tenantId, input.propertyId, next.value.nextNumber, input.now],
  );
  return { sequence: next.value.sequence, prefix: row.prefix, financialYear: row.financial_year };
}
