import { UuidV7Schema } from '../common';
import { z } from '../zod';
import { ContextSchema, DeviceSchema, EmailSchema, E164Schema, RoleSchema } from './shared';

const identifier = { mobile: E164Schema.optional(), email: EmailSchema.optional() };
const OtpCode = z.string().regex(/^\d{6}$/, 'must be 6 digits');
const Totp = z
  .string()
  .regex(/^\d{6}$/)
  .optional()
  .openapi({ description: 'IAM-08: authenticator code when 2FA is on.' });

export const OtpRequestBody = z
  .object({ ...identifier, purpose: z.enum(['login', 'password_reset']).optional() })
  .openapi('OtpRequest', {
    description:
      'BR-ACC-03: 5 codes per hour per identifier. The response is the same whether or not an account exists.',
  });

export const OtpChallengeResponse = z
  .object({ challengeId: UuidV7Schema, expiresAt: z.string().datetime() })
  .openapi('OtpChallenge');

export const OtpLoginBody = z
  .object({ challengeId: UuidV7Schema, ...identifier, code: OtpCode, totp: Totp, device: DeviceSchema })
  .openapi('OtpLogin');

export const PasswordLoginBody = z
  .object({ email: EmailSchema, password: z.string().min(1).max(128), totp: Totp, device: DeviceSchema })
  .openapi('PasswordLogin');

export const AuthTokensResponse = z
  .object({
    accessToken: z.string(),
    accessTokenExpiresAt: z.string().datetime(),
    refreshToken: z.string().openapi({ description: 'IAM-07: rotated on every refresh; reuse revokes the session.' }),
    sessionId: UuidV7Schema,
    userId: UuidV7Schema,
    context: ContextSchema,
  })
  .openapi('AuthTokens');

export const RefreshBody = z.object({ refreshToken: z.string().min(20).max(200) }).openapi('RefreshRequest');

export const PasswordResetConfirmBody = z
  .object({ challengeId: UuidV7Schema, ...identifier, code: OtpCode, newPassword: z.string().min(10).max(128) })
  .openapi('PasswordResetConfirm');

export const ContextSwitchBody = z
  .object({
    tenantId: UuidV7Schema.nullish(),
    propertyId: UuidV7Schema.nullish(),
    scope: z.enum(['tenant', 'platform']).default('tenant'),
  })
  .openapi('ContextSwitch');

export const AccessTokenResponse = z
  .object({ accessToken: z.string(), accessTokenExpiresAt: z.string().datetime(), context: ContextSchema })
  .openapi('AccessToken');

export const InvitationTokenBody = z.object({ token: z.string().min(20).max(200) }).openapi('InvitationToken');

export const InvitationOtpResponse = z
  .object({
    challengeId: UuidV7Schema,
    expiresAt: z.string().datetime(),
    targetKind: z.enum(['email', 'mobile']),
    maskedTarget: z.string(),
  })
  .openapi('InvitationOtp');

export const InvitationAcceptBody = z
  .object({
    token: z.string().min(20).max(200),
    challengeId: UuidV7Schema,
    code: OtpCode,
    displayName: z.string().min(1).max(120).optional(),
    password: z.string().min(10).max(128).optional(),
    totp: Totp.openapi({
      description:
        'OQ-27 / IAM-08: authenticator code. Required (401 MFA_REQUIRED) when the accepting user already has 2FA on; a wrong code counts as a failed attempt.',
    }),
    device: DeviceSchema,
  })
  .openapi('InvitationAccept');

export const MfaEnrollResponse = z.object({ secret: z.string(), otpauthUri: z.string() }).openapi('MfaEnrollment');
export const MfaActivateBody = z.object({ code: OtpCode }).openapi('MfaActivate');

export const InvitationResponse = z
  .object({
    id: UuidV7Schema,
    targetKind: z.enum(['email', 'mobile']),
    target: z.string(),
    role: RoleSchema,
    propertyIds: z.array(UuidV7Schema),
    status: z.enum(['pending', 'accepted', 'revoked', 'expired']),
    expiresAt: z.string().datetime(),
    /** R34 (additive): the version a share request sends (optimistic concurrency). */
    version: z.number().int().min(1).optional(),
    /** R34 (additive): `awaiting_in_person` when nothing could be sent (mobile only); staff share it in person. */
    delivery: z.enum(['awaiting_in_person']).optional(),
  })
  .openapi('Invitation');

/** R34 (M5): share a pending mobile invitation in person: the version the staff member saw. */
export const ShareInvitationBody = z
  .object({ version: z.number().int().min(1) })
  .strict()
  .openapi('ShareInvitation');

/** R34: the fresh invitation token, returned once (never stored in clear, never logged); the previous token stops working. */
export const SharedInvitationResponse = z
  .object({
    invitationId: UuidV7Schema,
    token: z.string().min(20).max(200),
    expiresAt: z.string().datetime(),
    version: z.number().int().min(1),
  })
  .openapi('SharedInvitation');
