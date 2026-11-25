import type { InvoiceRunPoster } from '@propsquare/application-receivables';
import type { PgReceivablesUnitOfWork } from '@propsquare/infrastructure-receivables';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { posterOf, uowOf } from './support/e2e-worker';
import { startHarness, type Harness } from './support/harness';
import { expectLedgerAndNumbering, makeProperty, newKey, sql, type PropertyFixture } from './support/receivables-s2';
import { buildWorld, type TenantWorld, type World } from './support/world';

/**
 * NFR-02 (BRD section 9, I4.md Performance and journey): a batch invoice run for 5,000 units completes in under 10 minutes
 * locally and resumes after a failure without duplicates. Run by `pnpm test:perf`, never by the gates. Timing covers the
 * post request and the worker's run to completion; the unit import and the preview are set-up and are not timed.
 */

const UNITS = 5000;
const LIMIT_MS = 10 * 60 * 1000;

let h: Harness;
let w: World;
let a: TenantWorld;
let uninterrupted: PropertyFixture;
let interrupted: PropertyFixture;

const today = () =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
const codes = Array.from({ length: UNITS }, (_, i) => `P-${String(i + 1).padStart(5, '0')}`);
const runsPath = (p: string) => `/properties/${p}`;

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
}, 900_000);
afterAll(async () => {
  await h?.close();
});

/** A property of 5,000 vacant flats, one fixed 1,000.00 plan on the flat type, and the billing set up by makeProperty. */
async function fiveThousand(name: string): Promise<PropertyFixture> {
  const fx = await makeProperty(h, a.admin.accessToken, name, { unitCodes: codes });
  const head = await h.post(`${runsPath(fx.id)}/charge-heads`, a.admin.accessToken, {
    name: 'Perf maintenance',
    taxRateBp: 1800,
    hsnSac: '998713',
    ledgerCode: 'GL-4100',
    allocationPriority: 100,
  });
  expect(head.status, JSON.stringify(head.body)).toBe(201);
  const plan = await h.post(`${runsPath(fx.id)}/fee-plans`, a.admin.accessToken, {
    name: 'Perf plan',
    cycle: 'monthly',
    lines: [{ kind: 'fixed', chargeHeadId: head.body.id, amountMinor: 100000 }],
  });
  expect(plan.status, JSON.stringify(plan.body)).toBe(201);
  const types = await h.get(`${runsPath(fx.id)}/unit-types`, a.admin.accessToken);
  const flat = (types.body.items as Array<{ id: string; name: string }>).find((t) => t.name === 'Flat');
  expect(flat).toBeDefined();
  const asg = await h.post(`${runsPath(fx.id)}/fee-plan-assignments`, a.admin.accessToken, {
    feePlanId: plan.body.id,
    targetType: 'unit_type',
    targetId: flat!.id,
  });
  expect(asg.status, JSON.stringify(asg.body)).toBe(201);
  return fx;
}

async function previewOf(p: string): Promise<{ id: string; version: number; counts: { ready: number } }> {
  const res = await h.req('post', `${runsPath(p)}/invoice-runs`, {
    token: a.admin.accessToken,
    body: { kind: 'recurring', period: today() },
    headers: { 'Idempotency-Key': newKey(h) },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  expect(res.body.counts.ready).toBe(UNITS);
  return res.body;
}

async function postOf(p: string, run: { id: string; version: number }) {
  const res = await h.req('post', `${runsPath(p)}/invoice-runs/${run.id}/post`, {
    token: a.admin.accessToken,
    body: { version: run.version },
    headers: { 'Idempotency-Key': newKey(h) },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(202);
}

/** The worker: runs every undelivered post or resume request of the property through the poster, once each. */
async function deliver(p: string, poster: InvoiceRunPoster): Promise<void> {
  const rows = await sql<{
    id: string;
    tenant_id: string;
    property_id: string;
    aggregate_id: string;
    payload: { requestedBy: string };
  }>(
    h,
    `SELECT id, tenant_id, property_id, aggregate_id, payload FROM receivables.outbox_event
      WHERE property_id = $1 AND type LIKE 'receivables.invoice-run.%-requested.v1' ORDER BY occurred_at, id`,
    [p],
  );
  for (const r of rows) {
    if (delivered.has(r.id)) continue;
    delivered.add(r.id);
    await poster.postRequested({
      tenantId: r.tenant_id,
      propertyId: r.property_id,
      runId: r.aggregate_id,
      eventId: r.id,
      requestedBy: r.payload.requestedBy,
      requestId: r.id,
    });
  }
}
const delivered = new Set<string>();

async function runOf(p: string, id: string) {
  return (await h.get(`${runsPath(p)}/invoice-runs/${id}`, a.admin.accessToken)).body;
}

/** Counts that the two runs must share: invoices, posted items and the ledger total (paise), read from the database. */
async function totals(p: string) {
  const [inv] = await sql<{ n: string; total: string }>(
    h,
    `SELECT count(*)::text AS n, COALESCE(sum(total_minor), 0)::text AS total FROM receivables.invoice WHERE property_id = $1`,
    [p],
  );
  const [led] = await sql<{ n: string }>(
    h,
    `SELECT count(*)::text AS n FROM receivables.ledger_entry WHERE property_id = $1`,
    [p],
  );
  return { invoices: inv!.n, invoiceTotal: inv!.total, ledgerRows: led!.n };
}

describe('NFR-02 batch invoice run for 5,000 units', () => {
  it('NFR-02: a 5,000-unit run posts in under 10 minutes locally, and its elapsed time is printed', async () => {
    uninterrupted = await fiveThousand('NFR02 Uninterrupted');
    const run = await previewOf(uninterrupted.id);
    const started = Date.now();
    await postOf(uninterrupted.id, run);
    await deliver(uninterrupted.id, posterOf(h));
    const elapsedMs = Date.now() - started;
    process.stdout.write(
      `NFR-02 elapsed for ${UNITS} units: ${(elapsedMs / 1000).toFixed(1)} s (limit ${LIMIT_MS / 1000} s)\n`,
    );
    const done = await runOf(uninterrupted.id, run.id);
    expect(done.state).toBe('posted');
    expect(done.counts).toMatchObject({ items: UNITS, posted: UNITS });
    expect(elapsedMs).toBeLessThan(LIMIT_MS);
    await expectLedgerAndNumbering(h, [uninterrupted.id], 'NFR-02 uninterrupted');
  }, 1_800_000);

  it('NFR-02: an interrupted run, resumed, ends in the same state as an uninterrupted run (counts, gapless numbers, ledger), with no duplicate', async () => {
    interrupted = await fiveThousand('NFR02 Interrupted');
    const run = await previewOf(interrupted.id);
    await postOf(interrupted.id, run);

    // A crash inside the twelfth transaction of the run: its writes are made, then the transaction is lost (mid-batch).
    let calls = 0;
    const real = uowOf(h);
    // Every other member (snapshot and the rest) is the real unit of work's: the wrapper inherits from it.
    const crashingUow = Object.assign(Object.create(real) as PgReceivablesUnitOfWork, {
      run: (scope: Parameters<PgReceivablesUnitOfWork['run']>[0], fn: Parameters<PgReceivablesUnitOfWork['run']>[1]) =>
        real.run(scope, async (tx) => {
          const result = await fn(tx);
          if (++calls === 12) throw new Error('NFR-02 simulated crash');
          return result;
        }),
    });
    const crashing = posterOf(h, crashingUow);
    await expect(deliver(interrupted.id, crashing)).rejects.toThrow('NFR-02 simulated crash');
    const mid = await runOf(interrupted.id, run.id);
    expect(mid.state).toBe('posting');
    const partial = await totals(interrupted.id);
    expect(Number(partial.invoices)).toBeGreaterThan(0);
    expect(Number(partial.invoices)).toBeLessThan(UNITS);

    // The staff resume (accepted on a posting run, it re-emits the post request), then the worker delivers it.
    const resumed = await h.req('post', `${runsPath(interrupted.id)}/invoice-runs/${run.id}/resume`, {
      token: a.admin.accessToken,
      body: { version: mid.version },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(resumed.status, JSON.stringify(resumed.body)).toBe(202);
    await deliver(interrupted.id, posterOf(h));

    const done = await runOf(interrupted.id, run.id);
    expect(done.state).toBe('posted');
    expect(done.counts).toMatchObject({ items: UNITS, posted: UNITS });
    expect(await totals(interrupted.id)).toEqual(await totals(uninterrupted.id));
    await expectLedgerAndNumbering(h, [interrupted.id], 'NFR-02 interrupted and resumed');
  }, 1_800_000);
});
