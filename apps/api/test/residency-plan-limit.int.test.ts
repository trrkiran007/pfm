import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { csvPost, expectStatus } from './support/registry';
import { buildWorld, createProperty, createStaff, type World } from './support/world';

/**
 * M3 / ORG-06: the member plan limit counts members of the whole tenant, under the tenant advisory lock, on every
 * creation path (create, import, join approval, family materialisation). The plan's member limit is set low here.
 */
let h: Harness;
let w: World;
const LIMIT = 4;

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  await h.db.superPool.query(
    `UPDATE tenancy.plan SET limits = jsonb_set(limits, '{members}', $1::jsonb) WHERE code = 'ENTERPRISE'`,
    [String(LIMIT)],
  );
}, 240_000);
afterAll(async () => {
  h?.clock.reset();
  await h?.close();
});

const admin = () => w.alpha.admin.accessToken;
let counter = 0;
const mobile = () => `+919766${String(++counter + 300000).padStart(6, '0')}`;

async function createMember(pid: string) {
  return h.post(`/properties/${pid}/members`, admin(), { name: `Limit ${counter}`, mobile: mobile() });
}

async function membersInTenant(): Promise<number> {
  const r = await h.db.superPool.query(`SELECT count(*)::int AS n FROM residency.member WHERE tenant_id = $1`, [
    w.alpha.tenantId,
  ]);
  return r.rows[0].n as number;
}

describe('M3 / ORG-06: the member plan limit is tenant-wide on every creation path', () => {
  it('M3 / ORG-06: the member limit counts members across properties; the create beyond it is 422 PLAN_LIMIT_REACHED', async () => {
    const p1 = await createProperty(h, admin(), 'Limit A');
    const p2 = await createProperty(h, admin(), 'Limit B');
    // Fill to the limit, split across two properties, so a per-property count would let one more through.
    for (let i = 0; i < LIMIT; i++) {
      const pid = i % 2 === 0 ? p1 : p2;
      expect((await createMember(pid)).status).toBe(201);
    }
    expect(await membersInTenant()).toBe(LIMIT);
    const res = await createMember(p2);
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.error.code).toBe('PLAN_LIMIT_REACHED');
    expect(await membersInTenant()).toBe(LIMIT);
  });

  it('M3 / ORG-06: an import that would exceed the limit is refused whole with 422 and creates nothing', async () => {
    const pid = await createProperty(h, admin(), 'Limit Import');
    const before = await membersInTenant();
    const csv = ['name,mobile', 'Import One,+919777000001', 'Import Two,+919777000002'].join('\n');
    const res = await csvPost(h, `/properties/${pid}/members/import`, admin(), csv);
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.error.code).toBe('PLAN_LIMIT_REACHED');
    expect(await membersInTenant()).toBe(before);
  });

  it('@concurrency M3 / ORG-06: parallel creations across two properties never exceed the limit', async () => {
    // Fresh tenant state: limit minus what exists now, requested in parallel from both properties.
    const p1 = await createProperty(h, admin(), 'Race A');
    const p2 = await createProperty(h, admin(), 'Race B');
    const current = await membersInTenant();
    const attempts = Array.from({ length: 6 }, (_, i) => (i % 2 === 0 ? p1 : p2));
    const results = await Promise.all(attempts.map((pid) => createMember(pid)));
    const created = results.filter((r) => r.status === 201).length;
    expect(created).toBeLessThanOrEqual(Math.max(0, LIMIT - current));
    for (const r of results) expect([201, 422]).toContain(r.status);
    expect(await membersInTenant()).toBeLessThanOrEqual(LIMIT);
  });

  it('M3 / ORG-06: a join approval at the limit is 422 PLAN_LIMIT_REACHED and leaves the request pending', async () => {
    const pid = await createProperty(h, admin(), 'Limit Join');
    const code = (await expectStatus(await h.post(`/properties/${pid}/join-code`, admin(), {}), 200)).code as string;
    const joiner = await createStaff(h, w.beta.admin.accessToken, 'CONSUMER', [w.beta.p1], 'limitjoin');
    const req = await h.post('/join-requests', joiner.accessToken, { code, name: 'Limit Joiner', mobile: mobile() });
    expect(req.status, JSON.stringify(req.body)).toBe(201);
    while ((await membersInTenant()) < LIMIT) expect((await createMember(pid)).status).toBe(201);
    const res = await h.post(`/properties/${pid}/join-requests/${req.body.id}/approve`, admin(), {
      version: 1,
      occupancyType: 'owner',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.error.code).toBe('PLAN_LIMIT_REACHED');
    const still = await h.get(`/properties/${pid}/join-requests`, admin(), { status: 'pending' });
    expect(still.body.items.map((i: { id: string }) => i.id)).toContain(req.body.id);
  });
});
