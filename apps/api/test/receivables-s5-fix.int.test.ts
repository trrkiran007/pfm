import { vi } from 'vitest';
import { INVOICE_POSTED_V1, InvoicePostedPayloadSchema } from '@propsquare/contracts';
import { InvoiceRunPoster, type PostOutcome } from '@propsquare/application-receivables';
import { UuidV7Generator } from '@propsquare/platform';
import { PgReceivablesUnitOfWork } from '@propsquare/infrastructure-receivables';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { cancelInvoice, makeProperty, newKey, sql, type PropertyFixture } from './support/receivables-s2';
import { todayIst } from './support/receivables-invariants';
import { allItems, generateFlats, generateSpaces, unitType } from './support/registry';
import { buildWorld, type TenantWorld, type World } from './support/world';

/**
 * I4 slice 5 fix pass (A1, A2, A7, A8, M1, M2, M10, M11): the run totals, the contention retry, the archived property
 * and the re-run rules. Written red first; each test names the finding it proves.
 */
let h: Harness;
let w: World;
let a: TenantWorld;
const ids = new UuidV7Generator();
const kek = Buffer.alloc(32, 9);

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
}, 300_000);
afterAll(async () => {
  await h?.close();
});

function makePoster(): InvoiceRunPoster {
  const s = h.built.services;
  return new InvoiceRunPoster({
    uow: new PgReceivablesUnitOfWork({ pool: h.built.pool, kek, ids, clock: h.clock }),
    ids,
    clock: h.clock,
    properties: {
      find: async (t, p) => {
        const brief = (await s.tenancyQueries.getProperties(t, [p]))[0];
        return brief ? { timezone: brief.timezone, archived: brief.status === 'archived', name: brief.name } : null;
      },
    },
    parties: {
      // A6: the poster bills the occupant stored at the preview; it reads only the names of the members.
      members: async (t, p, memberIds) =>
        (await s.residencyQueries.getMembers(t, p, [...memberIds])).map((m) => ({
          id: m.id,
          name: m.name,
          status: m.status,
        })),
    },
  });
}

let serial = 0;
async function head(p: string): Promise<string> {
  const res = await h.post(`/properties/${p}/charge-heads`, a.admin.accessToken, {
    name: `A head ${h.ids.next().slice(-8)}`,
    taxRateBp: 1800,
    hsnSac: '997212',
    ledgerCode: 'GL-4100',
    allocationPriority: 1 + (++serial % 900),
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}
async function plan(p: string, headId: string, amountMinor = 100000): Promise<string> {
  const res = await h.post(`/properties/${p}/fee-plans`, a.admin.accessToken, {
    name: `A plan ${h.ids.next().slice(-8)}`,
    cycle: 'monthly',
    lines: [{ kind: 'fixed', chargeHeadId: headId, amountMinor }],
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}
async function assign(p: string, feePlanId: string, unitId: string): Promise<void> {
  const res = await h.post(`/properties/${p}/fee-plan-assignments`, a.admin.accessToken, {
    feePlanId,
    targetType: 'unit',
    targetId: unitId,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
}

/** A property with `planned` vacant units on a plan each, and `unplanned` units with no plan (exceptions). */
async function world(planned: number, unplanned = 0): Promise<{ fx: PropertyFixture; codes: string[] }> {
  const total = planned + unplanned;
  const codes = Array.from({ length: total }, (_, i) => `F-${String(i + 1).padStart(3, '0')}`);
  const fx = await makeProperty(h, a.admin.accessToken, `A ${h.ids.next().slice(-6)}`, { unitCodes: codes });
  const headId = await head(fx.id);
  const planId = await plan(fx.id, headId);
  for (const c of codes.slice(0, planned)) await assign(fx.id, planId, fx.units[c]!);
  return { fx, codes };
}

const runsPath = (p: string) => `/properties/${p}/invoice-runs`;
const preview = (p: string, body: unknown) =>
  h.req('post', runsPath(p), {
    token: a.admin.accessToken,
    body,
    headers: { 'Idempotency-Key': newKey(h) },
  });
const post = (p: string, run: { id: string; version: number }) =>
  h.req('post', `${runsPath(p)}/${run.id}/post`, {
    token: a.admin.accessToken,
    body: { version: run.version },
    headers: { 'Idempotency-Key': newKey(h) },
  });
const readRun = async (p: string, id: string) => (await h.get(`${runsPath(p)}/${id}`, a.admin.accessToken)).body;

type JobRow = {
  id: string;
  tenant_id: string;
  property_id: string;
  aggregate_id: string;
  payload: { requestedBy: string };
};
async function jobOf(runId: string): Promise<JobRow> {
  const rows = await sql<JobRow>(
    h,
    `SELECT id, tenant_id, property_id, aggregate_id, payload FROM receivables.outbox_event
      WHERE type = 'receivables.invoice-run.post-requested.v1' AND aggregate_id = $1::uuid ORDER BY occurred_at, id`,
    [runId],
  );
  const row = rows.at(-1);
  if (!row) throw new Error('no post-requested row');
  return row;
}
const deliver = (p: InvoiceRunPoster, r: JobRow): Promise<PostOutcome> =>
  p.postRequested({
    tenantId: r.tenant_id,
    propertyId: r.property_id,
    runId: r.aggregate_id,
    eventId: r.id,
    requestedBy: r.payload.requestedBy,
    requestId: r.id,
  });

describe('A1 (M1) BIL-05 the run total is the previewed total; the posted total is separate', () => {
  it('A1: after a post with an exception, the total stays the previewed total and postedTotalMinor is the sum of the posted invoices', async () => {
    const { fx } = await world(2, 1);
    const run = await preview(fx.id, { kind: 'recurring', period: todayIst(h) });
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    const previewed = run.body.totalMinor as number;
    expect(previewed).toBeGreaterThan(0);
    expect((await post(fx.id, run.body)).status).toBe(202);
    expect((await deliver(makePoster(), await jobOf(run.body.id))).status).toBe('completed');
    const after = await readRun(fx.id, run.body.id);
    const sum = await sql<{ s: string }>(
      h,
      `SELECT COALESCE(sum(total_minor), 0)::text AS s FROM receivables.invoice WHERE run_id = $1`,
      [run.body.id],
    );
    expect(after.state).toBe('posted');
    expect(after.totalMinor, 'the total is the previewed total, never added to again').toBe(previewed);
    expect(after.postedTotalMinor, 'the posted total is recomputed from the posted items').toBe(Number(sum[0]!.s));
    expect(after.counts).toMatchObject({ posted: 2, exception: 1 });
  });
});

describe('A2 (M2) BIL-05 contention is retried by the job, never a failed run', () => {
  it('A2: a batch that waits on the run row past lock_timeout is rethrown (the job is redelivered), the run stays posting, and the redelivery completes it', async () => {
    const { fx } = await world(2);
    const run = await preview(fx.id, { kind: 'recurring', period: todayIst(h) });
    expect((await post(fx.id, run.body)).status).toBe(202);
    const job = await jobOf(run.body.id);
    const holder = await h.db.superPool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM receivables.invoice_run WHERE id = $1 FOR UPDATE', [run.body.id]);
      const attempt = deliver(makePoster(), job).then(
        (v) => ({ ok: true as const, v }),
        (e: unknown) => ({ ok: false as const, e }),
      );
      await new Promise((r) => setTimeout(r, 2_600));
      await holder.query('COMMIT');
      const first = await attempt;
      expect(first.ok, 'a contended batch is rethrown to BullMQ, not reported as a failed run').toBe(false);
      const mid = await readRun(fx.id, run.body.id);
      expect(mid.state).toBe('posting');
      expect(mid.failureCode).toBeNull();
    } finally {
      holder.release();
    }
    const again = await deliver(makePoster(), job);
    expect(again.status).toBe('completed');
    expect(again.invoices).toBe(2);
  }, 30_000);
});

describe('A7 (M10) BIL-05 an archived property stops its posting run', () => {
  it('A7: a property archived between the post and the batch fails the run with PROPERTY_ARCHIVED and posts no invoice', async () => {
    const { fx } = await world(2);
    const run = await preview(fx.id, { kind: 'recurring', period: todayIst(h) });
    expect((await post(fx.id, run.body)).status).toBe(202);
    const archive = await h.post(`/properties/${fx.id}/archive`, a.admin.accessToken, { version: 1 });
    expect(archive.status, JSON.stringify(archive.body)).toBe(200);
    const out = await deliver(makePoster(), await jobOf(run.body.id));
    expect(out).toMatchObject({ status: 'failed', code: 'PROPERTY_ARCHIVED', invoices: 0 });
    const invoices = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.invoice WHERE run_id = $1`,
      [run.body.id],
    );
    expect(invoices[0]!.n).toBe('0');
  });
});

describe('A8 (M11, BR-BIL-01) BIL-05 a posted or discarded run does not block a new run of its period', () => {
  it('A8: a re-run of a posted period creates 0 invoices; a cancelled invoice is billed again by the next run only for its account', async () => {
    const { fx } = await world(2);
    const period = todayIst(h);
    const first = await preview(fx.id, { kind: 'recurring', period });
    expect((await post(fx.id, first.body)).status).toBe(202);
    await deliver(makePoster(), await jobOf(first.body.id));

    const second = await preview(fx.id, { kind: 'recurring', period });
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    expect(second.body.counts).toMatchObject({ ready: 0, skipped: 2 });
    expect((await post(fx.id, second.body)).status).toBe(202);
    await deliver(makePoster(), await jobOf(second.body.id));
    const invoiceCount = async () =>
      Number(
        (
          await sql<{ n: string }>(
            h,
            `SELECT count(*)::text AS n FROM receivables.invoice WHERE property_id = $1 AND source = 'recurring' AND status <> 'cancelled'`,
            [fx.id],
          )
        )[0]!.n,
      );
    expect(await invoiceCount()).toBe(2);

    const one = await sql<{ id: string }>(
      h,
      `SELECT id::text FROM receivables.invoice WHERE property_id = $1 AND source = 'recurring' ORDER BY id LIMIT 1`,
      [fx.id],
    );
    const cancel = await cancelInvoice(h, a.admin.accessToken, fx.id, one[0]!.id, {
      version: 1,
      reason: 'Issued in error',
    });
    expect(cancel.status, JSON.stringify(cancel.body)).toBe(200);

    const third = await preview(fx.id, { kind: 'recurring', period });
    expect(third.status, JSON.stringify(third.body)).toBe(201);
    expect(third.body.counts, "only the cancelled invoice's account is billed again").toMatchObject({
      ready: 1,
      skipped: 1,
    });
    expect((await post(fx.id, third.body)).status).toBe(202);
    await deliver(makePoster(), await jobOf(third.body.id));
    expect(await invoiceCount()).toBe(2);
  });
});

describe('A3 / m2 BIL-05 the run operations on a failed or posting run', () => {
  it('m2: a post on a failed run is INVALID_STATE (409); only resume posts a failed run again', async () => {
    const { fx } = await world(2);
    const run = await preview(fx.id, { kind: 'recurring', period: todayIst(h) });
    expect((await post(fx.id, run.body)).status).toBe(202);
    await deliver(makePoster(), await jobOf(run.body.id));
    // A failed run is reached by a poster refusal; the test sets the stored state directly (superuser, no RLS).
    await sql(h, `UPDATE receivables.invoice_run SET state = 'failed', failure_code = 'TEST_FAILURE' WHERE id = $1`, [
      run.body.id,
    ]);
    const current = await readRun(fx.id, run.body.id);
    const again = await post(fx.id, { id: run.body.id, version: current.version });
    expect(again.status, JSON.stringify(again.body)).toBe(409);
    expect(again.body.error.code).toBe('INVALID_STATE');
  });

  it('A3: resume on a run that is posting re-emits the post request (202), the run stays posting, and the duplicate is harmless', async () => {
    const { fx } = await world(2);
    const run = await preview(fx.id, { kind: 'recurring', period: todayIst(h) });
    const posted = await post(fx.id, run.body);
    expect(posted.status).toBe(202);
    const before = await readRun(fx.id, run.body.id);
    const res = await h.req('post', `${runsPath(fx.id)}/${run.body.id}/resume`, {
      token: a.admin.accessToken,
      body: { version: before.version },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expect(res.body.state).toBe('posting');
    const requests = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.outbox_event WHERE aggregate_id = $1 AND type = 'receivables.invoice-run.post-requested.v1'`,
      [run.body.id],
    );
    expect(Number(requests[0]!.n)).toBe(2);
    const out = await deliver(makePoster(), await jobOf(run.body.id));
    expect(out.status).toBe('completed');
    expect(out.invoices).toBe(2);
  });
});

describe('R1 BIL-05 the posted event of a recurring run parses against v1', () => {
  it('R1: a real outbox row of a recurring run posting parses against invoice.posted.v1 with source recurring', async () => {
    const { fx } = await world(2);
    const run = await preview(fx.id, { kind: 'recurring', period: todayIst(h) });
    expect((await post(fx.id, run.body)).status).toBe(202);
    await deliver(makePoster(), await jobOf(run.body.id));
    const rows = await sql<{ payload: unknown }>(
      h,
      `SELECT payload FROM receivables.outbox_event WHERE type = $1 AND property_id = $2 ORDER BY occurred_at, id`,
      [INVOICE_POSTED_V1, fx.id],
    );
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      const parsed = InvoicePostedPayloadSchema.safeParse(r.payload);
      expect(parsed.success, JSON.stringify(parsed)).toBe(true);
      expect(parsed.success && parsed.data.source).toBe('recurring');
    }
  });
});

describe('BIL-05 bounded published reads (NFR-02, hollow test strengthened)', () => {
  it('BIL-05: a recurring preview of 200 units calls each published read at most once, whatever the unit count', async () => {
    const codes = Array.from({ length: 200 }, (_, i) => `B-${String(i + 1).padStart(3, '0')}`);
    const fx = await makeProperty(h, a.admin.accessToken, `B ${h.ids.next().slice(-6)}`, { unitCodes: codes });
    const s = h.built.services;
    const units = vi.spyOn(s.registryQueries, 'getUnitFacts');
    const occupants = vi.spyOn(s.residencyQueries, 'getPrimaryOccupants');
    const allotments = vi.spyOn(s.registryQueries, 'getParkingAllotments');
    const members = vi.spyOn(s.residencyQueries, 'getBillableMembers');
    try {
      const res = await preview(fx.id, { kind: 'recurring', period: todayIst(h) });
      expect(res.status, JSON.stringify(res.body).slice(0, 200)).toBe(201);
      expect(res.body.counts.items).toBe(200);
      expect(units.mock.calls.length, 'one units read for the whole run').toBeLessThanOrEqual(1);
      expect(occupants.mock.calls.length, 'one batched occupant read for the whole run').toBeLessThanOrEqual(1);
      expect(allotments.mock.calls.length, 'one batched parking allotments read for the whole run').toBeLessThanOrEqual(
        1,
      );
      expect(members.mock.calls.length, 'one billable members read for the whole run').toBeLessThanOrEqual(1);
    } finally {
      units.mockRestore();
      occupants.mockRestore();
      allotments.mockRestore();
      members.mockRestore();
    }
  }, 180_000);
});

describe('A4 (M6) BIL-05 a live assignment over a real structure node is not dangling', () => {
  it('A4: a structure-node assignment whose node the property holds is not reported dangling by a preview', async () => {
    const { fx } = await world(1);
    const [node] = await sql<{ id: string }>(
      h,
      `SELECT id::text FROM property_registry.structure_node WHERE property_id = $1 LIMIT 1`,
      [fx.id],
    );
    const headId = await head(fx.id);
    const planId = await plan(fx.id, headId);
    const res = await h.post(`/properties/${fx.id}/fee-plan-assignments`, a.admin.accessToken, {
      feePlanId: planId,
      targetType: 'structure_node',
      targetId: node!.id,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const run = await preview(fx.id, { kind: 'recurring', period: todayIst(h) });
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    expect(run.body.dangling ?? [], 'a live node is never dangling (m11, M6)').toEqual([]);
  });
});

// ---------- A6: the primary occupant and the parking allotments are read at the preview and stored ----------

/** A synthetic member of the property (residency.member, active): the occupant or a bill-to candidate. */
async function memberOf(p: string, name: string): Promise<string> {
  const id = h.ids.next();
  await sql(
    h,
    `INSERT INTO residency.member (id, tenant_id, property_id, name, email, status) VALUES ($1,$2,$3,$4,$5,'active')`,
    [id, a.tenantId, p, name, `${id}@example.test`],
  );
  return id;
}
/** The primary occupancy of a flat, from 1 January 2026 (the residency route). */
async function occupy(p: string, unitId: string, memberId: string): Promise<void> {
  const res = await h.post(`/properties/${p}/units/${unitId}/occupancies`, a.admin.accessToken, {
    memberId,
    type: 'owner',
    startDate: '2026-01-01',
    isPrimary: true,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
}
/** A change of the primary contact effective today (the old occupant ends today). */
async function changePrimary(p: string, unitId: string, memberId: string): Promise<void> {
  const res = await h.post(`/properties/${p}/units/${unitId}/primary-contact`, a.admin.accessToken, {
    memberId,
    effectiveDate: todayIst(h),
    occupancyType: 'owner',
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}
/**
 * One unallotted parking space in the tower of the property's flats (BR-PRK-03: a space serves its own tower). The
 * basement level is generated under that tower first (the registry's level rule).
 */
async function spaceOf(p: string): Promise<string> {
  const suffix = h.ids.next().slice(-4);
  const tower = (await allItems(h, `/properties/${p}/structure-nodes`, a.admin.accessToken)).find(
    (n) => n.name === 'Tower Q',
  );
  expect(tower, 'the flats tower').toBeDefined();
  const flatType = await unitType(h, p, a.admin.accessToken, `Basement flat ${suffix}`, 'flat');
  const parkType = await unitType(h, p, a.admin.accessToken, `Parking ${suffix}`, 'parking');
  await generateFlats(h, p, a.admin.accessToken, tower!.id as string, flatType.id, 'B1..1', 1);
  await generateSpaces(h, p, a.admin.accessToken, {
    towerNodeIds: [tower!.id],
    levels: 'B1..B1',
    unitTypeId: parkType.id,
    pattern: 'P{tower}-{floor}{nn}',
    positionsPerLevel: 1,
  });
  const spaces = await allItems(h, `/properties/${p}/parking/spaces`, a.admin.accessToken);
  expect(spaces.length, 'one parking space').toBeGreaterThanOrEqual(1);
  return spaces[0]!.unitId as string;
}
async function allot(p: string, spaceId: string, flatId: string): Promise<void> {
  const res = await h.post(`/properties/${p}/parking/allotments`, a.admin.accessToken, {
    spaceUnitId: spaceId,
    unitId: flatId,
    reason: 'A6 test',
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
}
/** Who each invoice of the run bills: the flat of its account and the member the invoice names. */
async function billedTo(runId: string): Promise<{ unit: string; member: string | null }[]> {
  return sql<{ unit: string; member: string | null }>(
    h,
    `SELECT ba.unit_id::text AS unit, i.bill_to_member_id::text AS member
       FROM receivables.invoice i JOIN receivables.billable_account ba ON ba.id = i.account_id
      WHERE i.run_id = $1 ORDER BY ba.unit_id`,
    [runId],
  );
}

describe('A6 (M9, CLAUDE.md section 5) BIL-05 the occupant and the parking allotments are read at the preview and billed from the snapshot', () => {
  it('A6: the preview stores the primary occupant (a member id) and the allotted parking space on the flat item', async () => {
    const { fx } = await world(1);
    const unit = fx.units['F-001']!;
    const occupant = await memberOf(fx.id, 'A6 Occupant');
    await occupy(fx.id, unit, occupant);
    const space = await spaceOf(fx.id);
    await allot(fx.id, space, unit);
    const run = await preview(fx.id, { kind: 'recurring', period: todayIst(h) });
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    const rows = await sql<{ occupant: string | null; spaces: string[] }>(
      h,
      `SELECT snapshot->>'occupantMemberId' AS occupant, snapshot->'parkingSpaceIds' AS spaces
         FROM receivables.invoice_run_item WHERE run_id = $1 AND subject_id = $2`,
      [run.body.id, unit],
    );
    expect(rows).toEqual([{ occupant, spaces: [space] }]);
  });

  it('A6: a primary occupant changed after the preview is PREVIEW_STALE; the run stays previewed (OQ-66)', async () => {
    const { fx } = await world(1);
    const unit = fx.units['F-001']!;
    // Both members exist before the preview: a member created later would be a new billable item, not an occupant change.
    const first = await memberOf(fx.id, 'A6 First');
    const second = await memberOf(fx.id, 'A6 Second');
    await occupy(fx.id, unit, first);
    const run = await preview(fx.id, { kind: 'recurring', period: todayIst(h) });
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    await changePrimary(fx.id, unit, second);
    const out = await post(fx.id, run.body);
    expect(out.status, JSON.stringify(out.body)).toBe(409);
    expect(out.body.error.code).toBe('PREVIEW_STALE');
    expect((await readRun(fx.id, run.body.id)).state).toBe('previewed');
  });

  it('D2 / BR-MNY-06: at 00:30 IST (19:00 UTC the day before) the primary change effective IST-today is PREVIEW_STALE', async () => {
    // The injected clock is set to 00:30 IST on 2026-11-25; residency's "today" is the property's day, not the UTC day.
    h.clock.advanceMs(Date.parse('2026-11-24T19:00:00Z') - h.clock.now().getTime());
    try {
      const { fx } = await world(1);
      const unit = fx.units['F-001']!;
      const first = await memberOf(fx.id, 'D2 First');
      const second = await memberOf(fx.id, 'D2 Second');
      await occupy(fx.id, unit, first);
      const run = await preview(fx.id, { kind: 'recurring', period: todayIst(h) });
      expect(run.status, JSON.stringify(run.body)).toBe(201);
      await changePrimary(fx.id, unit, second);
      const out = await post(fx.id, run.body);
      expect(out.status, JSON.stringify(out.body)).toBe(409);
      expect(out.body.error.code).toBe('PREVIEW_STALE');
      expect((await readRun(fx.id, run.body.id)).state).toBe('previewed');
    } finally {
      h.clock.reset();
    }
  });

  it('A6: a parking allotment made after the preview is PREVIEW_STALE; the run stays previewed', async () => {
    const { fx } = await world(1);
    const unit = fx.units['F-001']!;
    const space = await spaceOf(fx.id);
    const run = await preview(fx.id, { kind: 'recurring', period: todayIst(h) });
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    await allot(fx.id, space, unit);
    const out = await post(fx.id, run.body);
    expect(out.status, JSON.stringify(out.body)).toBe(409);
    expect(out.body.error.code).toBe('PREVIEW_STALE');
    expect((await readRun(fx.id, run.body.id)).state).toBe('previewed');
  });

  it('A6: the batch bills the occupant stored at the preview, not one made the primary after the post request', async () => {
    const { fx } = await world(1);
    const unit = fx.units['F-001']!;
    const stored = await memberOf(fx.id, 'A6 Stored');
    const later = await memberOf(fx.id, 'A6 Later');
    await occupy(fx.id, unit, stored);
    const run = await preview(fx.id, { kind: 'recurring', period: todayIst(h) });
    expect((await post(fx.id, run.body)).status).toBe(202);
    await changePrimary(fx.id, unit, later);
    const out = await deliver(makePoster(), await jobOf(run.body.id));
    expect(out).toMatchObject({ status: 'completed', invoices: 1 });
    expect(await billedTo(run.body.id)).toEqual([{ unit, member: stored }]);
  });

  it('A6: a resume after an occupant change bills the occupant stored at the preview (resume reads no parties)', async () => {
    const { fx } = await world(1);
    const unit = fx.units['F-001']!;
    const stored = await memberOf(fx.id, 'A6 Resume Stored');
    const later = await memberOf(fx.id, 'A6 Resume Later');
    await occupy(fx.id, unit, stored);
    const run = await preview(fx.id, { kind: 'recurring', period: todayIst(h) });
    expect((await post(fx.id, run.body)).status).toBe(202);
    // A failed run is reached by a poster refusal; the test sets the stored state directly (superuser, no RLS), as m2 does.
    await sql(h, `UPDATE receivables.invoice_run SET state = 'failed', failure_code = 'TEST_FAILURE' WHERE id = $1`, [
      run.body.id,
    ]);
    await changePrimary(fx.id, unit, later);
    const current = await readRun(fx.id, run.body.id);
    const res = await h.req('post', `${runsPath(fx.id)}/${run.body.id}/resume`, {
      token: a.admin.accessToken,
      body: { version: current.version },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    const out = await deliver(makePoster(), await jobOf(run.body.id));
    expect(out).toMatchObject({ status: 'completed', invoices: 1 });
    expect(await billedTo(run.body.id)).toEqual([{ unit, member: stored }]);
  });
});

// ---------- O2 (OQ-88, OQ-64): the property default for members does not bill an occupant of a unit billed in the run ----------

/** A fee plan assignment of any target (the unit, member or property default), created by the owner's admin. */
async function assignTo(p: string, feePlanId: string, targetType: string, targetId: string): Promise<void> {
  const res = await h.post(`/properties/${p}/fee-plan-assignments`, a.admin.accessToken, {
    feePlanId,
    targetType,
    targetId,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
}
/** The items of a run: the subject, its state and its code. */
async function itemsOf(runId: string): Promise<{ subject_id: string; state: string; code: string | null }[]> {
  return sql<{ subject_id: string; state: string; code: string | null }>(
    h,
    `SELECT subject_id::text AS subject_id, state, code FROM receivables.invoice_run_item WHERE run_id = $1`,
    [runId],
  );
}

describe('O2 (OQ-88, OQ-64) BIL-05 the property default for members does not bill an occupant of a unit billed in the run', () => {
  it('O2: an occupant under the property default is skipped (MEMBER_IS_OCCUPANT); a non-occupant is billed; an occupant with an individual assignment is billed', async () => {
    const { fx } = await world(2);
    const [u1, u2] = [fx.units['F-001']!, fx.units['F-002']!];
    const headId = await head(fx.id);
    const dflt = await plan(fx.id, headId);
    const own = await plan(fx.id, headId);
    const occupant = await memberOf(fx.id, 'O2 Occupant');
    const stranger = await memberOf(fx.id, 'O2 Stranger');
    const individual = await memberOf(fx.id, 'O2 Individual');
    await occupy(fx.id, u1, occupant);
    await occupy(fx.id, u2, individual);
    await assignTo(fx.id, dflt, 'property_members', fx.id);
    await assignTo(fx.id, own, 'member', individual);

    const run = await preview(fx.id, { kind: 'recurring', period: todayIst(h) });
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    const items = await itemsOf(run.body.id);
    const stateOf = (subject: string) => items.find((i) => i.subject_id === subject);
    expect(stateOf(occupant), 'an occupant under the default is not billed twice').toMatchObject({
      state: 'skipped',
      code: 'MEMBER_IS_OCCUPANT',
    });
    expect(stateOf(stranger)).toMatchObject({ state: 'ready', code: null });
    expect(stateOf(individual), 'an individual assignment always bills the member').toMatchObject({
      state: 'ready',
      code: null,
    });
    expect(run.body.counts).toMatchObject({ ready: 4, skipped: 1, exception: 0 });

    // The flat's item stores the occupant that decided the skip (A6); the post bills the flat to that occupant.
    const flatItem = await sql<{ occupant: string | null }>(
      h,
      `SELECT snapshot->>'occupantMemberId' AS occupant FROM receivables.invoice_run_item WHERE run_id = $1 AND subject_id = $2`,
      [run.body.id, u1],
    );
    expect(flatItem).toEqual([{ occupant: occupant }]);

    expect((await post(fx.id, run.body)).status).toBe(202);
    const out = await deliver(makePoster(), await jobOf(run.body.id));
    expect(out).toMatchObject({ status: 'completed', invoices: 4 });
    const onOccupantAccount = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.invoice i JOIN receivables.billable_account ba ON ba.id = i.account_id
        WHERE i.run_id = $1 AND ba.member_id = $2`,
      [run.body.id, occupant],
    );
    expect(onOccupantAccount[0]!.n, 'no invoice on the occupant member account').toBe('0');
    expect((await billedTo(run.body.id)).find((r) => r.unit === u1)?.member).toBe(occupant);
  });

  it('O2: an occupant under the property default is billed when the occupant unit is not billed in the run', async () => {
    const { fx } = await world(1, 1);
    const unbilled = fx.units['F-002']!;
    const headId = await head(fx.id);
    const dflt = await plan(fx.id, headId);
    const occupant = await memberOf(fx.id, 'O2 Unbilled Occupant');
    await occupy(fx.id, unbilled, occupant);
    await assignTo(fx.id, dflt, 'property_members', fx.id);

    const run = await preview(fx.id, { kind: 'recurring', period: todayIst(h) });
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    expect((await itemsOf(run.body.id)).find((i) => i.subject_id === occupant)).toMatchObject({
      state: 'ready',
      code: null,
    });
    expect((await post(fx.id, run.body)).status).toBe(202);
    expect(await deliver(makePoster(), await jobOf(run.body.id))).toMatchObject({ status: 'completed', invoices: 2 });
  });
});
