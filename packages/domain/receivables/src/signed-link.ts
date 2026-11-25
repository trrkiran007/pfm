import { domainError, err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';

/**
 * API-07 / CLAUDE.md 1.12: the lifetime of a signed download link is a stored setting of the property (I4 slice 7 fix 2,
 * R1), not a constant. Its default and bounds are its own; they are not part of DEFAULT_BILLING_SETTINGS.
 */
export const DEFAULT_SIGNED_LINK_SECONDS = 300;
export const SIGNED_LINK_MIN_SECONDS = 60;
export const SIGNED_LINK_MAX_SECONDS = 900;

/** Accepts a whole number of seconds from 60 to 900; anything else is a validation failure, never a clamp. */
export function signedLinkSecondsOf(value: number): Result<number, DomainError> {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < SIGNED_LINK_MIN_SECONDS ||
    value > SIGNED_LINK_MAX_SECONDS
  )
    return err(
      domainError('VALIDATION_FAILED', 'Validation failed', [
        { field: 'signedLinkSeconds', message: 'must be a whole number of seconds from 60 to 900' },
      ]),
    );
  return ok(value);
}
