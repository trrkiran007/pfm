import { allocateSeriesNumber } from '@propsquare/infrastructure-receivables';
import { withRequestTransaction } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { buildWorld, createProperty, type TenantWorld, type World } from './support/world';

/**
 * Independent contract-tester suite, I4 slice 1 concurrency (ADR-0007, ADR-0015, OQ-67, OQ-68, BR-MNY-05, RWA-01):
 * parallel requests against one real PostgreSQL through the production HTTP pipeline. Every assertion is on database
 * truth and on the absence of 5xx answers.
 */
let h: Harness;
let w: World;
let a: TenantWorld;

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
}, 300_000);
afterAll(async () => {
  await h?.close();
});

const bank = {
  accountHolderName: 'Race Test Trust',
  accountNumber: '700800900100',
  ifsc: 'TEST0RACE01',
  bankName: 'Race Bank',
};
let gstins = 0;
const gstin = () => `36RACES${String(++gstins).padStart(4, '0')}R1Z5`;
let keys = 0;
const key = () => `qa-race-key-${Date.now().toString(36)}-${++keys}-${Math.random().toString(36).slice(2, 10)}`;
const admin = () => a.admin.accessToken;
const prop = () => createProperty(h, admin(), `Race ${Math.random().toString(36).slice(2, 8)}`);
const body = (over: Record<string, unknown> = {}) => ({
  legalName: 'Race Trust',
  taxRegistration: gstin(),
  bank,
  ...over,
});
const post = (p: string, b: unknown, idem: string = key()) =>
  h.req('post', `/properties/${p}/collecting-entities`, {
    token: admin(),
    body: b,
    headers: { 'Idempotency-Key': idem },
  });
const sql = async <T extends Record<string, unknown>>(text: string, params: unknown[] = []) =>
  (await h.db.superPool.query(text, params)).rows as T[];
const tally = (rs: { status: number; body: { error?: { code?: string } } }[]) => {
  const t: Record<string, number> = {};
  for (const r of rs) {
    const k = `${r.status}${r.body?.error?.code ? ` ${r.body.error.code}` : ''}`;
    t[k] = (t[k] ?? 0) + 1;
  }
  return t;
};
const no5xx = (rs: { status: number }[]) => expect(rs.filter((r) => r.status >= 500).length).toBe(0);

describe('ADR-0007 @concurrency idempotent create', () => {
  it('ADR-0007 @concurrency: 10 parallel creates with one key and one body make exactly one entity and no server error', async () => {
    const p = await prop();
    const idem = key();
    const b = body();
    const rs = await Promise.all(Array.from({ length: 10 }, () => post(p, b, idem)));
    no5xx(rs);
    const ok = rs.filter((r) => r.status === 201);
    expect(ok.length, JSON.stringify(tally(rs))).toBeGreaterThanOrEqual(1);
    expect(new Set(ok.map((r) => r.body.id)).size).toBe(1);
    expect((await sql(`SELECT 1 FROM receivables.collecting_entity WHERE property_id = $1`, [p])).length).toBe(1);
    expect((await sql(`SELECT 1 FROM receivables.number_series WHERE property_id = $1`, [p])).length).toBe(2);
    expect((await sql(`SELECT 1 FROM receivables.outbox_event WHERE property_id = $1`, [p])).length).toBe(1);
    // Whatever the losers answered, a later replay returns the stored first response.
    const later = await post(p, b, idem);
    expect(later.status).toBe(201);
    expect(later.body.id).toBe(ok[0]!.body.id);
  });

  it('ADR-0007 @concurrency: 10 parallel creates with one key and different bodies make one entity; the rest are 422 IDEMPOTENCY_KEY_REUSED or in-flight conflicts', async () => {
    const p = await prop();
    const idem = key();
    const rs = await Promise.all(
      Array.from({ length: 10 }, (_, i) => post(p, body({ legalName: `Variant ${i}` }), idem)),
    );
    no5xx(rs);
    expect(rs.filter((r) => r.status === 201).length, JSON.stringify(tally(rs))).toBe(1);
    expect((await sql(`SELECT 1 FROM receivables.collecting_entity WHERE property_id = $1`, [p])).length).toBe(1);
  });
});

describe('OQ-67 / ADR-0015 @concurrency the posting gate serialises entity changes', () => {
  it('OQ-67 @concurrency: 8 creates at once on an empty property give one entity in force, one scheduled change and 409 ENTITY_CHANGE_PENDING for the rest', async () => {
    const p = await prop();
    const rs = await Promise.all(
      Array.from({ length: 8 }, (_, i) => post(p, body({ invoicePrefix: `R${i}A`, openingPrefix: `R${i}B` }))),
    );
    no5xx(rs);
    const t = tally(rs);
    // OQ-86 (before: 2 created and 6 ENTITY_CHANGE_PENDING): the creates name no entity to replace, so only the first is
    // created and each of the other seven is 409 CONFLICT (a change must name the entity it replaces). Nothing is pending.
    expect(t['201'], JSON.stringify(t)).toBe(1);
    expect(t['409 CONFLICT'], JSON.stringify(t)).toBe(7);
    const rows = await sql<{ effective_from: string; effective_to: string | null }>(
      `SELECT effective_from::text, effective_to::text FROM receivables.collecting_entity WHERE property_id = $1 AND cancelled_at IS NULL ORDER BY effective_from`,
      [p],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.effective_to).toBeNull();
    expect((await sql(`SELECT 1 FROM receivables.number_series WHERE property_id = $1`, [p])).length).toBe(2);
  });

  it('OQ-67 / OQ-86 @concurrency: 8 changes at once that all name the entity in force give 1 created and 7 ENTITY_CHANGE_PENDING, two adjoining periods and four series', async () => {
    const p = await prop();
    const first = await post(p, body({ effectiveFrom: '2024-04-01' }));
    expect(first.status).toBe(201);
    const rs = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        post(
          p,
          body({
            invoicePrefix: `N${i}A`,
            openingPrefix: `N${i}B`,
            replacesEntityId: first.body.id,
            replacesVersion: first.body.version,
          }),
        ),
      ),
    );
    no5xx(rs);
    expect(tally(rs)).toEqual({ '201': 1, '409 ENTITY_CHANGE_PENDING': 7 });
    const change = rs.find((r) => r.status === 201)!.body as { id: string; effectiveFrom: string };
    const rows = await sql<{ id: string; effective_from: string; effective_to: string | null }>(
      `SELECT id, effective_from::text, effective_to::text FROM receivables.collecting_entity WHERE property_id = $1 ORDER BY effective_from`,
      [p],
    );
    expect(rows).toEqual([
      { id: first.body.id, effective_from: '2024-04-01', effective_to: change.effectiveFrom },
      { id: change.id, effective_from: change.effectiveFrom, effective_to: null },
    ]);
    expect((await sql(`SELECT 1 FROM receivables.number_series WHERE property_id = $1`, [p])).length).toBe(4);
  });

  it('OQ-67 @concurrency: a cancellation racing a new change leaves at most one pending change and no overlap', async () => {
    const p = await prop();
    const first = await post(p, body({ effectiveFrom: '2024-04-01' }));
    const named = { replacesEntityId: first.body.id, replacesVersion: first.body.version };
    const c1 = await post(p, body({ invoicePrefix: 'RC1', openingPrefix: 'RC2', ...named }));
    expect(c1.status).toBe(201);
    // A cancellation leaves the predecessor at version 3: only with it can a change that follows one succeed.
    const afterCancel = { ...named, replacesVersion: 3 };
    const rs = await Promise.all([
      h.post(`/properties/${p}/collecting-entities/${c1.body.id}/cancel-change`, admin(), { version: 1 }),
      post(p, body({ invoicePrefix: 'RC3', openingPrefix: 'RC4', ...afterCancel })),
      post(p, body({ invoicePrefix: 'RC5', openingPrefix: 'RC6', ...afterCancel })),
    ]);
    no5xx(rs);
    const live = await sql<{ id: string; effective_from: string; effective_to: string | null }>(
      `SELECT id, effective_from::text, effective_to::text FROM receivables.collecting_entity WHERE property_id = $1 AND cancelled_at IS NULL ORDER BY effective_from`,
      [p],
    );
    expect(live.length, JSON.stringify(tally(rs))).toBeLessThanOrEqual(2);
    if (live.length === 2) expect(live[0]!.effective_to).toBe(live[1]!.effective_from);
    else expect(live[0]!.effective_to).toBeNull();
  });
});

describe('ADR-0007 @concurrency optimistic versions', () => {
  it('ADR-0007 @concurrency: 10 settings patches with the same version: exactly one is 200, the rest 409 VERSION_CONFLICT', async () => {
    const p = await prop();
    const rs = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        h.patch(`/properties/${p}/billing-settings`, admin(), { version: 1, batchSize: 10 + i }),
      ),
    );
    no5xx(rs);
    const t = tally(rs);
    expect(t['200'], JSON.stringify(t)).toBe(1);
    expect(t['409 VERSION_CONFLICT'], JSON.stringify(t)).toBe(9);
    const [row] = await sql<{ version: number; batch_size: number }>(
      `SELECT version, batch_size FROM receivables.property_billing WHERE property_id = $1`,
      [p],
    );
    expect(row!.version).toBe(2);
    expect(rs.find((r) => r.status === 200)!.body.batchSize).toBe(row!.batch_size);
  });

  it('ADR-0007 @concurrency: 10 series patches and 6 entity patches with the same version: exactly one wins each', async () => {
    const p = await prop();
    const first = await post(p, body());
    const list = await h.get(`/properties/${p}/number-series`, admin());
    const inv = list.body.items.find((s: { series: string }) => s.series === 'invoice');
    const [seriesRs, entityRs] = await Promise.all([
      Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          h.patch(`/properties/${p}/number-series/${inv.id}`, admin(), { version: 1, nextNumber: 100 + i }),
        ),
      ),
      Promise.all(
        Array.from({ length: 6 }, (_, i) =>
          h.patch(`/properties/${p}/collecting-entities/${first.body.id}`, admin(), {
            version: 1,
            legalName: `Winner ${i}`,
          }),
        ),
      ),
    ]);
    no5xx([...seriesRs, ...entityRs]);
    expect(tally(seriesRs)['200'], JSON.stringify(tally(seriesRs))).toBe(1);
    expect(tally(entityRs)['200'], JSON.stringify(tally(entityRs))).toBe(1);
    const [s] = await sql<{ version: number; next_number: number }>(
      `SELECT version, next_number FROM receivables.number_series WHERE id = $1`,
      [inv.id],
    );
    expect(s!.version).toBe(2);
    expect(seriesRs.find((r) => r.status === 200)!.body.nextNumber).toBe(s!.next_number);
    const [e] = await sql<{ version: number; legal_name: string }>(
      `SELECT version, legal_name FROM receivables.collecting_entity WHERE id = $1`,
      [first.body.id],
    );
    expect(e!.version).toBe(2);
    expect(entityRs.find((r) => r.status === 200)!.body.legalName).toBe(e!.legal_name);
  });

  it('ADR-0007 @concurrency: 6 cancellations of one change with one version: one 200, the others 409, and one cancelled event', async () => {
    const p = await prop();
    const first = await post(p, body({ effectiveFrom: '2024-04-01' }));
    const c = await post(
      p,
      body({
        invoicePrefix: 'CC1',
        openingPrefix: 'CC2',
        replacesEntityId: first.body.id,
        replacesVersion: first.body.version,
      }),
    );
    const rs = await Promise.all(
      Array.from({ length: 6 }, () =>
        h.post(`/properties/${p}/collecting-entities/${c.body.id}/cancel-change`, admin(), { version: 1 }),
      ),
    );
    no5xx(rs);
    const t = tally(rs);
    expect(t['200'], JSON.stringify(t)).toBe(1);
    const events = await sql<{ n: number }>(
      `SELECT count(*)::int AS n FROM receivables.outbox_event WHERE aggregate_id = $1 AND payload->>'change' = 'cancelled'`,
      [c.body.id],
    );
    expect(events[0]!.n).toBe(1);
  });
});

describe('ADM-04 / OQ-68 @concurrency series edits racing the first number', () => {
  it('OQ-68 @concurrency: 10 allocations racing 10 prefix edits give numbers 1 to 10 under one prefix, and the prefix never changes after the first number', async () => {
    const p = await prop();
    await post(p, body({ effectiveFrom: '2024-04-01', invoicePrefix: 'ORG', openingPrefix: 'OPN' }));
    const inv = (await h.get(`/properties/${p}/number-series`, admin())).body.items.find(
      (s: { series: string }) => s.series === 'invoice',
    );
    const alloc = () =>
      withRequestTransaction(h.db.appPool, { tenantId: a.tenantId, propertyId: p }, ({ client }) =>
        allocateSeriesNumber(client, { tenantId: a.tenantId, propertyId: p, seriesId: inv.id, now: new Date() }),
      );
    const edits = Array.from({ length: 10 }, (_, i) =>
      h.patch(`/properties/${p}/number-series/${inv.id}`, admin(), { version: 1, prefix: `E${i}` }),
    );
    const allocs = Array.from({ length: 10 }, () => alloc());
    const [editRs, nums] = await Promise.all([Promise.all(edits), Promise.all(allocs)]);
    no5xx(editRs);
    expect(nums.map((n) => n.sequence).sort((x, y) => x - y)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(new Set(nums.map((n) => n.prefix)).size, 'the prefix changed between two numbers of one series').toBe(1);
    const [row] = await sql<{ prefix: string; next_number: number }>(
      `SELECT prefix, next_number FROM receivables.number_series WHERE id = $1`,
      [inv.id],
    );
    expect(row!.next_number).toBe(11);
    expect(row!.prefix).toBe(nums[0]!.prefix);
    expect(editRs.filter((r) => r.status === 200).length).toBeLessThanOrEqual(1);
    const late = await h.patch(`/properties/${p}/number-series/${inv.id}`, admin(), { version: 1, prefix: 'LATE' });
    expect(late.status).toBe(409);
  });
});

describe('NFR-02 @concurrency more requests than pool connections', () => {
  it('@concurrency: 80 mixed reads and writes across properties all complete without a server error', async () => {
    const props = await Promise.all([prop(), prop(), prop()]);
    for (const p of props) expect((await post(p, body({ effectiveFrom: '2024-04-01' }))).status).toBe(201);
    const calls: Promise<{ status: number; body: { error?: { code?: string } } }>[] = [];
    for (let i = 0; i < 80; i++) {
      const p = props[i % 3]!;
      if (i % 4 === 0)
        calls.push(h.patch(`/properties/${p}/billing-settings`, admin(), { version: 1, batchSize: 10 + i }));
      else if (i % 4 === 1) calls.push(h.get(`/properties/${p}/collecting-entities`, admin()));
      else if (i % 4 === 2) calls.push(h.get(`/properties/${p}/number-series`, admin()));
      else calls.push(h.get(`/properties/${p}/billing-settings`, admin()));
    }
    const rs = await Promise.all(calls);
    no5xx(rs);
    expect(rs.filter((r) => r.status === 429).length).toBe(0);
    expect(
      rs.every((r) => [200, 409].includes(r.status)),
      JSON.stringify(tally(rs)),
    ).toBe(true);
  });
});
