/**
 * Published interface of the identity context (ADR-0005). The API presentation layer and other
 * contexts depend on THIS file only.
 */
import type { Actor } from '@propsquare/shared-kernel';

export interface IdentityQueries {
  /**
   * Verify an access token and build the request's Actor (ADR-0012/0013): the session must be active,
   * the token's context must match the session's, and grants are loaded fresh from the database.
   * null = unauthenticated.
   */
  resolveActor(accessToken: string): Promise<Actor | null>;
  /** ORG-06 usage: users with an active staff role in the tenant. */
  countActiveStaff(tenantId: string): Promise<number>;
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
