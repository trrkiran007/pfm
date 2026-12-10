import type { IdentityUnitOfWork } from './ports';

/** A user's verified contact points; an unverified one is null. */
export interface VerifiedContacts {
  readonly email: string | null;
  readonly mobile: string | null;
}

/**
 * I7 slice 1 (COM-05 test send; ADR-0005, ADR-0018): the published read of users' verified contacts. Communications resolves a
 * destination at send time through it and never stores it (only a masked form). One batched read per call under the caller's
 * tenant scope, of users with a role assignment in that tenant only (as the staff-name query, m1); an unverified email or mobile
 * is never answered. A user unknown, not of the tenant or without any verified contact is absent from the answer.
 */
export interface UserContactQueries {
  contacts(tenantId: string, userIds: readonly string[]): Promise<Map<string, VerifiedContacts>>;
}

export function createUserContactQueries(uow: IdentityUnitOfWork): UserContactQueries {
  return {
    async contacts(tenantId, userIds) {
      const out = new Map<string, VerifiedContacts>();
      if (userIds.length === 0) return out;
      const users = await uow.run({ tenantId }, async (tx) => {
        const assigned = await tx.assignments.userIdsAssignedInTenant([...userIds]);
        return assigned.size === 0 ? [] : tx.users.getMany([...assigned]);
      });
      for (const u of users) {
        const email = u.email && u.emailVerifiedAt ? u.email : null;
        const mobile = u.mobile && u.mobileVerifiedAt ? u.mobile : null;
        if (email || mobile) out.set(u.id, { email, mobile });
      }
      return out;
    },
  };
}
