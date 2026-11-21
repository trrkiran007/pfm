import type { Actor, Grant } from '@propsquare/shared-kernel';
import { describe, expect, it, vi } from 'vitest';
import type { AccessDenialLog } from './audit';
import { activeTenant, guard, notFoundLogged } from './guard';
import { systemRequest } from './request';

const T1 = '0193a1c2-7b4e-7c1d-9f00-0000000000a1';
const T2 = '0193a1c2-7b4e-7c1d-9f00-0000000000b2';
const P1 = '0193a1c2-7b4e-7c1d-9f00-0000000000c1';
const P2 = '0193a1c2-7b4e-7c1d-9f00-0000000000c2';
const meta = systemRequest('rid');

const actor = (grants: Grant[], activeTenantId: string | null = T1): Actor => ({
  userId: 'u',
  sessionId: 's',
  isPlatformAdmin: false,
  activeTenantId,
  activePropertyId: null,
  grants,
});
const denials = () => {
  const recordDenied = vi.fn(async () => undefined);
  return { log: { recordDenied } as AccessDenialLog, recordDenied };
};

describe('BR-ACC-01 guard: out-of-scope is audited, in-scope denial is not', () => {
  it('BR-ACC-01: Given a record in another property, Then NOT_FOUND and the attempt is recorded once with the permission and target', async () => {
    const d = denials();
    const a = actor([{ role: 'FRONT_DESK', tenantId: T1, propertyId: P1 }]);
    const target = { tenantId: T1, propertyId: P2, entityType: 'property', entityId: P2 };
    const r = await guard(d.log, a, 'property:read', target, meta);
    expect(!r.ok && r.error.code).toBe('NOT_FOUND');
    expect(d.recordDenied).toHaveBeenCalledTimes(1);
    expect(d.recordDenied).toHaveBeenCalledWith({ actor: a, permission: 'property:read', target, meta });
  });

  it("BR-ACC-01: Given another tenant's record, Then NOT_FOUND and audited", async () => {
    const d = denials();
    const r = await guard(
      d.log,
      actor([{ role: 'TENANT_ADMIN', tenantId: T1, propertyId: null }]),
      'property:read',
      { tenantId: T2, entityType: 'property' },
      meta,
    );
    expect(!r.ok && r.error.code).toBe('NOT_FOUND');
    expect(d.recordDenied).toHaveBeenCalledTimes(1);
  });

  it('BR-ACC-01: in scope but without the permission is FORBIDDEN and does NOT write an access.denied record', async () => {
    const d = denials();
    const r = await guard(
      d.log,
      actor([{ role: 'FRONT_DESK', tenantId: T1, propertyId: P1 }]),
      'property:update',
      { tenantId: T1, propertyId: P1, entityType: 'property' },
      meta,
    );
    expect(!r.ok && r.error.code).toBe('FORBIDDEN');
    expect(d.recordDenied).not.toHaveBeenCalled();
  });

  it('BR-ACC-01: an allowed request returns the decision and records nothing', async () => {
    const d = denials();
    const r = await guard(
      d.log,
      actor([{ role: 'TENANT_ADMIN', tenantId: T1, propertyId: null }]),
      'property:create',
      { tenantId: T1, entityType: 'property' },
      meta,
    );
    expect(r.ok && r.value.unrestricted).toBe(true);
    expect(d.recordDenied).not.toHaveBeenCalled();
  });

  it('BR-ACC-01: notFoundLogged records and answers NOT_FOUND', async () => {
    const d = denials();
    const r = await notFoundLogged(d.log, actor([]), 'property:read', { tenantId: T1, entityType: 'property' }, meta);
    expect(!r.ok && r.error).toEqual({ code: 'NOT_FOUND', message: 'Not found' });
    expect(d.recordDenied).toHaveBeenCalledTimes(1);
  });

  it('IAM-06: activeTenant needs a selected tenant context', () => {
    expect(activeTenant(actor([], T1))).toEqual({ ok: true, value: T1 });
    const none = activeTenant(actor([], null));
    expect(!none.ok && none.error.code).toBe('NOT_FOUND');
  });
});
