import {
  domainError,
  err,
  financialYearOf,
  ok,
  type DomainError,
  type LocalDate,
  type Result,
} from '@propsquare/shared-kernel';
import { seriesStartYear } from './number-series';
import { liveInYear, type EntityPeriod } from './prefix-claims';

/**
 * OQ-84 / OQ-68: only the current or the next property-local financial year can be opened, when it is absent and the
 * entity is live in it. The new series takes the prefix of the latest one of its kind.
 */
export function planOpenYear(input: {
  requested: number;
  today: LocalDate;
  startMonth: number;
  period: EntityPeriod;
  cancelled: boolean;
  /** The live series of the entity and kind. */
  series: readonly { readonly financialYear: number; readonly prefix: string }[];
}): Result<{ prefix: string }, DomainError> {
  const { requested, startMonth, series } = input;
  const current = seriesStartYear(financialYearOf(input.today, startMonth));
  if (requested !== current && requested !== current + 1)
    return err(
      domainError('VALIDATION_FAILED', 'Validation failed', [
        { field: 'financialYear', message: 'must be the current or the next financial year of the property' },
      ]),
    );
  if (input.cancelled || !liveInYear(input.period, requested, startMonth))
    return err(domainError('INVALID_STATE', 'The collecting entity is not in force in this financial year'));
  if (series.some((s) => s.financialYear === requested))
    return err(
      domainError('CONFLICT', 'This financial year of the series is already open', [{ field: 'financialYear' }]),
    );
  const [first, ...rest] = series;
  if (!first)
    return err(domainError('INVALID_STATE', 'The collecting entity has no series of this kind to open a year for'));
  return ok({
    prefix: rest.reduce((latest, s) => (s.financialYear > latest.financialYear ? s : latest), first).prefix,
  });
}
