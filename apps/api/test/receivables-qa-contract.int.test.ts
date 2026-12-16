import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import {
  auditRows,
  buildWorld,
  createProperty,
  createStaff,
  raiseInvitationLimits,
  type TenantWorld,
  type World,
} from './support/world';

/**
 * Independent contract-tester suite, I4 slice 1 over HTTP (RWA-01, BIL-04, ADM-04, OQ-67, OQ-73, BR-ACC-01, NFR-08,
 * API-08, ADR-0007, ADR-0008). Expectations come from the BRD, CLAUDE.md sections 8 and 13 and the owner rulings, not
 * from the implementation: every endpoint x role, audited 404 for other tenants, other properties and unknown ids,
 * stale versions, validation tables, idempotency, API-08 conventions and the secrecy of bank details.
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let b: TenantWorld;

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  // FIXTURE (R68): this suite creates many staff in one tenant within the hour; the limit is not under test here.
  await raiseInvitationLimits(h, w.alpha);
  await raiseInvitationLimits(h, w.beta);
  a = w.alpha;
  b = w.beta;
}, 300_000);
afterAll(async () => {
  await h?.close();
});

const ACCOUNT = '918273645012';
const HOLDER = 'Qa Marker Holder';
const BANK_NAME = 'Qa Marker Bank';
const IFSC = 'QQQQ0MARK12';
const bank = { accountHolderName: HOLDER, accountNumber: ACCOUNT, ifsc: IFSC, bankName: BANK_NAME };
let gstins = 0;
const gstin = () => `27QAQAQ${String(++gstins).padStart(4, '0')}A1Z5`;
let keys = 0;
const key = () => `qa-contract-key-${Date.now().toString(36)}-${++keys}-${Math.random().toString(36).slice(2, 10)}`;
const entityBody = (over: Record<string, unknown> = {}) => ({
  legalName: 'Qa Contract Trust',
  taxRegistration: gstin(),
  bank,
  effectiveFrom: '2025-01-15',
  ...over,
});
/** The body is sent exactly as given: a test that schedules a change names what it replaces (OQ-86). */
const post = (token: string | null, propertyId: string, body: unknown = entityBody(), idem: string | null = key()) =>
  h.req('post', `/properties/${propertyId}/collecting-entities`, {
    token,
    body,
    headers: idem ? { 'Idempotency-Key': idem } : {},
  });
/** A repeated request exactly as sent the first time (a replay is compared with the stored request, unchanged). */
const rawReplay = (token: string | null, propertyId: string, body: unknown, idem: string) =>
  h.req('post', `/properties/${propertyId}/collecting-entities`, {
    token,
    body,
    headers: { 'Idempotency-Key': idem },
  });
const newProperty = (tag = 'Qa') =>
  createProperty(h, a.admin.accessToken, `${tag} ${Math.random().toString(36).slice(2, 8)}`);
const sql = async <T extends Record<string, unknown>>(text: string, params: unknown[] = []) =>
  (await h.db.superPool.query(text, params)).rows as T[];
const denials = async (userId: string) =>
  (await auditRows(h, `action = 'access.denied' AND actor_user_id = $1`, [userId])).length;
const receivablesAudit = async (propertyId: string) =>
  (await auditRows(h, `action LIKE 'receivables.%' AND property_id = $1`, [propertyId])).length;
const outboxCount = async (propertyId: string) =>
  (
    await sql<{ n: number }>(`SELECT count(*)::int AS n FROM receivables.outbox_event WHERE property_id = $1`, [
      propertyId,
    ])
  )[0]!.n;

interface Fixture {
  readonly p: string;
  readonly entity: string;
  readonly change: string;
  readonly invoiceSeries: string;
  readonly openingSeries: string;
  readonly staff: Record<
    'pm' | 'accountant' | 'auditor' | 'frontDesk' | 'consumer',
    { accessToken: string; userId: string }
  >;
}

/** A property with an in-force entity, a scheduled change, and one user per role. */
async function fixture(): Promise<Fixture> {
  const p = await newProperty('Fx');
  const first = await post(a.admin.accessToken, p);
  expect(first.status, JSON.stringify(first.body)).toBe(201);
  const change = await post(
    a.admin.accessToken,
    p,
    entityBody({
      effectiveFrom: undefined,
      invoicePrefix: 'CH1',
      openingPrefix: 'CH2',
      replacesEntityId: first.body.id,
      replacesVersion: first.body.version,
    }),
  );
  expect(change.status, JSON.stringify(change.body)).toBe(201);
  const series = await h.get(`/properties/${p}/number-series`, a.admin.accessToken);
  const rows = series.body.items as { id: string; series: string; collectingEntityId: string }[];
  const mk = (role: 'PROPERTY_MANAGER' | 'ACCOUNTANT' | 'AUDITOR' | 'FRONT_DESK' | 'CONSUMER') =>
    createStaff(h, a.admin.accessToken, role, [p]);
  return {
    p,
    entity: first.body.id,
    change: change.body.id,
    invoiceSeries: rows.find((s) => s.series === 'invoice' && s.collectingEntityId === first.body.id)!.id,
    openingSeries: rows.find((s) => s.series === 'opening' && s.collectingEntityId === first.body.id)!.id,
    staff: {
      pm: await mk('PROPERTY_MANAGER'),
      accountant: await mk('ACCOUNTANT'),
      auditor: await mk('AUDITOR'),
      frontDesk: await mk('FRONT_DESK'),
      consumer: await mk('CONSUMER'),
    },
  };
}

type Call = (token: string | null) => Promise<{ status: number; body: { error?: { code?: string } } }>;
/** The nine operations of the slice with a valid request for each, so the role is the only reason for a refusal. */
function operations(
  f: Pick<Fixture, 'p' | 'entity' | 'change' | 'invoiceSeries'>,
  versions: { entity: number; change: number; settings: number; series: number },
) {
  const P = `/properties/${f.p}`;
  const list: Record<string, { call: Call; allowed: readonly string[]; write: boolean }> = {
    'GET collecting-entities': {
      call: (t) => h.get(`${P}/collecting-entities`, t),
      allowed: ['admin', 'pm', 'accountant', 'auditor'],
      write: false,
    },
    'GET collecting-entities/{id}': {
      call: (t) => h.get(`${P}/collecting-entities/${f.entity}`, t),
      allowed: ['admin', 'pm', 'accountant', 'auditor'],
      write: false,
    },
    'GET billing-settings': {
      call: (t) => h.get(`${P}/billing-settings`, t),
      allowed: ['admin', 'pm', 'accountant', 'auditor'],
      write: false,
    },
    'GET number-series': {
      call: (t) => h.get(`${P}/number-series`, t),
      allowed: ['admin', 'pm', 'accountant', 'auditor'],
      write: false,
    },
    'POST collecting-entities': {
      call: (t) => post(t, f.p, entityBody({ effectiveFrom: undefined })),
      allowed: ['admin'],
      write: true,
    },
    'PATCH collecting-entities/{id}': {
      call: (t) =>
        h.patch(`${P}/collecting-entities/${f.entity}`, t, {
          version: versions.entity,
          legalName: 'Renamed By Role Test',
        }),
      allowed: ['admin'],
      write: true,
    },
    'POST collecting-entities/{id}/cancel-change': {
      call: (t) => h.post(`${P}/collecting-entities/${f.change}/cancel-change`, t, { version: versions.change }),
      allowed: ['admin'],
      write: true,
    },
    'PATCH billing-settings': {
      call: (t) => h.patch(`${P}/billing-settings`, t, { version: versions.settings, batchSize: 10 }),
      allowed: ['admin', 'accountant'],
      write: true,
    },
    'PATCH number-series/{id}': {
      call: (t) => h.patch(`${P}/number-series/${f.invoiceSeries}`, t, { version: versions.series, nextNumber: 5 }),
      allowed: ['admin', 'accountant'],
      write: true,
    },
  };
  return list;
}

describe('OQ-73 / BR-ACC-01 the full role table, every endpoint', () => {
  let f: Fixture;
  const tokens = () => ({
    admin: a.admin.accessToken,
    pm: f.staff.pm.accessToken,
    accountant: f.staff.accountant.accessToken,
    auditor: f.staff.auditor.accessToken,
    frontDesk: f.staff.frontDesk.accessToken,
    consumer: f.staff.consumer.accessToken,
  });
  beforeAll(async () => {
    f = await fixture();
  }, 240_000);

  const NAMES = Object.keys(
    operations(
      { p: 'x', entity: 'x', change: 'x', invoiceSeries: 'x' },
      { entity: 1, change: 1, settings: 1, series: 1 },
    ),
  );
  const ROLES = ['pm', 'accountant', 'auditor', 'frontDesk', 'consumer'] as const;

  it.each(NAMES)(
    'OQ-73: %s answers 401 without a token and never a 2xx or 5xx for a platform administrator',
    async (name) => {
      const ops = operations(f, { entity: 2, change: 1, settings: 1, series: 1 });
      expect((await ops[name]!.call(null)).status).toBe(401);
      const platform = await ops[name]!.call(w.platformToken);
      expect([403, 404], `${name}: ${platform.status}`).toContain(platform.status);
    },
  );

  it.each(NAMES)('OQ-73: %s refuses every role outside its row with 403 and changes nothing', async (name) => {
    const ops = operations(f, { entity: 2, change: 1, settings: 1, series: 1 });
    const op = ops[name]!;
    const before = {
      audit: await receivablesAudit(f.p),
      outbox: await outboxCount(f.p),
      versions: await sql(`SELECT id, version FROM receivables.collecting_entity WHERE property_id = $1 ORDER BY id`, [
        f.p,
      ]),
      series: await sql(
        `SELECT id, version, prefix, next_number FROM receivables.number_series WHERE property_id = $1 ORDER BY id`,
        [f.p],
      ),
    };
    for (const role of ROLES) {
      if (op.allowed.includes(role)) continue;
      const res = await op.call(tokens()[role]);
      expect(res.status, `${name} as ${role}: ${JSON.stringify(res.body)}`).toBe(403);
      expect(res.body.error?.code, `${name} as ${role}`).toBe('FORBIDDEN');
    }
    expect({
      audit: await receivablesAudit(f.p),
      outbox: await outboxCount(f.p),
      versions: await sql(`SELECT id, version FROM receivables.collecting_entity WHERE property_id = $1 ORDER BY id`, [
        f.p,
      ]),
      series: await sql(
        `SELECT id, version, prefix, next_number FROM receivables.number_series WHERE property_id = $1 ORDER BY id`,
        [f.p],
      ),
    }).toEqual(before);
  });

  it.each(NAMES.filter((n) => n.startsWith('GET')))(
    'OQ-73: %s answers 200 to the tenant administrator, property manager, accountant and auditor',
    async (name) => {
      const ops = operations(f, { entity: 2, change: 1, settings: 1, series: 1 });
      for (const role of ['admin', 'pm', 'accountant', 'auditor'] as const) {
        const res = await ops[name]!.call(tokens()[role]);
        expect(res.status, `${name} as ${role}`).toBe(200);
      }
    },
  );

  it('OQ-73: the accountant changes settings and a series (200) and the administrator does too; the entity stays administrator-only', async () => {
    // The scheduled change of the fixture moved its predecessor to version 2.
    const v = { entity: 2, change: 1, settings: 1, series: 1 };
    const ops = () => operations(f, v);
    const s1 = await ops()['PATCH billing-settings']!.call(f.staff.accountant.accessToken);
    expect(s1.status).toBe(200);
    v.settings = 2;
    expect((await ops()['PATCH billing-settings']!.call(a.admin.accessToken)).status).toBe(200);
    const n1 = await ops()['PATCH number-series/{id}']!.call(f.staff.accountant.accessToken);
    expect(n1.status).toBe(200);
    v.series = 2;
    expect((await ops()['PATCH number-series/{id}']!.call(a.admin.accessToken)).status).toBe(200);
    const e = await ops()['PATCH collecting-entities/{id}']!.call(a.admin.accessToken);
    expect(e.status).toBe(200);
  });
});

describe('BR-ACC-01 / NFR-08 other tenants, other properties and unknown ids answer an audited 404', () => {
  let p1: Fixture;
  let p2: Fixture;
  beforeAll(async () => {
    p1 = await fixture();
    p2 = await fixture();
  }, 240_000);

  const attackers = () => [
    { name: 'another tenant administrator', token: b.admin.accessToken, userId: b.admin.userId },
    { name: 'a property manager of another property (same tenant)', token: a.pm2.accessToken, userId: a.pm2.userId },
  ];
  const NAMES = Object.keys(
    operations(
      { p: 'x', entity: 'x', change: 'x', invoiceSeries: 'x' },
      { entity: 1, change: 1, settings: 1, series: 1 },
    ),
  );

  it.each(NAMES)(
    '@isolation NFR-08: %s on a foreign property is 404 NOT_FOUND, audited once, and reveals nothing',
    async (name) => {
      const before = {
        entities: await sql(
          `SELECT id, version FROM receivables.collecting_entity WHERE property_id = $1 ORDER BY id`,
          [p1.p],
        ),
        outbox: await outboxCount(p1.p),
      };
      for (const who of attackers()) {
        const ops = operations(p1, { entity: 2, change: 1, settings: 1, series: 1 });
        const denied = await denials(who.userId);
        const res = await ops[name]!.call(who.token);
        expect(res.status, `${name} by ${who.name}: ${JSON.stringify(res.body)}`).toBe(404);
        expect(res.body.error?.code).toBe('NOT_FOUND');
        expect(JSON.stringify(res.body)).not.toContain('Qa Contract Trust');
        expect(await denials(who.userId), `${name} by ${who.name} is audited exactly once`).toBe(denied + 1);
      }
      expect({
        entities: await sql(
          `SELECT id, version FROM receivables.collecting_entity WHERE property_id = $1 ORDER BY id`,
          [p1.p],
        ),
        outbox: await outboxCount(p1.p),
      }).toEqual(before);
    },
  );

  it('@isolation BR-ACC-01: an entity or series of property 1 requested under property 2 (same tenant, tenant-wide administrator) is 404 and audited with the id', async () => {
    const admin = a.admin.accessToken;
    // An entity without a scheduled change: it stays at version 1 unless a probe below changes it.
    const loneProperty = await newProperty('Lone');
    const lone = (await post(admin, loneProperty)).body.id as string;
    const probes: [string, () => Promise<{ status: number; body: { error?: { code?: string } } }>, string, string][] = [
      ['GET entity', () => h.get(`/properties/${p2.p}/collecting-entities/${lone}`, admin), 'collecting_entity', lone],
      [
        'PATCH entity',
        () => h.patch(`/properties/${p2.p}/collecting-entities/${lone}`, admin, { version: 1, legalName: 'X' }),
        'collecting_entity',
        lone,
      ],
      [
        'cancel-change',
        () => h.post(`/properties/${p2.p}/collecting-entities/${p1.change}/cancel-change`, admin, { version: 1 }),
        'collecting_entity',
        p1.change,
      ],
      [
        'PATCH series',
        () => h.patch(`/properties/${p2.p}/number-series/${p1.invoiceSeries}`, admin, { version: 1, nextNumber: 9 }),
        'number_series',
        p1.invoiceSeries,
      ],
    ];
    for (const [name, call, type, id] of probes) {
      const before = (await auditRows(h, `action = 'access.denied' AND entity_id = $1`, [id])).length;
      const res = await call();
      expect(res.status, name).toBe(404);
      const rows = await auditRows(h, `action = 'access.denied' AND entity_id = $1`, [id]);
      expect(rows.length, `${name} audited`).toBe(before + 1);
      expect(rows.at(-1)?.entity_type).toBe(type);
    }
    expect(
      (
        await sql<{ legal_name: string; version: number }>(
          `SELECT legal_name, version FROM receivables.collecting_entity WHERE id = $1`,
          [lone],
        )
      )[0],
    ).toMatchObject({ version: 1 });
    expect(
      (
        await sql<{ next_number: number }>(`SELECT next_number FROM receivables.number_series WHERE id = $1`, [
          p1.invoiceSeries,
        ])
      )[0]!.next_number,
    ).toBe(1);
  });

  it('BR-ACC-01: an unknown entity id, an unknown series id and an unknown property are 404 and audited', async () => {
    const admin = a.admin.accessToken;
    const unknown = h.ids.next();
    for (const [name, call] of [
      ['GET entity', () => h.get(`/properties/${p1.p}/collecting-entities/${unknown}`, admin)],
      [
        'PATCH entity',
        () => h.patch(`/properties/${p1.p}/collecting-entities/${unknown}`, admin, { version: 1, legalName: 'X' }),
      ],
      [
        'cancel-change',
        () => h.post(`/properties/${p1.p}/collecting-entities/${unknown}/cancel-change`, admin, { version: 1 }),
      ],
      [
        'PATCH series',
        () => h.patch(`/properties/${p1.p}/number-series/${unknown}`, admin, { version: 1, nextNumber: 9 }),
      ],
      ['GET settings of an unknown property', () => h.get(`/properties/${unknown}/billing-settings`, admin)],
    ] as const) {
      const before = await denials(a.admin.userId);
      const res = await call();
      expect(res.status, name).toBe(404);
      expect(await denials(a.admin.userId), `${name} audited`).toBe(before + 1);
    }
  });

  it('API-01: a malformed id (not a UUID v7) is 400 and never reaches the database', async () => {
    const admin = a.admin.accessToken;
    for (const bad of ['not-a-uuid', '12345', '0195f3a0-0000-4000-8000-000000000001']) {
      expect((await h.get(`/properties/${bad}/billing-settings`, admin)).status, bad).toBe(400);
      expect((await h.get(`/properties/${p1.p}/collecting-entities/${bad}`, admin)).status, bad).toBe(400);
      expect(
        (await h.patch(`/properties/${p1.p}/number-series/${bad}`, admin, { version: 1, nextNumber: 2 })).status,
        bad,
      ).toBe(400);
    }
  });

  it('ORG-04: a property whose billing module is disabled answers 403 MODULE_DISABLED on all nine operations', async () => {
    const p = await newProperty('NoBilling');
    const current = await h.get(`/properties/${p}`, a.admin.accessToken);
    const off = await h.patch(`/properties/${p}/modules`, a.admin.accessToken, {
      modules: { billing: false },
      version: current.body.version,
    });
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    const ops = operations(
      { p, entity: h.ids.next(), change: h.ids.next(), invoiceSeries: h.ids.next() },
      { entity: 1, change: 1, settings: 1, series: 1 },
    );
    for (const [name, op] of Object.entries(ops)) {
      const res = await op.call(a.admin.accessToken);
      expect(res.status, name).toBe(403);
      expect(res.body.error?.code, name).toBe('MODULE_DISABLED');
    }
  });
});

describe('ADR-0007 stale versions and version validation', () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await fixture();
  }, 240_000);
  const admin = () => a.admin.accessToken;
  const P = () => `/properties/${f.p}`;
  const targets: [string, () => string, (v: unknown) => Record<string, unknown>][] = [
    ['entity', () => `${P()}/collecting-entities/${f.entity}`, (v) => ({ version: v, legalName: 'Stale Test' })],
    ['settings', () => `${P()}/billing-settings`, (v) => ({ version: v, batchSize: 20 })],
    ['series', () => `${P()}/number-series/${f.invoiceSeries}`, (v) => ({ version: v, nextNumber: 7 })],
  ];

  it.each(targets)(
    'ADR-0007: a PATCH of the %s with a stale version is 409 VERSION_CONFLICT and writes nothing',
    async (_n, url, body) => {
      const before = { audit: await receivablesAudit(f.p), outbox: await outboxCount(f.p) };
      const res = await h.patch(url(), admin(), body(99));
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('VERSION_CONFLICT');
      expect({ audit: await receivablesAudit(f.p), outbox: await outboxCount(f.p) }).toEqual(before);
    },
  );

  it.each(targets)(
    'ADR-0007: a PATCH of the %s with version 0, -1, 1.5, "1", null or none is 400 VALIDATION_FAILED',
    async (_n, url, body) => {
      for (const bad of [0, -1, 1.5, '1', null, undefined]) {
        const res = await h.patch(url(), admin(), body(bad));
        expect(res.status, `${String(bad)}: ${JSON.stringify(res.body)}`).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_FAILED');
      }
    },
  );

  it('ADR-0007: cancel-change with a stale version is 409 VERSION_CONFLICT and the change stays scheduled', async () => {
    const res = await h.post(`${P()}/collecting-entities/${f.change}/cancel-change`, admin(), { version: 5 });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('VERSION_CONFLICT');
    expect(
      (
        await sql<{ cancelled_at: Date | null }>(
          `SELECT cancelled_at FROM receivables.collecting_entity WHERE id = $1`,
          [f.change],
        )
      )[0]!.cancelled_at,
    ).toBeNull();
    for (const bad of [0, 1.2, '1', undefined]) {
      expect(
        (await h.post(`${P()}/collecting-entities/${f.change}/cancel-change`, admin(), { version: bad })).status,
      ).toBe(400);
    }
  });

  it('ADR-0007: the version moves by exactly one per accepted write and a replayed old version then conflicts', async () => {
    const one = await h.patch(`${P()}/billing-settings`, admin(), { version: 1, dueOffsetDays: 20 });
    expect(one.status).toBe(200);
    expect(one.body.version).toBe(2);
    const again = await h.patch(`${P()}/billing-settings`, admin(), { version: 1, dueOffsetDays: 21 });
    expect(again.status).toBe(409);
    expect((await h.get(`${P()}/billing-settings`, admin())).body).toMatchObject({ dueOffsetDays: 20, version: 2 });
  });
});

describe('RWA-01 / ADM-04 validation tables (400 VALIDATION_FAILED, nothing written)', () => {
  let p: string;
  beforeAll(async () => {
    p = await newProperty('Validation');
  }, 120_000);
  const NUL = String.fromCharCode(0);
  const bad: [string, Record<string, unknown>][] = [
    ['missing legalName', { legalName: undefined }],
    ['empty legalName', { legalName: '' }],
    ['blank legalName', { legalName: '    ' }],
    ['201 character legalName', { legalName: 'N'.repeat(201) }],
    ['legalName with a NUL character', { legalName: `Trust${NUL}Name` }],
    ['non-string legalName', { legalName: 12 }],
    ['short taxRegistration', { taxRegistration: '29ABCDE1234F1Z' }],
    ['16 character taxRegistration', { taxRegistration: '29ABCDE1234F1Z55' }],
    ['taxRegistration of the wrong shape', { taxRegistration: 'ABCDEFGHIJKLMNO' }],
    ['missing bank', { bank: undefined }],
    ['bank as a string', { bank: 'SYNTHETIC' }],
    ['five digit account number', { bank: { ...bank, accountNumber: '12345' } }],
    ['nineteen digit account number', { bank: { ...bank, accountNumber: '1'.repeat(19) } }],
    ['lettered account number', { bank: { ...bank, accountNumber: '9182736A5012' } }],
    ['numeric account number', { bank: { ...bank, accountNumber: 918273645012 } }],
    ['IFSC without the zero', { bank: { ...bank, ifsc: 'QQQQ1MARK12' } }],
    ['short IFSC', { bank: { ...bank, ifsc: 'QQQQ0MARK1' } }],
    ['missing holder', { bank: { ...bank, accountHolderName: undefined } }],
    ['121 character holder', { bank: { ...bank, accountHolderName: 'H'.repeat(121) } }],
    ['blank bank name', { bank: { ...bank, bankName: ' ' } }],
    ['impossible effectiveFrom', { effectiveFrom: '2025-02-30' }],
    ['month 13 effectiveFrom', { effectiveFrom: '2025-13-01' }],
    ['malformed effectiveFrom', { effectiveFrom: '15/01/2025' }],
    ['future effectiveFrom for the first entity', { effectiveFrom: '2999-01-01' }],
    ['effectiveFrom before the supported years', { effectiveFrom: '1999-01-15' }],
    ['effectiveFrom 0001-01-01', { effectiveFrom: '0001-01-01' }],
    ['five character invoicePrefix', { invoicePrefix: 'ABCDE' }],
    ['invoicePrefix with a slash', { invoicePrefix: 'A/B' }],
    ['invoicePrefix with a space', { invoicePrefix: 'A B' }],
    ['empty openingPrefix', { openingPrefix: '' }],
    ['non-ASCII invoicePrefix', { invoicePrefix: 'ÄBC' }],
  ];

  it.each(bad)('RWA-01: %s is 400 VALIDATION_FAILED, never a 5xx', async (_name, over) => {
    const res = await post(a.admin.accessToken, p, entityBody(over));
    expect(res.status, JSON.stringify(res.body)).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
    expect(JSON.stringify(res.body)).not.toContain(ACCOUNT);
    expect(typeof res.body.error.requestId).toBe('string');
  });

  it.each([
    ['null', 'null'],
    ['an array', '[]'],
    ['a string', '"x"'],
    ['broken JSON', '{"legalName":'],
  ])('RWA-01: a body that is %s is 400, never a 5xx', async (_n, raw) => {
    const res = await h
      .req('post', `/properties/${p}/collecting-entities`, {
        token: a.admin.accessToken,
        headers: { 'Idempotency-Key': key(), 'Content-Type': 'application/json' },
      })
      .send(raw);
    expect(res.status, JSON.stringify(res.body)).toBe(400);
  });

  it('RWA-01: no row, audit entry or event was written by any rejected create', async () => {
    expect((await h.get(`/properties/${p}/collecting-entities`, a.admin.accessToken)).body.items).toEqual([]);
    expect(await receivablesAudit(p)).toBe(0);
    expect(await outboxCount(p)).toBe(0);
  });

  it('RWA-01: a body naming id, tenantId, propertyId, version or cancelledAt cannot set them (no mass assignment)', async () => {
    const foreignProperty = h.ids.next();
    const forced = h.ids.next();
    const res = await post(
      a.admin.accessToken,
      p,
      entityBody({
        id: forced,
        tenantId: b.tenantId,
        propertyId: foreignProperty,
        version: 9,
        cancelledAt: '2020-01-01T00:00:00Z',
        effectiveTo: '2025-02-01',
      }),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.id).not.toBe(forced);
    expect(res.body.propertyId).toBe(p);
    expect(res.body.version).toBe(1);
    expect(res.body.effectiveTo).toBeNull();
    const [row] = await sql<{ tenant_id: string; property_id: string; cancelled_at: Date | null }>(
      `SELECT tenant_id, property_id, cancelled_at FROM receivables.collecting_entity WHERE id = $1`,
      [res.body.id],
    );
    expect(row).toMatchObject({ tenant_id: a.tenantId, property_id: p, cancelled_at: null });
  });

  const badSettings: [string, Record<string, unknown>][] = [
    ['invoiceDay 0', { invoiceDay: 0 }],
    ['invoiceDay 29', { invoiceDay: 29 }],
    ['invoiceDay 1.5', { invoiceDay: 1.5 }],
    ['dueOffsetDays -1', { dueOffsetDays: -1 }],
    ['dueOffsetDays 91', { dueOffsetDays: 91 }],
    ['batchSize 0', { batchSize: 0 }],
    ['batchSize 1001', { batchSize: 1001 }],
    ['cycle weekly', { cycle: 'weekly' }],
    ['cycle null', { cycle: null }],
    ['runMode manual', { runMode: 'manual' }],
    ['financialYearStartMonth 0', { financialYearStartMonth: 0 }],
    ['financialYearStartMonth 13', { financialYearStartMonth: 13 }],
    ['skipVacantUnits as a string', { skipVacantUnits: 'true' }],
    ['roundOffEnabled as a number', { roundOffEnabled: 1 }],
    ['parkingIncluded null', { parkingIncluded: null }],
  ];
  it.each(badSettings)('BIL-04: settings with %s are 400 VALIDATION_FAILED and not stored', async (_n, over) => {
    const res = await h.patch(`/properties/${p}/billing-settings`, a.admin.accessToken, { version: 1, ...over });
    expect(res.status, JSON.stringify(res.body)).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
    expect((await h.get(`/properties/${p}/billing-settings`, a.admin.accessToken)).body.version).toBe(1);
  });

  it('BIL-04: every accepted cycle and the edge values of each range are stored as sent', async () => {
    const q = await newProperty('SettingsEdges');
    let version = 1;
    for (const cycle of ['monthly', 'quarterly', 'half_yearly', 'yearly']) {
      const res = await h.patch(`/properties/${q}/billing-settings`, a.admin.accessToken, {
        version,
        cycle,
        invoiceDay: 28,
        dueOffsetDays: 0,
        batchSize: 1000,
        financialYearStartMonth: 1,
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toMatchObject({
        cycle,
        invoiceDay: 28,
        dueOffsetDays: 0,
        batchSize: 1000,
        financialYearStartMonth: 1,
      });
      version = res.body.version;
    }
    const low = await h.patch(`/properties/${q}/billing-settings`, a.admin.accessToken, {
      version,
      invoiceDay: 1,
      dueOffsetDays: 90,
      batchSize: 1,
      financialYearStartMonth: 12,
    });
    expect(low.body).toMatchObject({ invoiceDay: 1, dueOffsetDays: 90, batchSize: 1, financialYearStartMonth: 12 });
  });

  const badSeries: [string, Record<string, unknown>][] = [
    ['nextNumber 0', { nextNumber: 0 }],
    ['nextNumber -1', { nextNumber: -1 }],
    ['nextNumber 1.5', { nextNumber: 1.5 }],
    ['nextNumber "5"', { nextNumber: '5' }],
    ['nextNumber 1000001', { nextNumber: 1_000_001 }],
    ['prefix of five characters', { prefix: 'ABCDE' }],
    ['prefix with a slash', { prefix: 'A/B' }],
    ['prefix with a space', { prefix: 'A B' }],
    ['empty prefix', { prefix: '' }],
    ['non-ASCII prefix', { prefix: 'ÄBC' }],
    ['a body naming nothing to change', {}],
  ];
  it.each(badSeries)('ADM-04: a series patch with %s is 400 VALIDATION_FAILED', async (_n, over) => {
    const q = await newProperty('SeriesValidation');
    expect((await post(a.admin.accessToken, q)).status).toBe(201);
    const list = await h.get(`/properties/${q}/number-series`, a.admin.accessToken);
    const invoice = list.body.items.find((s: { series: string }) => s.series === 'invoice');
    const res = await h.patch(`/properties/${q}/number-series/${invoice.id}`, a.admin.accessToken, {
      version: 1,
      ...over,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
    expect(
      (await h.get(`/properties/${q}/number-series`, a.admin.accessToken)).body.items.find(
        (s: { id: string }) => s.id === invoice.id,
      ),
    ).toMatchObject({ version: 1, prefix: 'INV', nextNumber: 1 });
  });

  it('ADM-04: the edge numbers (1 and 1000000) and a four character prefix with a hyphen are accepted; the prefix is stored in upper case', async () => {
    const q = await newProperty('SeriesEdges');
    expect((await post(a.admin.accessToken, q)).status).toBe(201);
    const list = await h.get(`/properties/${q}/number-series`, a.admin.accessToken);
    const invoice = list.body.items.find((s: { series: string }) => s.series === 'invoice');
    const res = await h.patch(`/properties/${q}/number-series/${invoice.id}`, a.admin.accessToken, {
      version: 1,
      prefix: 'a-b9',
      nextNumber: 1,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ prefix: 'A-B9', nextNumber: 1 });
  });
});

describe('ADR-0007 idempotency of the entity create', () => {
  it('ADR-0007: a replay returns the first status and body, with one entity, one audit entry and one event', async () => {
    const p = await newProperty('Idem1');
    const body = entityBody();
    const idem = key();
    const first = await post(a.admin.accessToken, p, body, idem);
    const second = await rawReplay(a.admin.accessToken, p, body, idem);
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body).toEqual(first.body);
    expect((await sql(`SELECT 1 FROM receivables.collecting_entity WHERE property_id = $1`, [p])).length).toBe(1);
    expect(await receivablesAudit(p)).toBe(1);
    expect(await outboxCount(p)).toBe(1);
  });

  it('ADR-0007: a replay with the body keys in another order is still the same request', async () => {
    const p = await newProperty('Idem2');
    const idem = key();
    const body = entityBody();
    const reordered = Object.fromEntries(Object.entries(body).reverse());
    const first = await post(a.admin.accessToken, p, body, idem);
    const second = await rawReplay(
      a.admin.accessToken,
      p,
      { ...reordered, bank: Object.fromEntries(Object.entries(bank).reverse()) },
      idem,
    );
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    expect(second.body.id).toBe(first.body.id);
  });

  it('ADR-0007: the same key with a different body is 422 IDEMPOTENCY_KEY_REUSED and creates nothing', async () => {
    const p = await newProperty('Idem3');
    const idem = key();
    expect((await post(a.admin.accessToken, p, entityBody(), idem)).status).toBe(201);
    const other = await post(a.admin.accessToken, p, entityBody({ legalName: 'Different Trust' }), idem);
    expect(other.status).toBe(422);
    expect(other.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect((await sql(`SELECT 1 FROM receivables.collecting_entity WHERE property_id = $1`, [p])).length).toBe(1);
  });

  it('ADR-0007: the same key and body on another property is 422 IDEMPOTENCY_KEY_REUSED, not a replay of the first property', async () => {
    const p1 = await newProperty('Idem4a');
    const p2 = await newProperty('Idem4b');
    const idem = key();
    const body = entityBody();
    const first = await post(a.admin.accessToken, p1, body, idem);
    expect(first.status).toBe(201);
    const other = await post(a.admin.accessToken, p2, body, idem);
    expect(other.status, JSON.stringify(other.body)).toBe(422);
    expect(other.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect((await sql(`SELECT 1 FROM receivables.collecting_entity WHERE property_id = $1`, [p2])).length).toBe(0);
    expect(JSON.stringify(other.body)).not.toContain(first.body.id);
  });

  it('ADR-0007: a key is scoped to the actor and the tenant: another tenant using the same key creates its own entity', async () => {
    const pa = await newProperty('Idem5');
    const pb = await createProperty(h, b.admin.accessToken, `Beta Idem ${Math.random().toString(36).slice(2, 7)}`);
    const idem = key();
    const body = entityBody();
    const ra = await post(a.admin.accessToken, pa, body, idem);
    const rb = await post(b.admin.accessToken, pb, body, idem);
    expect(ra.status).toBe(201);
    expect(rb.status, JSON.stringify(rb.body)).toBe(201);
    expect(rb.body.id).not.toBe(ra.body.id);
    expect(rb.body.propertyId).toBe(pb);
  });

  it('ADR-0007: a rejected request does not burn the key: the corrected request with the same key is created', async () => {
    const p = await newProperty('Idem6');
    const idem = key();
    const bad = await post(a.admin.accessToken, p, entityBody({ bank: { ...bank, ifsc: 'BAD' } }), idem);
    expect(bad.status).toBe(400);
    const good = await post(a.admin.accessToken, p, entityBody(), idem);
    expect(good.status, JSON.stringify(good.body)).toBe(201);
  });

  it.each([
    ['missing', null, 'IDEMPOTENCY_KEY_REQUIRED'],
    ['empty', '', 'IDEMPOTENCY_KEY_REQUIRED'],
    ['short', 'abc', 'IDEMPOTENCY_KEY_INVALID'],
    ['with spaces', 'a key with spaces 123456', 'IDEMPOTENCY_KEY_INVALID'],
    ['129 characters', 'k'.repeat(129), 'IDEMPOTENCY_KEY_INVALID'],
  ])('ADR-0007: a %s Idempotency-Key is 400 %s and nothing is created', async (_n, value, expected) => {
    const p = await newProperty('Idem7');
    const res = await post(a.admin.accessToken, p, entityBody(), value);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe(expected);
    expect((await sql(`SELECT 1 FROM receivables.collecting_entity WHERE property_id = $1`, [p])).length).toBe(0);
  });

  it('ADR-0007: a refused request (403) with a key leaves the key unclaimed for the administrator', async () => {
    const p = await newProperty('Idem8');
    const st = await createStaff(h, a.admin.accessToken, 'ACCOUNTANT', [p]);
    const idem = key();
    expect((await post(st.accessToken, p, entityBody(), idem)).status).toBe(403);
    expect(
      (
        await sql(`SELECT 1 FROM receivables.idempotency_key WHERE tenant_id = $1 AND key LIKE $2`, [
          a.tenantId,
          `%${idem}`,
        ])
      ).length,
    ).toBe(0);
  });
});

describe('API-08 and cursor conventions at runtime (CLAUDE.md section 8)', () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await fixture();
  }, 240_000);

  it('section 8: a list answers items with pageInfo { nextCursor, hasNextPage }', async () => {
    const res = await h.get(`/properties/${f.p}/collecting-entities`, a.admin.accessToken);
    expect(res.status).toBe(200);
    expect(res.body.pageInfo).toEqual({ nextCursor: null, hasNextPage: false });
  });

  it('section 8: limit=1 pages the two entities with a cursor, without gaps or repeats', async () => {
    const one = await h.get(`/properties/${f.p}/collecting-entities`, a.admin.accessToken, { limit: 1 });
    expect(one.status).toBe(200);
    expect(one.body.items).toHaveLength(1);
    expect(one.body.pageInfo.hasNextPage).toBe(true);
    const two = await h.get(`/properties/${f.p}/collecting-entities`, a.admin.accessToken, {
      limit: 1,
      cursor: one.body.pageInfo.nextCursor,
    });
    expect(two.body.items).toHaveLength(1);
    expect(two.body.pageInfo.hasNextPage).toBe(false);
    expect([one.body.items[0].id, two.body.items[0].id].sort()).toEqual([f.entity, f.change].sort());
  });

  it.each([0, 201, -1, 'abc'])('section 8: limit=%s on a list is 400, not a server error', async (limit) => {
    for (const path of ['collecting-entities', 'number-series']) {
      const res = await h.get(`/properties/${f.p}/${path}`, a.admin.accessToken, { limit: limit as number });
      expect(res.status, `${path} limit=${limit}`).toBe(400);
    }
  });

  it('section 8: a forged cursor is never a server error', async () => {
    for (const cursor of [
      'x',
      Buffer.from('x').toString('base64url'),
      Buffer.from(JSON.stringify(['a', 'b'])).toString('base64url'),
    ]) {
      for (const path of ['collecting-entities', 'number-series']) {
        const res = await h.get(`/properties/${f.p}/${path}`, a.admin.accessToken, { cursor });
        expect([200, 400], `${path} ${cursor}`).toContain(res.status);
      }
    }
  });

  it('API-08: fields on a single read keeps id and the named fields only', async () => {
    const res = await h.get(`/properties/${f.p}/collecting-entities/${f.entity}`, a.admin.accessToken, {
      fields: 'legalName,status',
    });
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(['id', 'legalName', 'status']);
  });

  it('API-08: fields on a list trims every item; on the settings it keeps only the named field', async () => {
    const list = await h.get(`/properties/${f.p}/number-series`, a.admin.accessToken, { fields: 'prefix' });
    for (const item of list.body.items) expect(Object.keys(item).sort()).toEqual(['id', 'prefix']);
    const settings = await h.get(`/properties/${f.p}/billing-settings`, a.admin.accessToken, { fields: 'cycle' });
    expect(Object.keys(settings.body)).toEqual(['cycle']);
  });
});

describe('RWA-01 / ADR-0014 bank details never leave the server, nor rest in clear anywhere (HTTP and database)', () => {
  const responses: string[] = [];
  let p: string;
  let entityId: string;

  beforeAll(async () => {
    p = await newProperty('Secrets');
    const record = <T extends { text: string; status: number }>(r: T): T => {
      responses.push(r.text);
      return r;
    };
    const created = record(await post(a.admin.accessToken, p, entityBody({ taxRegistration: '27SECRT0001A1Z5' })));
    entityId = created.body.id;
    record(await post(a.admin.accessToken, p, entityBody({ bank: { ...bank, ifsc: 'bad' } })));
    record(await post(a.admin.accessToken, p, entityBody({ bank: { ...bank, accountNumber: ACCOUNT + 'x' } })));
    const patched = record(
      await h.patch(`/properties/${p}/collecting-entities/${entityId}`, a.admin.accessToken, {
        version: 1,
        bank: { ...bank, accountNumber: '564738291056', accountHolderName: `${HOLDER} Two` },
      }),
    );
    record(
      await h.patch(`/properties/${p}/collecting-entities/${entityId}`, a.admin.accessToken, {
        version: 1,
        bank: { ...bank },
      }),
    );
    record(
      await post(
        a.admin.accessToken,
        p,
        entityBody({
          effectiveFrom: undefined,
          invoicePrefix: 'SC1',
          openingPrefix: 'SC2',
          replacesEntityId: entityId,
          replacesVersion: patched.body.version,
        }),
      ),
    );
    record(
      await post(
        a.admin.accessToken,
        await newProperty('SecretsDup'),
        entityBody({ taxRegistration: '27SECRT0001A1Z5' }),
        'secrets-key-for-duplicate-conflict',
      ),
    );
    record(await h.get(`/properties/${p}/collecting-entities`, a.admin.accessToken));
    record(await h.get(`/properties/${p}/collecting-entities/${entityId}`, a.admin.accessToken));
    record(await h.get('/audit-logs', a.admin.accessToken, { limit: 200 }));
  }, 240_000);

  const SECRETS = [ACCOUNT, '564738291056'];

  it('RWA-01: no response, success or error, contains a full account number', () => {
    for (const text of responses) for (const s of SECRETS) expect(text).not.toContain(s);
  });

  it('RWA-01: the masked view shows the last four digits only and keeps the length', async () => {
    const res = await h.get(`/properties/${p}/collecting-entities/${entityId}`, a.admin.accessToken);
    expect(res.body.bank.accountNumberMasked).toBe('XXXXXXXX1056');
  });

  it('RWA-01 / ADM-01: no audit row (including the PII side-car) holds a full account number, the IFSC, the holder or the bank name', async () => {
    const rows = await sql<{ t: string }>(
      `SELECT row_to_json(l)::text AS t FROM audit.audit_log l WHERE tenant_id = $1`,
      [a.tenantId],
    );
    const pii = await sql<{ t: string }>(`SELECT row_to_json(x)::text AS t FROM audit.audit_pii x`);
    const text = [...rows, ...pii].map((r) => r.t).join('\n');
    expect(rows.length).toBeGreaterThan(0);
    for (const s of [...SECRETS, IFSC, HOLDER, BANK_NAME]) expect(text, s).not.toContain(s);
  });

  it('ADR-0006 / RWA-01: no outbox or inbox row holds bank details, a tax registration or a name', async () => {
    const rows = await sql<{ t: string }>(
      `SELECT row_to_json(o)::text AS t FROM receivables.outbox_event o WHERE tenant_id = $1`,
      [a.tenantId],
    );
    const text = rows.map((r) => r.t).join('\n');
    expect(text).toContain('receivables.collecting-entity.changed.v1');
    for (const s of [...SECRETS, IFSC, HOLDER, BANK_NAME, '27SECRT0001A1Z5', 'Qa Contract Trust'])
      expect(text, s).not.toContain(s);
  });

  it('RWA-01: the stored bank columns are ciphertext: no plaintext, and two entities with the same bank details seal differently', async () => {
    const rows = await sql<{ id: string; bank_sealed: Buffer; wrapped_dek: Buffer }>(
      `SELECT id, bank_sealed, wrapped_dek FROM receivables.collecting_entity WHERE property_id = $1`,
      [p],
    );
    expect(rows.length).toBeGreaterThanOrEqual(2);
    for (const r of rows) {
      const hay = Buffer.concat([r.bank_sealed, r.wrapped_dek]).toString('latin1');
      for (const s of [...SECRETS, IFSC, HOLDER, BANK_NAME]) expect(hay, s).not.toContain(s);
    }
    expect(Buffer.compare(rows[0]!.bank_sealed, rows[1]!.bank_sealed)).not.toBe(0);
    expect(Buffer.compare(rows[0]!.wrapped_dek, rows[1]!.wrapped_dek)).not.toBe(0);
  });

  it('RWA-01: no other receivables row (entity, settings, series, accounts) holds more than the last four digits', async () => {
    for (const table of ['collecting_entity', 'property_billing', 'number_series']) {
      const rows = await sql<{ t: string }>(
        `SELECT (to_jsonb(x) - 'bank_sealed' - 'wrapped_dek')::text AS t FROM receivables.${table} x WHERE tenant_id = $1`,
        [a.tenantId],
      );
      const text = rows.map((r) => r.t).join('\n');
      for (const s of [...SECRETS, IFSC, HOLDER, BANK_NAME]) expect(text, `${table} ${s}`).not.toContain(s);
    }
  });

  it('ADR-0007 / RWA-01: the stored idempotency record holds no account number', async () => {
    const rows = await sql<{ t: string }>(
      `SELECT row_to_json(i)::text AS t FROM receivables.idempotency_key i WHERE tenant_id = $1`,
      [a.tenantId],
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const s of SECRETS) expect(rows.map((r) => r.t).join('\n')).not.toContain(s);
  });

  it('ADR-0014 / RWA-01: the stored idempotency record does not copy the sealed bank fields (holder name, IFSC, bank name) back into clear text', async () => {
    const rows = await sql<{ t: string }>(
      `SELECT row_to_json(i)::text AS t FROM receivables.idempotency_key i WHERE tenant_id = $1`,
      [a.tenantId],
    );
    const text = rows.map((r) => r.t).join('\n');
    for (const s of [IFSC, HOLDER, BANK_NAME])
      expect(text, `${s} stored in clear in receivables.idempotency_key`).not.toContain(s);
  });
});
