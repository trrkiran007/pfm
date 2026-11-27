import { describe, expect, it } from 'vitest';
import type { IdentityTx, IdentityUnitOfWork } from './ports';
import { createStaffNameQueries } from './staff-names';

/**
 * I5 slice 6 (RCT-03 "collector name"): the published read of staff display names, by user id, batched (one query per call).
 * It answers the display name only (no contact detail); a user without one, or unknown, is absent. Synthetic values.
 */
const A = '0195f3a0-0000-7000-8000-0000000000c1';
const B = '0195f3a0-0000-7000-8000-0000000000c2';
const C = '0195f3a0-0000-7000-8000-0000000000c3';
const TENANT = '0195f3a0-0000-7000-8000-0000000000c9';

describe('RCT-03 staff display names (identity published query)', () => {
  it('RCT-03: answers the display names of the given users in one read; no email or mobile; an empty list reads nothing', async () => {
    const calls: { ids: readonly string[]; scope: unknown }[] = [];
    const tx = {
      users: {
        getMany: async (ids: readonly string[]) => {
          calls.push({ ids, scope: null });
          return [
            { id: A, displayName: 'Front Desk One', email: 'a@example.test', mobile: null },
            { id: B, displayName: null, email: 'b@example.test', mobile: null },
          ];
        },
      },
    } as unknown as IdentityTx;
    const uow: IdentityUnitOfWork = {
      run: async (scope, fn) => {
        const r = await fn(tx);
        calls[calls.length - 1] = { ...calls[calls.length - 1]!, scope };
        return r;
      },
    };
    const q = createStaffNameQueries(uow);
    const names = await q.displayNames(TENANT, [A, B, C]);
    expect([...names.entries()]).toEqual([[A, 'Front Desk One']]);
    expect(JSON.stringify([...names.values()])).not.toContain('example.test');
    expect(calls).toEqual([{ ids: [A, B, C], scope: { tenantId: TENANT } }]);
    expect((await q.displayNames(TENANT, [])).size).toBe(0);
    expect(calls).toHaveLength(1);
  });
});
