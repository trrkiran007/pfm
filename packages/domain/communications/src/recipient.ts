import { Resources, isUuid, type Permission } from '@propsquare/shared-kernel';

/**
 * ADR-0018, OQ-332: who a notification is for. A member or a user is one person; a staff audience is everyone holding a
 * permission in the request's property, expanded to individual users at intake. Ids only, never a contact point.
 */
export type PersonRecipient =
  { readonly kind: 'member'; readonly memberId: string } | { readonly kind: 'user'; readonly userId: string };
export type StaffAudience = {
  readonly kind: 'staff';
  readonly permission: string;
  /** OQ-392 (R32 m1, additive): further permissions; the audience is anyone holding any of them, each person once. */
  readonly alsoPermissions?: readonly string[];
  /** OQ-393 (R35, additive): only grants of these roles count (the approver roles of the approval asked for). */
  readonly roles?: readonly string[];
  /** OQ-393 (R35, additive): users left out (the person who recorded the payment never decides it). */
  readonly exceptUserIds?: readonly string[];
};
export type Recipient = PersonRecipient | StaffAudience;

/** `resource:action`, the shape of the shared-kernel permissions (resources may be dotted, e.g. `payment.reversal`). */
export const PERMISSION_RE = /^[a-z][a-z_]*(\.[a-z][a-z_]*)*:(create|read|update|delete|approve|request)$/;

const ACTIONS = ['create', 'read', 'update', 'delete', 'approve', 'request'] as const;
const KNOWN_PERMISSIONS: ReadonlySet<string> = new Set(
  Resources.flatMap((r) => ACTIONS.map((a): Permission => `${r}:${a}`)),
);

/** A role code of the shared kernel's shape (`TENANT_ADMIN`). */
export const ROLE_CODE_RE = /^[A-Z][A-Z_]{1,31}$/;

const optionalList = (v: unknown, max: number, item: (x: unknown) => boolean): boolean =>
  v === undefined || (Array.isArray(v) && v.length <= max && v.every(item));

/** OQ-392: every permission a staff audience names, in order, each once. */
export function staffAudiencePermissions(audience: StaffAudience): string[] {
  return [...new Set([audience.permission, ...(audience.alsoPermissions ?? [])])];
}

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
      return (
        typeof r.permission === 'string' &&
        PERMISSION_RE.test(r.permission) &&
        optionalList(r.alsoPermissions, 4, (p) => typeof p === 'string' && PERMISSION_RE.test(p)) &&
        optionalList(r.roles, 6, (p) => typeof p === 'string' && ROLE_CODE_RE.test(p)) &&
        optionalList(r.exceptUserIds, 5, isUuid)
      );
    default:
      return false;
  }
}

/**
 * m11: a staff audience must name a permission of the shared-kernel list; anything else is recorded by intake as the skip
 * reason `unknown_permission` (a handled outcome, never a dead letter).
 */
export const staffAudienceSkipReason = (
  permission: string,
  alsoPermissions: readonly string[] = [],
): 'unknown_permission' | null =>
  [permission, ...alsoPermissions].every((p) => KNOWN_PERMISSIONS.has(p)) ? null : 'unknown_permission';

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
