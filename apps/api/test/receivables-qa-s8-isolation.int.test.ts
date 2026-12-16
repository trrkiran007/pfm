import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEV_PASSWORD, seedDemo, type DemoSeed } from '../scripts/seed-core';
import { communicationsPipeline } from './support/e2e-communications';
import { drainInvoiceNotices, drainRunPosts } from './support/e2e-worker';
import { DEVICE, startHarness, type Harness } from './support/harness';
import { todayIst } from './support/receivables-invariants';
import { newKey, sql } from './support/receivables-s2';
import { buildWorld, type World } from './support/world';

/**
 * I4 slice 8 contract probes for tenant and property isolation of the new demo data (NFR-08, BR-ACC-01, BR-ACC-02, CLAUDE.md
 * section 1.3): the seeded tenant "Demo Estates" with posted runs next to two other synthetic tenants.
 *   - other tenants (and the demo tenant against other tenants) get 404 for every billing route, by property and by id;
 *   - PostgreSQL row level security as ps_app: other tenant context or no context sees no row, demo context sees its rows;
 *   - a consumer under /me sees only their own flat's documents.
 */
let h: Harness;
let seed: DemoSeed;
let w: World;
let accountant = '';
const ids = { run: '', invoice: '', entity: '', plan: '', head: '', account: '', clubInvoice: '' };

async function signIn(email: string, propertyId: string): Promise<string> {
  const login = await h.req('post', '/auth/login', { body: { email, password: DEV_PASSWORD, device: DEVICE } });
  expect(login.status, `sign in ${email}`).toBe(200);
  const sw = await h.post('/auth/context', login.body.accessToken, {
    tenantId: seed.tenantId,
    propertyId,
    scope: 'tenant',
  });
  expect(sw.status).toBe(200);
  return sw.body.accessToken as string;
}

async function runAndPost(token: string, p: string): Promise<string> {
  const run = await h.req('post', `/properties/${p}/invoice-runs`, {
    token,
    body: { kind: 'recurring', period: todayIst(h) },
    headers: { 'Idempotency-Key': newKey(h) },
  });
  expect(run.status, JSON.stringify(run.body)).toBe(201);
  const posted = await h.req('post', `/properties/${p}/invoice-runs/${run.body.id}/post`, {
    token,
    body: { version: run.body.version },
    headers: { 'Idempotency-Key': newKey(h) },
  });
  expect(posted.status, JSON.stringify(posted.body)).toBe(202);
  await drainRunPosts(h, p);
  await drainInvoiceNotices(h, p);
  return run.body.id as string;
}

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  seed = await seedDemo({
    services: h.built.services,
    pool: h.built.pool,
    otp: h.otp,
    invites: h.invites,
    migrate: (text, params) => h.db.superPool.query(text, params),
  });
  accountant = await signIn('accountant@propsquare.test', seed.greenId);
  ids.run = await runAndPost(accountant, seed.greenId);
  const clubToken = await signIn('accountant@propsquare.test', seed.clubId);
  await runAndPost(clubToken, seed.clubId);
  const first = async (text: string, p: string) => (await sql<{ id: string }>(h, text, [p]))[0]!.id;
  ids.invoice = await first(`SELECT id::text FROM receivables.invoice WHERE property_id = $1 LIMIT 1`, seed.greenId);
  ids.clubInvoice = await first(`SELECT id::text FROM receivables.invoice WHERE property_id = $1 LIMIT 1`, seed.clubId);
  ids.entity = await first(`SELECT id::text FROM receivables.collecting_entity WHERE property_id = $1`, seed.greenId);
  ids.plan = await first(`SELECT id::text FROM receivables.fee_plan WHERE property_id = $1`, seed.greenId);
  ids.head = await first(`SELECT id::text FROM receivables.charge_head WHERE property_id = $1`, seed.greenId);
  ids.account = await first(
    `SELECT id::text FROM receivables.billable_account WHERE property_id = $1 LIMIT 1`,
    seed.greenId,
  );
}, 900_000);
afterAll(async () => {
  await h?.close();
});

const readPaths = (p: string, i: typeof ids) => [
  `/properties/${p}/invoice-runs`,
  `/properties/${p}/invoice-runs/${i.run}`,
  `/properties/${p}/invoice-runs/${i.run}/items`,
  `/properties/${p}/invoices`,
  `/properties/${p}/invoices/${i.invoice}`,
  `/properties/${p}/collecting-entities`,
  `/properties/${p}/collecting-entities/${i.entity}`,
  `/properties/${p}/billing-settings`,
  `/properties/${p}/number-series`,
  `/properties/${p}/charge-heads`,
  `/properties/${p}/charge-heads/${i.head}`,
  `/properties/${p}/fee-plans`,
  `/properties/${p}/fee-plans/${i.plan}`,
  `/properties/${p}/fee-plan-assignments`,
  `/properties/${p}/accounts`,
  `/properties/${p}/accounts/${i.account}`,
];

describe('NFR-08 isolation of the demo billing data: API', () => {
  it('NFR-08: the demo accountant sees the data (control), so the 404s below are isolation and not a broken route', async () => {
    for (const path of [
      `/properties/${seed.greenId}/invoice-runs/${ids.run}`,
      `/properties/${seed.greenId}/invoices/${ids.invoice}`,
      `/properties/${seed.greenId}/fee-plans/${ids.plan}`,
      `/properties/${seed.greenId}/collecting-entities/${ids.entity}`,
    ]) {
      const res = await h.get(path, accountant);
      expect(res.status, path).toBe(200);
    }
  });

  it('NFR-08: admins of two other tenants get 404 on every billing route of the demo property, and on the demo ids under their own property', async () => {
    for (const t of [w.alpha, w.beta]) {
      for (const path of readPaths(seed.greenId, ids)) {
        const res = await h.get(path, t.admin.accessToken);
        expect(res.status, `${t.name} GET ${path}`).toBe(404);
      }
      for (const path of readPaths(t.p1, ids).filter((p) =>
        /\/(invoice-runs|invoices|collecting-entities|charge-heads|fee-plans|accounts)\/[0-9a-f-]{36}/.test(p),
      )) {
        const res = await h.get(path, t.admin.accessToken);
        expect(res.status, `${t.name} own property, demo id: GET ${path}`).toBe(404);
      }
    }
  });

  it('NFR-08: other tenants cannot preview, post or discard a run on the demo property (404, nothing changes)', async () => {
    const before = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.invoice_run WHERE property_id = $1`,
      [seed.greenId],
    );
    for (const t of [w.alpha, w.beta]) {
      const pre = await h.req('post', `/properties/${seed.greenId}/invoice-runs`, {
        token: t.admin.accessToken,
        body: { kind: 'recurring', period: todayIst(h) },
        headers: { 'Idempotency-Key': newKey(h) },
      });
      expect(pre.status, JSON.stringify(pre.body)).toBe(404);
      for (const verb of ['post', 'discard', 'resume']) {
        const res = await h.req('post', `/properties/${seed.greenId}/invoice-runs/${ids.run}/${verb}`, {
          token: t.admin.accessToken,
          body: { version: 1 },
          headers: { 'Idempotency-Key': newKey(h) },
        });
        expect(res.status, `${t.name} ${verb}`).toBe(404);
      }
    }
    expect(
      await sql<{ n: string }>(h, `SELECT count(*)::text AS n FROM receivables.invoice_run WHERE property_id = $1`, [
        seed.greenId,
      ]),
    ).toEqual(before);
  });

  it('NFR-08: the demo accountant gets 404 on the billing routes of another tenant and of a property of that tenant', async () => {
    for (const t of [w.alpha, w.beta]) {
      for (const path of [
        `/properties/${t.p1}/invoice-runs`,
        `/properties/${t.p1}/invoices`,
        `/properties/${t.p1}/collecting-entities`,
        `/properties/${t.p1}/fee-plans`,
      ]) {
        expect((await h.get(path, accountant)).status, `${t.name} ${path}`).toBe(404);
      }
    }
  });

  it('NFR-08 / BR-ACC-01: a front desk user of Green Meadows only never reads Meadows Club billing data (no 200, no data)', async () => {
    const desk = await signIn('frontdesk@propsquare.test', seed.greenId);
    for (const path of [
      `/properties/${seed.clubId}/invoice-runs`,
      `/properties/${seed.clubId}/invoices`,
      `/properties/${seed.clubId}/invoices/${ids.clubInvoice}`,
      `/properties/${seed.clubId}/fee-plans`,
    ]) {
      const res = await h.get(path, desk);
      expect([403, 404], `${path} -> ${res.status}`).toContain(res.status);
      expect(JSON.stringify(res.body)).not.toContain(ids.clubInvoice);
    }
  });

  it("BR-ACC-02: the resident of A-101 sees only their own flat documents under /me and gets 404 for another flat's account and invoice", async () => {
    const resident = await signIn('resident@propsquare.test', seed.greenId);
    const own = await h.get('/me/invoices', resident, { propertyId: seed.greenId });
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    const mine = await sql<{ id: string }>(
      h,
      `SELECT i.id::text FROM receivables.invoice i JOIN receivables.billable_account a ON a.id = i.account_id
         JOIN property_registry.unit u ON u.id = a.unit_id WHERE u.property_id = $1 AND u.code = 'A-101'`,
      [seed.greenId],
    );
    expect(mine).toHaveLength(1);
    expect((own.body.items as Array<{ id: string }>).map((i) => i.id)).toEqual([mine[0]!.id]);
    const other = await sql<{ id: string; account_id: string }>(
      h,
      `SELECT i.id::text, i.account_id::text FROM receivables.invoice i WHERE i.property_id = $1 AND i.id <> $2 LIMIT 1`,
      [seed.greenId, mine[0]!.id],
    );
    expect((await h.get(`/me/invoices/${other[0]!.id}`, resident, { propertyId: seed.greenId })).status).toBe(404);
    expect((await h.get(`/me/accounts/${other[0]!.account_id}`, resident, { propertyId: seed.greenId })).status).toBe(
      404,
    );
    // The club invoices are invisible to a Green Meadows resident, and the staff billing routes are closed to the consumer.
    expect((await h.get(`/me/invoices/${ids.clubInvoice}`, resident, { propertyId: seed.greenId })).status).toBe(404);
    expect([403, 404]).toContain((await h.get(`/properties/${seed.greenId}/invoices`, resident)).status);
    // Other tenants' consumers see none of it.
    for (const t of [w.alpha, w.beta]) {
      expect(
        (await h.get(`/me/invoices/${mine[0]!.id}`, t.consumer.accessToken, { propertyId: seed.greenId })).status,
      ).toBe(404);
    }
  });
});

describe('NFR-08 isolation of the demo billing data: row level security as ps_app', () => {
  const TABLES = [
    'invoice',
    'invoice_line',
    'invoice_run',
    'invoice_run_item',
    'billable_account',
    'ledger_entry',
    'collecting_entity',
    'charge_head',
    'fee_plan',
    'fee_plan_line',
    'fee_plan_assignment',
    'number_series',
    'property_billing',
    'outbox_event',
  ];
  const countAs = async (tenant: string | null, property: string | null, table: string): Promise<number> => {
    const c = await h.db.appPool.connect();
    try {
      await c.query('BEGIN');
      if (tenant) await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenant]);
      if (property) await c.query(`SELECT set_config('app.property_id', $1, true)`, [property]);
      const r = await c.query(`SELECT count(*)::int AS n FROM receivables.${table}`);
      await c.query('ROLLBACK');
      return r.rows[0].n as number;
    } finally {
      c.release();
    }
  };

  it("NFR-08: with another tenant's context, or none, every receivables table shows no demo row; with the demo context it shows rows", async () => {
    for (const table of TABLES) {
      const total = (
        await sql<{ n: string }>(h, `SELECT count(*)::text AS n FROM receivables.${table} WHERE tenant_id = $1`, [
          seed.tenantId,
        ])
      )[0]!.n;
      expect(Number(total), `${table} has demo rows`).toBeGreaterThan(0);
      expect(await countAs(null, null, table), `${table}: no context fails closed`).toBe(0);
      for (const t of [w.alpha, w.beta]) {
        expect(await countAs(t.tenantId, null, table), `${table}: tenant ${t.name}`).toBe(
          Number(
            (
              await sql<{ n: string }>(h, `SELECT count(*)::text AS n FROM receivables.${table} WHERE tenant_id = $1`, [
                t.tenantId,
              ])
            )[0]!.n,
          ),
        );
      }
      expect(await countAs(seed.tenantId, null, table), `${table}: demo tenant`).toBe(Number(total));
    }
  });

  it('NFR-08 / ADR-0004: with the demo tenant and the Meadows Club property set, no Green Meadows invoice or run is visible', async () => {
    for (const table of ['invoice', 'invoice_run', 'invoice_run_item', 'ledger_entry', 'billable_account']) {
      const clubOnly = Number(
        (
          await sql<{ n: string }>(h, `SELECT count(*)::text AS n FROM receivables.${table} WHERE property_id = $1`, [
            seed.clubId,
          ])
        )[0]!.n,
      );
      expect(await countAs(seed.tenantId, seed.clubId, table), table).toBe(clubOnly);
    }
  });

  it("NFR-08: writes through another tenant's context do not touch demo rows (UPDATE of a plan and of the number series hit 0 rows)", async () => {
    const c = await h.db.appPool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [w.alpha.tenantId]);
      const upd = await c.query(`UPDATE receivables.fee_plan SET name = name WHERE property_id = $1`, [seed.greenId]);
      expect(upd.rowCount, 'fee_plan update under another tenant context').toBe(0);
      await c.query('ROLLBACK');
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [w.alpha.tenantId]);
      await expect(
        c
          .query(`UPDATE receivables.number_series SET next_number = 1 WHERE property_id = $1 RETURNING id`, [
            seed.greenId,
          ])
          .then((r) => {
            if (r.rowCount !== 0) throw new Error(`updated ${r.rowCount} demo series rows`);
          }),
      ).resolves.toBeUndefined();
      await c.query('ROLLBACK');
    } finally {
      c.release();
    }
    expect(
      await sql<{ next: string }>(
        h,
        `SELECT next_number::text AS next FROM receivables.number_series WHERE property_id = $1 AND series = 'invoice'`,
        [seed.greenId],
      ),
    ).toEqual([{ next: '201' }]);
  });

  it('NFR-08: every receivables outbox event of the demo properties carries the demo tenant id, and no notice of the demo run was delivered to another tenant', async () => {
    const stray = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.outbox_event WHERE property_id = ANY($1) AND tenant_id <> $2`,
      [[seed.greenId, seed.clubId], seed.tenantId],
    );
    expect(stray[0]!.n).toBe('0');
    // R25 M1 (A15): through the real Communications pipeline; no notification of another tenant names a demo invoice.
    const pipeline = communicationsPipeline(h);
    for (const t of [seed.tenantId, w.alpha.tenantId, w.beta.tenantId]) await pipeline.run(t);
    for (const t of [w.alpha, w.beta]) {
      expect(
        await sql<{ id: string }>(
          h,
          `SELECT n.id FROM communications.notification n
            WHERE n.tenant_id = $1 AND n.template_key = 'receivables.invoice.issued'
              AND (n.property_id = ANY($2::uuid[])
                   OR n.data->>'invoiceId' IN (SELECT id::text FROM receivables.invoice WHERE property_id = ANY($2::uuid[])))`,
          [t.tenantId, [seed.greenId, seed.clubId]],
        ),
      ).toEqual([]);
    }
  });
});
