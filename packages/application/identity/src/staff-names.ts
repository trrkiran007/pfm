import type { IdentityUnitOfWork } from './ports';

/**
 * I5 slice 6 (RCT-03 "collector name"; ADR-0005): the published read of staff display names. Receivables prints the name of the
 * staff member who recorded an offline payment on its receipt; it holds only the user id, from its own payment row. One batched
 * read per call under the caller's tenant scope; the display name only, never a contact detail. A user without a display name,
 * or unknown, is absent from the answer (the receipt then prints no name).
 */
export interface StaffNameQueries {
  displayNames(tenantId: string, userIds: readonly string[]): Promise<Map<string, string>>;
}

export function createStaffNameQueries(uow: IdentityUnitOfWork): StaffNameQueries {
  return {
    async displayNames(tenantId, userIds) {
      const out = new Map<string, string>();
      if (userIds.length === 0) return out;
      const users = await uow.run({ tenantId }, (tx) => tx.users.getMany([...userIds]));
      for (const u of users) if (u.displayName) out.set(u.id, u.displayName);
      return out;
    },
  };
}
