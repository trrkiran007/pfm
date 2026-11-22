import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { address, buildWorld, createStaff, freshToken, type World, type TenantWorld } from './support/world';

/**
 * A5 / OQ-84 / OQ-68: POST /properties/{id}/number-series opens the current or the next property-local financial year
 * when it is absent and the entity is live in it, with the latest prefix. The clock is fixed, so years are literals:
 * 15 February 2027 is in 2026, so 2026 and 2027 are the only years that can be opened (April start).
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let token: string;

const FEBRUARY = '2027-02-15T12:00:00';

async function at(istIso: string): Promise<void> {
  h.clock.advanceMs(Date.parse(`${istIso}+05:30`) - h.clock.now().getTime());
  token = await freshToken(h, a.admin);
}

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
}, 300_000);
beforeEach(async () => {
  await at(FEBRUARY);
});
afterAll(async () => {
  h?.clock.reset();
  await h?.close();
});

let serial = 0;
const registration = () => `30OPENY${String(++serial).padStart(4, '0')}O1Z5`;
const key = () => `open-year-key-${h.ids.next()}`;
const bank = {
  accountHolderName: 'Open Year Trust',
  accountNumber: '300400500600',
  ifsc: 'TEST0000001',
  bankName: 'Synthetic Test Bank',
};

async function property(timezone = 'Asia/Kolkata'): Promise<string> {
  const r = await h.post('/properties', token, {
    templateCode: 'RESIDENTIAL_COMMUNITY',
    name: `Open ${h.ids.next()}`,
    address: address('Open Road'),
    timezone,
    currency: 'INR',
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.id as string;
}
const createEntity = (p: string, over: Record<string, unknown> = {}, idem = key()) =>
  h.req('post', `/properties/${p}/collecting-entities`, {
    token,
    body: { legalName: 'Open Year Trust', taxRegistration: registration(), bank, ...over },
    headers: { 'Idempotency-Key': idem },
  });
async function setup(timezone?: string): Promise<{ p: string; entity: string }> {
  const p = await property(timezone);
  const r = await createEntity(p);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return { p, entity: r.body.id as string };
}
const open = (p: string, body: Record<string, unknown>, idem: string | null = key(), as: string | null = token) =>
  h.req('post', `/properties/${p}/number-series`, {
    token: as,
    body,
    headers: idem === null ? {} : { 'Idempotency-Key': idem },
  });
const request = (entity: string, financialYear = 2027, series = 'invoice') => ({
  collectingEntityId: entity,
  series,
  financialYear,
});
const stored = async (p: string) =>
  (
    await h.db.superPool.query<{ series: string; financial_year: number; prefix: string }>(
      `SELECT series, financial_year, prefix FROM receivables.number_series
        WHERE property_id = $1 AND retired_at IS NULL ORDER BY series, financial_year`,
      [p],
    )
  ).rows.map((r) => [r.series, r.financial_year, r.prefix]);
const UNTOUCHED = [
  ['invoice', 2026, 'INV'],
  ['opening', 2026, 'OPN'],
];

describe('OQ-84 the years that can be opened', () => {
  it('OQ-84: the next year opens with the latest prefix, number 1, unused, audited once', async () => {
    const { p, entity } = await setup();
    const r = await open(p, request(entity));
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toEqual({
      id: expect.any(String),
      collectingEntityId: entity,
      series: 'invoice',
      financialYear: 2027,
      financialYearLabel: '2027-28',
      prefix: 'INV',
      nextNumber: 1,
      used: false,
      version: 1,
    });
    expect(await stored(p)).toEqual([['invoice', 2026, 'INV'], ['invoice', 2027, 'INV'], UNTOUCHED[1]]);
    const { rows } = await h.db.superPool.query(
      `SELECT action, entity_type, actor_user_id, property_id, after FROM audit.audit_log WHERE entity_id = $1`,
      [r.body.id],
    );
    expect(rows).toEqual([
      {
        action: 'receivables.number_series.opened',
        entity_type: 'number_series',
        actor_user_id: a.admin.userId,
        property_id: p,
        after: { collectingEntityId: entity, series: 'invoice', financialYear: 2027, prefix: 'INV' },
      },
    ]);
  });

  it('OQ-68: a stale series: the current year opens directly and can be set before its first use', async () => {
    await at('2024-05-10T12:00:00');
    const { p, entity } = await setup();
    const old = (await h.get(`/properties/${p}/number-series`, token)).body.items.find(
      (s: { series: string }) => s.series === 'invoice',
    );
    const renamed = await h.patch(`/properties/${p}/number-series/${old.id}`, token, { version: 1, prefix: 'STL' });
    expect(renamed.status).toBe(200);
    await at(FEBRUARY);
    const r = await open(p, request(entity, 2026));
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({ financialYear: 2026, prefix: 'STL', nextNumber: 1 });
    const set = await h.patch(`/properties/${p}/number-series/${r.body.id}`, token, { version: 1, nextNumber: 40 });
    expect(set.status).toBe(200);
  });

  it('OQ-84: the next year opens while the current one is absent, and the current one then takes the latest prefix', async () => {
    await at('2025-05-10T12:00:00');
    const { p, entity } = await setup();
    await at(FEBRUARY);
    const next = await open(p, request(entity, 2027));
    expect(next.status, JSON.stringify(next.body)).toBe(201);
    const renamed = await h.patch(`/properties/${p}/number-series/${next.body.id}`, token, {
      version: 1,
      prefix: 'NXT',
    });
    expect(renamed.status).toBe(200);
    const current = await open(p, request(entity, 2026));
    expect(current.status, JSON.stringify(current.body)).toBe(201);
    expect(current.body.prefix).toBe('NXT');
  });

  it('OQ-84: opening cannot be chained into later years', async () => {
    const { p, entity } = await setup();
    expect((await open(p, request(entity, 2027))).status).toBe(201);
    const r = await open(p, request(entity, 2028));
    expect(r.status).toBe(400);
    expect(r.body.error).toMatchObject({ code: 'VALIDATION_FAILED', details: [{ field: 'financialYear' }] });
  });

  it('OQ-84: a past year is 400, also the one after a stale series', async () => {
    await at('2024-05-10T12:00:00');
    const { p, entity } = await setup();
    await at(FEBRUARY);
    const r = await open(p, request(entity, 2025));
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('VALIDATION_FAILED');
    expect(await stored(p)).toEqual([
      ['invoice', 2024, 'INV'],
      ['opening', 2024, 'OPN'],
    ]);
  });

  it.each([2026, 2027])('OQ-84: the year %i that exists is 409 CONFLICT on financialYear', async (year) => {
    const { p, entity } = await setup();
    if (year === 2027) expect((await open(p, request(entity, year))).status).toBe(201);
    const before = await stored(p);
    const r = await open(p, request(entity, year));
    expect(r.status).toBe(409);
    expect(r.body.error).toMatchObject({ code: 'CONFLICT', details: [{ field: 'financialYear' }] });
    expect(await stored(p)).toEqual(before);
  });

  it('OQ-84 / BR-RWA-02: an entity that is not live in the year is 409 INVALID_STATE', async () => {
    await at('2027-03-31T12:00:00');
    const { p, entity } = await setup();
    const change = await createEntity(p, { replacesEntityId: entity, replacesVersion: 1 });
    expect(change.status, JSON.stringify(change.body)).toBe(201);
    const ended = await open(p, request(entity, 2027));
    expect(ended.status, JSON.stringify(ended.body)).toBe(409);
    expect(ended.body.error.code).toBe('INVALID_STATE');
    const cancelled = await h.post(`/properties/${p}/collecting-entities/${change.body.id}/cancel-change`, token, {
      version: 1,
    });
    expect(cancelled.status).toBe(200);
    const ofCancelled = await open(p, request(change.body.id, 2027));
    expect(ofCancelled.status, JSON.stringify(ofCancelled.body)).toBe(409);
    expect(ofCancelled.body.error.code).toBe('INVALID_STATE');
    expect((await open(p, request(entity, 2027))).status).toBe(201);
  });

  it('BR-MNY-06: current and next are those of the property-local day', async () => {
    // 08:00 IST on 1 April 2027 is 19:30 on 31 March in Los Angeles: still 2026 there, already 2027 in Kolkata.
    await at('2027-04-01T08:00:00');
    const west = await setup('America/Los_Angeles');
    const east = await setup();
    expect((await open(west.p, request(west.entity, 2028))).status).toBe(400);
    expect((await open(west.p, request(west.entity, 2027))).status).toBe(201);
    expect((await open(east.p, request(east.entity, 2028))).status).toBe(201);
  });

  it('OQ-68: the year follows the start month of the property', async () => {
    const { p, entity } = await setup();
    const month = await h.patch(`/properties/${p}/billing-settings`, token, { version: 1, financialYearStartMonth: 1 });
    expect(month.status).toBe(200);
    const r = await open(p, request(entity, 2028));
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({ financialYear: 2028, financialYearLabel: '2028' });
  });
});

describe('OQ-84 validation, permission and isolation', () => {
  it.each([
    ['year 1999', { financialYear: 1999 }],
    ['year 3000', { financialYear: 3000 }],
    ['a fractional year', { financialYear: 2027.5 }],
    ['a year as text', { financialYear: '2027' }],
    ['no year', { financialYear: undefined }],
    ['an unknown kind', { series: 'receipt' }],
    ['a malformed entity id', { collectingEntityId: 'not-an-id' }],
    ['no entity', { collectingEntityId: undefined }],
  ])('OQ-84: %s is 400 VALIDATION_FAILED and writes nothing', async (_name, over) => {
    const { p, entity } = await setup();
    const r = await open(p, { ...request(entity), ...over });
    expect(r.status, JSON.stringify(r.body)).toBe(400);
    expect(r.body.error.code).toBe('VALIDATION_FAILED');
    expect(await stored(p)).toEqual(UNTOUCHED);
  });

  it.each([
    [null, 'IDEMPOTENCY_KEY_REQUIRED'],
    ['short', 'IDEMPOTENCY_KEY_INVALID'],
  ] as const)('ADR-0007: the key %s is 400 %s', async (idem, code) => {
    const { p, entity } = await setup();
    const r = await open(p, request(entity), idem);
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe(code);
  });

  it('OQ-73: the administrator and the accountant open; every other role is 403 and an anonymous caller 401', async () => {
    const { p, entity } = await setup();
    for (const role of ['PROPERTY_MANAGER', 'AUDITOR', 'FRONT_DESK', 'CONSUMER'] as const) {
      const user = await createStaff(h, token, role, [p]);
      const r = await open(p, request(entity), key(), user.accessToken);
      expect(r.status, role).toBe(403);
      expect(r.body.error.code, role).toBe('FORBIDDEN');
    }
    expect((await open(p, request(entity), key(), null)).status).toBe(401);
    expect(await stored(p)).toEqual(UNTOUCHED);
    const accountant = await createStaff(h, token, 'ACCOUNTANT', [p]);
    expect((await open(p, request(entity), key(), accountant.accessToken)).status).toBe(201);
    expect((await open(p, request(entity, 2027, 'opening'))).status).toBe(201);
  });

  it('ORG-04: the billing module off is 403 MODULE_DISABLED', async () => {
    const { p, entity } = await setup();
    const current = await h.get(`/properties/${p}`, token);
    const off = await h.patch(`/properties/${p}/modules`, token, {
      modules: { billing: false },
      version: current.body.version,
    });
    expect(off.status).toBe(200);
    const r = await open(p, request(entity));
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('MODULE_DISABLED');
  });

  const deniedRows = async (requestId: string) =>
    (
      await h.db.superPool.query(
        `SELECT action, entity_type, entity_id, actor_user_id FROM audit.audit_log WHERE request_id = $1`,
        [requestId],
      )
    ).rows;

  it('@isolation NFR-08: another tenant and a manager of another property get an audited 404', async () => {
    const { p, entity } = await setup();
    for (const who of [w.beta.admin, a.pm2]) {
      const r = await open(p, request(entity), key(), await freshToken(h, who));
      expect(r.status).toBe(404);
      expect(await deniedRows(r.body.error.requestId)).toEqual([
        { action: 'access.denied', entity_type: 'number_series', entity_id: null, actor_user_id: who.userId },
      ]);
    }
    expect(await stored(p)).toEqual(UNTOUCHED);
  });

  it('@isolation BR-ACC-01: an entity of another property, or an unknown one, is an audited 404 with its id', async () => {
    const one = await setup();
    const two = await setup();
    for (const id of [two.entity, h.ids.next()]) {
      const r = await open(one.p, request(id));
      expect(r.status).toBe(404);
      expect(await deniedRows(r.body.error.requestId)).toEqual([
        { action: 'access.denied', entity_type: 'collecting_entity', entity_id: id, actor_user_id: a.admin.userId },
      ]);
    }
    expect(await stored(two.p)).toEqual(UNTOUCHED);
  });
});

describe('ADR-0007 idempotency and concurrency of opening a year', () => {
  it('ADR-0007: a replay returns the first result, also after the row changed and the year has begun', async () => {
    await at('2027-03-31T20:00:00');
    const { p, entity } = await setup();
    const idem = key();
    const first = await open(p, request(entity), idem);
    expect(first.status).toBe(201);
    const patched = await h.patch(`/properties/${p}/number-series/${first.body.id}`, token, {
      version: 1,
      nextNumber: 9,
    });
    expect(patched.status).toBe(200);
    await at('2027-04-01T09:00:00');
    const replay = await open(p, request(entity), idem);
    expect(replay.status).toBe(201);
    expect(replay.body).toEqual(first.body);
    expect(await stored(p)).toHaveLength(3);
  });

  it('ADR-0007: the key with another payload, or on another property, is 422 IDEMPOTENCY_KEY_REUSED', async () => {
    const { p, entity } = await setup();
    const other = await setup();
    const idem = key();
    expect((await open(p, request(entity), idem)).status).toBe(201);
    for (const r of [
      await open(p, request(entity, 2027, 'opening'), idem),
      await open(other.p, request(entity), idem),
    ]) {
      expect(r.status).toBe(422);
      expect(r.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    }
    expect(await stored(p)).toHaveLength(3);
  });

  it('OQ-84 @concurrency: 10 opens with their own keys give 1 created and 9 CONFLICT, one row', async () => {
    const { p, entity } = await setup();
    const rs = await Promise.all(Array.from({ length: 10 }, () => open(p, request(entity))));
    expect(rs.filter((r) => r.status === 201)).toHaveLength(1);
    const refused = rs.filter((r) => r.status !== 201).map((r) => `${r.status} ${r.body.error.code}`);
    expect(refused).toEqual(Array(9).fill('409 CONFLICT'));
    expect(await stored(p)).toHaveLength(3);
  });

  it('ADR-0007 @concurrency: 10 opens with one key all answer the one series', async () => {
    const { p, entity } = await setup();
    const idem = key();
    const rs = await Promise.all(Array.from({ length: 10 }, () => open(p, request(entity), idem)));
    expect(rs.map((r) => r.status)).toEqual(Array(10).fill(201));
    expect(new Set(rs.map((r) => r.body.id)).size).toBe(1);
    expect(await stored(p)).toHaveLength(3);
  });

  it('ADR-0007 @concurrency: one key on an open and on an entity change is one success and one reuse, never a deadlock', async () => {
    for (let round = 0; round < 10; round++) {
      const { p, entity } = await setup();
      const idem = key();
      const rs = await Promise.all([
        open(p, request(entity), idem),
        createEntity(p, { replacesEntityId: entity, replacesVersion: 1 }, idem),
      ]);
      const answers = rs.map((r) => (r.status === 201 ? '201' : `${r.status} ${r.body.error.code}`)).sort();
      expect(answers).toEqual(['201', '422 IDEMPOTENCY_KEY_REUSED']);
    }
  });
});
