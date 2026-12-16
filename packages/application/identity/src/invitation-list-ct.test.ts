// I7 slice 9 contract-tester proposal (OQ-396, R34, IAM-03): kills I05 (N+1 per-item deliveryOf) and pins defect D1
// (a non-pending invitation is listed with `delivery: awaiting_in_person`, though no in-person share can deliver it).
import { newInvitation, type Invitation } from '@propsquare/domain-identity';
import { FixedClock, type Actor, type Grant } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { AccessService } from './access-service';

const TENANT = '0193a1c2-7b4e-7c1d-9f00-0000000000c1';
const PROPERTY = '0193a1c2-7b4e-7c1d-9f00-0000000000c2';
const ADMIN = '0193a1c2-7b4e-7c1d-9f00-0000000000c3';
const NOW = new Date('2026-12-15T06:00:00Z');
const meta = { requestId: 'ct-req', ip: null, userAgent: null };
const actor: Actor = {
  userId: ADMIN,
  sessionId: 'ct-session',
  isPlatformAdmin: false,
  activeTenantId: TENANT,
  activePropertyId: null,
  grants: [{ role: 'TENANT_ADMIN', tenantId: TENANT, propertyId: null } as Grant],
};
let n = 0;
const id = () => `0193a1c2-7b4e-7c1d-9f00-${String(++n).padStart(12, '0')}`;
// Synthetic: outside the Indian mobile range (+91 then 0).
const mobileInvitation = (over: Partial<Invitation> = {}): Invitation => ({
  ...newInvitation(id(), TENANT, { kind: 'mobile', value: `+9100000000${n}` }, 'ACCOUNTANT', [PROPERTY], ADMIN, NOW, 7),
  ...over,
});

function service(items: Invitation[], deliveries: Map<string, 'awaiting_in_person' | 'shared_in_person'>) {
  const reads = { list: 0, deliveriesOf: [] as string[][], deliveryOf: 0 };
  const tx = {
    invitations: {
      list: async () => {
        reads.list += 1;
        return { items, nextCursor: null };
      },
      deliveriesOf: async (ids: readonly string[]) => {
        reads.deliveriesOf.push([...ids]);
        return new Map([...deliveries].filter(([k]) => ids.includes(k)));
      },
      deliveryOf: async (x: string) => {
        reads.deliveryOf += 1;
        return deliveries.get(x) ?? null;
      },
    },
  };
  const deps = {
    uow: { run: async (_scope: unknown, fn: (t: typeof tx) => unknown) => fn(tx) },
    denials: { recordDenied: async () => undefined },
    clock: new FixedClock(NOW),
  };
  return { svc: new AccessService(deps as never, {} as never), reads };
}

describe('OQ-396 (R34) the staff invitation list: batched delivery read and delivery only while shareable', () => {
  it('OQ-396 / R25 m1: one deliveriesOf read for the whole page, never one deliveryOf per item (no N+1)', async () => {
    const a = mobileInvitation();
    const b = mobileInvitation();
    const c = mobileInvitation();
    const { svc, reads } = service(
      [a, b, c],
      new Map([
        [a.id, 'awaiting_in_person'],
        [c.id, 'shared_in_person'],
      ]),
    );
    const r = await svc.listInvitations(actor, { limit: 50 }, undefined, meta);
    expect(r.ok).toBe(true);
    expect(reads.deliveriesOf).toEqual([[a.id, b.id, c.id]]);
    expect(reads.deliveryOf).toBe(0);
    const items = r.ok ? r.value.items : [];
    // R61 (fix pass adaptation): the recorded state is answered as is; a shared invitation lists shared_in_person.
    expect(items.map((i) => (i as { delivery?: string }).delivery)).toEqual([
      'awaiting_in_person',
      undefined,
      'shared_in_person',
    ]);
  });

  // Defect D1: fails on f89b7ba4. The route description says `delivery` is carried "while it may be shared again", and the share
  // use case refuses anything not effectively pending (409 INVALID_STATE); the list reports awaiting_in_person for any recorded
  // delivery state regardless of the invitation's status.
  it('OQ-396 / R34: a revoked, accepted or expired mobile invitation is not listed as awaiting an in-person share', async () => {
    const revoked = mobileInvitation({ status: 'revoked', version: 3 });
    const accepted = mobileInvitation({ status: 'accepted', acceptedBy: ADMIN, version: 3 });
    const expired = mobileInvitation({ expiresAt: new Date(NOW.getTime() - 1000) });
    const pending = mobileInvitation({ version: 2 });
    const { svc } = service(
      [revoked, accepted, expired, pending],
      new Map([
        [revoked.id, 'shared_in_person'],
        [accepted.id, 'shared_in_person'],
        [expired.id, 'awaiting_in_person'],
        [pending.id, 'shared_in_person'],
      ]),
    );
    const r = await svc.listInvitations(actor, { limit: 50 }, undefined, meta);
    const items = (r.ok ? r.value.items : []) as unknown as ReadonlyArray<{
      id: string;
      status: string;
      delivery?: string;
      version?: number;
    }>;
    expect(items.map((i) => [i.status, i.delivery ?? null, i.version])).toEqual([
      ['revoked', null, 3],
      ['accepted', null, 3],
      ['expired', null, 1],
      // R61 (fix pass adaptation): the pending invitation shared in person lists shared_in_person (was awaiting_in_person).
      ['pending', 'shared_in_person', 2],
    ]);
  });
});
