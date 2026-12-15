// I7 exit fix pass (owner ruling R68; security review S-M1; IAM-03, NFR-07, NFR-13): every issuance of an invitation link counts
// against the tenant's hourly limits per staff user and per tenant, read from the tenant settings and counted in the issuing
// transaction. Over a limit the answer is 429 RATE_LIMITED, a refused row is kept and the rate alert is raised once per window.
// Synthetic data only (example.test addresses, mobiles outside the Indian range).
import { invitationIssuanceWindowStart, newInvitation, type Invitation } from '@propsquare/domain-identity';
import { FixedClock, type Actor, type Grant } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { AccessService, INVITATION_ISSUANCE_LIMIT_ALERT, INVITATION_ISSUANCE_METRIC } from './access-service';

const TENANT = '0193a1c2-7b4e-7c1d-9f00-0000000000e1';
const P1 = '0193a1c2-7b4e-7c1d-9f00-0000000000e2';
const ADMIN = '0193a1c2-7b4e-7c1d-9f00-0000000000e3';
const OTHER = '0193a1c2-7b4e-7c1d-9f00-0000000000e4';
const NOW = new Date('2026-12-16T06:00:00Z');
const meta = { requestId: 'r68-req', ip: null, userAgent: null };
const asUser = (userId: string): Actor => ({
  userId,
  sessionId: 'r68-session',
  isPlatformAdmin: false,
  activeTenantId: TENANT,
  activePropertyId: null,
  grants: [{ role: 'TENANT_ADMIN', tenantId: TENANT, propertyId: null } as Grant],
});
let n = 0;
const id = () => `0193a1c2-7b4e-7c1d-9f00-${String(++n).padStart(12, '0')}`;

interface Row {
  kind: 'created' | 'shared' | 'refused';
  issuedBy: string | null;
  at: Date;
  invitationId: string | null;
}

function world(limits = { perUser: 20, perTenant: 100 }, rows: Row[] = []) {
  const invitations: Invitation[] = [];
  const deliveries = new Map<string, 'awaiting_in_person' | 'shared_in_person'>();
  const counted: Array<[string, Record<string, string>]> = [];
  const alerts: Array<[string, Record<string, string>]> = [];
  const sent: string[] = [];
  const locks: string[] = [];
  const tx = {
    assignments: { lockTenantStaff: async () => undefined, countActiveStaffUsers: async () => 0 },
    invitations: {
      countPendingStaff: async () => 0,
      insert: async (inv: Invitation) => void invitations.push(inv),
      get: async (x: string) => invitations.find((i) => i.id === x) ?? null,
      deliveryOf: async (x: string) => deliveries.get(x) ?? null,
      update: async (inv: Invitation) => {
        invitations.splice(
          invitations.findIndex((i) => i.id === inv.id),
          1,
          inv,
        );
        return true;
      },
      replaceToken: async (x: string) => {
        deliveries.set(x, 'shared_in_person');
        return true;
      },
      markAwaitingInPerson: async (x: string) => void deliveries.set(x, 'awaiting_in_person'),
    },
    issuances: {
      lockTenant: async () => void locks.push(TENANT),
      countSince: async (userId: string, since: Date) => {
        const live = rows.filter((r) => r.at.getTime() >= since.getTime());
        const issued = live.filter((r) => r.kind !== 'refused');
        return {
          byUser: issued.filter((r) => r.issuedBy === userId).length,
          byTenant: issued.length,
          refused: live.filter((r) => r.kind === 'refused').length,
        };
      },
      record: async (r: { kind: Row['kind']; issuedBy: string | null; at: Date; invitationId: string | null }) =>
        void rows.push({ ...r }),
    },
    audit: { record: async () => undefined },
    outbox: { append: async () => undefined },
  };
  const clock = new FixedClock(NOW);
  const deps = {
    uow: { run: async (_scope: unknown, fn: (t: typeof tx) => unknown) => fn(tx) },
    denials: { recordDenied: async () => undefined },
    clock,
    ids: { next: id },
    random: { token: () => `tok-${id()}` },
    hasher: { sha256: (x: string) => `h-${x}`, hmac: (x: string) => `m-${x}` },
    tenancy: {
      staffUserLimit: async () => null,
      tenantSettings: async () => ({
        invitationExpiryDays: 7,
        mfaRequiredForStaff: false,
        invitationIssuesPerUserPerHour: limits.perUser,
        invitationIssuesPerTenantPerHour: limits.perTenant,
      }),
      tenantName: async () => 'Demo Estates',
      existingPropertyIds: async (_t: string, ids: readonly string[]) => [...ids],
    },
    invitationSender: {
      send: async (m: { to: { kind: string } }) => {
        sent.push(m.to.kind);
        return m.to.kind === 'mobile' ? { delivery: 'awaiting_in_person' as const } : undefined;
      },
    },
    monitor: {
      count: (name: string, attrs: Record<string, string>) => void counted.push([name, attrs]),
      alert: (name: string, attrs: Record<string, string>) => void alerts.push([name, attrs]),
    },
  };
  const svc = new AccessService(deps as never, {} as never);
  const invite = (userId: string, i: number, mobile = false) =>
    svc.invite(
      asUser(userId),
      mobile
        ? { mobile: `+1555000${String(i).padStart(4, '0')}`, role: 'CONSUMER', propertyIds: [P1] }
        : { email: `r68-${userId.slice(-2)}-${i}@example.test`, role: 'CONSUMER', propertyIds: [P1] },
      meta,
    );
  return { svc, rows, counted, alerts, sent, invitations, locks, invite, clock };
}

describe('R68 / S-M1 invitation issuance is limited per staff user and per tenant an hour', () => {
  it('R68: the 21st invitation by one user in the hour is 429 RATE_LIMITED (scope user); nothing is created or sent', async () => {
    const w = world();
    for (let i = 0; i < 20; i++) expect((await w.invite(ADMIN, i)).ok).toBe(true);
    const r = await w.invite(ADMIN, 20);
    expect(r.ok || r.error).toMatchObject({
      code: 'RATE_LIMITED',
      details: [{ window: '1h', limit: 20, scope: 'user' }],
    });
    expect([w.invitations.length, w.sent.length]).toEqual([20, 20]);
    // Another staff user of the tenant still issues (the tenant has room).
    expect((await w.invite(OTHER, 0)).ok).toBe(true);
    expect(w.locks.length).toBe(22);
  });

  it('R68: the 101st issuance in the tenant is refused at tenant scope, whoever issues it', async () => {
    const earlier: Row[] = Array.from({ length: 100 }, (_, i) => ({
      kind: 'created' as const,
      issuedBy: `0193a1c2-7b4e-7c1d-9f00-${String(9000 + (i % 5)).padStart(12, '0')}`,
      at: new Date(NOW.getTime() - 60_000),
      invitationId: id(),
    }));
    const w = world({ perUser: 20, perTenant: 100 }, earlier);
    const r = await w.invite(ADMIN, 1);
    expect(r.ok || r.error).toMatchObject({ code: 'RATE_LIMITED', details: [{ limit: 100, scope: 'tenant' }] });
  });

  it('R68: the window rolls with the clock: issuances older than an hour no longer count', async () => {
    const old: Row[] = Array.from({ length: 20 }, () => ({
      kind: 'created' as const,
      issuedBy: ADMIN,
      at: new Date(invitationIssuanceWindowStart(NOW).getTime() - 1),
      invitationId: id(),
    }));
    const w = world(undefined, old);
    expect((await w.invite(ADMIN, 1)).ok).toBe(true);
  });

  it('R68: the stored limits decide (configuration is data): with 2 per user the third is refused', async () => {
    const w = world({ perUser: 2, perTenant: 100 });
    expect((await w.invite(ADMIN, 1)).ok).toBe(true);
    expect((await w.invite(ADMIN, 2)).ok).toBe(true);
    const r = await w.invite(ADMIN, 3);
    expect(r.ok || r.error).toMatchObject({ code: 'RATE_LIMITED', details: [{ limit: 2, scope: 'user' }] });
  });

  it('R68 / NFR-13: each issuance is counted; a refusal is kept and counted, and alerts once per window', async () => {
    const w = world({ perUser: 1, perTenant: 100 });
    expect((await w.invite(ADMIN, 1)).ok).toBe(true);
    expect((await w.invite(ADMIN, 2)).ok).toBe(false);
    expect((await w.invite(ADMIN, 3)).ok).toBe(false);
    expect(w.rows.map((r) => r.kind)).toEqual(['created', 'refused', 'refused']);
    expect(w.counted).toEqual([
      [INVITATION_ISSUANCE_METRIC, { kind: 'created', outcome: 'issued' }],
      [INVITATION_ISSUANCE_METRIC, { kind: 'created', outcome: 'refused', scope: 'user' }],
      [INVITATION_ISSUANCE_METRIC, { kind: 'created', outcome: 'refused', scope: 'user' }],
    ]);
    expect(w.alerts).toEqual([[INVITATION_ISSUANCE_LIMIT_ALERT, { tenantId: TENANT, scope: 'user', limit: '1' }]]);
    expect(JSON.stringify([w.counted, w.alerts])).not.toMatch(/example\.test|r68-/);
  });

  it('R68: an in-person share (a fresh link) counts as an issuance and is refused over the limit (nothing replaced)', async () => {
    const w = world({ perUser: 2, perTenant: 100 });
    const created = await w.invite(ADMIN, 1, true);
    if (!created.ok) throw new Error(created.error.code);
    const first = await w.svc.shareInvitation(asUser(ADMIN), created.value.id, { version: 1 }, meta);
    expect(first.ok).toBe(true);
    expect(w.rows.map((r) => r.kind)).toEqual(['created', 'shared']);
    const second = await w.svc.shareInvitation(asUser(ADMIN), created.value.id, { version: 2 }, meta);
    expect(second.ok || second.error).toMatchObject({ code: 'RATE_LIMITED', details: [{ scope: 'user', limit: 2 }] });
    expect(w.invitations[0]!.version).toBe(2);
  });
});

describe('R68 the existing invitation fixtures still build', () => {
  it('IAM-03: a new invitation is pending', () => {
    const inv = newInvitation(
      id(),
      TENANT,
      { kind: 'email', value: 'x@example.test' },
      'CONSUMER',
      [P1],
      ADMIN,
      NOW,
      7,
    );
    expect(inv.status).toBe('pending');
  });
});
