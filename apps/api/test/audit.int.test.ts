import { withRequestTransaction } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import {
  auditRows,
  buildWorld,
  createProperty,
  createStaff,
  login,
  loginPassword,
  provisionTenant,
  uniqueEmail,
  type World,
} from './support/world';

let h: Harness;
let w: World;
const DAY = 24 * 3600_000;

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
}, 240_000);
afterAll(async () => {
  h.clock.reset();
  await h?.close();
});

const TA = () => w.alpha.admin.accessToken;
type Item = {
  id: string;
  action: string;
  entityType: string;
  entityId: string | null;
  actorUserId: string | null;
  actorKind: string;
  propertyId: string | null;
  occurredAt: string;
  ip: string | null;
  requestId: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
};
const search = async (token: string, query: Record<string, string | number> = {}) => {
  const res = await h.get('/audit-logs', token, { limit: 200, ...query }).expect(200);
  return res.body.items as Item[];
};
const actions = (items: Item[]) => items.map((i) => i.action);

describe('ADM-01 audit of writes, logins, permission changes and denials', () => {
  it('ADM-01: Given a tenant admin works, Then creates, updates, invitations, revocations and deactivations are all in the audit log with who, when, where, before and after', async () => {
    const t = await provisionTenant(h, w.platformToken, { name: 'Audit Estates' });
    const tok = t.admin.accessToken;
    const p1 = await createProperty(h, tok, 'Audit Court');
    await h
      .patch(`/properties/${p1}`, tok, { version: 1, name: 'Audit Court II' })
      .set('x-request-id', 'req-audit-001')
      .set('user-agent', 'vitest-agent/1.0')
      .expect(200);
    await h.patch(`/properties/${p1}/modules`, tok, { version: 2, modules: { reports: false } }).expect(200);
    await h.patch(`/properties/${p1}/terminology`, tok, { version: 3, terminology: { unit: 'Apt' } }).expect(200);
    await h.patch(`/properties/${p1}/settings`, tok, { version: 4, settings: { hasUnits: false } }).expect(200);
    await h.post(`/properties/${p1}/archive`, tok, { version: 5 }).expect(200);
    const tenant = await h.get('/tenant', tok).expect(200);
    await h.patch('/tenant', tok, { version: tenant.body.version, brandColour: '#123456' }).expect(200);
    const p2 = await createProperty(h, tok, 'Audit Club', 'CLUBHOUSE_GYM');
    const staff = await createStaff(h, tok, 'FRONT_DESK', [p2], 'auditfd');
    const inv = await h
      .post('/tenant/invitations', tok, { email: uniqueEmail('revokeme'), role: 'AUDITOR', propertyIds: [p2] })
      .expect(201);
    await h.post(`/tenant/invitations/${inv.body.id}/revoke`, tok).expect(200);
    await h.post(`/tenant/users/${staff.userId}/deactivate`, tok).expect(200);
    await h.get(`/properties/${h.ids.next()}`, tok).expect(404); // not found lookups are audited too

    const items = await search(tok);
    expect(new Set(actions(items))).toEqual(
      new Set([
        'tenancy.tenant.created',
        'tenancy.property.created',
        'tenancy.property.updated',
        'tenancy.property.modules-changed',
        'tenancy.property.terminology-changed',
        'tenancy.property.settings-updated',
        'tenancy.property.archived',
        'tenancy.tenant.updated',
        'identity.invitation.created',
        'identity.invitation.accepted',
        'identity.invitation.revoked',
        'identity.user.deactivated',
        'access.denied',
      ]),
    );
    const updated = items.find((i) => i.action === 'tenancy.property.updated') as Item;
    expect(updated).toMatchObject({
      actorUserId: t.admin.userId,
      actorKind: 'user',
      entityType: 'property',
      entityId: p1,
      propertyId: p1,
      requestId: 'req-audit-001',
      before: { name: 'Audit Court', version: 1 },
      after: { name: 'Audit Court II', version: 2 },
    });
    expect(new Date(updated.occurredAt).getTime()).toBeGreaterThan(Date.now() - 60_000);
    expect(updated.ip).toMatch(/^(::ffff:)?127\.0\.0\.1$|^::1$/);
    expect(Object.keys(updated)).not.toContain('userAgent'); // user agent is stored, not exposed
    const stored = await auditRows(h, `action = 'tenancy.property.updated' AND entity_id = $1`, [p1]);
    const ua = await h.db.superPool.query(`SELECT user_agent FROM audit.audit_log WHERE id = $1`, [stored[0]?.id]);
    expect(ua.rows[0].user_agent).toBe('vitest-agent/1.0');
    const denied = items.find((i) => i.action === 'access.denied') as Item;
    expect(denied).toMatchObject({ actorUserId: t.admin.userId, entityType: 'property' });
    expect(denied.after).toMatchObject({ permission: 'property:read' });
    // newest first
    const times = items.map((i) => i.occurredAt);
    expect([...times].sort().reverse()).toEqual(times);
  });

  it("ADM-01: logins (succeeded and failed) and context switches are audited; platform-level rows are not visible in a tenant's log", async () => {
    const pm = w.alpha.pm;
    await loginPassword(h, pm.email, 'Wrong-Passw0rd-1!').expect(401);
    const ok = await login(h, pm.email);
    await h.post('/auth/context', ok.accessToken, { tenantId: w.alpha.tenantId, propertyId: w.alpha.p1 }).expect(200);
    const rows = await auditRows(h, `actor_user_id = $1 AND action LIKE 'identity.%'`, [pm.userId]);
    expect(actions(rows as unknown as Item[])).toEqual(
      expect.arrayContaining([
        'identity.login.failed',
        'identity.login.succeeded',
        'identity.session.context-switched',
      ]),
    );
    const login1 = rows.find((r) => r.action === 'identity.login.succeeded');
    expect(login1?.tenant_id).toBeNull(); // before a context is chosen: platform-level
    const visible = await search(TA());
    expect(actions(visible)).not.toContain('identity.login.succeeded');
    expect(actions(visible)).toContain('identity.session.context-switched');
  });

  it('ADM-01: every audit action name has the <context>.<entity>.<verb> shape and personal data never appears in clear in stored JSON', async () => {
    const all = await h.db.superPool.query('SELECT action, before, after FROM audit.audit_log');
    expect(all.rows.length).toBeGreaterThan(50);
    for (const r of all.rows) expect(r.action).toMatch(/^[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)+$/);
    const text = JSON.stringify(all.rows);
    for (const p of [w.alpha.pm, w.alpha.accountant, w.beta.admin]) expect(text).not.toContain(p.email);
    expect(text).not.toContain('billing@example.test');
    expect(text).not.toContain('Test User');
  });

  it('ADM-01: a failed (rolled back) write leaves no audit row', async () => {
    const before = (await auditRows(h, `action = 'tenancy.property.updated' AND tenant_id = $1`, [w.alpha.tenantId]))
      .length;
    await h.patch(`/properties/${w.alpha.p1}`, TA(), { version: 999, name: 'x' }).expect(409);
    await h.patch(`/properties/${w.alpha.p1}`, TA(), { version: 1, timezone: 'Mars/Base' }).expect(400);
    expect(
      (await auditRows(h, `action = 'tenancy.property.updated' AND tenant_id = $1`, [w.alpha.tenantId])).length,
    ).toBe(before);
  });
});

describe('ADM-02 search', () => {
  it('ADM-02: filter by actor', async () => {
    const items = await search(TA(), { actorUserId: w.alpha.admin.userId });
    expect(items.length).toBeGreaterThan(3);
    for (const i of items) expect(i.actorUserId).toBe(w.alpha.admin.userId);
    expect(await search(TA(), { actorUserId: h.ids.next() })).toEqual([]);
  });

  it('ADM-02: filter by entity type and entity id', async () => {
    const byType = await search(TA(), { entityType: 'invitation' });
    expect(byType.length).toBeGreaterThan(0);
    for (const i of byType) expect(i.entityType).toBe('invitation');
    const byId = await search(TA(), { entityType: 'property', entityId: w.alpha.p1 });
    expect(byId.length).toBeGreaterThan(0);
    for (const i of byId) expect(i.entityId).toBe(w.alpha.p1);
    expect(actions(byId)).toContain('tenancy.property.created');
  });

  it('ADM-02: filter by exact action and by action prefix (ending in a dot)', async () => {
    const exact = await search(TA(), { action: 'tenancy.property.created' });
    expect(exact.length).toBe(2); // Alpha Green and Alpha Club
    for (const i of exact) expect(i.action).toBe('tenancy.property.created');
    const prefix = await search(TA(), { action: 'tenancy.property.' });
    expect(prefix.length).toBeGreaterThanOrEqual(2);
    for (const i of prefix) expect(i.action.startsWith('tenancy.property.')).toBe(true);
    const identity = await search(TA(), { action: 'identity.' });
    for (const i of identity) expect(i.action.startsWith('identity.')).toBe(true);
    expect(await search(TA(), { action: 'tenancy.property' })).toEqual([]); // not a prefix without the dot
    expect(await search(TA(), { action: 'nope.nope.nope' })).toEqual([]);
  });

  it('ADM-02: a LIKE wildcard in the filter is matched literally', async () => {
    expect(await search(TA(), { action: '%.' })).toEqual([]);
    expect(await search(TA(), { action: 'tenancy._roperty.' })).toEqual([]);
  });

  it('ADM-02: filter by date range (from inclusive, to exclusive)', async () => {
    const t0 = h.clock.now();
    h.clock.advanceMs(2 * DAY);
    let later: string;
    try {
      const tok = (await login(h, w.alpha.admin.email)).accessToken;
      const tenant = await h.get('/tenant', tok).expect(200);
      await h.patch('/tenant', tok, { version: tenant.body.version, supportEmail: 'dates@example.test' }).expect(200);
      later = h.clock.now().toISOString();
    } finally {
      h.clock.reset();
    }
    const cut = new Date(t0.getTime() + DAY).toISOString();
    const afterCut = await search(TA(), { from: cut });
    expect(afterCut.length).toBeGreaterThan(0);
    for (const i of afterCut) expect(i.occurredAt >= cut).toBe(true);
    expect(actions(afterCut)).toContain('tenancy.tenant.updated');
    const beforeCut = await search(TA(), { to: cut });
    expect(beforeCut.length).toBeGreaterThan(5);
    for (const i of beforeCut) expect(i.occurredAt < cut).toBe(true);
    const narrow = await search(TA(), { from: cut, to: later });
    expect(narrow.every((i) => i.occurredAt < later)).toBe(true);
    expect(await search(TA(), { from: new Date(Date.now() + 10 * DAY).toISOString() })).toEqual([]);
  });

  it('ADM-02: filters combine (AND)', async () => {
    const items = await search(TA(), {
      actorUserId: w.alpha.admin.userId,
      action: 'tenancy.property.created',
      propertyId: w.alpha.p1,
    });
    expect(items).toHaveLength(1);
    expect(items[0]?.entityId).toBe(w.alpha.p1);
  });

  it('ADM-02: cursor pagination returns every row once, newest first, with hasNextPage', async () => {
    const all = await search(TA());
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const res = await h.get('/audit-logs', TA(), { limit: 7, ...(cursor ? { cursor } : {}) }).expect(200);
      expect(res.body.items.length).toBeLessThanOrEqual(7);
      seen.push(...res.body.items.map((i: Item) => i.id));
      cursor = res.body.pageInfo.nextCursor ?? undefined;
      expect(res.body.pageInfo.hasNextPage).toBe(cursor !== undefined);
      pages++;
    } while (cursor && pages < 100);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toEqual(all.map((i) => i.id).slice(0, seen.length));
    expect(seen.length).toBe(all.length);
  });

  it.each([
    ['limit 0', { limit: 0 }],
    ['limit 201', { limit: 201 }],
    ['limit text', { limit: 'abc' }],
    ['from not a date', { from: 'yesterday' }],
    ['to not a date', { to: '2026-13-45' }],
    ['actor not a uuid', { actorUserId: 'nope' }],
    ['entity not a uuid', { entityId: 'nope' }],
    ['property not a uuid', { propertyId: 'nope' }],
    ['action too long', { action: 'x'.repeat(121) }],
  ])('ADM-02: validation: %s is 400', async (_n, q) => {
    const res = await h
      .req('get', '/audit-logs', { token: TA(), query: q as Record<string, string | number> })
      .expect(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('ADM-02: an invalid cursor is ignored (first page) rather than an error or an injection', async () => {
    const res = await h.get('/audit-logs', TA(), { limit: 3, cursor: "'; DROP TABLE audit.audit_log; --" }).expect(200);
    expect(res.body.items).toHaveLength(3);
    expect((await h.db.superPool.query('SELECT count(*)::int AS n FROM audit.audit_log')).rows[0].n).toBeGreaterThan(0);
  });
});

describe('ADM-02 who can read what (section 4 audit row)', () => {
  it('ADM-02: an accountant sees only receivables.* events (none exist yet, so an empty page) while a tenant admin sees rows', async () => {
    expect((await search(TA())).length).toBeGreaterThan(10);
    const res = await h.get('/audit-logs', w.alpha.accountant.accessToken, { limit: 200 }).expect(200);
    expect(res.body.items).toEqual([]);
    expect(res.body.pageInfo).toEqual({ nextCursor: null, hasNextPage: false });
    // A finance event, once receivables exists, is visible to the accountant: simulate by inserting one directly.
    await h.db.superPool.query(
      `INSERT INTO audit.audit_log (id, tenant_id, property_id, actor_kind, action, entity_type, occurred_at)
       VALUES ($1, $2, $3, 'system', 'receivables.invoice.posted', 'invoice', now())`,
      [h.ids.next(), w.alpha.tenantId, w.alpha.p1],
    );
    // (append-only: the probe row stays in this throwaway database)
    const after = await search(w.alpha.accountant.accessToken);
    expect(actions(after)).toEqual(['receivables.invoice.posted']);
    expect(actions(await search(w.alpha.auditor.accessToken))).toContain('receivables.invoice.posted');
  });

  it('ADM-02: property-scoped staff only see rows of their own properties', async () => {
    for (const [p, own, other] of [
      [w.alpha.pm, w.alpha.p1, w.alpha.p2],
      [w.alpha.auditor, w.alpha.p1, w.alpha.p2],
      [w.alpha.pm2, w.alpha.p2, w.alpha.p1],
    ] as const) {
      const items = await search(p.accessToken);
      expect(items.length).toBeGreaterThan(0);
      for (const i of items) expect(i.propertyId, `${p.role} saw ${i.action}`).toBe(own);
      expect(items.some((i) => i.propertyId === other)).toBe(false);
      expect(actions(items)).toContain('tenancy.property.created');
    }
  });

  it('ADM-02: a staff member with several properties sees both and can filter to one; another property is 404', async () => {
    const both = await createStaff(h, TA(), 'PROPERTY_MANAGER', [w.alpha.p1, w.alpha.p2], 'bothpm');
    const items = await search(both.accessToken);
    expect(new Set(items.map((i) => i.propertyId))).toEqual(new Set([w.alpha.p1, w.alpha.p2]));
    for (let i = 1; i < items.length; i++)
      expect((items[i - 1] as Item).occurredAt >= (items[i] as Item).occurredAt).toBe(true);
    const one = await search(both.accessToken, { propertyId: w.alpha.p2 });
    for (const i of one) expect(i.propertyId).toBe(w.alpha.p2);
  });

  it('ADM-02: tenant-level rows (no property) are visible to the tenant admin only, not to property-scoped staff', async () => {
    const ta = await search(TA());
    expect(ta.some((i) => i.propertyId === null)).toBe(true);
    for (const p of [w.alpha.pm, w.alpha.auditor])
      expect((await search(p.accessToken)).some((i) => i.propertyId === null)).toBe(false);
  });

  it.each([
    ['front desk', () => w.alpha.frontDesk],
    ['consumer', () => w.alpha.consumer],
  ])('ADM-02: %s has no audit permission (403)', async (_n, who) => {
    const res = await h.get('/audit-logs', who().accessToken).expect(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
    await h.get('/audit-logs/export', who().accessToken).expect(403);
  });

  it("ADM-02: unauthenticated is 401; Beta's admin never sees Alpha rows", async () => {
    await h.get('/audit-logs', null).expect(401);
    await h.get('/audit-logs/export', null).expect(401);
    const beta = await search(w.beta.admin.accessToken);
    const betaProps = new Set([w.beta.p1, w.beta.p2]);
    for (const i of beta) {
      if (i.propertyId) expect(betaProps.has(i.propertyId), i.action).toBe(true);
      expect(i.actorUserId === null || ![w.alpha.admin.userId, w.alpha.pm.userId].includes(i.actorUserId)).toBe(true);
    }
  });
});

describe('ADM-02 CSV export', () => {
  it('ADM-02: export returns text/csv with a header row and one line per record, and is itself audited (audit.log.exported)', async () => {
    const before = await search(TA());
    const res = await h.get('/audit-logs/export', TA(), { action: 'tenancy.property.' }).expect(200);
    expect(res.headers['content-type']).toMatch(/^text\/csv/);
    expect(res.headers['content-disposition']).toContain('attachment');
    expect(res.headers['content-disposition']).toContain('.csv');
    const lines = res.text.trimEnd().split('\r\n');
    expect(lines[0]).toBe(
      'occurredAt,action,entityType,entityId,actorUserId,actorKind,propertyId,ip,requestId,before,after',
    );
    const expected = before.filter((i) => i.action.startsWith('tenancy.property.')).length;
    expect(lines.length - 1).toBeGreaterThanOrEqual(expected);
    for (const l of lines.slice(1)) expect(l).toContain('tenancy.property.');
    const exported = await search(TA(), { action: 'audit.log.exported' });
    expect(exported.length).toBeGreaterThanOrEqual(1);
    expect(exported[0]?.after).toMatchObject({ rows: lines.length - 1, filters: { action: 'tenancy.property.' } });
    expect(exported[0]).toMatchObject({ actorUserId: w.alpha.admin.userId, entityType: 'audit_log' });
    const stored = await auditRows(h, `action = 'audit.log.exported' AND actor_user_id = $1`, [w.alpha.admin.userId]);
    expect(stored.length).toBe(exported.length);
  });

  it('ADM-02: export honours the same scoping as search: a property manager exports only their property; Beta is unaffected', async () => {
    const res = await h.get('/audit-logs/export', w.alpha.pm.accessToken).expect(200);
    expect(res.text).toContain(w.alpha.p1);
    expect(res.text).not.toContain(w.alpha.p2);
    expect(res.text).not.toContain(w.beta.p1);
    const log = await auditRows(h, `action = 'audit.log.exported' AND actor_user_id = $1`, [w.alpha.pm.userId]);
    expect(log).toHaveLength(1);
    expect(log[0]?.tenant_id).toBe(w.alpha.tenantId);
  });

  it('ADM-02: export validation: bad filters are 400 and an empty result is just the header', async () => {
    await h.get('/audit-logs/export', TA(), { from: 'x' }).expect(400);
    await h.get('/audit-logs/export', TA(), { actorUserId: 'x' }).expect(400);
    const none = await h.get('/audit-logs/export', TA(), { action: 'nope.nope.' }).expect(200);
    expect(none.text.trimEnd().split('\r\n')).toHaveLength(1);
  });

  it('API-01: errors from the export endpoint are JSON envelopes, not CSV', async () => {
    const res = await h.get('/audit-logs/export', w.alpha.frontDesk.accessToken).expect(403);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.headers['content-disposition']).toBeUndefined();
    expect(res.body.error.code).toBe('FORBIDDEN');
    const missing = await h.get('/audit-logs/export', null).expect(401);
    expect(missing.body.error.code).toBe('UNAUTHENTICATED');
  });
});

describe('ADM-01 append-only and partition access', () => {
  const asApp = <T>(
    fn: (q: (sql: string, params?: unknown[]) => Promise<{ rowCount: number | null; rows: unknown[] }>) => Promise<T>,
  ) =>
    withRequestTransaction(h.db.appPool, { tenantId: w.alpha.tenantId }, ({ client }) =>
      fn((sql, params) => client.query(sql, params)),
    );

  it('ADM-01: ps_app cannot UPDATE or DELETE audit rows (permission denied), nor TRUNCATE; rows are unchanged', async () => {
    const before = (await h.db.superPool.query('SELECT count(*)::int AS n FROM audit.audit_log')).rows[0].n;
    await expect(asApp((q) => q(`UPDATE audit.audit_log SET action = 'hacked.it.now'`))).rejects.toMatchObject({
      code: '42501',
    });
    await expect(asApp((q) => q(`DELETE FROM audit.audit_log`))).rejects.toMatchObject({ code: '42501' });
    await expect(asApp((q) => q(`UPDATE audit.audit_pii SET ciphertext = '\\x00'`))).rejects.toMatchObject({
      code: '42501',
    });
    await expect(asApp((q) => q(`DELETE FROM audit.audit_pii`))).rejects.toMatchObject({ code: '42501' });
    await expect(asApp((q) => q(`TRUNCATE audit.audit_log`))).rejects.toMatchObject({ code: '42501' });
    await expect(asApp((q) => q(`DELETE FROM audit.pii_subject_key`))).rejects.toMatchObject({ code: '42501' });
    expect((await h.db.superPool.query('SELECT count(*)::int AS n FROM audit.audit_log')).rows[0].n).toBe(before);
    expect(
      (await h.db.superPool.query(`SELECT count(*)::int AS n FROM audit.audit_log WHERE action = 'hacked.it.now'`))
        .rows[0].n,
    ).toBe(0);
  });

  it('ADM-01: even a privileged role cannot modify or delete audit rows: the append-only trigger rejects it for every role', async () => {
    await expect(
      h.db.superPool.query(`UPDATE audit.audit_log SET action = 'hacked.it.now' WHERE tenant_id = $1`, [
        w.alpha.tenantId,
      ]),
    ).rejects.toThrow(/append-only/);
    await expect(
      h.db.superPool.query(`DELETE FROM audit.audit_log WHERE tenant_id = $1`, [w.alpha.tenantId]),
    ).rejects.toThrow(/append-only/);
    await expect(h.db.superPool.query(`UPDATE audit.audit_pii SET idx = idx`)).rejects.toThrow(/append-only/);
  });

  it('ADM-01: ps_app cannot disable or drop the trigger, nor change the table', async () => {
    await expect(
      asApp((q) => q(`ALTER TABLE audit.audit_log DISABLE TRIGGER audit_log_append_only`)),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(asApp((q) => q(`DROP TRIGGER audit_log_append_only ON audit.audit_log`))).rejects.toMatchObject({
      code: '42501',
    });
    await expect(asApp((q) => q(`ALTER TABLE audit.audit_log DISABLE ROW LEVEL SECURITY`))).rejects.toMatchObject({
      code: '42501',
    });
  });

  it("ADM-01: ps_app cannot SELECT any partition directly (would bypass the parent's RLS); the parent is readable only for the tenant", async () => {
    const parts = await h.db.superPool.query(
      `SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid WHERE i.inhparent = 'audit.audit_log'::regclass`,
    );
    const names = parts.rows.map((r) => r.relname as string);
    expect(names).toContain('audit_log_default');
    expect(names.length).toBeGreaterThanOrEqual(4); // default + current month + 3 ahead
    for (const n of names) {
      await expect(
        asApp((q) => q(`SELECT 1 FROM audit."${n}" LIMIT 1`)),
        n,
      ).rejects.toMatchObject({ code: '42501' });
      await expect(
        asApp((q) =>
          q(
            `INSERT INTO audit."${n}" (id, actor_kind, action, entity_type, occurred_at) VALUES (gen_random_uuid(), 'system', 'x.y', 'z', now())`,
          ),
        ),
        n,
      ).rejects.toMatchObject({ code: '42501' });
    }
    const parent = await asApp((q) => q(`SELECT DISTINCT tenant_id FROM audit.audit_log`));
    expect(parent.rows).toEqual([{ tenant_id: w.alpha.tenantId }]);
  });

  it('ADM-01: ps_app can insert audit rows only for its own tenant (WITH CHECK) or platform-level rows', async () => {
    await expect(
      asApp((q) =>
        q(
          `INSERT INTO audit.audit_log (id, tenant_id, actor_kind, action, entity_type, occurred_at) VALUES (gen_random_uuid(), $1, 'system', 'x.y', 'z', now())`,
          [w.beta.tenantId],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('ADM-01: a row dated far in the future lands in the default partition: an insert can never fail for lack of a partition', async () => {
    await h.db.superPool.query(
      `INSERT INTO audit.audit_log (id, tenant_id, actor_kind, action, entity_type, occurred_at) VALUES ($1, $2, 'system', 'probe.future.row', 'probe', '2099-01-01T00:00:00Z')`,
      [h.ids.next(), w.alpha.tenantId],
    );
    const r = await h.db.superPool.query(
      `SELECT tableoid::regclass::text AS part FROM audit.audit_log WHERE action = 'probe.future.row'`,
    );
    expect(r.rows[0].part).toBe('audit.audit_log_default');
  });
});
