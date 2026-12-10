import { isUuid } from '@propsquare/shared-kernel';

/**
 * ADR-0018, OQ-332: who a notification is for. A member or a user is one person; a staff audience is everyone holding a
 * permission in the request's property, expanded to individual users at intake. Ids only, never a contact point.
 */
export type Recipient =
  | { readonly kind: 'member'; readonly memberId: string }
  | { readonly kind: 'user'; readonly userId: string }
  | { readonly kind: 'staff'; readonly permission: string };

/** `resource:action`, the shape of the shared-kernel permissions (resources may be dotted, e.g. `payment.reversal`). */
const PERMISSION_RE = /^[a-z][a-z_]*(\.[a-z][a-z_]*)*:(create|read|update|delete|approve|request)$/;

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

/** The recipient part of the BR-COM-02 key. */
export function recipientKey(recipient: Recipient): string {
  switch (recipient.kind) {
    case 'member':
      return `member:${recipient.memberId}`;
    case 'user':
      return `user:${recipient.userId}`;
    case 'staff':
      return `staff:${recipient.permission}`;
  }
}
