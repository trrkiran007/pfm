import { err, type DomainError, type Result } from '@propsquare/shared-kernel';

/**
 * Thrown inside a unit of work to roll the transaction back with a domain error (for rules that can
 * only be checked after reading under a lock, e.g. plan limits). Converted back to a Result by
 * `abortable`. Never escapes a use case.
 */
export class UseCaseAbort extends Error {
  constructor(readonly error: DomainError) {
    super(error.code);
  }
}

export const abort = (error: DomainError): never => {
  throw new UseCaseAbort(error);
};

export async function abortable<T>(fn: () => Promise<Result<T, DomainError>>): Promise<Result<T, DomainError>> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof UseCaseAbort) return err(e.error);
    throw e;
  }
}

/** Unwrap inside a unit of work: an Err aborts (rolls back) the transaction. */
export function must<T>(r: Result<T, DomainError>): T {
  if (r.ok) return r.value;
  return abort(r.error);
}

/** Cursor page (section 11, connection style). */
export interface Page<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
}

export interface PageRequest {
  readonly limit: number;
  readonly cursor?: string | undefined;
}

/** Database context of one unit of work (mirrors platform RequestDbContext without importing it). */
export interface DbScope {
  readonly tenantId: string | null;
  readonly propertyId?: string | null;
  readonly userId?: string | null;
  readonly scope?: 'tenant' | 'platform';
}
