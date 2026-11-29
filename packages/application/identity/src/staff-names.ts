import type { IdentityUnitOfWork } from './ports';

/**
 * I5 slice 6 (RCT-03 "collector name"; ADR-0005): the published read of staff display names. Receivables prints the name of the
 * staff member who recorded an offline payment on its receipt; it holds only the user id, from its own payment row. One batched
 * read per call under the caller's tenant scope, of users with a role assignment in that tenant only (m1); the display name
 * only, never a contact detail. A user without a display name, unknown or not of the tenant is absent from the answer.
 */
export interface StaffNameQueries {
  displayNames(tenantId: string, userIds: readonly string[]): Promise<Map<string, string>>;
}

export function createStaffNameQueries(uow: IdentityUnitOfWork): StaffNameQueries {
  return {
    async displayNames(tenantId, userIds) {
      const out = new Map<string, string>();
      if (userIds.length === 0) return out;
      // m1: the user table is global; only users assigned a role in this tenant (its own staff, past or present) are named.
      const users = await uow.run({ tenantId }, async (tx) => {
        const assigned = await tx.assignments.userIdsAssignedInTenant([...userIds]);
        return assigned.size === 0 ? [] : tx.users.getMany([...assigned]);
      });
      for (const u of users) if (u.displayName) out.set(u.id, u.displayName);
      return out;
    },
  };
}
