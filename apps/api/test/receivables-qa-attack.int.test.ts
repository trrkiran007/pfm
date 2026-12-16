import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { allocateSeriesNumber, ReceivablesBankVault } from '@propsquare/infrastructure-receivables';
import { withRequestTransaction } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, twentiethOfThisMonth, type Harness } from './support/harness';
import { expectInvariants, fyYear, todayIst } from './support/receivables-invariants';
import {
  buildWorld,
  createProperty,
  createStaff,
  freshToken,
  raiseInvitationLimits,
  type TenantWorld,
  type World,
} from './support/world';

/**
 * Independent contract-tester suite (second pass), I4 slice 1 over HTTP against real PostgreSQL. It audits what the first
 * pass left weak (see the comments "replaces" below) and attacks: audited 404 pinned to action, entity type, id and this
 * request; the number-series POST role table; entity change / cancel / re-change cycles; start-month re-key; bank data
 * anywhere in the database; the documented status and code of every answer; query and body oddities.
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

// Synthetic markers only: each value is unique so a search for it can only find a copy of what was sent.
const ACCOUNT = '557788990011';
const HOLDER = 'Zq Marker Holder Nine';
const BANK_NAME = 'Zq Marker Bank Nine';
const IFSC = 'ZQQQ0MARK99';
const bank = { accountHolderName: HOLDER, accountNumber: ACCOUNT, ifsc: IFSC, bankName: BANK_NAME };
let serial = 0;
const gstin = () => `05QAATK${String(++serial).padStart(4, '0')}T1Z5`;
const key = () => `qa2-attack-key-${h.ids.next()}`;
let tokenOverride: string | null = null;
const admin = () => tokenOverride ?? a.admin.accessToken;
const sql = async <T extends Record<string, unknown>>(text: string, params: unknown[] = []) =>
  (await h.db.superPool.query(text, params)).rows as T[];
const prop = (tag = 'Attack') => createProperty(h, admin(), `${tag} ${h.ids.next().slice(-8)}`);
const entityBody = (over: Record<string, unknown> = {}) => ({
  legalName: 'Attack Trust',
  taxRegistration: gstin(),
  bank,
  effectiveFrom: '2024-04-01',
  ...over,
});
const postEntity = (token: string | null, p: string, body: unknown = entityBody(), idem: string | null = key()) =>
  h.req('post', `/properties/${p}/collecting-entities`, {
    token,
    body,
    headers: idem ? { 'Idempotency-Key': idem } : {},
  });
const openYear = (token: string | null, p: string, body: unknown, idem: string | null = key()) =>
  h.req('post', `/properties/${p}/number-series`, { token, body, headers: idem ? { 'Idempotency-Key': idem } : {} });
const listSeries = async (p: string) =>
  (await h.get(`/properties/${p}/number-series`, admin())).body.items as {
    id: string;
    collectingEntityId: string;
    series: string;
    financialYear: number;
    prefix: string;
    nextNumber: number;
    used: boolean;
    version: number;
  }[];
const listEntities = async (p: string) =>
  (await h.get(`/properties/${p}/collecting-entities`, admin())).body.items as {
    id: string;
    status: string;
    effectiveFrom: string;
    effectiveTo: string | null;
    version: number;
  }[];
const errorOf = (r: { status: number; body: { error?: { code?: string } } }) =>
  `${r.status}${r.body?.error?.code ? ` ${r.body.error.code}` : ''}`;

interface Fixture {
  p: string;
  entity: string;
  change: string;
  invoiceSeries: string;
  staff: Record<'pm' | 'accountant' | 'auditor' | 'frontDesk' | 'consumer', { accessToken: string; userId: string }>;
}
/** A property with an entity in force, a scheduled change, and one user per role (entity version 2 after the change). */
async function fixture(): Promise<Fixture> {
  const p = await prop('Fx');
  const first = await postEntity(admin(), p);
  expect(first.status, JSON.stringify(first.body)).toBe(201);
  const change = await postEntity(
    admin(),
    p,
    entityBody({ effectiveFrom: undefined, replacesEntityId: first.body.id, replacesVersion: first.body.version }),
  );
  expect(change.status, JSON.stringify(change.body)).toBe(201);
  const series = await listSeries(p);
  const mk = (role: 'PROPERTY_MANAGER' | 'ACCOUNTANT' | 'AUDITOR' | 'FRONT_DESK' | 'CONSUMER') =>
    createStaff(h, admin(), role, [p]);
  return {
    p,
    entity: first.body.id,
    change: change.body.id,
    invoiceSeries: series.find((s) => s.series === 'invoice' && s.collectingEntityId === first.body.id)!.id,
    staff: {
      pm: await mk('PROPERTY_MANAGER'),
      accountant: await mk('ACCOUNTANT'),
      auditor: await mk('AUDITOR'),
      frontDesk: await mk('FRONT_DESK'),
      consumer: await mk('CONSUMER'),
    },
  };
}

type Call = (
  token: string | null,
) => Promise<{ status: number; body: { error?: { code?: string; requestId?: string } } }>;
/** The ten operations, each with a request that is valid for the administrator, so the caller is the only variable. */
function tenOperations(f: Fixture): Record<string, { call: Call; type: string; id: string | null }> {
  const P = `/properties/${f.p}`;
  return {
    'GET collecting-entities': {
      call: (t) => h.get(`${P}/collecting-entities`, t),
      type: 'collecting_entity',
      id: null,
    },
    'GET collecting-entities/{id}': {
      call: (t) => h.get(`${P}/collecting-entities/${f.entity}`, t),
      type: 'collecting_entity',
      id: f.entity,
    },
    'POST collecting-entities': {
      call: (t) => postEntity(t, f.p, entityBody({ effectiveFrom: undefined })),
      type: 'collecting_entity',
      id: null,
    },
    'PATCH collecting-entities/{id}': {
      call: (t) => h.patch(`${P}/collecting-entities/${f.entity}`, t, { version: 2, legalName: 'Isolation Probe' }),
      type: 'collecting_entity',
      id: f.entity,
    },
    'POST collecting-entities/{id}/cancel-change': {
      call: (t) => h.post(`${P}/collecting-entities/${f.change}/cancel-change`, t, { version: 1 }),
      type: 'collecting_entity',
      id: f.change,
    },
    'GET billing-settings': { call: (t) => h.get(`${P}/billing-settings`, t), type: 'billing_settings', id: null },
    'PATCH billing-settings': {
      call: (t) => h.patch(`${P}/billing-settings`, t, { version: 1, batchSize: 11 }),
      type: 'billing_settings',
      id: null,
    },
    'GET number-series': { call: (t) => h.get(`${P}/number-series`, t), type: 'number_series', id: null },
    'POST number-series': {
      call: (t) =>
        openYear(t, f.p, {
          collectingEntityId: f.change,
          series: 'invoice',
          financialYear: fyYear(todayIst(h), 4) + 1,
        }),
      type: 'number_series',
      id: null,
    },
    'PATCH number-series/{id}': {
      call: (t) => h.patch(`${P}/number-series/${f.invoiceSeries}`, t, { version: 1, nextNumber: 5 }),
      type: 'number_series',
      id: f.invoiceSeries,
    },
  };
}

const OPERATION_DOC: Record<string, [string, string]> = {
  'GET collecting-entities': ['GET', '/collecting-entities'],
  'GET collecting-entities/{id}': ['GET', '/collecting-entities/{entityId}'],
  'POST collecting-entities': ['POST', '/collecting-entities'],
  'PATCH collecting-entities/{id}': ['PATCH', '/collecting-entities/{entityId}'],
  'POST collecting-entities/{id}/cancel-change': ['POST', '/collecting-entities/{entityId}/cancel-change'],
  'GET billing-settings': ['GET', '/billing-settings'],
  'PATCH billing-settings': ['PATCH', '/billing-settings'],
  'GET number-series': ['GET', '/number-series'],
  'POST number-series': ['POST', '/number-series'],
  'PATCH number-series/{id}': ['PATCH', '/number-series/{seriesId}'],
};

describe('BR-ACC-01 / NFR-08 an audited 404 is exactly one denial row, pinned to this request (replaces: denial counts by actor only)', () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await fixture();
  }, 240_000);

  const attackers = () => [
    { name: 'the administrator of another tenant', token: b.admin.accessToken, userId: b.admin.userId },
    { name: 'a manager of another property of the tenant', token: a.pm2.accessToken, userId: a.pm2.userId },
  ];
  const names = Object.keys(
    tenOperations({ p: 'x', entity: 'x', change: 'x', invoiceSeries: 'x', staff: {} as Fixture['staff'] }),
  );

  it.each(names)(
    '@isolation BR-ACC-01: %s on a foreign property is 404 NOT_FOUND with one access.denied row for this request id, naming the actor, the type and the id',
    async (name) => {
      for (const who of attackers()) {
        const op = tenOperations(f)[name]!;
        const before = await sql<{ n: number }>(
          `SELECT count(*)::int AS n FROM audit.audit_log WHERE actor_user_id = $1`,
          [who.userId],
        );
        const res = await op.call(who.token);
        expect(res.status, `${name} by ${who.name}: ${JSON.stringify(res.body)}`).toBe(404);
        expect(res.body.error?.code).toBe('NOT_FOUND');
        const rows = await sql<{
          action: string;
          entity_type: string;
          entity_id: string | null;
          actor_user_id: string;
          property_id: string | null;
        }>(
          `SELECT action, entity_type, entity_id, actor_user_id, property_id FROM audit.audit_log WHERE request_id = $1`,
          [res.body.error?.requestId],
        );
        expect(rows, `${name} by ${who.name}: every audit row of this request`).toHaveLength(1);
        expect(rows[0]).toMatchObject({ action: 'access.denied', entity_type: op.type, actor_user_id: who.userId });
        // The id of the record asked for (BR-ACC-01 logs the attempt); never an id the caller did not name.
        expect(rows[0]!.entity_id, `${name} by ${who.name}`).toBe(op.id);
        const after = await sql<{ n: number }>(
          `SELECT count(*)::int AS n FROM audit.audit_log WHERE actor_user_id = $1`,
          [who.userId],
        );
        expect(after[0]!.n, 'no other audit row for this actor').toBe(before[0]!.n + 1);
      }
    },
  );

  it('@isolation BR-ACC-01: a number-series POST naming an entity of another property, tenant or none answers one audited 404 and writes nothing', async () => {
    const other = await fixture();
    const beta = await createProperty(h, b.admin.accessToken, `Beta Attack ${h.ids.next().slice(-6)}`);
    const betaEntity = await postEntity(b.admin.accessToken, beta);
    expect(betaEntity.status).toBe(201);
    const year = fyYear(todayIst(h), 4) + 1;
    const cases: [string, string, string, string][] = [
      ['entity of another property of the tenant', admin(), f.p, other.entity],
      ['entity of another tenant', admin(), f.p, betaEntity.body.id],
      ['unknown entity', admin(), f.p, h.ids.next()],
    ];
    const before = (await listSeries(f.p)).length;
    for (const [label, token, p, entityId] of cases) {
      const res = await openYear(token, p, { collectingEntityId: entityId, series: 'invoice', financialYear: year });
      expect(res.status, label).toBe(404);
      const rows = await sql<{ action: string; entity_type: string; entity_id: string | null }>(
        `SELECT action, entity_type, entity_id FROM audit.audit_log WHERE request_id = $1`,
        [res.body.error?.requestId],
      );
      expect(rows, label).toEqual([{ action: 'access.denied', entity_type: 'collecting_entity', entity_id: entityId }]);
      // The answer is the one an unknown id gets: nothing tells a foreign entity from an absent one.
      expect(res.body.error?.code).toBe('NOT_FOUND');
    }
    expect((await listSeries(f.p)).length).toBe(before);
  });

  it("@isolation OQ-86: replacesEntityId naming another tenant's entity or an unknown one is the same answer, so it is no oracle for foreign ids", async () => {
    const p = await prop();
    const first = await postEntity(admin(), p);
    const beta = await createProperty(h, b.admin.accessToken, `Beta Oracle ${h.ids.next().slice(-6)}`);
    const foreign = await postEntity(b.admin.accessToken, beta);
    const answers: string[] = [];
    for (const id of [foreign.body.id, h.ids.next()]) {
      const res = await postEntity(
        admin(),
        p,
        entityBody({ effectiveFrom: undefined, replacesEntityId: id, replacesVersion: foreign.body.version }),
      );
      answers.push(
        `${errorOf(res)} ${res.body.error?.code === undefined ? '' : JSON.stringify(res.body.error?.details)}`,
      );
      expect(JSON.stringify(res.body)).not.toContain(foreign.body.legalName ?? 'Attack Trust ');
    }
    expect(answers[0]).toBe(answers[1]);
    expect((await listEntities(p)).map((e) => e.id)).toEqual([first.body.id]);
  });

  it('@isolation NFR-08: the foreign caller never gets a version, a prefix or a bank field in a refusal', async () => {
    const res = await h.patch(`/properties/${f.p}/number-series/${f.invoiceSeries}`, b.admin.accessToken, {
      version: 1,
      prefix: 'ZZ1',
    });
    expect(res.status).toBe(404);
    const text = JSON.stringify(res.body);
    for (const secret of [HOLDER, BANK_NAME, IFSC, ACCOUNT, 'INV', f.invoiceSeries]) expect(text).not.toContain(secret);
  });
});

describe('OQ-73 / ADR-0007 the number-series POST role table (replaces: the nine-operation table left it out)', () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await fixture();
  }, 240_000);
  const request = () => ({
    collectingEntityId: f.change,
    series: 'opening',
    financialYear: fyYear(todayIst(h), 4) + 1,
  });

  it('OQ-73: every role outside administrator and accountant is 403 FORBIDDEN, a platform administrator is never 2xx or 5xx, and nothing is written', async () => {
    const before = await sql(`SELECT id, version FROM receivables.number_series WHERE property_id = $1 ORDER BY id`, [
      f.p,
    ]);
    const outbox = await sql(`SELECT 1 FROM receivables.idempotency_key WHERE tenant_id = $1`, [a.tenantId]);
    for (const role of ['pm', 'auditor', 'frontDesk', 'consumer'] as const) {
      const res = await openYear(f.staff[role].accessToken, f.p, request());
      expect(res.status, role).toBe(403);
      expect(res.body.error?.code, role).toBe('FORBIDDEN');
    }
    const platform = await openYear(w.platformToken, f.p, request());
    expect([403, 404], `platform: ${platform.status}`).toContain(platform.status);
    expect((await openYear(null, f.p, request())).status).toBe(401);
    expect(
      await sql(`SELECT id, version FROM receivables.number_series WHERE property_id = $1 ORDER BY id`, [f.p]),
    ).toEqual(before);
    expect(await sql(`SELECT 1 FROM receivables.idempotency_key WHERE tenant_id = $1`, [a.tenantId])).toEqual(outbox);
  });

  it('OQ-73: the accountant opens the year (201), and a second accountant call with a new key is 409 CONFLICT on financialYear', async () => {
    const res = await openYear(f.staff.accountant.accessToken, f.p, request());
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const again = await openYear(f.staff.accountant.accessToken, f.p, request());
    expect(again.status).toBe(409);
    expect(again.body.error).toMatchObject({ code: 'CONFLICT', details: [{ field: 'financialYear' }] });
  });
});

describe('ADR-0007 keys never cross users (the key is scoped to the actor)', () => {
  it("ADR-0007: a second administrator re-using the first one's key and body gets its own result, not the first one's stored response", async () => {
    const p = await prop();
    const second = await createStaff(h, admin(), 'TENANT_ADMIN', []);
    const idem = key();
    const body = entityBody({ effectiveFrom: undefined });
    const mine = await postEntity(admin(), p, body, idem);
    expect(mine.status).toBe(201);
    const theirs = await postEntity(second.accessToken, p, body, idem);
    // The second administrator's request is a new one: an entity already exists, so it is refused (OQ-86), and
    // above all it is not the first administrator's stored response.
    expect(theirs.status, JSON.stringify(theirs.body)).toBe(409);
    expect(theirs.body.id).toBeUndefined();
    expect(JSON.stringify(theirs.body)).not.toContain(mine.body.id);
    expect((await listEntities(p)).map((e) => e.id)).toEqual([mine.body.id]);
  });
});

describe('OQ-67 / OQ-86 / OQ-83 change, cancel and change again, three times over', () => {
  it('OQ-67: each cycle leaves one pending change at most, the predecessor open again after a cancel, no live series on a cancelled change, and invariants in the database', async () => {
    const p = await prop('Cycle');
    const reg = gstin();
    const first = await postEntity(admin(), p, entityBody({ taxRegistration: reg }));
    expect(first.status).toBe(201);
    const seen: string[] = [];
    for (let cycle = 0; cycle < 3; cycle++) {
      const current = (await listEntities(p)).find((e) => e.id === first.body.id)!;
      const change = await postEntity(
        admin(),
        p,
        entityBody({
          effectiveFrom: undefined,
          taxRegistration: cycle === 1 ? gstin() : reg,
          replacesEntityId: first.body.id,
          replacesVersion: current.version,
        }),
      );
      expect(change.status, `cycle ${cycle}: ${JSON.stringify(change.body)}`).toBe(201);
      expect(change.body.status).toBe('scheduled');
      seen.push(change.body.id);
      // A second change while one is pending, named with the right version, is 409 ENTITY_CHANGE_PENDING.
      const pending = await postEntity(
        admin(),
        p,
        entityBody({
          effectiveFrom: undefined,
          replacesEntityId: first.body.id,
          replacesVersion: (await listEntities(p)).find((e) => e.id === first.body.id)!.version,
        }),
      );
      expect(errorOf(pending), `cycle ${cycle}`).toBe('409 ENTITY_CHANGE_PENDING');
      // The scheduled change can be edited, and cancelled only with its current version.
      const edit = await h.patch(`/properties/${p}/collecting-entities/${change.body.id}`, admin(), {
        version: 1,
        legalName: `Cycle ${cycle}`,
      });
      expect(edit.status, JSON.stringify(edit.body)).toBe(200);
      expect(
        errorOf(
          await h.post(`/properties/${p}/collecting-entities/${change.body.id}/cancel-change`, admin(), { version: 1 }),
        ),
      ).toBe('409 VERSION_CONFLICT');
      const cancelled = await h.post(`/properties/${p}/collecting-entities/${change.body.id}/cancel-change`, admin(), {
        version: 2,
      });
      expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
      expect(
        errorOf(
          await h.post(`/properties/${p}/collecting-entities/${change.body.id}/cancel-change`, admin(), { version: 3 }),
        ),
      ).toBe('409 INVALID_STATE');
      expect(
        errorOf(
          await h.patch(`/properties/${p}/collecting-entities/${change.body.id}`, admin(), {
            version: 3,
            legalName: 'Too Late',
          }),
        ),
      ).toBe('409 INVALID_STATE');
      const entity = (await listEntities(p)).find((e) => e.id === first.body.id)!;
      expect(entity).toMatchObject({ status: 'in_force', effectiveTo: null });
      expect((await listSeries(p)).map((s) => s.collectingEntityId)).toEqual([first.body.id, first.body.id]);
      await expectInvariants(h, a.tenantId, [p], `cycle ${cycle}`);
    }
    // The entity in force is never cancellable, however often it was the predecessor.
    expect(
      errorOf(
        await h.post(`/properties/${p}/collecting-entities/${first.body.id}/cancel-change`, admin(), { version: 99 }),
      ),
    ).toBe('409 VERSION_CONFLICT');
    const live = (await listEntities(p)).find((e) => e.id === first.body.id)!;
    expect(
      errorOf(
        await h.post(`/properties/${p}/collecting-entities/${first.body.id}/cancel-change`, admin(), {
          version: live.version,
        }),
      ),
    ).toBe('409 INVALID_STATE');
    // Three cancelled changes, six retired series, and the number of audit rows matches the number of writes.
    expect(
      await sql<{ n: number }>(
        `SELECT count(*)::int AS n FROM receivables.number_series WHERE property_id = $1 AND retired_at IS NOT NULL`,
        [p],
      ),
    ).toEqual([{ n: 6 }]);
    const actions = await sql<{ action: string; n: number }>(
      `SELECT action, count(*)::int AS n FROM audit.audit_log WHERE property_id = $1 AND action LIKE 'receivables.%' GROUP BY action ORDER BY action`,
      [p],
    );
    expect(actions).toEqual([
      { action: 'receivables.collecting_entity.change_cancelled', n: 3 },
      { action: 'receivables.collecting_entity.created', n: 4 },
      { action: 'receivables.collecting_entity.period_changed', n: 6 },
      { action: 'receivables.collecting_entity.updated', n: 3 },
    ]);
    expect(new Set(seen).size).toBe(3);
  });

  it('OQ-67 @concurrency: a cancellation racing two new changes (replaces a test that accepted any outcome): the cancel always wins its own change, at most one change is scheduled, and the live count says which', async () => {
    for (let round = 0; round < 8; round++) {
      const p = await prop('CancelRace');
      const first = await postEntity(admin(), p);
      const c1 = await postEntity(
        admin(),
        p,
        entityBody({ effectiveFrom: undefined, replacesEntityId: first.body.id, replacesVersion: 1 }),
      );
      expect(c1.status).toBe(201);
      const next = () =>
        postEntity(
          admin(),
          p,
          entityBody({ effectiveFrom: undefined, replacesEntityId: first.body.id, replacesVersion: 3 }),
        );
      const calls = [
        h.post(`/properties/${p}/collecting-entities/${c1.body.id}/cancel-change`, admin(), { version: 1 }),
        next(),
        next(),
      ];
      const rs = round % 2 === 0 ? await Promise.all(calls) : (await Promise.all([...calls].reverse())).reverse();
      const [cancel, n1, n2] = rs;
      expect(errorOf(cancel!), `round ${round}`).toBe('200');
      const created = [n1!, n2!].filter((r) => r.status === 201).length;
      expect(created, `round ${round}: ${[n1!, n2!].map(errorOf).join(' / ')}`).toBeLessThanOrEqual(1);
      for (const r of [n1!, n2!].filter((x) => x.status !== 201))
        expect(errorOf(r), `round ${round}`).toBe('409 ENTITY_CHANGE_PENDING');
      const live = (await listEntities(p)).filter((e) => e.status !== 'cancelled');
      expect(live, `round ${round}`).toHaveLength(1 + created);
      await expectInvariants(h, a.tenantId, [p], `cancel race ${round}`);
    }
  });
});

describe('OQ-86 the entity a change replaces is the one in force (replaces: an unknown id stood in for it, and 404 or 409 was accepted)', () => {
  it('OQ-86: once the change is in force, naming the ended predecessor is 409 INVALID_STATE, a stale version of the new one is 409 VERSION_CONFLICT, and naming it with its version schedules the next change', async () => {
    const p = await prop('InForce');
    const first = await postEntity(admin(), p);
    const second = await postEntity(
      admin(),
      p,
      entityBody({ effectiveFrom: undefined, replacesEntityId: first.body.id, replacesVersion: first.body.version }),
    );
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    try {
      h.clock.advanceMs(36 * 3_600_000);
      tokenOverride = await freshToken(h, a.admin);
      const list = await listEntities(p);
      expect(list.map((e) => [e.id, e.status]).sort()).toEqual(
        [
          [first.body.id, 'ended'],
          [second.body.id, 'in_force'],
        ].sort(),
      );
      const ended = list.find((e) => e.id === first.body.id)!;
      const current = list.find((e) => e.id === second.body.id)!;
      const named = (id: string, version: number) =>
        postEntity(
          admin(),
          p,
          entityBody({ effectiveFrom: undefined, replacesEntityId: id, replacesVersion: version }),
        );
      expect(errorOf(await named(first.body.id, ended.version))).toBe('409 INVALID_STATE');
      expect(errorOf(await named(second.body.id, current.version + 3))).toBe('409 VERSION_CONFLICT');
      expect(await listEntities(p)).toHaveLength(2);
      // The ended predecessor can neither be cancelled nor take a new year.
      expect(
        errorOf(
          await h.post(`/properties/${p}/collecting-entities/${first.body.id}/cancel-change`, admin(), {
            version: ended.version,
          }),
        ),
      ).toBe('409 INVALID_STATE');
      const third = await named(second.body.id, current.version);
      expect(third.status, JSON.stringify(third.body)).toBe(201);
      expect(third.body.status).toBe('scheduled');
      await expectInvariants(h, a.tenantId, [p], 'in force');
    } finally {
      tokenOverride = null;
      h.clock.reset();
    }
  });
});

describe('OQ-68 / OQ-66 start-month changes re-key the unused series, round and round', () => {
  it('OQ-68: 4 to 1 to 12 to 7 to 4 moves every unused series with its entity, bumps each version once per move, audits each move and never changes a prefix or a number', async () => {
    // OQ-223: a fixed mid-month day, so tomorrow (the replacing entity's effective date) never crosses a month and the
    // expected shift, taken from today, is the server's (the test failed on 30 Nov, whose tomorrow starts a December year).
    h.clock.setAt(twentiethOfThisMonth());
    // OQ-242: before the 20th the clock moves forward past the access token's lifetime; sign in again at the new time.
    tokenOverride = await freshToken(h, a.admin);
    try {
      const p = await prop('Rekey');
      const first = await postEntity(admin(), p, entityBody({ invoicePrefix: 'RK1', openingPrefix: 'RK2' }));
      const change = await postEntity(
        admin(),
        p,
        entityBody({
          effectiveFrom: undefined,
          invoicePrefix: 'RK3',
          openingPrefix: 'RK4',
          replacesEntityId: first.body.id,
          replacesVersion: 1,
        }),
      );
      expect([first.status, change.status]).toEqual([201, 201]);
      const nextYear = await openYear(admin(), p, {
        collectingEntityId: change.body.id,
        series: 'invoice',
        financialYear: fyYear(todayIst(h), 4) + 1,
      });
      expect(nextYear.status, JSON.stringify(nextYear.body)).toBe(201);
      const snapshot = async () =>
        (await listSeries(p)).map((s) => ({
          id: s.id,
          prefix: s.prefix,
          nextNumber: s.nextNumber,
          financialYear: s.financialYear,
          version: s.version,
        }));
      let previous = await snapshot();
      let settingsVersion = 1;
      let months = 4;
      for (const month of [1, 12, 7, 4]) {
        const res = await h.patch(`/properties/${p}/billing-settings`, admin(), {
          version: settingsVersion,
          financialYearStartMonth: month,
        });
        expect(res.status, `month ${month}: ${JSON.stringify(res.body)}`).toBe(200);
        settingsVersion = res.body.version;
        const now = await snapshot();
        const shift = fyYear(todayIst(h), month) - fyYear(todayIst(h), months);
        for (const row of now) {
          const was = previous.find((r) => r.id === row.id)!;
          expect(row.financialYear, `month ${months} to ${month}`).toBe(was.financialYear + shift);
          expect([row.prefix, row.nextNumber]).toEqual([was.prefix, was.nextNumber]);
          expect(row.version).toBe(shift === 0 ? was.version : was.version + 1);
        }
        await expectInvariants(h, a.tenantId, [p], `rekey to ${month}`);
        previous = now;
        months = month;
      }
      const moved = await sql<{ n: number }>(
        `SELECT count(*)::int AS n FROM audit.audit_log WHERE property_id = $1 AND action = 'receivables.number_series.rekeyed'`,
        [p],
      );
      // 5 series (2 + 2 + 1 opened) move on 4 -> 1 (+1 today's year), 1 -> 12 (-1), 12 -> 7 (shift by the date), 7 -> 4.
      const stored = await sql<{ version: number }>(
        `SELECT version FROM receivables.number_series WHERE property_id = $1`,
        [p],
      );
      expect(moved[0]!.n).toBe(stored.reduce((t, r) => t + r.version - 1, 0));
    } finally {
      tokenOverride = null;
      h.clock.reset();
    }
  });

  it('OQ-68: a refused re-key (a series already issued a number) changes nothing: the settings version, the series and the audit rows stay as they were', async () => {
    const p = await prop('RekeyRefused');
    expect((await postEntity(admin(), p)).status).toBe(201);
    const inv = (await listSeries(p)).find((s) => s.series === 'invoice')!;
    await withRequestTransaction(h.db.appPool, { tenantId: a.tenantId, propertyId: p }, ({ client }) =>
      allocateSeriesNumber(client, { tenantId: a.tenantId, propertyId: p, seriesId: inv.id, now: new Date() }),
    );
    const before = {
      series: await sql(
        `SELECT id, financial_year, version FROM receivables.number_series WHERE property_id = $1 ORDER BY id`,
        [p],
      ),
      audit: (
        await sql<{ n: number }>(`SELECT count(*)::int AS n FROM audit.audit_log WHERE property_id = $1`, [p])
      )[0]!.n,
      settings: await sql(
        `SELECT version, financial_year_start_month FROM receivables.property_billing WHERE property_id = $1`,
        [p],
      ),
    };
    const res = await h.patch(`/properties/${p}/billing-settings`, admin(), {
      version: 1,
      financialYearStartMonth: 1,
      cycle: 'yearly',
    });
    expect(errorOf(res)).toBe('409 NUMBER_SERIES_IN_USE');
    expect({
      series: await sql(
        `SELECT id, financial_year, version FROM receivables.number_series WHERE property_id = $1 ORDER BY id`,
        [p],
      ),
      audit: (
        await sql<{ n: number }>(`SELECT count(*)::int AS n FROM audit.audit_log WHERE property_id = $1`, [p])
      )[0]!.n,
      settings: await sql(
        `SELECT version, financial_year_start_month FROM receivables.property_billing WHERE property_id = $1`,
        [p],
      ),
    }).toEqual(before);
  });
});

describe('ADM-04 replaces three weak assertions of the first suite', () => {
  it('ADM-04: a stale series version after first use is exactly 409 VERSION_CONFLICT; the current version is exactly 409 NUMBER_SERIES_IN_USE (replaces: either code accepted)', async () => {
    const p = await prop();
    expect((await postEntity(admin(), p)).status).toBe(201);
    const inv = (await listSeries(p)).find((s) => s.series === 'invoice')!;
    await withRequestTransaction(h.db.appPool, { tenantId: a.tenantId, propertyId: p }, ({ client }) =>
      allocateSeriesNumber(client, { tenantId: a.tenantId, propertyId: p, seriesId: inv.id, now: new Date() }),
    );
    const now = (await listSeries(p)).find((s) => s.id === inv.id)!;
    expect(now.used).toBe(true);
    const stale = await h.patch(`/properties/${p}/number-series/${inv.id}`, admin(), {
      version: now.version + 5,
      nextNumber: 5,
    });
    expect(errorOf(stale)).toBe('409 VERSION_CONFLICT');
    const current = await h.patch(`/properties/${p}/number-series/${inv.id}`, admin(), {
      version: now.version,
      nextNumber: 5,
    });
    expect(errorOf(current)).toBe('409 NUMBER_SERIES_IN_USE');
    expect((await listSeries(p)).find((s) => s.id === inv.id)).toMatchObject({ nextNumber: 2, prefix: 'INV' });
  });

  it('OQ-69: the invoice and opening prefixes of one entity may not be equal: 409 CONFLICT on prefix at creation and on edit, and nothing is written (replaces: 400 or 409 accepted)', async () => {
    const p = await prop();
    const same = await postEntity(admin(), p, entityBody({ invoicePrefix: 'ABC', openingPrefix: 'abc' }));
    expect(errorOf(same)).toBe('409 CONFLICT');
    expect(same.body.error.details).toEqual([{ field: 'prefix' }]);
    expect(await listEntities(p)).toEqual([]);
    expect((await postEntity(admin(), p)).status).toBe(201);
    const [inv, opn] = [
      (await listSeries(p)).find((s) => s.series === 'invoice')!,
      (await listSeries(p)).find((s) => s.series === 'opening')!,
    ];
    const edit = await h.patch(`/properties/${p}/number-series/${opn.id}`, admin(), {
      version: opn.version,
      prefix: inv.prefix.toLowerCase(),
    });
    expect(errorOf(edit)).toBe('409 CONFLICT');
    expect((await listSeries(p)).find((s) => s.id === opn.id)).toMatchObject({
      prefix: opn.prefix,
      version: opn.version,
    });
  });

  it('BIL-04: the edge settings are stored as sent: read back over GET and from the table, not only echoed (replaces: response compared with the request)', async () => {
    const p = await prop();
    const sent = {
      cycle: 'half_yearly',
      invoiceDay: 28,
      dueOffsetDays: 90,
      batchSize: 1000,
      financialYearStartMonth: 12,
      skipVacantUnits: true,
      roundOffEnabled: true,
      runMode: 'auto_post',
    };
    const res = await h.patch(`/properties/${p}/billing-settings`, admin(), { version: 1, ...sent });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const read = (await h.get(`/properties/${p}/billing-settings`, admin())).body;
    expect(read).toMatchObject({ ...sent, version: 2 });
    const [row] = await sql(
      `SELECT cycle, invoice_day::int, due_offset_days::int, batch_size, financial_year_start_month::int, skip_vacant_units, round_off_enabled, run_mode FROM receivables.property_billing WHERE property_id = $1`,
      [p],
    );
    expect(row).toEqual({
      cycle: 'half_yearly',
      invoice_day: 28,
      due_offset_days: 90,
      batch_size: 1000,
      financial_year_start_month: 12,
      skip_vacant_units: true,
      round_off_enabled: true,
      run_mode: 'auto_post',
    });
  });

  it('API-08 / ADR-0008: the four reads write nothing: no audit row, event, key, version or updated_at moves (replaces: titles that said so while asserting a status)', async () => {
    const f = await fixture();
    const snapshot = async () => ({
      audit: await sql(`SELECT count(*)::int AS n FROM audit.audit_log WHERE property_id = $1`, [f.p]),
      outbox: await sql(`SELECT count(*)::int AS n FROM receivables.outbox_event WHERE property_id = $1`, [f.p]),
      keys: await sql(`SELECT count(*)::int AS n FROM receivables.idempotency_key WHERE tenant_id = $1`, [a.tenantId]),
      entities: await sql(
        `SELECT id, version, updated_at FROM receivables.collecting_entity WHERE property_id = $1 ORDER BY id`,
        [f.p],
      ),
      series: await sql(
        `SELECT id, version, updated_at FROM receivables.number_series WHERE property_id = $1 ORDER BY id`,
        [f.p],
      ),
      settings: await sql(`SELECT id, version, updated_at FROM receivables.property_billing WHERE property_id = $1`, [
        f.p,
      ]),
    });
    const before = await snapshot();
    for (const t of [admin(), f.staff.pm.accessToken, f.staff.auditor.accessToken]) {
      for (const path of [
        'collecting-entities',
        `collecting-entities/${f.entity}`,
        'billing-settings',
        'number-series',
      ])
        expect((await h.get(`/properties/${f.p}/${path}`, t)).status).toBe(200);
    }
    expect(await snapshot()).toEqual(before);
  });
});

describe('CLAUDE.md 1.12 / OQ-81 the defaults a property reads are the defaults the table stores (one value, two places)', () => {
  it('BIL-04: the settings of a property with no row equal the column defaults of the table and the row the first write stores', async () => {
    const p = await prop('Defaults');
    const read = (await h.get(`/properties/${p}/billing-settings`, admin())).body;
    const columns: Record<string, string> = {
      cycle: 'cycle',
      invoiceDay: 'invoice_day',
      dueOffsetDays: 'due_offset_days',
      skipVacantUnits: 'skip_vacant_units',
      roundOffEnabled: 'round_off_enabled',
      runMode: 'run_mode',
      batchSize: 'batch_size',
      proRataEnabled: 'pro_rata_enabled',
      parkingIncluded: 'parking_included',
      financialYearStartMonth: 'financial_year_start_month',
    };
    const defaults = await sql<{ column_name: string; column_default: string }>(
      `SELECT column_name, column_default FROM information_schema.columns
        WHERE table_schema = 'receivables' AND table_name = 'property_billing'`,
    );
    const literal = (text: string): unknown => {
      const quoted = /^'(.*)'::/.exec(text);
      if (quoted) return quoted[1];
      if (text === 'true' || text === 'false') return text === 'true';
      return Number(text);
    };
    for (const [field, column] of Object.entries(columns)) {
      const stored = defaults.find((d) => d.column_name === column)?.column_default;
      expect(stored, `${column} has a column default`).toBeDefined();
      expect(read[field], `${field}: the API default against the column default ${stored}`).toBe(literal(stored!));
    }
    // The first write stores a row; an unchanged field keeps the default it was read with.
    const first = await h.patch(`/properties/${p}/billing-settings`, admin(), { version: 1, cycle: 'monthly' });
    expect(first.status).toBe(200);
    const { version: _v, ...stored } = first.body;
    const { version: _r, ...expected } = read;
    expect(stored).toEqual(expected);
  });
});

describe('RWA-01 / OQ-85 bank details exist nowhere in clear (every table, every schema)', () => {
  it('OQ-85: after a create, an edit, a replay, a change, errors of every kind and an open-year, no column of any table holds the holder, the bank name, the IFSC or the full account number', async () => {
    const p = await prop('Scan');
    const idem = key();
    const body = entityBody();
    const created = await postEntity(admin(), p, body, idem);
    expect(created.status).toBe(201);
    expect((await postEntity(admin(), p, body, idem)).status).toBe(201);
    const second = {
      ...bank,
      accountNumber: '440033002200',
      accountHolderName: `${HOLDER} Two`,
      bankName: `${BANK_NAME} Two`,
      ifsc: 'ZQQQ0MARK98',
    };
    expect(
      (await h.patch(`/properties/${p}/collecting-entities/${created.body.id}`, admin(), { version: 1, bank: second }))
        .status,
    ).toBe(200);
    const change = await postEntity(
      admin(),
      p,
      entityBody({
        effectiveFrom: undefined,
        bank: { ...bank, accountNumber: '330022001100', ifsc: 'ZQQQ0MARK97' },
        replacesEntityId: created.body.id,
        replacesVersion: 2,
      }),
    );
    expect(change.status, JSON.stringify(change.body)).toBe(201);
    await h.post(`/properties/${p}/collecting-entities/${change.body.id}/cancel-change`, admin(), { version: 1 });
    await openYear(admin(), p, {
      collectingEntityId: created.body.id,
      series: 'invoice',
      financialYear: fyYear(todayIst(h), 4) + 1,
    });
    // Refusals that carry a bank field in the request.
    const leaks = [
      await postEntity(admin(), p, entityBody({ bank: { ...bank, ifsc: 'SECRETIFSC' } })),
      await postEntity(admin(), p, entityBody({ bank: { ...bank, accountNumber: '99887766aa' } })),
      await h.patch(`/properties/${p}/collecting-entities/${created.body.id}`, admin(), { version: 99, bank }),
      await postEntity(b.admin.accessToken, p, entityBody()),
    ];
    for (const r of leaks)
      for (const secret of [HOLDER, BANK_NAME, IFSC, ACCOUNT, 'SECRETIFSC', '99887766aa'])
        expect(JSON.stringify(r.body), secret).not.toContain(secret);

    const markers = [
      HOLDER,
      BANK_NAME,
      IFSC,
      ACCOUNT,
      second.accountNumber,
      second.ifsc,
      '330022001100',
      'ZQQQ0MARK97',
    ];
    const tables = await sql<{ table_schema: string; table_name: string }>(
      `SELECT table_schema, table_name FROM information_schema.tables
        WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema')`,
    );
    expect(tables.length).toBeGreaterThan(30);
    const found: string[] = [];
    for (const t of tables) {
      // text of every row, bytea rendered as latin1 so a plain copy inside ciphertext would still be found
      const rows = await sql<{ t: string }>(
        `SELECT row_to_json(x)::text AS t FROM "${t.table_schema}"."${t.table_name}" x`,
      );
      const text = rows.map((r) => r.t).join('\n');
      for (const m of markers) if (text.includes(m)) found.push(`${t.table_schema}.${t.table_name}: ${m}`);
      const binary = await sql<{ c: string }>(
        `SELECT column_name AS c FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND data_type = 'bytea'`,
        [t.table_schema, t.table_name],
      );
      for (const { c } of binary) {
        const raw = await sql<{ v: Buffer | null }>(`SELECT "${c}" AS v FROM "${t.table_schema}"."${t.table_name}"`);
        for (const r of raw)
          if (r.v && markers.some((m) => r.v!.toString('latin1').includes(m)))
            found.push(`${t.table_schema}.${t.table_name}.${c} (bytes)`);
      }
    }
    expect(found).toEqual([]);
  });
});

describe('RWA-01 / OQ-85 the sealed copy in the idempotency record is ciphertext, not bytes written as numbers (the text scan cannot see those)', () => {
  it('OQ-85: the stored sealed bank fields, decoded from their number arrays, hold no marker, open only under the receivables key and only for their own entity', async () => {
    const p = await prop('Sealed');
    const created = await postEntity(admin(), p, entityBody());
    expect(created.status).toBe(201);
    const rows = await sql<{
      response: { sealedBank: { kekVersion: number; wrappedDek: number[]; sealed: number[] } };
    }>(`SELECT response FROM receivables.idempotency_key WHERE tenant_id = $1 AND response->>'id' = $2`, [
      a.tenantId,
      created.body.id,
    ]);
    expect(rows).toHaveLength(1);
    const { sealedBank } = rows[0]!.response;
    expect(sealedBank.kekVersion).toBe(1);
    const sealed = Uint8Array.from(sealedBank.sealed);
    const wrapped = Uint8Array.from(sealedBank.wrappedDek);
    for (const bytes of [sealed, wrapped])
      for (const marker of [HOLDER, BANK_NAME, IFSC, ACCOUNT])
        expect(Buffer.from(bytes).toString('latin1'), marker).not.toContain(marker);
    // The same bytes as the entity row hold (one seal, two places), and they are the receivables key's ciphertext.
    const [entityRow] = await sql<{ bank_sealed: Buffer; wrapped_dek: Buffer }>(
      `SELECT bank_sealed, wrapped_dek FROM receivables.collecting_entity WHERE id = $1`,
      [created.body.id],
    );
    expect(Buffer.from(sealed).equals(entityRow!.bank_sealed)).toBe(true);
    expect(Buffer.from(wrapped).equals(entityRow!.wrapped_dek)).toBe(true);
    // The development key of the composition root (the test harness runs outside staging and production).
    const vault = new ReceivablesBankVault(Buffer.alloc(32, 11));
    const material = { kekVersion: sealedBank.kekVersion, wrappedDek: wrapped, sealed };
    expect(await vault.open(material, created.body.id)).toEqual(bank);
    await expect(vault.open(material, h.ids.next())).rejects.toThrow();
    await expect(new ReceivablesBankVault(Buffer.alloc(32, 12)).open(material, created.body.id)).rejects.toThrow();
  });
});

describe('API-08 the lists of the slice answer query oddities as an existing list of another context does', () => {
  let shared: string;
  beforeAll(async () => {
    shared = await prop('Odd');
    expect((await postEntity(admin(), shared)).status).toBe(201);
  }, 120_000);
  const encode = (value: string) => Buffer.from(value).toString('base64url');
  const NUL = String.fromCharCode(0);
  const ODD: Record<string, Record<string, string>> = {
    'cursor: text': { cursor: encode('x') },
    'cursor: json pair': { cursor: encode(JSON.stringify(['x', 'y'])) },
    'cursor: NUL': { cursor: encode(`x${NUL}y`) },
    'cursor: a uuid of nobody': { cursor: encode('01936f00-0000-7000-8000-000000000001') },
    'limit 0': { limit: '0' },
    'limit 201': { limit: '201' },
    'limit abc': { limit: 'abc' },
    'fields unknown': { fields: 'doesNotExist' },
    'fields empty': { fields: '' },
  };
  it.each(Object.keys(ODD))(
    'API-08: %s gets the same status on the entities, the series and the amenities list',
    async (name) => {
      const statuses = {
        amenities: (await h.get(`/properties/${a.p1}/amenities`, admin(), ODD[name])).status,
        entities: (await h.get(`/properties/${shared}/collecting-entities`, admin(), ODD[name])).status,
        series: (await h.get(`/properties/${shared}/number-series`, admin(), ODD[name])).status,
      };
      expect(statuses.entities, JSON.stringify(statuses)).toBe(statuses.amenities);
      expect(statuses.series, JSON.stringify(statuses)).toBe(statuses.amenities);
    },
  );
});

describe('API-08 and input oddities never reach a 5xx, and an oversized or foreign-typed body is an envelope', () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await fixture();
  }, 240_000);

  it('API-08: fields naming prototype members, nested paths, unknown names or a huge list is 200 or 400, never 5xx, and inherits nothing', async () => {
    for (const fields of [
      '__proto__',
      'constructor',
      'toString,hasOwnProperty',
      'bank.accountNumber',
      'bank',
      'nope',
      'a,'.repeat(500),
      '',
    ]) {
      for (const path of [
        'collecting-entities',
        `collecting-entities/${f.entity}`,
        'billing-settings',
        'number-series',
      ]) {
        const res = await h.get(`/properties/${f.p}/${path}`, admin(), { fields });
        expect([200, 400], `${path} fields=${fields.slice(0, 30)}: ${res.status}`).toContain(res.status);
        const text = JSON.stringify(res.body);
        expect(text).not.toContain(ACCOUNT);
        if (res.status === 200) expect(Object.prototype.hasOwnProperty.call(res.body, 'constructor')).toBe(false);
      }
    }
    const nested = await h.get(`/properties/${f.p}/collecting-entities/${f.entity}`, admin(), { fields: 'bank' });
    expect(JSON.stringify(nested.body)).not.toContain(ACCOUNT);
  });

  it('API-08: limit given twice, as 1e1, with a space or as a huge number, and a cursor of 10 KB are 200 or 400, never 5xx', async () => {
    for (const q of [
      'limit=1&limit=2',
      'limit=1e1',
      'limit=%201',
      'limit=99999999999999999999',
      `cursor=${'A'.repeat(10_000)}`,
      'sort=id',
      'include=bank',
      'include=a&include=b',
    ]) {
      for (const path of ['collecting-entities', 'number-series']) {
        const res = await h.req('get', `/properties/${f.p}/${path}?${q}`, { token: admin() });
        expect([200, 400], `${path}?${q.slice(0, 40)}: ${res.status}`).toContain(res.status);
      }
    }
  });

  const HUGE = 'x'.repeat(3_000_000);
  const SENDERS: [string, () => Promise<{ status: number; text: string; body: { error?: { requestId?: string } } }>][] =
    [
      [
        'oversized JSON on POST collecting-entities',
        () =>
          h
            .req('post', `/properties/${f.p}/collecting-entities`, {
              token: admin(),
              headers: { 'Idempotency-Key': key(), 'Content-Type': 'application/json' },
            })
            .send(JSON.stringify({ legalName: HUGE })),
      ],
      [
        'oversized JSON on PATCH billing-settings',
        () =>
          h
            .req('patch', `/properties/${f.p}/billing-settings`, {
              token: admin(),
              headers: { 'Content-Type': 'application/json' },
            })
            .send(JSON.stringify({ version: 1, pad: HUGE })),
      ],
      [
        'oversized JSON on POST /properties (another context, signed in)',
        () =>
          h
            .req('post', '/properties', { token: admin(), headers: { 'Content-Type': 'application/json' } })
            .send(JSON.stringify({ name: HUGE })),
      ],
      [
        'oversized JSON, not signed in',
        () =>
          h
            .req('post', '/properties', { headers: { 'Content-Type': 'application/json' } })
            .send(JSON.stringify({ name: HUGE })),
      ],
      [
        'text/plain body',
        () =>
          h
            .req('post', `/properties/${f.p}/collecting-entities`, {
              token: admin(),
              headers: { 'Idempotency-Key': key(), 'Content-Type': 'text/plain' },
            })
            .send('legalName=x'),
      ],
      [
        'form body',
        () =>
          h
            .req('patch', `/properties/${f.p}/billing-settings`, {
              token: admin(),
              headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            })
            .send('version=1&batchSize=5'),
      ],
    ];
  it.each(SENDERS)('API-01: %s is a 4xx error envelope with a request id, never HTML or 5xx', async (_label, send) => {
    const r = await send();
    expect(r.status, r.text.slice(0, 160)).toBeGreaterThanOrEqual(400);
    expect(r.status, r.text.slice(0, 160)).toBeLessThan(500);
    expect(typeof r.body?.error?.requestId, `${r.status} ${r.text.slice(0, 80)}`).toBe('string');
  });

  it('RWA-01: a PATCH of the entity validates like a create (bank pieces, registration, dates) and a body naming fields it may not set cannot set them', async () => {
    const p = await prop();
    const e = await postEntity(admin(), p);
    const bad: [string, Record<string, unknown>][] = [
      ['a bank without the IFSC', { bank: { ...bank, ifsc: undefined } }],
      ['a bank with a short account number', { bank: { ...bank, accountNumber: '123' } }],
      ['a bank as null', { bank: null }],
      ['a malformed registration', { taxRegistration: 'NOT-A-GSTIN' }],
      ['a malformed date', { effectiveFrom: '2024-02-30' }],
      ['a legal name of 201 characters', { legalName: 'N'.repeat(201) }],
      ['a blank legal name', { legalName: '   ' }],
    ];
    for (const [name, over] of bad) {
      const res = await h.patch(`/properties/${p}/collecting-entities/${e.body.id}`, admin(), { version: 1, ...over });
      expect(errorOf(res), name).toBe('400 VALIDATION_FAILED');
    }
    const forced = await h.patch(`/properties/${p}/collecting-entities/${e.body.id}`, admin(), {
      version: 1,
      legalName: 'Renamed',
      id: h.ids.next(),
      tenantId: b.tenantId,
      propertyId: h.ids.next(),
      cancelledAt: '2020-01-01T00:00:00Z',
      effectiveTo: '2030-01-01',
      used: true,
      status: 'cancelled',
    });
    expect(forced.status, JSON.stringify(forced.body)).toBe(200);
    expect(forced.body).toMatchObject({
      id: e.body.id,
      propertyId: p,
      effectiveTo: null,
      used: false,
      status: 'in_force',
      version: 2,
    });
    expect(
      await sql(`SELECT tenant_id, cancelled_at, effective_to FROM receivables.collecting_entity WHERE id = $1`, [
        e.body.id,
      ]),
    ).toEqual([{ tenant_id: a.tenantId, cancelled_at: null, effective_to: null }]);
  });
});

describe('API contract: every status and code an answer carries is documented for its operation', () => {
  const document = JSON.parse(
    readFileSync(join(__dirname, '../../../packages/contracts/openapi/openapi.json'), 'utf8'),
  ) as {
    paths: Record<string, Record<string, { responses: Record<string, { description: string }> }>>;
  };
  let f: Fixture;
  beforeAll(async () => {
    f = await fixture();
  }, 240_000);

  const docOf = (method: string, template: string) =>
    document.paths[`/api/v1/properties/{propertyId}${template}`]?.[method.toLowerCase()];
  const GENERIC: Record<number, string[]> = {
    // The catalogue of generic codes that every status description lists in its first sentence.
    401: ['UNAUTHENTICATED'],
  };
  const undocumented: string[] = [];
  const reached = new Map<string, Set<number>>();
  function check(
    method: string,
    template: string,
    res: { status: number; body: { error?: { code?: string } } },
    label: string,
  ) {
    const op = docOf(method, template);
    const opKey = `${method} ${template}`;
    reached.set(opKey, (reached.get(opKey) ?? new Set<number>()).add(res.status));
    if (!op) return undocumented.push(`${method} ${template}: not in the OpenAPI document`);
    const entry = op.responses[String(res.status)];
    if (!entry) return undocumented.push(`${method} ${template} ${label}: status ${res.status} is not documented`);
    const code = res.body?.error?.code;
    if (code && !entry.description.includes(code) && !(GENERIC[res.status] ?? []).includes(code))
      undocumented.push(`${method} ${template} ${label}: ${res.status} ${code} is not named in "${entry.description}"`);
  }

  it('API-03: a battery of valid and invalid requests on all ten operations only ever returns documented statuses and codes', async () => {
    const P = `/properties/${f.p}`;
    const missing = h.ids.next();
    const year = fyYear(todayIst(h), 4);
    const cases: [string, string, () => Promise<{ status: number; body: { error?: { code?: string } } }>, string][] = [
      ['GET', '/collecting-entities', () => h.get(`${P}/collecting-entities`, admin()), 'ok'],
      ['GET', '/collecting-entities', () => h.get(`${P}/collecting-entities`, null), 'no token'],
      [
        'GET',
        '/collecting-entities',
        () => h.get(`${P}/collecting-entities`, f.staff.frontDesk.accessToken),
        'front desk',
      ],
      ['GET', '/collecting-entities', () => h.get(`${P}/collecting-entities`, b.admin.accessToken), 'foreign'],
      ['GET', '/collecting-entities', () => h.get(`${P}/collecting-entities`, admin(), { limit: 0 }), 'limit 0'],
      [
        'GET',
        '/collecting-entities',
        () => h.get(`/properties/not-a-uuid/collecting-entities`, admin()),
        'malformed property id',
      ],
      ['GET', '/collecting-entities/{entityId}', () => h.get(`${P}/collecting-entities/${f.entity}`, admin()), 'ok'],
      [
        'GET',
        '/collecting-entities/{entityId}',
        () => h.get(`${P}/collecting-entities/${missing}`, admin()),
        'unknown',
      ],
      [
        'GET',
        '/collecting-entities/{entityId}',
        () => h.get(`${P}/collecting-entities/not-a-uuid`, admin()),
        'malformed id',
      ],
      [
        'GET',
        '/collecting-entities/{entityId}',
        () => h.get(`${P}/collecting-entities/${f.entity}`, f.staff.consumer.accessToken),
        'consumer',
      ],
      [
        'POST',
        '/collecting-entities',
        () => postEntity(admin(), f.p, entityBody({ effectiveFrom: undefined })),
        'no replaces',
      ],
      ['POST', '/collecting-entities', () => postEntity(admin(), f.p, { legalName: '' }), 'invalid'],
      ['POST', '/collecting-entities', () => postEntity(admin(), f.p, entityBody(), null), 'no key'],
      ['POST', '/collecting-entities', () => postEntity(f.staff.pm.accessToken, f.p), 'pm'],
      [
        'POST',
        '/collecting-entities',
        () =>
          postEntity(
            admin(),
            f.p,
            entityBody({ effectiveFrom: undefined, replacesEntityId: f.entity, replacesVersion: 2 }),
          ),
        'pending',
      ],
      [
        'POST',
        '/collecting-entities',
        () =>
          postEntity(
            admin(),
            f.p,
            entityBody({ effectiveFrom: undefined, replacesEntityId: f.entity, replacesVersion: 1 }),
          ),
        'stale',
      ],
      [
        'PATCH',
        '/collecting-entities/{entityId}',
        () => h.patch(`${P}/collecting-entities/${f.entity}`, admin(), { version: 1, legalName: 'X' }),
        'stale',
      ],
      [
        'PATCH',
        '/collecting-entities/{entityId}',
        () => h.patch(`${P}/collecting-entities/${f.entity}`, admin(), { legalName: 'X' }),
        'no version',
      ],
      [
        'PATCH',
        '/collecting-entities/{entityId}',
        () => h.patch(`${P}/collecting-entities/${missing}`, admin(), { version: 1, legalName: 'X' }),
        'unknown',
      ],
      [
        'PATCH',
        '/collecting-entities/{entityId}',
        () =>
          h.patch(`${P}/collecting-entities/${f.entity}`, f.staff.accountant.accessToken, {
            version: 2,
            legalName: 'X',
          }),
        'accountant',
      ],
      [
        'POST',
        '/collecting-entities/{entityId}/cancel-change',
        () => h.post(`${P}/collecting-entities/${f.entity}/cancel-change`, admin(), { version: 2 }),
        'in force',
      ],
      [
        'POST',
        '/collecting-entities/{entityId}/cancel-change',
        () => h.post(`${P}/collecting-entities/${f.change}/cancel-change`, admin(), { version: 9 }),
        'stale',
      ],
      [
        'POST',
        '/collecting-entities/{entityId}/cancel-change',
        () => h.post(`${P}/collecting-entities/${f.change}/cancel-change`, admin(), {}),
        'no version',
      ],
      ['GET', '/billing-settings', () => h.get(`${P}/billing-settings`, admin()), 'ok'],
      [
        'GET',
        '/billing-settings',
        () => h.get(`/properties/not-a-uuid/billing-settings`, admin()),
        'malformed property id',
      ],
      ['GET', '/billing-settings', () => h.get(`/properties/${missing}/billing-settings`, admin()), 'unknown property'],
      [
        'PATCH',
        '/billing-settings',
        () => h.patch(`${P}/billing-settings`, admin(), { version: 1, invoiceDay: 99 }),
        'invalid',
      ],
      [
        'PATCH',
        '/billing-settings',
        () => h.patch(`${P}/billing-settings`, admin(), { version: 7, invoiceDay: 2 }),
        'stale',
      ],
      [
        'PATCH',
        '/billing-settings',
        () => h.patch(`${P}/billing-settings`, admin(), { version: 1, proRataEnabled: true }),
        'flag',
      ],
      ['GET', '/number-series', () => h.get(`${P}/number-series`, admin()), 'ok'],
      ['GET', '/number-series', () => h.get(`${P}/number-series`, admin(), { limit: 'x' }), 'limit x'],
      [
        'POST',
        '/number-series',
        () => openYear(admin(), f.p, { collectingEntityId: f.entity, series: 'invoice', financialYear: year + 1 }),
        'ok',
      ],
      [
        'POST',
        '/number-series',
        () => openYear(admin(), f.p, { collectingEntityId: f.entity, series: 'invoice', financialYear: year + 1 }),
        'again',
      ],
      [
        'POST',
        '/number-series',
        () => openYear(admin(), f.p, { collectingEntityId: f.entity, series: 'invoice', financialYear: year + 3 }),
        'far year',
      ],
      [
        'POST',
        '/number-series',
        () => openYear(admin(), f.p, { collectingEntityId: f.change, series: 'opening', financialYear: year - 1 }),
        'past year',
      ],
      [
        'POST',
        '/number-series',
        () => openYear(admin(), f.p, { collectingEntityId: missing, series: 'invoice', financialYear: year }),
        'unknown entity',
      ],
      [
        'POST',
        '/number-series',
        () => openYear(admin(), f.p, { collectingEntityId: f.entity, series: 'invoice', financialYear: year }, null),
        'no key',
      ],
      [
        'PATCH',
        '/number-series/{seriesId}',
        () => h.patch(`${P}/number-series/${f.invoiceSeries}`, admin(), { version: 1, nextNumber: 9 }),
        'ok',
      ],
      [
        'PATCH',
        '/number-series/{seriesId}',
        () => h.patch(`${P}/number-series/${f.invoiceSeries}`, admin(), { version: 1, nextNumber: 9 }),
        'stale',
      ],
      [
        'PATCH',
        '/number-series/{seriesId}',
        () => h.patch(`${P}/number-series/${f.invoiceSeries}`, admin(), { version: 2 }),
        'nothing',
      ],
      [
        'PATCH',
        '/number-series/{seriesId}',
        () => h.patch(`${P}/number-series/${missing}`, admin(), { version: 1, nextNumber: 9 }),
        'unknown',
      ],
      [
        'PATCH',
        '/number-series/{seriesId}',
        () => h.patch(`${P}/number-series/not-a-uuid`, admin(), { version: 1, nextNumber: 9 }),
        'malformed id',
      ],
    ];
    // The same ten operations as the isolation table: no token, a role without the permission, another tenant.
    const ten = tenOperations(f);
    for (const [name, [method, template]] of Object.entries(OPERATION_DOC)) {
      const op = ten[name]!;
      cases.push([method, template, () => op.call(null), 'no token']);
      cases.push([method, template, () => op.call(f.staff.frontDesk.accessToken), 'front desk']);
      cases.push([method, template, () => op.call(b.admin.accessToken), 'another tenant']);
    }
    // 422: a key used again for another request.
    const reuse = key();
    const fresh = await prop('Reuse');
    cases.push([
      'POST',
      '/collecting-entities',
      () => postEntity(admin(), fresh, entityBody(), reuse),
      'first use of a key',
    ]);
    cases.push([
      'POST',
      '/collecting-entities',
      () => postEntity(admin(), fresh, entityBody({ legalName: 'Other' }), reuse),
      'key reused',
    ]);
    const reuseOpen = key();
    cases.push([
      'POST',
      '/number-series',
      () =>
        openYear(admin(), f.p, { collectingEntityId: f.change, series: 'opening', financialYear: year + 1 }, reuseOpen),
      'first use of a key',
    ]);
    cases.push([
      'POST',
      '/number-series',
      () =>
        openYear(admin(), f.p, { collectingEntityId: f.change, series: 'invoice', financialYear: year + 1 }, reuseOpen),
      'key reused',
    ]);
    // T1: an oversized JSON body is refused by the parser as 413 PAYLOAD_TOO_LARGE on every operation that takes a body.
    const TOO_BIG = JSON.stringify({ pad: 'x'.repeat(3_000_000) });
    const oversized = (method: 'post' | 'patch' | 'put', path: string) =>
      h
        .req(method, path, { token: admin(), headers: { 'Content-Type': 'application/json' } })
        .send(TOO_BIG) as Promise<{
        status: number;
        body: { error?: { code?: string } };
      }>;
    cases.push(['POST', '/collecting-entities', () => oversized('post', `${P}/collecting-entities`), 'too large']);
    cases.push([
      'PATCH',
      '/collecting-entities/{entityId}',
      () => oversized('patch', `${P}/collecting-entities/${f.entity}`),
      'too large',
    ]);
    cases.push([
      'POST',
      '/collecting-entities/{entityId}/cancel-change',
      () => oversized('post', `${P}/collecting-entities/${f.change}/cancel-change`),
      'too large',
    ]);
    cases.push(['PATCH', '/billing-settings', () => oversized('patch', `${P}/billing-settings`), 'too large']);
    cases.push(['POST', '/number-series', () => oversized('post', `${P}/number-series`), 'too large']);
    cases.push([
      'PATCH',
      '/number-series/{seriesId}',
      () => oversized('patch', `${P}/number-series/${f.invoiceSeries}`),
      'too large',
    ]);
    // D1: an archived property answers each write 422 PROPERTY_ARCHIVED, before the entity or series is looked up.
    const archived = await prop('Archived');
    expect((await h.post(`/properties/${archived}/archive`, admin(), { version: 1 })).status).toBe(200);
    const AP = `/properties/${archived}`;
    cases.push([
      'PATCH',
      '/collecting-entities/{entityId}',
      () => h.patch(`${AP}/collecting-entities/${missing}`, admin(), { version: 1, legalName: 'X' }),
      'archived',
    ]);
    cases.push([
      'POST',
      '/collecting-entities/{entityId}/cancel-change',
      () => h.post(`${AP}/collecting-entities/${missing}/cancel-change`, admin(), { version: 1 }),
      'archived',
    ]);
    cases.push([
      'PATCH',
      '/billing-settings',
      () => h.patch(`${AP}/billing-settings`, admin(), { version: 1, invoiceDay: 2 }),
      'archived',
    ]);
    cases.push([
      'PATCH',
      '/number-series/{seriesId}',
      () => h.patch(`${AP}/number-series/${missing}`, admin(), { version: 1, nextNumber: 9 }),
      'archived',
    ]);
    // I5 slice 1 (PAY-08, gate 14 of fix pass 2): the gateway-credential routes, so every status they document is reached.
    const GW = '/collecting-entities/{entityId}/gateway-credential';
    const gwPath = (p: string, entityId: string) =>
      `/properties/${p}/collecting-entities/${entityId}/gateway-credential`;
    const gwBody = (over: Record<string, unknown> = {}) => ({
      keyId: 'rzp_test_EXAMPLE0001',
      keySecret: 'SYNTH-QA-KEY-0a1b2c3d',
      webhookSecret: 'SYNTH-QA-WEBHOOK-4e5f6a7b',
      ...over,
    });
    const putGw = (
      token: string | null,
      p: string,
      entityId: string,
      body: unknown = gwBody(),
      idem: string | null = key(),
    ) => h.req('put', gwPath(p, entityId), { token, body, headers: idem ? { 'Idempotency-Key': idem } : {} });
    // A cancelled collecting entity (a scheduled change, cancelled) takes no credential: 409 INVALID_STATE.
    const gwProp = await prop('Gateway');
    const gwFirst = await postEntity(admin(), gwProp);
    expect(gwFirst.status, JSON.stringify(gwFirst.body)).toBe(201);
    const gwChange = await postEntity(
      admin(),
      gwProp,
      entityBody({
        effectiveFrom: undefined,
        replacesEntityId: gwFirst.body.id,
        replacesVersion: gwFirst.body.version,
      }),
    );
    expect(gwChange.status, JSON.stringify(gwChange.body)).toBe(201);
    const gwCancel = await h.post(
      `/properties/${gwProp}/collecting-entities/${gwChange.body.id}/cancel-change`,
      admin(),
      {
        version: gwChange.body.version,
      },
    );
    expect(gwCancel.status, JSON.stringify(gwCancel.body)).toBe(200);
    const gwReused = key();
    cases.push(['PUT', GW, () => putGw(admin(), f.p, f.entity), 'ok']);
    cases.push(['PUT', GW, () => putGw(admin(), f.p, f.entity, gwBody({ keySecret: 'short' })), 'invalid']);
    cases.push(['PUT', GW, () => putGw(admin(), f.p, f.entity, gwBody(), null), 'no key']);
    cases.push(['PUT', GW, () => putGw(null, f.p, f.entity), 'no token']);
    cases.push(['PUT', GW, () => putGw(f.staff.pm.accessToken, f.p, f.entity), 'pm']);
    cases.push(['PUT', GW, () => putGw(admin(), f.p, missing), 'unknown']);
    cases.push(['PUT', GW, () => putGw(b.admin.accessToken, f.p, f.entity), 'foreign']);
    cases.push(['PUT', GW, () => putGw(admin(), gwProp, gwChange.body.id), 'cancelled entity']);
    cases.push(['PUT', GW, () => oversized('put', gwPath(f.p, f.entity)), 'too large']);
    cases.push(['PUT', GW, () => putGw(admin(), f.p, f.entity, gwBody(), gwReused), 'first use of a key']);
    cases.push([
      'PUT',
      GW,
      () => putGw(admin(), f.p, f.entity, gwBody({ keyId: 'rzp_test_EXAMPLE0002' }), gwReused),
      'key reused',
    ]);
    cases.push(['PUT', GW, () => putGw(admin(), archived, missing), 'archived']);
    cases.push(['GET', GW, () => h.get(gwPath(f.p, f.entity), admin()), 'ok']);
    cases.push(['GET', GW, () => h.get(gwPath(f.p, f.entity), null), 'no token']);
    cases.push(['GET', GW, () => h.get(gwPath(f.p, f.entity), f.staff.consumer.accessToken), 'consumer']);
    cases.push(['GET', GW, () => h.get(gwPath(f.p, missing), admin()), 'unknown']);
    cases.push(['GET', GW, () => h.get(gwPath(f.p, f.entity), b.admin.accessToken), 'foreign']);
    const observed: string[] = [];
    for (const [method, template, call, label] of cases) {
      const res = await call();
      expect(res.status, `${method} ${template} ${label}`).toBeLessThan(500);
      observed.push(`${method} ${template} ${label} -> ${errorOf(res)}`);
      check(method, template, res, label);
    }
    // A battery that reached only one kind of answer would prove nothing.
    expect(new Set(observed.map((o) => o.split('-> ')[1]!.split(' ')[0])).size).toBeGreaterThanOrEqual(7);
    expect(undocumented, 'every returned status and code is documented for its operation').toEqual([]);
  });

  it('API-03: every status an operation documents is reached by the battery above, or by the client-version probe (426); none is documented without a way to get it', async () => {
    const probe = await h.req('get', `/properties/${f.p}/billing-settings`, {
      token: admin(),
      headers: { 'X-Client-Version': '0.0.1', 'X-Client-Platform': 'web' },
    });
    expect(probe.status, JSON.stringify(probe.body)).toBe(426);
    expect(probe.body.error.code).toBe('CLIENT_UPDATE_REQUIRED');
    const unreached: string[] = [];
    for (const [path, ops] of Object.entries(document.paths)) {
      if (!/\/(collecting-entities|number-series|billing-settings)/.test(path)) continue;
      for (const [method, op] of Object.entries(ops)) {
        const template = path.replace('/api/v1/properties/{propertyId}', '');
        const got = reached.get(`${method.toUpperCase()} ${template}`) ?? new Set<number>();
        for (const status of Object.keys(op.responses))
          if (Number(status) >= 400 && Number(status) !== 426 && !got.has(Number(status)))
            unreached.push(`${method.toUpperCase()} ${template} ${status}`);
      }
    }
    expect(unreached).toEqual([]);
  });

  it('API-03: the documented code list of an operation names a code once', () => {
    const duplicated: string[] = [];
    for (const [path, ops] of Object.entries(document.paths))
      if (
        path.includes('/collecting-entities') ||
        path.includes('/number-series') ||
        path.includes('/billing-settings')
      )
        for (const [method, op] of Object.entries(ops))
          for (const [status, r] of Object.entries(op.responses)) {
            const list = /Operation codes: (.*)\./.exec(r.description)?.[1]?.split(', ') ?? [];
            if (new Set(list).size !== list.length) duplicated.push(`${method} ${path} ${status}: ${list.join(', ')}`);
          }
    expect(duplicated).toEqual([]);
  });
});
