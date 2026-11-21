import type { AccessDenialLog } from '@propsquare/application-kernel';
import type { Actor, Grant } from '@propsquare/shared-kernel';
import { describe, expect, it, vi } from 'vitest';
import {
  AuditService,
  EXPORT_ROW_CAP,
  FINANCE_ACTION_PREFIXES,
  type AuditFilters,
  type AuditReader,
  type AuditRecordView,
} from './index';

const T1 = '0193a1c2-7b4e-7c1d-9f00-0000000000a1';
const P1 = '0193a1c2-7b4e-7c1d-9f00-0000000000c1';
const P2 = '0193a1c2-7b4e-7c1d-9f00-0000000000c2';
const meta = { requestId: 'rid', ip: null, userAgent: null };

const view = (id: string, propertyId: string | null, at: string): AuditRecordView => ({
  id,
  propertyId,
  actorUserId: null,
  actorKind: 'user',
  action: 'tenancy.property.updated',
  entityType: 'property',
  entityId: null,
  requestId: null,
  ip: null,
  userAgent: null,
  before: null,
  after: null,
  occurredAt: at,
});
const actor = (grants: Grant[]): Actor => ({
  userId: 'u',
  sessionId: 's',
  isPlatformAdmin: false,
  activeTenantId: T1,
  activePropertyId: null,
  grants,
});
const g = (role: Grant['role'], propertyId: string | null = role === 'TENANT_ADMIN' ? null : P1): Grant => ({
  role,
  tenantId: T1,
  propertyId,
});

function setup(pages: Record<string, AuditRecordView[]> = {}) {
  const searches: Array<{ filters: AuditFilters; page: { limit: number; cursor?: string } }> = [];
  const exports: Array<{ rows: number; filters: AuditFilters }> = [];
  const reader: AuditReader = {
    search: vi.fn(async (_t, _u, filters, page) => {
      searches.push({ filters, page });
      return { items: pages[filters.propertyId ?? '*'] ?? [], nextCursor: null };
    }),
    toCsv: (r) => `csv:${r.length}`,
    recordExport: vi.fn(async (_a, _t, rows, filters) => void exports.push({ rows, filters })),
  };
  const recordDenied = vi.fn(async () => undefined);
  return { svc: new AuditService(reader, { recordDenied } as AccessDenialLog), searches, exports, recordDenied };
}

describe('ADM-02 AuditService.search scoping', () => {
  it('ADM-02: a tenant admin searches the whole tenant with the filters as given', async () => {
    const s = setup({ '*': [view('1', null, '2026-01-01T00:00:00Z')] });
    const r = await s.svc.search(actor([g('TENANT_ADMIN')]), { action: 'tenancy.' }, { limit: 50 }, meta);
    expect(r.ok && r.value.items).toHaveLength(1);
    expect(s.searches).toEqual([{ filters: { action: 'tenancy.' }, page: { limit: 50 } }]);
  });

  it('ADM-02: a single-property staff member is restricted to that property', async () => {
    const s = setup();
    await s.svc.search(actor([g('AUDITOR', P1)]), {}, { limit: 50 }, meta);
    expect(s.searches[0]?.filters.propertyId).toBe(P1);
  });

  it('ADM-02: a multi-property staff member gets the merged, newest-first, size-bounded result of each property', async () => {
    const s = setup({
      [P1]: [view('a', P1, '2026-01-03T00:00:00Z'), view('b', P1, '2026-01-01T00:00:00Z')],
      [P2]: [view('c', P2, '2026-01-02T00:00:00Z')],
    });
    const r = await s.svc.search(actor([g('PROPERTY_MANAGER', P1), g('PROPERTY_MANAGER', P2)]), {}, { limit: 2 }, meta);
    expect(r.ok && r.value.items.map((i) => i.id)).toEqual(['a', 'c']);
    expect(s.searches.map((x) => x.filters.propertyId).sort()).toEqual([P1, P2]);
  });

  it('ADM-02: an accountant is limited to finance events (receivables.*) in addition to property scoping', async () => {
    const s = setup();
    await s.svc.search(actor([g('ACCOUNTANT', P1)]), { action: 'tenancy.' }, { limit: 10 }, meta);
    expect(s.searches[0]?.filters).toMatchObject({ propertyId: P1, actionPrefixes: FINANCE_ACTION_PREFIXES });
    expect(FINANCE_ACTION_PREFIXES).toEqual(['receivables.']);
  });

  it('ADM-02: a tenant admin who is also an accountant elsewhere is unrestricted (least restrictive grant wins)', async () => {
    const s = setup();
    await s.svc.search(actor([g('TENANT_ADMIN'), g('ACCOUNTANT', P1)]), {}, { limit: 10 }, meta);
    expect(s.searches[0]?.filters.actionPrefixes).toBeUndefined();
  });

  it('BR-ACC-01: a property outside the grants is NOT_FOUND, recorded as access.denied; no permission is FORBIDDEN, not recorded', async () => {
    const s = setup();
    const out = await s.svc.search(actor([g('AUDITOR', P1)]), { propertyId: P2 }, { limit: 10 }, meta);
    expect(!out.ok && out.error.code).toBe('NOT_FOUND');
    expect(s.recordDenied).toHaveBeenCalledTimes(1);
    const none = await s.svc.search(actor([g('FRONT_DESK', P1)]), {}, { limit: 10 }, meta);
    expect(!none.ok && none.error.code).toBe('FORBIDDEN');
    expect(s.recordDenied).toHaveBeenCalledTimes(1);
    expect(s.searches).toHaveLength(0);
  });

  it('IAM-06: no active tenant is NOT_FOUND', async () => {
    const s = setup();
    const r = await s.svc.search({ ...actor([g('TENANT_ADMIN')]), activeTenantId: null }, {}, { limit: 1 }, meta);
    expect(!r.ok && r.error.code).toBe('NOT_FOUND');
  });
});

describe('ADM-02 AuditService.exportCsv', () => {
  it('ADM-02: exports up to 10,000 rows, renders CSV and records the export itself with its row count and filters', async () => {
    const s = setup({ '*': [view('1', null, '2026-01-01T00:00:00Z'), view('2', null, '2026-01-02T00:00:00Z')] });
    const r = await s.svc.exportCsv(actor([g('TENANT_ADMIN')]), { action: 'tenancy.' }, meta);
    expect(r).toEqual({ ok: true, value: 'csv:2' });
    expect(EXPORT_ROW_CAP).toBe(10_000);
    expect(s.searches[0]?.page.limit).toBe(10_000);
    expect(s.exports).toEqual([{ rows: 2, filters: { action: 'tenancy.' } }]);
  });

  it('ADM-02: a denied export is not recorded as an export and renders nothing', async () => {
    const s = setup();
    const r = await s.svc.exportCsv(actor([g('FRONT_DESK', P1)]), {}, meta);
    expect(!r.ok && r.error.code).toBe('FORBIDDEN');
    expect(s.exports).toEqual([]);
  });
});
