/**
 * R68 (I7 exit security review S-M1; IAM-03, NFR-07): every issuance of an invitation link (a new invitation, or a fresh link
 * shared in person) counts against an hourly limit per staff user and per tenant. The limits are tenant settings (defaults 20
 * and 100); the counts are what Postgres records for the last hour. Pure: the caller supplies the counts, the limits and now.
 */
export const INVITATION_ISSUANCE_WINDOW_MS = 3_600_000;

export interface InvitationIssuanceLimits {
  readonly perUser: number;
  readonly perTenant: number;
}

export interface InvitationIssuanceRefusal {
  readonly scope: 'user' | 'tenant';
  readonly limit: number;
}

/** The start of the window the counts cover: one hour before now (it rolls with the clock). */
export function invitationIssuanceWindowStart(now: Date): Date {
  return new Date(now.getTime() - INVITATION_ISSUANCE_WINDOW_MS);
}

/**
 * Whether one more issuance fits, given those already recorded in the window (by this user, in this tenant). Null: allowed.
 * The tenant's limit is reported first when both are reached (it is the one another user cannot work around).
 */
export function decideInvitationIssuance(
  used: { readonly byUser: number; readonly byTenant: number },
  limits: InvitationIssuanceLimits,
): InvitationIssuanceRefusal | null {
  if (used.byTenant >= limits.perTenant) return { scope: 'tenant', limit: limits.perTenant };
  if (used.byUser >= limits.perUser) return { scope: 'user', limit: limits.perUser };
  return null;
}
