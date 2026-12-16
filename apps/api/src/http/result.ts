import { httpStatusFor } from '@propsquare/application-kernel';
import { PlatformErrorCodes } from '@propsquare/contracts';
import type { DomainError, Result } from '@propsquare/shared-kernel';
import type { z } from 'zod';
import { ApiError } from './api-error';

/** Map a use-case Result to the HTTP response or the section 11 error envelope. */
export function unwrap<T>(r: Result<T, DomainError>): T {
  if (r.ok) return r.value;
  throw new ApiError(
    httpStatusFor(r.error.code),
    r.error.code,
    r.error.message,
    (r.error.details ?? []) as Array<Record<string, unknown>>,
  );
}

/** Validate input with the contract schema; failures are 400 VALIDATION_FAILED with field details. */
export function parse<S extends z.ZodTypeAny>(schema: S, value: unknown): z.infer<S> {
  const r = schema.safeParse(value ?? {});
  if (r.success) return r.data;
  throw new ApiError(
    400,
    PlatformErrorCodes.VALIDATION_FAILED,
    'Validation failed',
    r.error.issues.map((i) => ({ field: i.path.join('.') || '(root)', message: i.message })),
  );
}

/**
 * R67 (S-N1; ADR-0010 addendum): the Cache-Control value of every answer that carries a live secret (access and refresh tokens, an
 * invitation token, an MFA secret), so no browser, proxy or CDN keeps it.
 */
export const NO_STORE = 'no-store';
