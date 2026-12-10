import { Resources, isUuid, type Permission } from '@propsquare/shared-kernel';

/**
 * ADR-0018, OQ-332: who a notification is for. A member or a user is one person; a staff audience is everyone holding a
 * permission in the request's property, expanded to individual users at intake. Ids only, never a contact point.
 */
export type PersonRecipient =
  { readonly kind: 'member'; readonly memberId: string } | { readonly kind: 'user'; readonly userId: string };
export type StaffAudience = { readonly kind: 'staff'; readonly permission: string };
export type Recipient = PersonRecipient | StaffAudience;

/** `resource:action`, the shape of the shared-kernel permissions (resources may be dotted, e.g. `payment.reversal`). */
export const PERMISSION_RE = /^[a-z][a-z_]*(\.[a-z][a-z_]*)*:(create|read|update|delete|approve|request)$/;

const ACTIONS = ['create', 'read', 'update', 'delete', 'approve', 'request'] as const;
const KNOWN_PERMISSIONS: ReadonlySet<string> = new Set(
  Resources.flatMap((r) => ACTIONS.map((a): Permission => `${r}:${a}`)),
);

/** Shape check (transport parity with the contract); whether the permission exists is `staffAudienceSkipReason`. */
export function isRecipient(value: unknown): value is Recipient {
  if (typeof value !== 'object' || value === null) return false;
  const r = value as Record<string, unknown>;
  switch (r.kind) {
    case 'member':
      return isUuid(r.memberId);
    case 'user':
      return isUuid(r.userId);
    case 'staff':
      return typeof r.permission === 'string' && PERMISSION_RE.test(r.permission);
    default:
      return false;
  }
}

/**
 * m11: a staff audience must name a permission of the shared-kernel list; anything else is recorded by intake as the skip
 * reason `unknown_permission` (a handled outcome, never a dead letter).
 */
export const staffAudienceSkipReason = (permission: string): 'unknown_permission' | null =>
  KNOWN_PERMISSIONS.has(permission) ? null : 'unknown_permission';

declare const recipientKeyBrand: unique symbol;
declare const audienceKeyBrand: unique symbol;
/** The recipient part of the BR-COM-02 key: one person. */
export type RecipientKey = string & { readonly [recipientKeyBrand]: true };
/** A staff audience before expansion. Never a BR-COM-02 key: staff are expanded to users at intake (m12). */
export type AudienceKey = string & { readonly [audienceKeyBrand]: true };

export function recipientKey(recipient: PersonRecipient): RecipientKey {
  return (recipient.kind === 'member' ? `member:${recipient.memberId}` : `user:${recipient.userId}`) as RecipientKey;
}

export const audienceKey = (audience: StaffAudience): AudienceKey => `staff:${audience.permission}` as AudienceKey;
