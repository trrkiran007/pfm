import { roleHasPermission, type Permission } from '@propsquare/shared-kernel';
import type { IdentityUnitOfWork } from './ports';

/**
 * I7 slice 3 (OQ-332, ADR-0018 "Intake"): the published read of the staff a notice audience reaches. The active staff of the
 * tenant holding `permission` in the property (a tenant-wide grant covers every property); with no property, tenant-wide holders
 * only; a permission no role holds reaches nobody. User ids only (contacts are read at send time through UserContactQueries). Pages through the tenant's staff under its RLS.
 */
export interface StaffRecipientQueries {
  /** OQ-393 (R35, additive): with `roles`, only grants of those roles count. */
  withPermission(
    tenantId: string,
    propertyId: string | null,
    permission: string,
    opts?: { readonly roles?: readonly string[] },
  ): Promise<string[]>;
}

const PAGE = 200;

export function createStaffRecipientQueries(uow: IdentityUnitOfWork): StaffRecipientQueries {
  return {
    async withPermission(tenantId, propertyId, permission, opts) {
      const roles = opts?.roles?.length ? new Set(opts.roles) : null;
      return uow.run({ tenantId }, async (tx) => {
        const holders: string[] = [];
        let cursor: string | undefined;
        do {
          const page = await tx.assignments.listUsersInTenant(
            { staffOnly: true, propertyIds: null },
            { limit: PAGE, ...(cursor ? { cursor } : {}) },
          );
          for (const { userId, assignments } of page.items)
            if (
              assignments.some(
                (a) =>
                  a.status === 'active' &&
                  (roles === null || roles.has(a.role)) &&
                  (a.propertyId === null || (propertyId !== null && a.propertyId === propertyId)) &&
                  roleHasPermission(a.role, permission as Permission),
              )
            )
              holders.push(userId);
          cursor = page.nextCursor ?? undefined;
        } while (cursor);
        if (holders.length === 0) return [];
        const active = new Set((await tx.users.getMany(holders)).filter((u) => u.status === 'active').map((u) => u.id));
        return holders.filter((id) => active.has(id));
      });
    },
  };
}
