import { describe, expect, it } from 'vitest';
import type { IdentityTx, IdentityUnitOfWork } from './ports';
import { createUserContactQueries } from './user-contacts';

/**
 * I7 slice 1 (COM-05 test send; ADR-0005, ADR-0018): the published read of a user's verified contacts, batched by user id, for
 * users holding a role in the tenant only. An unverified email or mobile is never answered; nothing is stored by the caller.
 * Synthetic values.
 */
const A = '0195f3a0-0000-7000-8000-0000000000e1';
const B = '0195f3a0-0000-7000-8000-0000000000e2';
const C = '0195f3a0-0000-7000-8000-0000000000e3';
const TENANT = '0195f3a0-0000-7000-8000-0000000000e9';
const AT = new Date('2026-12-01T00:00:00.000Z');

describe('COM-05 verified user contacts (identity published query)', () => {
  it('COM-05: answers only verified contacts of users assigned in the tenant, in one read; an empty list reads nothing', async () => {
    const asked: string[][] = [];
    const tx = {
      assignments: {
        userIdsAssignedInTenant: async (ids: readonly string[]) => {
          asked.push([...ids]);
          return new Set(ids.filter((id) => id !== C));
        },
      },
      users: {
        getMany: async (ids: readonly string[]) =>
          [
            { id: A, email: 'a@example.test', emailVerifiedAt: AT, mobile: '+919000000011', mobileVerifiedAt: null },
            { id: B, email: 'b@example.test', emailVerifiedAt: null, mobile: '+919000000012', mobileVerifiedAt: AT },
            { id: C, email: 'c@example.test', emailVerifiedAt: AT, mobile: null, mobileVerifiedAt: null },
          ].filter((u) => ids.includes(u.id)),
      },
    } as unknown as IdentityTx;
    const scopes: unknown[] = [];
    const uow: IdentityUnitOfWork = {
      run: async (scope, fn) => {
        scopes.push(scope);
        return fn(tx);
      },
    };
    const q = createUserContactQueries(uow);
    const contacts = await q.contacts(TENANT, [A, B, C]);
    expect([...contacts.entries()]).toEqual([
      [A, { email: 'a@example.test', mobile: null }],
      [B, { email: null, mobile: '+919000000012' }],
    ]);
    expect(scopes).toEqual([{ tenantId: TENANT }]);
    expect(asked).toEqual([[A, B, C]]);
    expect((await q.contacts(TENANT, [])).size).toBe(0);
    expect(scopes).toHaveLength(1);
  });
});
