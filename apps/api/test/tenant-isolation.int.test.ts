import { seedPlatformTemplates } from '@propsquare/infrastructure-communications';
import { withRequestTransaction, type RequestDbContext } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { buildWorld, createStaff, login, switchTo, type World } from './support/world';
import { bookingChargeHead, putAmenityWrite } from './support/amenity';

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

/** The schemas the suite covered through I6 (OQ-344: each stays covered). */
const I6_SCHEMAS = ['tenancy', 'identity', 'audit', 'property_registry', 'residency', 'bookings', 'receivables'];
/** OQ-344 (R5): the schemas the suite enumerates. */
let ISOLATION_SCHEMAS: string[] = I6_SCHEMAS;

/**
 * NFR-08 (I2): every table of the registry and residency schemas that the API can fill holds rows of BOTH tenants, so the
 * zero-visibility checks below are not vacuous for parking, entitlements, draws, join codes, join requests, settings
 * and family invitations either.
 */
async function seedRegistryAndResidency(t: World['alpha']) {
  const tok = t.admin.accessToken;
  const ok = (res: { status: number; body: unknown }, status: number | number[], what: string) => {
    const want = Array.isArray(status) ? status : [status];
    if (!want.includes(res.status)) throw new Error(`seed ${what}: ${res.status} ${JSON.stringify(res.body)}`);
    return res.body as Record<string, unknown> & { id: string };
  };
  ok(
    await h.put(`/properties/${t.p1}/structure-levels`, tok, {
      levels: [
        { level: 1, name: 'Tower' },
        { level: 2, name: 'Floor' },
      ],
    }),
    200,
    'levels',
  );
  const tower = (
    (await h.get(`/properties/${t.p1}/structure-nodes`, tok, { level: 1 })).body.items as Array<{ id: string }>
  )[0] as { id: string };
  const basement = ok(
    await h.post(`/properties/${t.p1}/structure-nodes`, tok, { name: 'B1', parentId: tower.id, floorLabel: 'B1' }),
    201,
    'basement',
  );
  const floor = ok(
    await h.post(`/properties/${t.p1}/structure-nodes`, tok, { name: '2', parentId: tower.id, floorLabel: '2' }),
    201,
    'floor',
  );
  const types = (await h.get(`/properties/${t.p1}/unit-types`, tok)).body.items as Array<{ id: string }>;
  const flatTypeId = (types[0] as { id: string }).id;
  const parkType = ok(
    await h.post(`/properties/${t.p1}/unit-types`, tok, { name: 'Parking', kind: 'parking' }),
    201,
    'park type',
  );
  const flatA = ok(
    await h.post(`/properties/${t.p1}/units`, tok, {
      code: 'A-201',
      unitTypeId: flatTypeId,
      structureNodeId: floor.id,
    }),
    201,
    'flat',
  );
  ok(
    await h.post(`/properties/${t.p1}/parking/spaces/generate`, tok, {
      mode: 'apply',
      towerNodeIds: [tower.id],
      levels: 'B1..B1',
      unitTypeId: parkType.id,
      pattern: 'P-{floor}{nn}',
      positionsPerLevel: 2,
    }),
    200,
    'spaces',
  );
  const spaces = (await h.get(`/properties/${t.p1}/parking/spaces`, tok)).body.items as Array<{ unitId: string }>;
  ok(
    await h.put(`/properties/${t.p1}/parking/entitlements`, tok, {
      entitlements: [
        { scope: 'unit_type', scopeId: flatTypeId, spaces: 1, requiresAccessible: false, requiresEv: false },
      ],
    }),
    200,
    'entitlements',
  );
  ok(await h.post(`/properties/${t.p1}/parking/draws`, tok, { towerIds: [tower.id], seed: 7 }), 201, 'draw');
  ok(
    await h.post(`/properties/${t.p1}/parking/allotments`, tok, {
      spaceUnitId: (spaces[0] as { unitId: string }).unitId,
      unitId: flatA.id,
    }),
    201,
    'allotment',
  );
  expect(basement.id).toBeTruthy();
  // Residency: settings, a join code, a join request approved into a primary owner who then invites family.
  ok(
    await h.patch(`/properties/${t.p1}/residency-settings`, tok, { familyInvitesRequireApproval: false }),
    200,
    'settings',
  );
  const code = ok(await h.post(`/properties/${t.p1}/join-code`, tok, {}), 200, 'join code').code as string;
  const resident = await createStaff(h, tok, 'CONSUMER', [t.p1], 'iso-resident');
  const flatB = ok(
    await h.post(`/properties/${t.p1}/units`, tok, { code: 'A-301', unitTypeId: flatTypeId, structureNodeId: null }),
    201,
    'flat b',
  );
  const pending = ok(
    await h.post('/join-requests', resident.accessToken, {
      code,
      name: 'Isolation Resident',
      unitCode: 'A-301',
      mobile: t === w.alpha ? '+919711000002' : '+919722000002',
    }),
    201,
    'join request',
  );
  // A second, still pending request keeps the join_request table holding a pending row for each tenant.
  const waiting = await createStaff(h, tok, 'CONSUMER', [t.p1], 'iso-waiting');
  ok(
    await h.post('/join-requests', waiting.accessToken, {
      code,
      name: 'Isolation Waiting',
      mobile: t === w.alpha ? '+919711000003' : '+919722000003',
    }),
    201,
    'second join request',
  );
  ok(
    await h.post(`/properties/${t.p1}/join-requests/${pending.id}/approve`, tok, {
      version: 1,
      occupancyType: 'owner',
    }),
    200,
    'approve',
  );
  const signed = await login(h, resident.email);
  const residentToken = await switchTo(h, signed.accessToken, { tenantId: t.tenantId, propertyId: t.p1 });
  ok(
    await h.post(`/me/units/${flatB.id}/family-invitations`, residentToken, {
      name: 'Isolation Family',
      mobile: t === w.alpha ? '+919711000004' : '+919722000004',
    }),
    201,
    'family invitation',
  );
}

/**
 * I4 (NFR-08): receivables rows for one tenant, through the API where the API writes them (entity, settings) and
 * through the owner for the ledger, lots and applications, which no endpoint writes yet.
 */
async function seedReceivables(t: World['alpha']) {
  const tok = t.admin.accessToken;
  const body = {
    legalName: `${t.name} Trust`,
    taxRegistration: `29ABCDE${String((t.tenantId.charCodeAt(0) % 9000) + 1000).padStart(4, '0')}F1Z5`,
    bank: {
      accountHolderName: `${t.name} Trust`,
      accountNumber: '123456789012',
      ifsc: 'TEST0001234',
      bankName: 'Synthetic Test Bank',
    },
  };
  const created = await h.req('post', `/properties/${t.p1}/collecting-entities`, {
    token: tok,
    body,
    headers: { 'Idempotency-Key': `seed-${t.tenantId}-entity-000001` },
  });
  if (created.status !== 201) throw new Error(`seed entity: ${created.status} ${JSON.stringify(created.body)}`);
  const issuer = created.body.id as string;
  const settings = await h.patch(`/properties/${t.p1}/billing-settings`, tok, { version: 1, batchSize: 50 });
  if (settings.status !== 200) throw new Error(`seed settings: ${settings.status} ${JSON.stringify(settings.body)}`);
  const account = h.ids.next();
  const lot = h.ids.next();
  await h.db.superPool.query(
    `INSERT INTO receivables.billable_account (id, tenant_id, property_id, unit_id, balance_minor, advance_balance_minor)
     VALUES ($1,$2,$3,$4,0,0)`,
    [account, t.tenantId, t.p1, h.ids.next()],
  );
  await h.db.superPool.query(
    `INSERT INTO receivables.ledger_entry (id, tenant_id, property_id, account_id, seq, business_date, entry_type, balance_delta, advance_delta,
       balance_after, advance_after, ref_type, ref_id)
     VALUES ($1,$2,$3,$4,1,'2026-04-01','opening_advance',0,500,0,500,'opening',$5)`,
    [h.ids.next(), t.tenantId, t.p1, account, h.ids.next()],
  );
  await h.db.superPool.query(
    `INSERT INTO receivables.advance_credit (id, tenant_id, property_id, account_id, credit_on, original_minor, origin, ref_type, ref_id)
     VALUES ($1,$2,$3,$4,'2026-04-01',500,'opening_advance','opening',$5)`,
    [lot, t.tenantId, t.p1, account, h.ids.next()],
  );
  // M4: an application names an invoice of its own account (a draft is enough for the key).
  const invoice = h.ids.next();
  await h.db.superPool.query(
    `INSERT INTO receivables.invoice (id, tenant_id, property_id, account_id, collecting_entity_id, entity_legal_name, source, status,
       subtotal_minor, tax_minor, round_off_minor, total_minor, amount_paid_minor, previous_balance_minor)
     VALUES ($1,$2,$3,$4,$5,'Synthetic Test Trust','ad_hoc','draft',0,0,0,0,0,0)`,
    [invoice, t.tenantId, t.p1, account, issuer],
  );
  await h.db.superPool.query(
    `INSERT INTO receivables.credit_application (id, tenant_id, property_id, account_id, lot_id, invoice_id, amount_minor)
     VALUES ($1,$2,$3,$4,$5,$6,100)`,
    [h.ids.next(), t.tenantId, t.p1, account, lot, invoice],
  );
}

/**
 * NFR-08 (I3): the bookings schema holds rows of BOTH tenants: amenities, hours, blackouts, prices, policy and settings
 * through the API, and booking and reminder rows written with the owner connection (the booking core is slice 3).
 */
async function seedBookings(t: World['alpha']) {
  const tok = t.admin.accessToken;
  const amenity = await h.post(`/properties/${t.p1}/amenities`, tok, {
    name: 'Isolation Court',
    category: 'Sports court',
    mode: 'exclusive',
  });
  if (amenity.status !== 201) throw new Error(`seed amenity: ${amenity.status} ${JSON.stringify(amenity.body)}`);
  const id = amenity.body.id as string;
  await h.post(`/properties/${t.p1}/amenities`, tok, {
    name: 'Isolation Pool',
    category: 'Pool',
    mode: 'shared',
    capacity: 10,
  });
  await putAmenityWrite(h, `/properties/${t.p1}/amenities/${id}/schedule`, tok, {
    windows: [{ weekday: 1, opens: '06:00', closes: '09:00' }],
  });
  await h.post(`/properties/${t.p1}/amenities/${id}/blackouts`, tok, {
    startsAt: '2030-01-01T04:00:00Z',
    endsAt: '2030-01-01T05:00:00Z',
    reason: 'Isolation',
  });
  await putAmenityWrite(h, `/properties/${t.p1}/amenities/${id}/price-rules`, tok, {
    basis: 'per_slot',
    standard: '50000',
    chargeHeadId: await bookingChargeHead(h, t.p1, tok),
  });
  await putAmenityWrite(h, `/properties/${t.p1}/amenities/${id}/cancellation-policy`, tok, {
    tiers: [
      { hoursBefore: 24, refundPercent: 100 },
      { hoursBefore: 0, refundPercent: 0 },
    ],
  });
  await h.patch(`/properties/${t.p1}/booking-settings`, tok, { version: 0, graceMinutes: 20 });
  const bookingId = h.ids.next();
  await h.db.superPool.query(
    `INSERT INTO bookings.booking (id, tenant_id, property_id, amenity_id, member_id, starts_at, ends_at, blocked_during,
                                   head_count, exclusive, status, created_by_kind, version)
     VALUES ($1, $2, $3, $4, $5, '2030-01-01T04:30:00Z', '2030-01-01T05:30:00Z',
             tstzrange('2030-01-01T04:30:00Z', '2030-01-01T05:30:00Z', '[)'), 1, true, 'confirmed', 'staff', 1)`,
    [bookingId, t.tenantId, t.p1, id, h.ids.next()],
  );
  await h.db.superPool.query(
    `INSERT INTO bookings.booking_reminder (id, tenant_id, property_id, booking_id, offset_hours, due_at)
     VALUES ($1, $2, $3, $4, 24, '2030-01-01T04:30:00Z')`,
    [h.ids.next(), t.tenantId, t.p1, bookingId],
  );
}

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
    await seedRegistryAndResidency(t);
    await seedBookings(t);
    await seedReceivables(t);
  }
  // OQ-344 (R5): the schemas come from pg_namespace: every application schema, minus the system schemas, platform and the
  // migration bookkeeping (no tenant table), so a new context schema is covered without editing this suite.
  const schemas = await h.db.superPool.query<{ nspname: string }>(
    `SELECT nspname FROM pg_namespace
      WHERE nspname NOT LIKE 'pg\\_%' AND nspname NOT IN ('information_schema', 'public', 'platform', 'ps_migrations')`,
  );
  ISOLATION_SCHEMAS = schemas.rows.map((r) => r.nspname).sort();
  // NFR-08: enumerate EVERY tenant table of tenancy, identity and audit from the catalogue (not a hand-kept list).
  const found = await h.db.superPool.query<{ table_schema: string; table_name: string; column_name: string }>(
    `SELECT c.table_schema, c.table_name, c.column_name
       FROM information_schema.columns c
       JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
      WHERE t.table_type = 'BASE TABLE'
        AND c.table_schema = ANY($1::text[])
        AND c.column_name IN ('tenant_id', 'tenant_scope')
        AND NOT EXISTS (SELECT 1 FROM pg_inherits i WHERE i.inhrelid = format('%I.%I', c.table_schema, c.table_name)::regclass)
      ORDER BY 1, 2`,
    [ISOLATION_SCHEMAS],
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

/**
 * I7 slice 1 (COM-05, OQ-344, NFR-08): the platform default templates (tenant NULL, readable by every tenant) and one property
 * override per tenant, so communications.notification_template holds rows of both tenants before the catalogue-wide checks run.
 * Runs after the fixture above (top-level hooks run in order).
 */
const TEMPLATE_OVERRIDES = new Map<string, string>();
beforeAll(async () => {
  await seedPlatformTemplates(h.db.appPool, { ids: h.ids, clock: h.clock });
  for (const t of [w.alpha, w.beta]) {
    const items = (
      await h.get(`/properties/${t.p1}/notification-templates`, t.admin.accessToken, {
        templateKey: 'booking.confirmed',
        channel: 'email',
      })
    ).body.items as Array<{ id: string; version: number }>;
    const def = items[0];
    if (!def) throw new Error(`seed template ${t.name}: no default`);
    const res = await h.put(`/properties/${t.p1}/notification-templates/${def.id}`, t.admin.accessToken, {
      version: def.version,
      body: `Isolation override of ${t.name} for {{recipient.name}}`,
    });
    if (res.status !== 200) throw new Error(`seed template ${t.name}: ${res.status} ${JSON.stringify(res.body)}`);
    TEMPLATE_OVERRIDES.set(t.tenantId, res.body.id as string);
  }
}, 120_000);

/**
 * I7 slice 2 (COM-06, COM-08, BR-COM-06, NFR-08): rows of both tenants in the preference, consent, channel-setting and usage
 * tables before the catalogue-wide checks run. Preferences, consent and settings through the API; usage counters and alert
 * markers (written only by metering) as the superuser. Runs after the fixtures above.
 */
const SLICE2_TABLES = [
  'communications.notification_preference',
  'communications.channel_consent',
  'communications.property_channel_setting',
  'communications.usage_counter',
  'communications.usage_alert',
];
beforeAll(async () => {
  for (const t of [w.alpha, w.beta]) {
    const prefs = await h.put('/me/notification-preferences', t.admin.accessToken, {
      version: 0,
      changes: [{ type: 'announcement', channel: 'email', enabled: false }],
      whatsappConsent: 'grant',
    });
    if (prefs.status !== 200) throw new Error(`seed prefs ${t.name}: ${prefs.status} ${JSON.stringify(prefs.body)}`);
    const settings = await h.put(`/properties/${t.p1}/communication-settings`, t.admin.accessToken, {
      version: 0,
      enabledChannels: ['in_app', 'email', 'whatsapp'],
    });
    if (settings.status !== 200) throw new Error(`seed settings ${t.name}: ${settings.status}`);
    await h.db.superPool.query(
      `INSERT INTO communications.usage_counter (id, tenant_id, usage_month, channel, count) VALUES ($1, $2, '2026-01', 'email', 3)`,
      [h.ids.next(), t.tenantId],
    );
    await h.db.superPool.query(
      `INSERT INTO communications.usage_alert (id, tenant_id, usage_month, limit_count, total_at_alert, alerted_at)
       VALUES ($1, $2, '2026-01', 3, 3, now())`,
      [h.ids.next(), t.tenantId],
    );
  }
}, 120_000);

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
  'property_registry.structure_level',
  'property_registry.structure_node',
  'property_registry.unit_type',
  'property_registry.unit',
  'property_registry.parking_space',
  'property_registry.parking_serving_tag',
  'property_registry.parking_entitlement',
  'property_registry.parking_allotment_run',
  'property_registry.parking_allotment',
  'property_registry.outbox_event',
  'residency.member',
  'residency.occupancy',
  'residency.property_setting',
  'residency.join_code',
  'residency.join_request',
  'residency.family_invitation',
  'residency.outbox_event',
  'bookings.amenity',
  'bookings.amenity_schedule',
  'bookings.amenity_blackout',
  'bookings.amenity_price_rule',
  'bookings.cancellation_policy',
  'bookings.booking',
  'bookings.booking_reminder',
  'bookings.property_setting',
  'receivables.collecting_entity',
  'receivables.property_billing',
  'receivables.number_series',
  'receivables.billable_account',
  'receivables.ledger_entry',
  'receivables.advance_credit',
  'receivables.credit_application',
  'receivables.outbox_event',
];

describe('@isolation NFR-08 the tenant tables are discovered from the catalogue', () => {
  it('OQ-344: the suite covers every application schema in pg_namespace (all but system schemas and platform)', async () => {
    const { rows } = await h.db.superPool.query<{ nspname: string }>(
      `SELECT nspname FROM pg_namespace
        WHERE nspname NOT LIKE 'pg\\_%' AND nspname NOT IN ('information_schema', 'public', 'platform', 'ps_migrations')`,
    );
    const inDatabase = rows.map((r) => r.nspname).sort();
    expect(inDatabase).toEqual(expect.arrayContaining([...I6_SCHEMAS, 'communications']));
    expect([...ISOLATION_SCHEMAS].sort()).toEqual(inDatabase);
    expect(ISOLATION_SCHEMAS).toEqual(expect.arrayContaining([...I6_SCHEMAS, 'communications']));
  });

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
        'receivables.collecting_entity',
        'receivables.property_billing',
        'receivables.number_series',
        'receivables.billable_account',
        'receivables.ledger_entry',
        'receivables.advance_credit',
        'receivables.credit_application',
        'receivables.outbox_event',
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
        WHERE c.relkind IN ('r', 'p') AND n.nspname = ANY($1::text[])`,
      [ISOLATION_SCHEMAS],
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

describe('@isolation NFR-08 ps_app with tenant A context sees ZERO rows of tenant B in every tenant table (and vice versa)', () => {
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

describe('@isolation NFR-08 property scope and own-grant policies', () => {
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

describe('@isolation NFR-08 application level: the same isolation through the API', () => {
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

describe('@isolation NFR-08 / ADR-0004 property scope on the I2 schemas (RESTRICTIVE policy)', () => {
  const PROPERTY_SCOPED = [
    'property_registry.structure_level',
    'property_registry.structure_node',
    'property_registry.unit_type',
    'property_registry.unit',
    'property_registry.parking_space',
    'property_registry.parking_serving_tag',
    'property_registry.parking_entitlement',
    'property_registry.parking_allotment_run',
    'property_registry.parking_allotment',
    'residency.member',
    'residency.occupancy',
    'residency.property_setting',
    'residency.join_code',
    'residency.join_request',
    'residency.family_invitation',
    'bookings.amenity',
    'bookings.amenity_schedule',
    'bookings.amenity_blackout',
    'bookings.amenity_price_rule',
    'bookings.cancellation_policy',
    'bookings.booking',
    'bookings.booking_reminder',
    'bookings.property_setting',
    'receivables.collecting_entity',
    'receivables.property_billing',
    'receivables.number_series',
    'receivables.billable_account',
    'receivables.ledger_entry',
    'receivables.advance_credit',
    'receivables.credit_application',
  ];

  it('NFR-08: the property_scope policy exists and is RESTRICTIVE on every property-scoped registry and residency table', async () => {
    const { rows } = await h.db.superPool.query<{ rel: string; permissive: string }>(
      `SELECT format('%I.%I', schemaname, tablename) AS rel, permissive FROM pg_policies
        WHERE policyname = 'property_scope' AND schemaname = ANY($1::text[])`,
      [ISOLATION_SCHEMAS],
    );
    const byTable = new Map(rows.map((r) => [r.rel, r.permissive]));
    for (const t of PROPERTY_SCOPED) expect(byTable.get(t), t).toBe('RESTRICTIVE');
  });

  it('NFR-08: with a property in context, the tenant sees only that property rows; another property of the tenant sees none; another tenant property sees none', async () => {
    const leaks: string[] = [];
    for (const tenant of [w.alpha, w.beta]) {
      const other = tenant === w.alpha ? w.beta : w.alpha;
      for (const qualified of PROPERTY_SCOPED) {
        const own = await asApp({ tenantId: tenant.tenantId, propertyId: tenant.p1 }, async (q) =>
          (await q(`SELECT DISTINCT property_id FROM ${qualified}`)).rows.map((r) => r.property_id),
        );
        if (own.length === 0) leaks.push(`${qualified}: expected seeded rows for ${tenant.name}`);
        if (own.some((id) => id !== tenant.p1))
          leaks.push(`${qualified}: ${tenant.name} p1 context sees ${own.join(',')}`);
        for (const wrong of [tenant.p2, other.p1]) {
          const n = await asApp({ tenantId: tenant.tenantId, propertyId: wrong }, async (q) =>
            Number((await q(`SELECT count(*)::int AS n FROM ${qualified}`)).rows[0]?.n),
          );
          if (n !== 0) leaks.push(`${qualified}: ${tenant.name} with property ${wrong} sees ${n}`);
        }
      }
    }
    expect(leaks).toEqual([]);
  });

  it('NFR-08: the join-code lookup holds rows of both tenants, yet the runtime role reads none of them (only the definer function answers)', async () => {
    const lookup = tables.find((x) => x.qualified === 'residency.join_code_lookup') as TenantTable;
    expect(await superCount(lookup, w.alpha.tenantId)).toBeGreaterThan(0);
    expect(await superCount(lookup, w.beta.tenantId)).toBeGreaterThan(0);
    for (const tenant of [w.alpha, w.beta]) expect(await count({ tenantId: tenant.tenantId }, lookup)).toBe(0);
  });

  it('NFR-08: a property-scoped transaction cannot write a row for another property of the same tenant (WITH CHECK)', async () => {
    await expect(
      asApp({ tenantId: w.alpha.tenantId, propertyId: w.alpha.p1 }, (q) =>
        q(
          `INSERT INTO property_registry.unit_type (id, tenant_id, property_id, name, kind, version)
           VALUES (gen_random_uuid(), $1, $2, 'Smuggled', 'flat', 1)`,
          [w.alpha.tenantId, w.alpha.p2],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });
});

describe('@isolation NFR-08 I3 booking endpoints: other tenants and other properties get 404', () => {
  // A syntactically valid booking body. The access check runs before any record is read, so these do not need fixtures.
  const probe = (propertyId: string) => ({
    amenityId: '0195f3a0-0000-7000-8000-000000000123',
    startsAt: ['2030-01-07T03:30:00Z'],
    headCount: 1,
    acceptedTermsHash: 'a'.repeat(64),
    memberId: '0195f3a0-0000-7000-8000-000000000456',
    unitId: '0195f3a0-0000-7000-8000-000000000789',
    propertyId,
  });

  it('NFR-08: beta staff cannot book, list or read in an alpha property (404 and no rows)', async () => {
    const key = '0195f3a0-0000-7000-8000-0000000000aa';
    const booked = await h.req('post', `/properties/${w.alpha.p1}/bookings`, {
      token: w.beta.frontDesk.accessToken,
      body: probe(w.alpha.p1),
      headers: { 'Idempotency-Key': key },
    });
    expect(booked.status).toBe(404);
    expect((await h.get(`/properties/${w.alpha.p1}/bookings`, w.beta.frontDesk.accessToken)).status).toBe(404);
    expect(
      (
        await h.get(
          `/properties/${w.alpha.p1}/bookings/0195f3a0-0000-7000-8000-0000000000bb`,
          w.beta.frontDesk.accessToken,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await h.get(
          `/properties/${w.alpha.p1}/amenities/0195f3a0-0000-7000-8000-0000000000cc/availability`,
          w.beta.frontDesk.accessToken,
          { from: '2030-01-07', to: '2030-01-07' },
        )
      ).status,
    ).toBe(404);
  });

  it('NFR-08: a manager of another property of the same tenant cannot book or list in Green Meadows (404)', async () => {
    const booked = await h.req('post', `/properties/${w.alpha.p1}/bookings`, {
      token: w.alpha.pm2.accessToken,
      body: probe(w.alpha.p1),
      headers: { 'Idempotency-Key': '0195f3a0-0000-7000-8000-0000000000dd' },
    });
    expect(booked.status).toBe(404);
    expect((await h.get(`/properties/${w.alpha.p1}/bookings`, w.alpha.pm2.accessToken)).status).toBe(404);
  });

  it('NFR-08: a beta consumer cannot list alpha bookings through /me (404)', async () => {
    expect((await h.get('/me/bookings', w.beta.consumer.accessToken, { propertyId: w.alpha.p1 })).status).toBe(404);
  });
});

describe('@isolation NFR-08 I3 lifecycle endpoints: other tenants and other properties get 404 NOT_FOUND', () => {
  // The record ids are syntactically valid and do not exist: the access check runs before any record is read.
  const BOOKING = '0195f3a0-0000-7000-8000-0000000000bb';
  const AMENITY = '0195f3a0-0000-7000-8000-000000000123';
  const KEY = '0195f3a0-0000-7000-8000-0000000000ee';
  const expectNotFound = (res: { status: number; body: unknown }) => {
    expect(res.status).toBe(404);
    expect((res.body as { error: { code: string } }).error.code).toBe('NOT_FOUND');
  };

  it('NFR-08: beta staff cannot approve, reject, cancel, check in, complete, no-show or close in an alpha property (404)', async () => {
    const token = w.beta.frontDesk.accessToken;
    const base = `/properties/${w.alpha.p1}`;
    expectNotFound(await h.req('post', `${base}/bookings/${BOOKING}/approve`, { token, body: { version: 1 } }));
    expectNotFound(
      await h.req('post', `${base}/bookings/${BOOKING}/reject`, { token, body: { version: 1, reason: 'x' } }),
    );
    expectNotFound(
      await h.req('post', `${base}/bookings/${BOOKING}/cancel`, {
        token,
        body: { version: 1, reason: 'x' },
        headers: { 'Idempotency-Key': KEY },
      }),
    );
    expectNotFound(await h.req('post', `${base}/bookings/${BOOKING}/check-in`, { token, body: { version: 1 } }));
    expectNotFound(await h.req('post', `${base}/bookings/${BOOKING}/complete`, { token, body: { version: 1 } }));
    expectNotFound(await h.req('post', `${base}/bookings/${BOOKING}/no-show`, { token, body: { version: 1 } }));
    expectNotFound(
      await h.req('post', `${base}/amenities/${AMENITY}/closures`, {
        token: w.beta.pm.accessToken,
        body: { startsAt: '2030-01-07T03:30:00Z', endsAt: '2030-01-07T04:30:00Z', reason: 'x' },
        headers: { 'Idempotency-Key': KEY },
      }),
    );
  });

  it('NFR-08: a manager of another property of the same tenant cannot cancel or close in Green Meadows (404)', async () => {
    const token = w.alpha.pm2.accessToken;
    expectNotFound(
      await h.req('post', `/properties/${w.alpha.p1}/bookings/${BOOKING}/cancel`, {
        token,
        body: { version: 1, reason: 'x' },
        headers: { 'Idempotency-Key': KEY },
      }),
    );
    expectNotFound(
      await h.req('post', `/properties/${w.alpha.p1}/amenities/${AMENITY}/closures`, {
        token,
        body: { startsAt: '2030-01-07T03:30:00Z', endsAt: '2030-01-07T04:30:00Z', reason: 'x' },
        headers: { 'Idempotency-Key': KEY },
      }),
    );
  });

  it('NFR-08: a beta consumer cannot cancel an alpha booking through the property route (404)', async () => {
    expectNotFound(
      await h.req('post', `/properties/${w.alpha.p1}/bookings/${BOOKING}/cancel`, {
        token: w.beta.consumer.accessToken,
        body: { version: 1, reason: 'x' },
        headers: { 'Idempotency-Key': KEY },
      }),
    );
  });
});

describe('@isolation NFR-08 I3 amenity photo endpoints: other tenants and other properties get 404', () => {
  // Syntactically valid ids that do not exist: the access check runs before any record is read.
  const AMENITY = '0195f3a0-0000-7000-8000-000000000123';
  const PHOTO = '0195f3a0-0000-7000-8000-0000000000ff';
  const expectNotFound = (res: { status: number; body: unknown }) => {
    expect(res.status).toBe(404);
    expect((res.body as { error: { code: string } }).error.code).toBe('NOT_FOUND');
  };

  it('NFR-08: beta staff cannot request, confirm, order or download alpha photos (404)', async () => {
    const token = w.beta.pm.accessToken;
    const base = `/properties/${w.alpha.p1}/amenities/${AMENITY}/photos`;
    expectNotFound(await h.req('post', `${base}/upload-url`, { token, body: { contentType: 'image/png' } }));
    expectNotFound(
      await h.req('post', `${base}/${PHOTO}/confirm`, { token, body: { version: 1, contentType: 'image/png' } }),
    );
    expectNotFound(await h.req('put', base, { token, body: { photos: [], version: 1 } }));
    expectNotFound(await h.req('get', `${base}/${PHOTO}/download-url`, { token }));
  });

  it('NFR-08: a manager of another property of the same tenant cannot request an upload link in Green Meadows (404)', async () => {
    expectNotFound(
      await h.req('post', `/properties/${w.alpha.p1}/amenities/${AMENITY}/photos/upload-url`, {
        token: w.alpha.pm2.accessToken,
        body: { contentType: 'image/jpeg' },
      }),
    );
  });
});

describe('@isolation NFR-08 I7 notification templates: platform defaults are shared, overrides never cross tenants or properties', () => {
  const table = 'communications.notification_template';

  it('NFR-08: both tenants hold override rows; each sees the platform defaults and only its own overrides', async () => {
    for (const t of [w.alpha, w.beta]) {
      const other = t === w.alpha ? w.beta : w.alpha;
      const own = Number(
        (await h.db.superPool.query(`SELECT count(*)::int AS n FROM ${table} WHERE tenant_id = $1`, [t.tenantId]))
          .rows[0]?.n,
      );
      expect(own, t.name).toBeGreaterThan(0);
      const seen = await asApp({ tenantId: t.tenantId }, async (q) =>
        (await q(`SELECT DISTINCT tenant_id FROM ${table}`)).rows.map((r) => r.tenant_id),
      );
      expect(seen.sort()).toEqual([t.tenantId, null].sort());
      expect(seen).not.toContain(other.tenantId);
    }
  });

  it('NFR-08: with another property of the tenant in context, the p1 override is invisible (the defaults remain)', async () => {
    const id = TEMPLATE_OVERRIDES.get(w.alpha.tenantId) as string;
    const n = await asApp({ tenantId: w.alpha.tenantId, propertyId: w.alpha.p2 }, async (q) =>
      Number((await q(`SELECT count(*)::int AS n FROM ${table} WHERE id = $1`, [id])).rows[0]?.n),
    );
    expect(n).toBe(0);
  });

  it('NFR-08: a tenant cannot write a platform default (insert refused, update touches nothing)', async () => {
    await expect(
      asApp({ tenantId: w.alpha.tenantId }, (q) =>
        q(
          `INSERT INTO ${table} (id, template_key, channel, subject, body) VALUES (gen_random_uuid(), 'booking.confirmed', 'email', 's', 'b')`,
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });
    const n = await asApp(
      { tenantId: w.alpha.tenantId },
      async (q) => (await q(`UPDATE ${table} SET body = 'x' WHERE tenant_id IS NULL`)).rowCount ?? 0,
    );
    expect(n).toBe(0);
  });

  it("NFR-08: beta staff get 404 for alpha's template list and for alpha's override through any path", async () => {
    const id = TEMPLATE_OVERRIDES.get(w.alpha.tenantId) as string;
    const list = await h.get(`/properties/${w.alpha.p1}/notification-templates`, w.beta.admin.accessToken);
    expect([list.status, list.body.error.code]).toEqual([404, 'NOT_FOUND']);
    for (const path of [`/properties/${w.beta.p1}`, `/properties/${w.alpha.p1}`]) {
      const put = await h.put(`${path}/notification-templates/${id}`, w.beta.admin.accessToken, {
        version: 1,
        body: 'x',
      });
      expect(put.status, path).toBe(404);
      const preview = await h.post(`${path}/notification-templates/${id}/preview`, w.beta.admin.accessToken, {});
      expect(preview.status, path).toBe(404);
    }
  });
});

describe('@isolation NFR-08 I7 slice 2: preferences, consent, channel settings and usage never cross tenants or properties', () => {
  it('NFR-08: both tenants hold rows in every slice 2 table and each sees only its own', async () => {
    for (const q of SLICE2_TABLES) {
      const t = tables.find((x) => x.qualified === q) as TenantTable;
      expect(t, q).toBeDefined();
      for (const [me, other] of [
        [w.alpha.tenantId, w.beta.tenantId],
        [w.beta.tenantId, w.alpha.tenantId],
      ] as const) {
        expect(await superCount(t, me), `${q} stored`).toBeGreaterThan(0);
        expect(await count({ tenantId: me }, t), `${q} own`).toBeGreaterThan(0);
        expect(await count({ tenantId: me }, t, `${t.column} = $1`, [other]), `${q} other`).toBe(0);
      }
    }
  });

  it('NFR-08: with p2 in context, the p1 channel setting is invisible', async () => {
    const n = await asApp({ tenantId: w.alpha.tenantId, propertyId: w.alpha.p2 }, async (q) =>
      Number(
        (
          await q(`SELECT count(*)::int AS n FROM communications.property_channel_setting WHERE property_id = $1`, [
            w.alpha.p1,
          ])
        ).rows[0]?.n,
      ),
    );
    expect(n).toBe(0);
  });

  it("NFR-08: beta's admin gets 404 for alpha's communication settings; usage and preferences answer the caller's own tenant", async () => {
    const res = await h.get(`/properties/${w.alpha.p1}/communication-settings`, w.beta.admin.accessToken);
    expect(res.status).toBe(404);
    const usage = await h.get('/tenant/notification-usage', w.beta.admin.accessToken, { usageMonth: '2026-01' });
    expect(usage.body).toMatchObject({ total: 3, byChannel: [{ channel: 'email', count: 3 }] });
  });
});
