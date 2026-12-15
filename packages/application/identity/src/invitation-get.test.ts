// I7 slice 9 fix pass (R64 m4, R61, OQ-396, IAM-03, BR-ACC-01): one invitation for the share screen, with its version and, while
// pending, its recorded delivery. Synthetic data only (mobiles outside the Indian range).
import { newInvitation, type Invitation } from '@propsquare/domain-identity';
import { FixedClock, type Actor, type Grant } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { AccessService } from './access-service';

const TENANT = '0193a1c2-7b4e-7c1d-9f00-0000000000d1';
const P1 = '0193a1c2-7b4e-7c1d-9f00-0000000000d2';
const P2 = '0193a1c2-7b4e-7c1d-9f00-0000000000d3';
const ADMIN = '0193a1c2-7b4e-7c1d-9f00-0000000000d4';
const NOW = new Date('2026-12-15T06:00:00Z');
const meta = { requestId: 'm4-req', ip: null, userAgent: null };
const actorWith = (grants: Grant[]): Actor => ({
  userId: ADMIN,
  sessionId: 'm4-session',
  isPlatformAdmin: false,
  activeTenantId: TENANT,
  activePropertyId: null,
  grants,
});
const admin = actorWith([{ role: 'TENANT_ADMIN', tenantId: TENANT, propertyId: null } as Grant]);
let n = 0;
const id = () => `0193a1c2-7b4e-7c1d-9f00-${String(++n).padStart(12, '0')}`;
const mobileInvitation = (over: Partial<Invitation> = {}): Invitation => ({
  ...newInvitation(id(), TENANT, { kind: 'mobile', value: `+9100000001${n}` }, 'ACCOUNTANT', [P1], ADMIN, NOW, 7),
  ...over,
});

function service(items: Invitation[], deliveries: Map<string, 'awaiting_in_person' | 'shared_in_person'>) {
  const denied: string[] = [];
  const tx = {
    invitations: {
      get: async (x: string) => items.find((i) => i.id === x) ?? null,
      deliveryOf: async (x: string) => deliveries.get(x) ?? null,
    },
  };
  const deps = {
    uow: { run: async (_scope: unknown, fn: (t: typeof tx) => unknown) => fn(tx) },
    denials: { recordDenied: async (d: { reason?: string }) => void denied.push(String(d.reason ?? 'denied')) },
    clock: new FixedClock(NOW),
  };
  return { svc: new AccessService(deps as never, {} as never), denied };
}

describe('R64 m4 / OQ-396 getInvitation: one invitation for the share screen', () => {
  it('R61: a pending invitation answers its version and recorded delivery (awaiting, then shared)', async () => {
    const a = mobileInvitation();
    const s = mobileInvitation({ version: 2 });
    const { svc } = service(
      [a, s],
      new Map([
        [a.id, 'awaiting_in_person'],
        [s.id, 'shared_in_person'],
      ]),
    );
    const ra = await svc.getInvitation(admin, a.id, meta);
    expect(ra.ok && ra.value).toMatchObject({
      id: a.id,
      status: 'pending',
      version: 1,
      delivery: 'awaiting_in_person',
    });
    const rs = await svc.getInvitation(admin, s.id, meta);
    expect(rs.ok && rs.value).toMatchObject({ id: s.id, version: 2, delivery: 'shared_in_person' });
  });

  it('R61 / D1: a revoked or expired invitation answers no delivery', async () => {
    const r = mobileInvitation({ status: 'revoked', version: 2 });
    const e = mobileInvitation({ expiresAt: new Date(NOW.getTime() - 1000) });
    const { svc } = service(
      [r, e],
      new Map([
        [r.id, 'shared_in_person'],
        [e.id, 'awaiting_in_person'],
      ]),
    );
    const rr = await svc.getInvitation(admin, r.id, meta);
    expect(rr.ok && rr.value).toMatchObject({ status: 'revoked', version: 2 });
    expect(rr.ok && rr.value).not.toHaveProperty('delivery');
    const re = await svc.getInvitation(admin, e.id, meta);
    expect(re.ok && re.value).toMatchObject({ status: 'expired' });
    expect(re.ok && re.value).not.toHaveProperty('delivery');
  });

  it('BR-ACC-01: a missing invitation, or one outside the caller’s properties, is 404 NOT_FOUND and logged', async () => {
    const other = mobileInvitation({ propertyIds: [P2] });
    const { svc, denied } = service([other], new Map());
    const manager = actorWith([{ role: 'PROPERTY_MANAGER', tenantId: TENANT, propertyId: P1 } as Grant]);
    const missing = await svc.getInvitation(admin, id(), meta);
    expect(!missing.ok && missing.error.code).toBe('NOT_FOUND');
    const outside = await svc.getInvitation(manager, other.id, meta);
    expect(!outside.ok && outside.error.code).toBe('NOT_FOUND');
    expect(denied.length).toBeGreaterThanOrEqual(2);
  });

  it('IAM-03: a role without staff:read is 403 FORBIDDEN whatever the id', async () => {
    const inv = mobileInvitation();
    const { svc } = service([inv], new Map());
    const consumer = actorWith([{ role: 'CONSUMER', tenantId: TENANT, propertyId: P1 } as Grant]);
    const r = await svc.getInvitation(consumer, inv.id, meta);
    expect(!r.ok && r.error.code).toBe('FORBIDDEN');
  });
});
