/**
 * Published interface of the identity context (ADR-0005). The API presentation layer and other
 * contexts depend on THIS file only.
 */
import type { Actor, DomainError, Result } from '@propsquare/shared-kernel';

export interface IdentityQueries {
  /**
   * Verify an access token and build the request's Actor (ADR-0012/0013): the session must be active,
   * the token's context must match the session's, and grants are loaded fresh from the database.
   * null = unauthenticated.
   */
  resolveActor(accessToken: string): Promise<Actor | null>;
  /** ORG-06 usage: users with an active staff role in the tenant. */
  countActiveStaff(tenantId: string): Promise<number>;
  /**
   * M5 / ADR-0014 addendum A: the keyed audit subject of a person known only by a contact (an unlinked member).
   * Erasing that subject (ADM-08) shreds the personal data residency wrote under it. Null without a usable contact.
   */
  personSubjectId(contact: { readonly mobile: string | null; readonly email: string | null }): string | null;
}

/** Published commands (ADR-0005): idempotent, own transaction, failure reported to the caller. */
export interface IdentityCommands {
  /** ORG-01: invite the first tenant admin; a retry returns the existing pending invitation. */
  inviteFirstTenantAdmin(input: {
    tenantId: string;
    email: string | null;
    mobile: string | null;
    invitedByUserId: string;
    requestId: string;
  }): Promise<Result<{ invitationId: string }, DomainError>>;
}

export interface UserProfile {
  readonly id: string;
  readonly displayName: string | null;
  readonly email: string | null;
  readonly mobile: string | null;
  readonly emailVerified: boolean;
  readonly mobileVerified: boolean;
  readonly hasPassword: boolean;
  readonly mfaEnabled: boolean;
}

/** I5 slice 6 (RCT-03): staff display names by user id (a published query; see staff-names.ts). */
export type { StaffNameQueries } from './staff-names';
/** I7 slice 3 (OQ-332): the staff a notice audience reaches, by permission and property (see staff-recipients.ts). */
export type { StaffRecipientQueries } from './staff-recipients';
/** I7 slice 1 (COM-05): users' verified contacts by user id (a published query; see user-contacts.ts). */
export type { UserContactQueries, VerifiedContacts } from './user-contacts';
