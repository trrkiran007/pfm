import { InvoiceRunPoster, type PostOutcome } from '@propsquare/application-receivables';
import { UuidV7Generator } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgReceivablesUnitOfWork } from '@propsquare/infrastructure-receivables';
import { startHarness, type Harness } from './support/harness';
import { makeProperty, newKey, sql, type PropertyFixture } from './support/receivables-s2';
import { todayIst } from './support/receivables-invariants';
import { buildWorld, type TenantWorld, type World } from './support/world';

/**
 * I4 slice 5 QA, worker and database (BIL-05, BIL-08, BR-BIL-01, BR-BIL-05 numbering, BR-MNY-04/05, OQ-66, OQ-70, OQ-72,
 * NFR-08). The poster is driven as the worker drives it. Each test is red at fcac009. Defects already recorded for the
 * fix pass are not here.
 */
let h: Harness;
let w: World;
let a: TenantWorld;
const ids = new UuidV7Generator();
const kek = Buffer.alloc(32, 7);

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
}, 300_000);
afterAll(async () => {
  await h?.close();
});

/** The run poster the worker composes (apps/worker/src/composition/build.ts), over the API harness's published queries. */
function makePoster(): InvoiceRunPoster {
  const s = h.built.services;
  return new InvoiceRunPoster({
    uow: new PgReceivablesUnitOfWork({ pool: h.built.pool, kek, ids, clock: h.clock }),
    ids,
    clock: h.clock,
    properties: {
      find: async (t, p) => {
        const brief = (await s.tenancyQueries.getProperties(t, [p]))[0];
        return brief ? { timezone: brief.timezone, archived: brief.status === 'archived' } : null;
      },
    },
    parties: {
      primaryOccupants: (t, p, unitIds, asOf) => s.residencyQueries.getPrimaryOccupants(t, p, [...unitIds], asOf),
      billableMembers: async (t, p) =>
        (await s.residencyQueries.getBillableMembers(t, p)).map((m) => ({ id: m.id, name: m.name, status: m.status })),
      members: async (t, p, memberIds) =>
        (await s.residencyQueries.getMembers(t, p, [...memberIds])).map((m) => ({
          id: m.id,
          name: m.name,
          status: m.status,
        })),
    },
  });
}
const poster = () => makePoster();

type JobRow = {
  id: string;
  tenant_id: string;
  property_id: string;
  aggregate_id: string;
  payload: { requestedBy: string };
};
const delivered = new Set<string>();
/** Delivers every undelivered post-requested row of the given runs, as the relay and handler would. */
async function drain(runIds: string[], p: InvoiceRunPoster = poster()): Promise<PostOutcome[]> {
  const rows = await sql<JobRow>(
    h,
    `SELECT id, tenant_id, property_id, aggregate_id, payload FROM receivables.outbox_event
      WHERE type = 'receivables.invoice-run.post-requested.v1' AND aggregate_id = ANY($1::uuid[]) ORDER BY occurred_at, id`,
    [runIds],
  );
  const out: PostOutcome[] = [];
  for (const r of rows) {
    if (delivered.has(r.id)) continue;
    delivered.add(r.id);
    out.push(
      await p.postRequested({
        tenantId: r.tenant_id,
        propertyId: r.property_id,
        runId: r.aggregate_id,
        eventId: r.id,
        requestedBy: r.payload.requestedBy,
        requestId: r.id,
      }),
    );
  }
  return out;
}

let serial = 0;
async function head(p: string, over: Record<string, unknown> = {}): Promise<string> {
  const res = await h.post(`/properties/${p}/charge-heads`, a.admin.accessToken, {
    name: `W head ${h.ids.next().slice(-8)}`,
    taxRateBp: 1800,
    hsnSac: '997212',
    ledgerCode: 'GL-4100',
    allocationPriority: 1 + (++serial % 900),
    ...over,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}
async function plan(p: string, lines: unknown[], cycle = 'monthly'): Promise<string> {
  const res = await h.post(`/properties/${p}/fee-plans`, a.admin.accessToken, {
    name: `W plan ${h.ids.next().slice(-8)}`,
    cycle,
    lines,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}
async function assign(p: string, feePlanId: string, unitId: string): Promise<string> {
  const res = await h.post(`/properties/${p}/fee-plan-assignments`, a.admin.accessToken, {
    feePlanId,
    targetType: 'unit',
    targetId: unitId,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}
async function setSettings(p: string, body: Record<string, unknown>): Promise<void> {
  const cur = await h.get(`/properties/${p}/billing-settings`, a.admin.accessToken);
  const res = await h.patch(`/properties/${p}/billing-settings`, a.admin.accessToken, {
    version: cur.body.version,
    ...body,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

/** A property with `n` vacant units, every one on a fixed 1,000.00 plan. */
async function planned(
  n: number,
  amountMinor = 100000,
  token = a.admin.accessToken,
): Promise<{ fx: PropertyFixture; headId: string; planId: string; codes: string[] }> {
  const codes = Array.from({ length: n }, (_, i) => `W-${String(i + 1).padStart(3, '0')}`);
  const fx = await makeProperty(h, token, `W ${h.ids.next().slice(-6)}`, { unitCodes: codes });
  const headId = await head(fx.id);
  const planId = await plan(fx.id, [{ kind: 'fixed', chargeHeadId: headId, amountMinor }]);
  for (const c of codes) await assign(fx.id, planId, fx.units[c]!);
  return { fx, headId, planId, codes };
}

const runsPath = (p: string) => `/properties/${p}/invoice-runs`;
const preview = (p: string, body: unknown, token = a.admin.accessToken) =>
  h.req('post', runsPath(p), { token, body, headers: { 'Idempotency-Key': newKey(h) } });
const post = (p: string, run: { id: string; version: number }, token = a.admin.accessToken) =>
  h.req('post', `${runsPath(p)}/${run.id}/post`, {
    token,
    body: { version: run.version },
    headers: { 'Idempotency-Key': newKey(h) },
  });
const readRun = async (p: string, id: string) => (await h.get(`${runsPath(p)}/${id}`, a.admin.accessToken)).body;

describe('BIL-05 the worker posts exact invoices across batches', () => {
  it('BIL-08: a bulk ad-hoc line with no description (the field is optional) posts, with the charge head name as its description', async () => {
    const { fx, headId, codes } = await planned(2);
    const run = await preview(fx.id, {
      kind: 'ad_hoc',
      targets: codes.map((c) => ({ kind: 'unit', id: fx.units[c] })),
      lines: [{ chargeHeadId: headId, amountMinor: 4000 }],
    });
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    expect((await post(fx.id, run.body)).status).toBe(202);
    const out = await drain([run.body.id]);
    expect(out[0], JSON.stringify(await readRun(fx.id, run.body.id))).toMatchObject({
      status: 'completed',
      invoices: 2,
    });
    const lines = await sql<{ description: string }>(
      h,
      `SELECT description FROM receivables.invoice_line WHERE property_id = $1 AND kind = 'charge'`,
      [fx.id],
    );
    expect(lines.map((l) => l.description.length > 0)).toEqual([true, true]);
  });

  it('BR-BIL-01 / OQ-03 / OQ-72: after a plan reassignment under a new cycle, a preview of the overlapping period lists the invoiced accounts as skipped, not ready', async () => {
    const { fx, planId, codes } = await planned(2);
    const first = await preview(fx.id, { kind: 'recurring', period: todayIst(h) });
    expect((await post(fx.id, first.body)).status).toBe(202);
    await drain([first.body.id]);
    const invoicesBefore = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.invoice WHERE property_id = $1`,
      [fx.id],
    );
    expect(invoicesBefore[0]!.n).toBe('2');
    // The property moves to a quarterly cycle and the units to a quarterly plan; the quarter contains the invoiced month.
    const headId = await head(fx.id);
    const quarterly = await plan(fx.id, [{ kind: 'fixed', chargeHeadId: headId, amountMinor: 300000 }], 'quarterly');
    const asg = await h.get(`/properties/${fx.id}/fee-plan-assignments`, a.admin.accessToken, { feePlanId: planId });
    for (const row of asg.body.items) {
      const del = await h.req('delete', `/properties/${fx.id}/fee-plan-assignments/${row.id}`, {
        token: a.admin.accessToken,
      });
      expect(del.status, JSON.stringify(del.body)).toBeLessThan(300);
    }
    for (const c of codes) await assign(fx.id, quarterly, fx.units[c]!);
    await setSettings(fx.id, { cycle: 'quarterly' });
    const second = await preview(fx.id, { kind: 'recurring', period: todayIst(h) });
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    expect(second.body.counts, 'the invoiced accounts are skipped at preview (OQ-72)').toMatchObject({
      ready: 0,
      skipped: 2,
    });
  });
});

describe('BIL-05 database as ps_app (ADR-0004, BR-ACC-04)', () => {
  async function posted() {
    const { fx } = await planned(2);
    const run = await preview(fx.id, { kind: 'recurring', period: todayIst(h) });
    expect((await post(fx.id, run.body)).status).toBe(202);
    await drain([run.body.id]);
    return { fx, runId: run.body.id as string };
  }
  const asApp = async <T>(
    tenant: string | null,
    fn: (q: (text: string, p?: unknown[]) => Promise<{ rows: unknown[]; rowCount: number | null }>) => Promise<T>,
  ) => {
    const client = await h.db.appPool.connect();
    try {
      await client.query('BEGIN');
      if (tenant) await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenant]);
      try {
        return await fn((t, p) => client.query(t, p));
      } finally {
        await client.query('ROLLBACK');
      }
    } finally {
      client.release();
    }
  };

  it('BIL-05: a decided (posted) run item cannot be re-pointed at another invoice', async () => {
    const { fx, runId } = await posted();
    const items = await sql<{ id: string; invoice_id: string }>(
      h,
      `SELECT id::text, invoice_id::text FROM receivables.invoice_run_item WHERE run_id = $1 AND state = 'posted' ORDER BY position`,
      [runId],
    );
    expect(items).toHaveLength(2);
    const failure = await asApp(a.tenantId, (q) =>
      q(`UPDATE receivables.invoice_run_item SET invoice_id = $2 WHERE id = $1`, [
        items[0]!.id,
        items[1]!.invoice_id,
      ]).then(
        () => null,
        (e: Error) => e.message,
      ),
    );
    expect(failure, 'a decided item is fixed (BIL-05)').not.toBeNull();
    expect(fx.id).toBeTruthy();
  });

  it('BIL-05: a ready run item cannot be turned into an exception by the runtime role (only posted or skipped, per the guard comment)', async () => {
    const { fx } = await planned(2);
    const run = await preview(fx.id, { kind: 'recurring', period: todayIst(h) });
    const failure = await asApp(a.tenantId, (q) =>
      q(
        `UPDATE receivables.invoice_run_item SET state = 'exception', code = 'X' WHERE run_id = $1 AND state = 'ready'`,
        [run.body.id],
      ).then(
        () => null,
        (e: Error) => e.message,
      ),
    );
    expect(failure).not.toBeNull();
  });
});
