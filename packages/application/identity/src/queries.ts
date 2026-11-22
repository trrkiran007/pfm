import { parseIdentifier, toGrant, isSessionUsable } from '@propsquare/domain-identity';
import type { Actor } from '@propsquare/shared-kernel';
import { personSubjectOf } from './access-service';
import type { IdentityDeps } from './ports';
import type { IdentityQueries, UserProfile } from './public';

export function createIdentityQueries(
  d: Pick<IdentityDeps, 'uow' | 'tokens' | 'clock' | 'hasher'>,
): IdentityQueries & {
  profile(userId: string): Promise<UserProfile | null>;
} {
  return {
    personSubjectId(contact) {
      // Same identifier choice as invitations to a member's contact (mobile first), so both use one subject.
      const target = parseIdentifier(
        contact.mobile ? { mobile: contact.mobile, email: null } : { mobile: null, email: contact.email },
      );
      return target.ok ? personSubjectOf(d.hasher, target.value) : null;
    },
    async resolveActor(accessToken) {
      const claims = await d.tokens.verify(accessToken);
      if (!claims) return null;
      const now = d.clock.now();
      const found = await d.uow.run({ tenantId: null }, async (tx) => {
        const session = await tx.sessions.get(claims.sid);
        if (!session || session.userId !== claims.sub || !isSessionUsable(session, now)) return null;
        // A context switch issues a new token; tokens of the previous context stop working (IAM-06).
        if (session.tenantId !== claims.tid || session.propertyId !== claims.pid || session.scope !== claims.scp)
          return null;
        const user = await tx.users.get(session.userId);
        if (!user || user.status !== 'active') return null;
        const platformAdmin = session.scope === 'platform' ? await tx.platformAdmins.isPlatformAdmin(user.id) : false;
        return { session, platformAdmin };
      });
      if (!found) return null;
      const { session } = found;
      const grants = session.tenantId
        ? (
            await d.uow.run({ tenantId: session.tenantId, userId: session.userId }, (tx) =>
              tx.assignments.listActiveForUserInTenant(session.userId, session.tenantId as string),
            )
          ).map(toGrant)
        : [];
      const actor: Actor = {
        userId: session.userId,
        sessionId: session.id,
        isPlatformAdmin: found.platformAdmin,
        activeTenantId: session.tenantId,
        activePropertyId: session.propertyId,
        grants,
      };
      return actor;
    },
    async countActiveStaff(tenantId) {
      return d.uow.run({ tenantId }, (tx) => tx.assignments.countActiveStaffUsers());
    },
    async profile(userId) {
      const u = await d.uow.run({ tenantId: null }, (tx) => tx.users.get(userId));
      return u
        ? {
            id: u.id,
            displayName: u.displayName,
            email: u.email,
            mobile: u.mobile,
            emailVerified: !!u.emailVerifiedAt,
            mobileVerified: !!u.mobileVerifiedAt,
            hasPassword: !!u.passwordHash,
            mfaEnabled: u.mfaEnabled,
          }
        : null;
    },
  };
}
