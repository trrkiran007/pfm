import { domainError, err, ErrorCodes, ok, type DomainError, type Result } from '@propsquare/shared-kernel';

/** A sign-in identifier (IAM-01): mobile (E.164) or email (lower-cased). */
export type Identifier =
  { readonly kind: 'mobile'; readonly value: string } | { readonly kind: 'email'; readonly value: string };

const E164 = /^\+[1-9]\d{7,14}$/;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,63}$/;

/** Parse and normalise an identifier. Mobile numbers must already be E.164 (clients format them). */
export function parseIdentifier(raw: {
  mobile?: string | null;
  email?: string | null;
}): Result<Identifier, DomainError> {
  const mobile = raw.mobile?.trim();
  const email = raw.email?.trim().toLowerCase();
  if (mobile && email)
    return err(domainError(ErrorCodes.VALIDATION_FAILED, 'Provide a mobile number or an email, not both'));
  if (mobile)
    return E164.test(mobile)
      ? ok({ kind: 'mobile', value: mobile })
      : invalid('mobile', 'must be an E.164 number, e.g. +919876543210');
  if (email)
    return EMAIL.test(email) ? ok({ kind: 'email', value: email }) : invalid('email', 'must be an email address');
  return invalid('identifier', 'a mobile number or an email is required');
}

const invalid = (field: string, message: string) =>
  err(domainError(ErrorCodes.VALIDATION_FAILED, 'Validation failed', [{ field, message }]));

/** Stable string used for hashing identifiers (never stored in clear in OTP challenges, ADR-0013). */
export const identifierKey = (id: Identifier): string => `${id.kind}:${id.value}`;
