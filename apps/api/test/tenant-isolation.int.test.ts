import { withRequestTransaction, type RequestDbContext } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { buildWorld, type World } from './support/world';

let h: Harness;
let w: World;
const SENTINEL = '00000000-0000-0000-0000-000000000000';

interface TenantTable {
  readonly schema: string;
  readonly table: string;
  /** The column that carries the owning tenant. */
  readonly column: string;
  readonly qualified: string;
}

let tables: TenantTable[] = [];

/**
 * KNOWN GAPS (reported to the architect, not hidden): two GLOBAL identity tables carry a tenant_id column
 * but have no RLS because they are read before a tenant context exists (ADR-0004/0013): the invitation
 * token-hash lookup and the session table (its tenant_id is the session's active context). At SQL level a
 * connection with tenant A's context can read and update them for every tenant; only the identity
 * repositories restrict access. Any OTHER table appearing in this list is a release blocker.
 */
const KNOWN_GLOBAL_LOOKUPS = ['identity.invitation_token', 'identity.session'];

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  // I2: one structure node, unit type and unit per tenant, so the registry tables hold both tenants' rows.
  for (const t of [w.alpha, w.beta]) {
    const tok = t.admin.accessToken;
    await h.put(`/properties/${t.p1}/structure-levels`, tok, { levels: [{ level: 1, name: 'Tower' }] });
    await h.post(`/properties/${t.p1}/structure-nodes`, tok, { name: 'Tower A', parentId: null });
    const type = await h.post(`/properties/${t.p1}/unit-types`, tok, { name: 'Flat', kind: 'flat' });
    const unit = await h.post(`/properties/${t.p1}/units`, tok, {
      code: 'A-101',
      unitTypeId: type.body.id,
      structureNodeId: null,
    });
    // I2 residency: a member linked to that unit as primary owner, so both tenants hold member and occupancy rows.
    const member = await h.post(`/properties/${t.p1}/members`, tok, {
      name: 'Isolation Owner',
      mobile: t === w.alpha ? '+919711000001' : '+919722000001',
    });
    await h.post(`/properties/${t.p1}/units/${unit.body.id}/occupancies`, tok, {
      memberId: member.body.id,
      type: 'owner',
      startDate: '2026-01-01',
      isPrimary: true,
    });
  }
  // NFR-08: enumerate EVERY tenant table of tenancy, identity and audit from the catalogue (not a hand-kept list).
  const found = await h.db.superPool.query<{ table_schema: string; table_name: string; column_name: string }>(
    `SELECT c.table_schema, c.table_name, c.column_name
       FROM information_schema.columns c
       JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
      WHERE t.table_type = 'BASE TABLE'
        AND c.table_schema IN ('tenancy', 'identity', 'audit', 'property_registry', 'residency')
        AND c.column_name IN ('tenant_id', 'tenant_scope')
        AND NOT EXISTS (SELECT 1 FROM pg_inherits i WHERE i.inhrelid = format('%I.%I', c.table_schema, c.table_name)::regclass)
      ORDER BY 1, 2`,
  );
  tables = found.rows.map((r) => ({
    schema: r.table_schema,
    table: r.table_name,
    column: r.column_name,
    qualified: `${r.table_schema}.${r.table_name}`,
  }));
  // tenancy.tenant is the tenant itself: its id is the tenant id.
  tables.push({ schema: 'tenancy', table: 'tenant', column: 'id', qualified: 'tenancy.tenant' });
}, 240_000);
afterAll(async () => {
  await h?.close();
});

const asApp = <T>(
  ctx: RequestDbContext,
  fn: (
    q: (sql: string, params?: unknown[]) => Promise<{ rowCount: number | null; rows: Record<string, unknown>[] }>,
  ) => Promise<T>,
) => withRequestTransaction(h.db.appPool, ctx, ({ client }) => fn((sql, params) => client.query(sql, params)));
const count = async (ctx: RequestDbContext, t: TenantTable, where = 'true', params: unknown[] = []) =>
  asApp(ctx, async (q) =>
    Number((await q(`SELECT count(*)::int AS n FROM ${t.qualified} WHERE ${where}`, params)).rows[0]?.n),
  );
const superCount = async (t: TenantTable, tenantId: string) =>
  Number(
    (await h.db.superPool.query(`SELECT count(*)::int AS n FROM ${t.qualified} WHERE ${t.column} = $1`, [tenantId]))
      .rows[0]?.n,
  );

/** Tables that must hold rows of both tenants after the fixture ran (so zero visibility is not vacuous). */
const POPULATED = [
  'tenancy.tenant',
  'tenancy.property',
  'tenancy.property_module',
  'tenancy.outbox_event',
  'identity.role_assignment',
  'identity.invitation',
  'identity.outbox_event',
  'audit.audit_log',
  'audit.audit_pii',
  'audit.pii_subject_key',
  'property_registry.structure_node',
  'property_registry.unit',
  'property_registry.outbox_event',
  'residency.member',
  'residency.occupancy',
  'residency.outbox_event',
];

describe('NFR-08 the tenant tables are discovered from the catalogue', () => {
  it('NFR-08: the discovery finds the known tenant tables of tenancy, identity and audit (and any new one is tested automatically)', () => {
    const names = tables.map((t) => t.qualified);
    expect(names).toEqual(
      expect.arrayContaining([
        'tenancy.tenant',
        'tenancy.property',
        'tenancy.property_module',
        'tenancy.feature_flag',
        'tenancy.outbox_event',
        'tenancy.inbox_event',
        'tenancy.idempotency_key',
        'identity.role_assignment',
        'identity.invitation',
        'identity.invitation_token',
        'identity.outbox_event',
        'identity.inbox_event',
        'identity.idempotency_key',
        'audit.audit_log',
        'audit.audit_pii',
        'audit.pii_subject_key',
        'property_registry.structure_node',
        'property_registry.unit',
        'property_registry.parking_allotment',
        'property_registry.outbox_event',
        'residency.member',
        'residency.occupancy',
        'residency.property_setting',
        'residency.join_code',
        'residency.outbox_event',
      ]),
    );
    expect(new Set(names).size).toBe(names.length);
  });

  it('NFR-08: both tenants actually have rows in the populated tables (the isolation checks below are not vacuous)', async () => {
    for (const q of POPULATED) {
      const t = tables.find((x) => x.qualified === q) as TenantTable;
      expect(await superCount(t, w.alpha.tenantId), `${q} alpha`).toBeGreaterThan(0);
      expect(await superCount(t, w.beta.tenantId), `${q} beta`).toBeGreaterThan(0);
    }
  });

  it('NFR-08: RLS is ENABLED and FORCED on every tenant table (partitions are covered through the parent)', async () => {
    const { rows } = await h.db.superPool.query<{ rel: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      `SELECT format('%I.%I', n.nspname, c.relname) AS rel, c.relrowsecurity, c.relforcerowsecurity
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('r', 'p') AND n.nspname IN ('tenancy', 'identity', 'audit', 'property_registry', 'residency')`,
    );
    const byName = new Map(rows.map((r) => [r.rel, r]));
    const missing: string[] = [];
    for (const t of tables) {
      const r = byName.get(t.qualified);
      if (!r?.relrowsecurity || !r.relforcerowsecurity) missing.push(t.qualified);
    }
    expect(missing.sort()).toEqual([...KNOWN_GLOBAL_LOOKUPS].sort());
  });
});

describe('NFR-08 ps_app with tenant A context sees ZERO rows of tenant B in every tenant table (and vice versa)', () => {
  it('NFR-08: for every tenant table: no row of the other tenant is visible, in either direction', async () => {
    const leaks: string[] = [];
    for (const t of tables) {
      if (KNOWN_GLOBAL_LOOKUPS.includes(t.qualified)) continue;
      for (const [me, other] of [
        [w.alpha.tenantId, w.beta.tenantId],
        [w.beta.tenantId, w.alpha.tenantId],
      ] as const) {
        const ctx = { tenantId: me };
        const direct = await count(ctx, t, `${t.column} = $1`, [other]);
        const anyOther = await count(ctx, t, `${t.column} IS NOT NULL AND ${t.column} <> $1 AND ${t.column} <> $2`, [
          me,
          SENTINEL,
        ]);
        if (direct !== 0 || anyOther !== 0) leaks.push(`${t.qualified}: ${direct}/${anyOther}`);
      }
    }
    expect(leaks).toEqual([]);
  });

  it('NFR-08: each tenant sees its own rows in the populated tables', async () => {
    for (const q of POPULATED) {
      const t = tables.find((x) => x.qualified === q) as TenantTable;
      expect(await count({ tenantId: w.alpha.tenantId }, t), `${q} alpha`).toBeGreaterThan(0);
      expect(await count({ tenantId: w.beta.tenantId }, t), `${q} beta`).toBeGreaterThan(0);
    }
  });

  it('NFR-08: no tenant context at all (a plain query as ps_app) sees no tenant rows anywhere (fail closed)', async () => {
    const leaks: string[] = [];
    for (const t of tables) {
      if (KNOWN_GLOBAL_LOOKUPS.includes(t.qualified)) continue;
      const n = Number(
        (
          await h.db.appPool.query(
            `SELECT count(*)::int AS n FROM ${t.qualified} WHERE ${t.column} IS NOT NULL AND ${t.column} <> $1`,
            [SENTINEL],
          )
        ).rows[0]?.n,
      );
      if (n !== 0) leaks.push(`${t.qualified}: ${n}`);
    }
    expect(leaks).toEqual([]);
  });

  it('NFR-08: an empty or garbage tenant setting fails closed', async () => {
    const t = tables.find((x) => x.qualified === 'tenancy.property') as TenantTable;
    for (const v of ['', 'not-a-uuid']) {
      const n = await h.db.appPool.connect().then(async (c) => {
        try {
          await c.query('BEGIN');
          await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [v]);
          const r = await c
            .query(`SELECT count(*)::int AS n FROM ${t.qualified}`)
            .then((x) => Number(x.rows[0].n))
            .catch((e: { code?: string }) => e.code ?? 'error');
          await c.query('ROLLBACK');
          return r;
        } finally {
          c.release();
        }
      });
      // '' yields no rows; a malformed uuid either yields no rows or an error, never data.
      expect(n === 0 || typeof n === 'string', `value "${v}": ${n}`).toBe(true);
    }
  });

  it('NFR-08: tenant A cannot UPDATE or DELETE tenant B rows in any tenant table (0 rows affected or privilege denied)', async () => {
    const changed: string[] = [];
    for (const t of tables) {
      if (KNOWN_GLOBAL_LOOKUPS.includes(t.qualified)) continue;
      for (const sql of [
        `UPDATE ${t.qualified} SET ${t.column} = ${t.column} WHERE ${t.column} = $1`,
        `DELETE FROM ${t.qualified} WHERE ${t.column} = $1`,
      ]) {
        const n = await asApp(
          { tenantId: w.alpha.tenantId },
          async (q) => (await q(sql, [w.beta.tenantId])).rowCount ?? 0,
        ).catch((e: { code?: string }) => {
          if (e.code === '42501' || e.code === 'P0001') return 0; // privilege denied or append-only trigger
          throw e;
        });
        if (n !== 0) changed.push(`${t.qualified}: ${sql.slice(0, 20)} -> ${n}`);
      }
    }
    expect(changed).toEqual([]);
  });

  it('NFR-08: tenant A cannot INSERT rows owned by tenant B (WITH CHECK)', async () => {
    const inserts: Array<[string, string, unknown[]]> = [
      [
        'tenancy.idempotency_key',
        `INSERT INTO tenancy.idempotency_key (tenant_id, key, request_hash) VALUES ($1, 'k', 'h')`,
        [w.beta.tenantId],
      ],
      [
        'identity.idempotency_key',
        `INSERT INTO identity.idempotency_key (tenant_id, key, request_hash) VALUES ($1, 'k', 'h')`,
        [w.beta.tenantId],
      ],
      [
        'tenancy.feature_flag',
        `INSERT INTO tenancy.feature_flag (id, tenant_id, key, enabled) VALUES (gen_random_uuid(), $1, 'iam.mfa', false)`,
        [w.beta.tenantId],
      ],
      [
        'identity.role_assignment',
        `INSERT INTO identity.role_assignment (id, tenant_id, user_id, role, property_id, status) VALUES (gen_random_uuid(), $1, $2, 'AUDITOR', $3, 'active')`,
        [w.beta.tenantId, w.alpha.pm.userId, w.beta.p1],
      ],
      [
        'identity.invitation',
        `INSERT INTO identity.invitation (id, tenant_id, target_kind, target_value, role, property_ids, status, expires_at) VALUES (gen_random_uuid(), $1, 'email', 'x@example.test', 'AUDITOR', '{}', 'pending', now())`,
        [w.beta.tenantId],
      ],
      [
        'tenancy.property_module',
        `INSERT INTO tenancy.property_module (tenant_id, property_id, module_code, enabled) VALUES ($1, $2, 'x', true)`,
        [w.beta.tenantId, w.beta.p1],
      ],
      [
        'audit.audit_log',
        `INSERT INTO audit.audit_log (id, tenant_id, actor_kind, action, entity_type, occurred_at) VALUES (gen_random_uuid(), $1, 'system', 'x.y', 'z', now())`,
        [w.beta.tenantId],
      ],
    ];
    for (const [name, sql, params] of inserts) {
      await expect(
        asApp({ tenantId: w.alpha.tenantId }, (q) => q(sql, params)),
        name,
      ).rejects.toMatchObject({ code: '42501' });
    }
    // The same inserts for the tenant's OWN id are accepted (so the failures above are the policy, not the SQL).
    await asApp({ tenantId: w.alpha.tenantId }, (q) => q(inserts[0]?.[1] as string, [w.alpha.tenantId]));
  });

  it("NFR-08: a tenant cannot read another tenant's TOTALS either (no count leaks through aggregate queries)", async () => {
    const [a, b] = await Promise.all(
      [w.alpha.tenantId, w.beta.tenantId].map((id) =>
        asApp({ tenantId: id }, async (q) => (await q('SELECT count(*)::int AS n FROM tenancy.property')).rows[0]?.n),
      ),
    );
    expect(a).toBe(2);
    expect(b).toBe(2);
  });
});

describe('NFR-08 property scope and own-grant policies', () => {
  it('ADR-0004: with a property in context, tenancy.property and property_module expose only that property (RESTRICTIVE policy)', async () => {
    const ctx = { tenantId: w.alpha.tenantId, propertyId: w.alpha.p1 };
    const props = await asApp(ctx, async (q) => (await q('SELECT id FROM tenancy.property')).rows.map((r) => r.id));
    expect(props).toEqual([w.alpha.p1]);
    const mods = await asApp(ctx, async (q) =>
      (await q('SELECT DISTINCT property_id FROM tenancy.property_module')).rows.map((r) => r.property_id),
    );
    expect(mods).toEqual([w.alpha.p1]);
    // A property of another tenant in context: tenant policy still applies, nothing is visible.
    const none = await asApp(
      { tenantId: w.alpha.tenantId, propertyId: w.beta.p1 },
      async (q) => (await q('SELECT id FROM tenancy.property')).rows,
    );
    expect(none).toEqual([]);
  });

  it("ADR-0012: the own-grants policy lets a user read ONLY their own assignments across tenants, never other users' rows of that tenant", async () => {
    const ctx = { tenantId: w.alpha.tenantId, userId: w.beta.pm.userId };
    const rows = await asApp(
      ctx,
      async (q) => (await q('SELECT user_id, tenant_id FROM identity.role_assignment')).rows,
    );
    const foreign = rows.filter((r) => r.tenant_id === w.beta.tenantId);
    expect(foreign.length).toBe(1);
    expect(foreign.every((r) => r.user_id === w.beta.pm.userId)).toBe(true);
    // ... plus everything of the context tenant (Alpha) as usual.
    expect(rows.filter((r) => r.tenant_id === w.alpha.tenantId).length).toBeGreaterThan(5);
    // Without a user in context, a tenant sees only its own rows.
    const plain = await asApp(
      { tenantId: w.alpha.tenantId },
      async (q) => (await q('SELECT tenant_id FROM identity.role_assignment')).rows,
    );
    expect(new Set(plain.map((r) => r.tenant_id))).toEqual(new Set([w.alpha.tenantId]));
  });

  it('ADR-0012: platform scope reads tenant, property and assignment counts (SELECT only) and nothing else of any tenant', async () => {
    const ctx: RequestDbContext = { tenantId: null, scope: 'platform' };
    const n = async (q: (s: string) => Promise<{ rows: Record<string, unknown>[] }>, table: string) =>
      Number((await q(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]?.n);
    await asApp(ctx, async (q) => {
      expect(await n(q, 'tenancy.tenant')).toBeGreaterThanOrEqual(2);
      expect(await n(q, 'tenancy.property')).toBeGreaterThanOrEqual(4);
      expect(await n(q, 'identity.role_assignment')).toBeGreaterThan(10);
      // Not exposed to the platform scope:
      for (const t of [
        'identity.invitation',
        'tenancy.property_module',
        'tenancy.outbox_event',
        'identity.outbox_event',
        'tenancy.idempotency_key',
      ]) {
        expect(await n(q, t), t).toBe(0);
      }
      expect(
        Number((await q(`SELECT count(*)::int AS n FROM audit.audit_log WHERE tenant_id IS NOT NULL`)).rows[0]?.n),
      ).toBe(0);
      return null;
    });
  });

  it('ADR-0012: platform scope is read-only: no UPDATE/INSERT/DELETE on tenants, properties or assignments', async () => {
    for (const sql of [
      `UPDATE tenancy.tenant SET legal_name = 'x'`,
      `UPDATE tenancy.property SET name = 'x'`,
      `UPDATE identity.role_assignment SET status = 'revoked'`,
    ]) {
      const n = await asApp({ tenantId: null, scope: 'platform' }, async (q) => (await q(sql)).rowCount ?? 0);
      expect(n, sql).toBe(0);
    }
    await expect(
      asApp({ tenantId: null, scope: 'platform' }, (q) => q(`DELETE FROM tenancy.property`)),
    ).rejects.toMatchObject({ code: '42501' });
    const still = await h.db.superPool.query(`SELECT count(*)::int AS n FROM tenancy.property WHERE name = 'x'`);
    expect(still.rows[0].n).toBe(0);
  });

  it('ADR-0012: the platform scope never reaches into feature flag overrides or audit rows of tenants', async () => {
    await h
      .put('/platform/feature-flags', w.platformToken, { key: 'iam.mfa', enabled: false, tenantId: w.beta.tenantId })
      .expect(200);
    const rows = await asApp(
      { tenantId: w.alpha.tenantId },
      async (q) => (await q('SELECT tenant_id, key FROM tenancy.feature_flag')).rows,
    );
    expect(rows.every((r) => r.tenant_id === null || r.tenant_id === w.alpha.tenantId)).toBe(true);
    expect(rows.some((r) => r.tenant_id === w.beta.tenantId)).toBe(false);
    await h
      .put('/platform/feature-flags', w.platformToken, { key: 'iam.mfa', enabled: null, tenantId: w.beta.tenantId })
      .expect(200);
  });
});

describe('NFR-08 application level: the same isolation through the API', () => {
  it('NFR-08: every list endpoint of Alpha excludes Beta data (properties, users, invitations, audit)', async () => {
    const betaIds = new Set([
      w.beta.tenantId,
      w.beta.p1,
      w.beta.p2,
      w.beta.admin.userId,
      w.beta.pm.userId,
      w.beta.consumer.userId,
    ]);
    const bodies = await Promise.all([
      h.get('/properties', w.alpha.admin.accessToken, { limit: 200 }),
      h.get('/tenant/users', w.alpha.admin.accessToken, { limit: 200, includeConsumers: 'true' }),
      h.get('/tenant/invitations', w.alpha.admin.accessToken, { limit: 200 }),
      h.get('/audit-logs', w.alpha.admin.accessToken, { limit: 200 }),
      h.get('/tenant', w.alpha.admin.accessToken),
      h.get('/tenant/usage', w.alpha.admin.accessToken),
    ]);
    for (const b of bodies) {
      expect(b.status).toBe(200);
      const text = JSON.stringify(b.body);
      for (const id of betaIds) {
        // Alpha's own denial rows may mention Beta ids only if Alpha attempted access; none in this fixture.
        expect(text.includes(id), `leak of ${id}`).toBe(false);
      }
    }
  });
});
