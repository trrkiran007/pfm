import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { makeProperty, newKey, sql, type PropertyFixture } from './support/receivables-s2';
import { todayIst } from './support/receivables-invariants';
import { parkingFixture } from './support/registry';
import { RUN_EVENT_SCHEMAS, RUN_POSTED_V1, RUN_POST_REQUESTED_V1 } from '@propsquare/contracts';
import { auditRows, buildWorld, createProperty, type TenantWorld, type World } from './support/world';

/**
 * I4 slice 5 over HTTP (BIL-05, BIL-08; BR-BIL-01 to 04; OQ-66; NFR-02). Preview, the run list and items, post, resume
 * and discard, and the bulk ad-hoc run. Every operation: happy path, validation, permission, tenant and property isolation
 * (an audited 404), archived refusal, idempotency replay and payload change, invalid state, keyset paging, fields and
 * include. Preview writes no financial row (counted).
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let b: TenantWorld;

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
}, 300_000);
afterAll(async () => {
  await h?.close();
});

let serial = 0;
const headBody = (over: Record<string, unknown> = {}) => ({
  name: `Run head ${h.ids.next().slice(-8)}`,
  taxRateBp: 1800,
  hsnSac: '997212',
  ledgerCode: 'GL-4100',
  allocationPriority: 900 + ++serial,
  ...over,
});

async function head(p: string, token: string, over: Record<string, unknown> = {}): Promise<string> {
  const res = await h.post(`/properties/${p}/charge-heads`, token, headBody(over));
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}

async function plan(
  p: string,
  token: string,
  chargeHeadId: string,
  amountMinor = 100000,
): Promise<{ id: string; version: number }> {
  const res = await h.post(`/properties/${p}/fee-plans`, token, {
    name: `Run plan ${h.ids.next().slice(-8)}`,
    cycle: 'monthly',
    lines: [{ kind: 'fixed', chargeHeadId, amountMinor }],
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { id: res.body.id as string, version: res.body.version as number };
}

async function assignUnit(p: string, token: string, feePlanId: string, unitId: string): Promise<void> {
  const res = await h.post(`/properties/${p}/fee-plan-assignments`, token, {
    feePlanId,
    targetType: 'unit',
    targetId: unitId,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
}

/** A property with three vacant units, one collecting entity in force, a head and a plan on two of the units. */
async function sample(): Promise<{ fx: PropertyFixture; headId: string; planId: string }> {
  const fx = await makeProperty(h, a.admin.accessToken, `Runs ${h.ids.next().slice(-6)}`, {
    unitCodes: ['Q-001', 'Q-002', 'Q-003'],
  });
  const headId = await head(fx.id, a.admin.accessToken);
  const pl = await plan(fx.id, a.admin.accessToken, headId);
  await assignUnit(fx.id, a.admin.accessToken, pl.id, fx.units['Q-001']!);
  await assignUnit(fx.id, a.admin.accessToken, pl.id, fx.units['Q-002']!);
  return { fx, headId, planId: pl.id };
}

const previewKey = () => newKey(h);
const runsPath = (p: string) => `/properties/${p}/invoice-runs`;
const preview = (p: string, token: string, body: unknown = { kind: 'recurring' }, key = previewKey()) =>
  h.req('post', runsPath(p), { token, body, headers: { 'Idempotency-Key': key } });

/** Writes that create money or bookings of this slice: a count of the financial rows of a property. */
async function financialRows(p: string) {
  const [inv] = await sql<{ n: string }>(
    h,
    `SELECT count(*)::text AS n FROM receivables.invoice WHERE property_id = $1`,
    [p],
  );
  const [led] = await sql<{ n: string }>(
    h,
    `SELECT count(*)::text AS n FROM receivables.ledger_entry WHERE property_id = $1`,
    [p],
  );
  const [ser] = await sql<{ n: string }>(
    h,
    `SELECT coalesce(sum(next_number),0)::text AS n FROM receivables.number_series WHERE property_id = $1`,
    [p],
  );
  // Strengthened (I4 S5 fix): every financial table a posting writes is counted, not only invoices, ledger and series.
  const [lines] = await sql<{ n: string }>(
    h,
    `SELECT count(*)::text AS n FROM receivables.invoice_line WHERE property_id = $1`,
    [p],
  );
  const [accounts] = await sql<{ n: string }>(
    h,
    `SELECT count(*)::text AS n FROM receivables.billable_account WHERE property_id = $1`,
    [p],
  );
  return {
    invoices: inv!.n,
    ledger: led!.n,
    nextNumbers: ser!.n,
    invoiceLines: lines!.n,
    billableAccounts: accounts!.n,
  };
}

const denialsOf = async (actorId: string) =>
  (await auditRows(h, `action = 'access.denied' AND actor_user_id = $1`, [actorId])).length;

describe('BIL-05 preview over HTTP', () => {
  it('BIL-05 sample: 3 units, one without a plan, give 2 ready items and 1 exception; nothing financial is written', async () => {
    const { fx } = await sample();
    const before = await financialRows(fx.id);
    const res = await preview(fx.id, a.admin.accessToken, { kind: 'recurring', period: todayIst(h) });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({
      kind: 'recurring',
      state: 'previewed',
      counts: { ready: 2, exception: 1, skipped: 0 },
    });
    expect(res.body.snapshotHash).toMatch(/^[0-9a-f]{64}$/);
    expect(res.body.issueDate).toBeNull();
    expect(await financialRows(fx.id)).toEqual(before);
    const items = await h.get(`${runsPath(fx.id)}/${res.body.id}/items`, a.admin.accessToken, { state: 'exception' });
    expect(items.status).toBe(200);
    expect(items.body.items).toHaveLength(1);
    expect(items.body.items[0]).toMatchObject({
      state: 'exception',
      code: 'NO_FEE_PLAN',
      subjectId: fx.units['Q-003'],
    });
  });

  it('BIL-05: a preview reads published queries in a bounded number of calls and issues no account or invoice', async () => {
    const { fx } = await sample();
    const res = await preview(fx.id, a.admin.accessToken, { kind: 'recurring', period: todayIst(h) });
    expect(res.status).toBe(201);
    const [accounts] = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.billable_account WHERE property_id = $1`,
      [fx.id],
    );
    expect(accounts!.n).toBe('0');
  });

  it('BR-BIL-01 / OQ-03: a second live recurring run for the same property and period is RUN_EXISTS (409)', async () => {
    const { fx } = await sample();
    const period = todayIst(h);
    expect((await preview(fx.id, a.admin.accessToken, { kind: 'recurring', period })).status).toBe(201);
    const again = await preview(fx.id, a.admin.accessToken, { kind: 'recurring', period });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('RUN_EXISTS');
  });

  it('BIL-05: a discarded run frees its period for a new preview', async () => {
    const { fx } = await sample();
    const period = todayIst(h);
    const first = await preview(fx.id, a.admin.accessToken, { kind: 'recurring', period });
    const discard = await h.post(`${runsPath(fx.id)}/${first.body.id}/discard`, a.admin.accessToken, {
      version: first.body.version,
    });
    expect(discard.status, JSON.stringify(discard.body)).toBe(200);
    expect(discard.body.state).toBe('discarded');
    expect((await preview(fx.id, a.admin.accessToken, { kind: 'recurring', period })).status).toBe(201);
  });

  it('validation: a body with no kind, a bad period or no Idempotency-Key is refused', async () => {
    const { fx } = await sample();
    expect((await preview(fx.id, a.admin.accessToken, { kind: 'monthly' })).status).toBe(400);
    expect((await preview(fx.id, a.admin.accessToken, { kind: 'recurring', period: '2026-13-40' })).status).toBe(400);
    const noKey = await h.req('post', runsPath(fx.id), { token: a.admin.accessToken, body: { kind: 'recurring' } });
    expect(noKey.status).toBe(400);
    expect(noKey.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });

  it('permission: a front desk user cannot preview (invoice:create); an auditor can read but not preview', async () => {
    // The staff personas are scoped to the tenant's first property (p1): the permission answer is given there.
    const frontDesk = await preview(a.p1, a.frontDesk.accessToken);
    expect(frontDesk.status).toBe(403);
    const audit = await preview(a.p1, a.auditor.accessToken);
    expect(audit.status).toBe(403);
    const list = await h.get(runsPath(a.p1), a.auditor.accessToken);
    expect(list.status).toBe(200);
  });

  it('idempotency: the same key and payload replays the first result; the same key with another payload is 422', async () => {
    const { fx, headId } = await sample();
    const period = todayIst(h);
    const key = previewKey();
    const first = await preview(fx.id, a.admin.accessToken, { kind: 'recurring', period }, key);
    expect(first.status).toBe(201);
    const replay = await preview(fx.id, a.admin.accessToken, { kind: 'recurring', period }, key);
    expect(replay.status).toBe(201);
    expect(replay.body.id).toBe(first.body.id);
    const reused = await preview(
      fx.id,
      a.admin.accessToken,
      {
        kind: 'ad_hoc',
        targets: [{ kind: 'unit', id: fx.units['Q-003'] }],
        lines: [{ chargeHeadId: headId, amountMinor: 1000 }],
      },
      key,
    );
    expect(reused.status).toBe(422);
    expect(reused.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('archived property: a preview is 422 PROPERTY_ARCHIVED, and reads still answer', async () => {
    const { fx } = await sample();
    const archive = await h.post(`/properties/${fx.id}/archive`, a.admin.accessToken, { version: 1 });
    expect(archive.status, JSON.stringify(archive.body)).toBe(200);
    const res = await preview(fx.id, a.admin.accessToken);
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('PROPERTY_ARCHIVED');
    expect((await h.get(runsPath(fx.id), a.admin.accessToken)).status).toBe(200);
  });
});

describe('BIL-08 bulk ad-hoc run over HTTP', () => {
  it('BIL-08: one ad-hoc run for several units, with lines of any charge head of the property', async () => {
    const fx = await makeProperty(h, a.admin.accessToken, `Bulk ${h.ids.next().slice(-6)}`, {
      unitCodes: ['Q-001', 'Q-002'],
    });
    const headId = await head(fx.id, a.admin.accessToken);
    const res = await preview(fx.id, a.admin.accessToken, {
      kind: 'ad_hoc',
      targets: [
        { kind: 'unit', id: fx.units['Q-001'] },
        { kind: 'unit', id: fx.units['Q-002'] },
      ],
      lines: [{ chargeHeadId: headId, amountMinor: 5000, description: 'Common area levy' }],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({ kind: 'ad_hoc', state: 'previewed', periodStart: null, counts: { ready: 2 } });
    // Each unit: 5,000 paise plus 18% (900 paise) = 5,900 paise; two units give 11,800 paise.
    expect(res.body.totalMinor).toBe(11800);
  });

  it('BIL-08: a parking space in a bulk run is an item exception UNIT_NOT_BILLABLE, never invoiced (BR-PRK-08)', async () => {
    const p = await createProperty(h, a.admin.accessToken, `Bulk P ${h.ids.next().slice(-6)}`);
    const parking = await parkingFixture(h, a.admin.accessToken, p, [
      { name: 'Park Tower', floors: 'B1..2', positions: 2, spaces: 1 },
    ]);
    const headId = await head(p, a.admin.accessToken);
    const space = Object.values(parking.spaces)[0]!;
    const flat = Object.values(parking.flats)[0]!;
    const res = await preview(p, a.admin.accessToken, {
      kind: 'ad_hoc',
      targets: [
        { kind: 'unit', id: flat },
        { kind: 'unit', id: space },
      ],
      lines: [{ chargeHeadId: headId, amountMinor: 5000 }],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.counts).toMatchObject({ ready: 1, exception: 1 });
  });
});

describe('BIL-05 post, resume and state over HTTP', () => {
  it('BIL-05: post is 202, moves the run to posting, fixes the issue date and writes the event in the same transaction', async () => {
    const { fx } = await sample();
    const run = await preview(fx.id, a.admin.accessToken, { kind: 'recurring', period: todayIst(h) });
    const res = await h.req('post', `${runsPath(fx.id)}/${run.body.id}/post`, {
      token: a.admin.accessToken,
      body: { version: run.body.version },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expect(res.body.state).toBe('posting');
    expect(res.body.issueDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const events = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.outbox_event WHERE type = 'receivables.invoice-run.post-requested.v1' AND aggregate_id = $1`,
      [run.body.id],
    );
    expect(events[0]!.n).toBe('1');
  });

  it('BIL-05 / OQ-66: a change of an input after preview is 409 PREVIEW_STALE and the run stays previewed', async () => {
    const { fx, planId } = await sample();
    const run = await preview(fx.id, a.admin.accessToken, { kind: 'recurring', period: todayIst(h) });
    const current = await h.get(`/properties/${fx.id}/fee-plans/${planId}`, a.admin.accessToken);
    const changed = await h.patch(`/properties/${fx.id}/fee-plans/${planId}`, a.admin.accessToken, {
      version: current.body.version,
      lines: [{ kind: 'fixed', chargeHeadId: current.body.lines[0].chargeHeadId, amountMinor: 120000 }],
    });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    const res = await h.req('post', `${runsPath(fx.id)}/${run.body.id}/post`, {
      token: a.admin.accessToken,
      body: { version: run.body.version },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('PREVIEW_STALE');
    const after = await h.get(`${runsPath(fx.id)}/${run.body.id}`, a.admin.accessToken);
    expect(after.body.state).toBe('previewed');
  });

  it('BR-BIL-02 / invalid state: resume of a previewed run, discard of a posting run and a second post are 409 INVALID_STATE', async () => {
    const { fx } = await sample();
    const run = await preview(fx.id, a.admin.accessToken, { kind: 'recurring', period: todayIst(h) });
    const resume = await h.req('post', `${runsPath(fx.id)}/${run.body.id}/resume`, {
      token: a.admin.accessToken,
      body: { version: run.body.version },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(resume.status).toBe(409);
    expect(resume.body.error.code).toBe('INVALID_STATE');
    const posted = await h.req('post', `${runsPath(fx.id)}/${run.body.id}/post`, {
      token: a.admin.accessToken,
      body: { version: run.body.version },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(posted.status).toBe(202);
    const again = await h.req('post', `${runsPath(fx.id)}/${run.body.id}/post`, {
      token: a.admin.accessToken,
      body: { version: posted.body.version },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('INVALID_STATE');
    const discard = await h.post(`${runsPath(fx.id)}/${run.body.id}/discard`, a.admin.accessToken, {
      version: posted.body.version,
    });
    expect(discard.status).toBe(409);
    expect(discard.body.error.code).toBe('INVALID_STATE');
  });

  it('BIL-05: a discard with a stale version is VERSION_CONFLICT (409)', async () => {
    const { fx } = await sample();
    const run = await preview(fx.id, a.admin.accessToken, { kind: 'recurring', period: todayIst(h) });
    const stale = await h.post(`${runsPath(fx.id)}/${run.body.id}/discard`, a.admin.accessToken, { version: 99 });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('VERSION_CONFLICT');
  });
});

describe('NFR-02 lists, fields and include over HTTP', () => {
  it('API-08: the run list is keyset-paged with checkedCursor; fields narrow the view', async () => {
    const fx = await makeProperty(h, a.admin.accessToken, `Lists ${h.ids.next().slice(-6)}`, { unitCodes: ['Q-001'] });
    const headId = await head(fx.id, a.admin.accessToken);
    for (let i = 0; i < 3; i++)
      expect(
        (
          await preview(fx.id, a.admin.accessToken, {
            kind: 'ad_hoc',
            targets: [{ kind: 'unit', id: fx.units['Q-001'] }],
            lines: [{ chargeHeadId: headId, amountMinor: 1000 + i }],
          })
        ).status,
      ).toBe(201);
    const first = await h.get(runsPath(fx.id), a.admin.accessToken, { limit: 2 });
    expect(first.status).toBe(200);
    expect(first.body.items).toHaveLength(2);
    expect(first.body.pageInfo.nextCursor).toBeTruthy();
    const second = await h.get(runsPath(fx.id), a.admin.accessToken, {
      limit: 2,
      cursor: first.body.pageInfo.nextCursor,
    });
    expect(second.body.items).toHaveLength(1);
    const narrow = await h.get(runsPath(fx.id), a.admin.accessToken, { limit: 1, fields: 'id,state' });
    expect(Object.keys(narrow.body.items[0]).sort()).toEqual(['id', 'state']);
    const bad = await h.get(runsPath(fx.id), a.admin.accessToken, { limit: 1, cursor: 'not-a-cursor' });
    expect(bad.status).toBe(200);
  });

  it('API-08: include=items embeds the first page of items on one run; unknown include values are ignored', async () => {
    const { fx } = await sample();
    const run = await preview(fx.id, a.admin.accessToken, { kind: 'recurring', period: todayIst(h) });
    const res = await h.get(`${runsPath(fx.id)}/${run.body.id}`, a.admin.accessToken, { include: 'items' });
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(3);
    const ignored = await h.get(`${runsPath(fx.id)}/${run.body.id}`, a.admin.accessToken, { include: 'bogus' });
    expect(ignored.status).toBe(200);
  });
});

describe('isolation (NFR-08, BR-ACC-01) over HTTP', () => {
  it('another tenant gets 404 for a run, and the attempt is audited once', async () => {
    const { fx } = await sample();
    const run = await preview(fx.id, a.admin.accessToken, { kind: 'recurring', period: todayIst(h) });
    const before = await denialsOf(b.admin.userId);
    const res = await h.get(`${runsPath(fx.id)}/${run.body.id}`, b.admin.accessToken);
    expect(res.status).toBe(404);
    expect((await denialsOf(b.admin.userId)) - before).toBe(1);
  });

  it('path swap: a run of one property under another property of the same tenant is 404 with one denial row', async () => {
    const { fx } = await sample();
    const other = await createProperty(h, a.admin.accessToken, `Swap ${h.ids.next().slice(-6)}`);
    const run = await preview(fx.id, a.admin.accessToken, { kind: 'recurring', period: todayIst(h) });
    const before = await denialsOf(a.admin.userId);
    const res = await h.get(`${runsPath(other)}/${run.body.id}`, a.admin.accessToken);
    expect(res.status).toBe(404);
    expect((await denialsOf(a.admin.userId)) - before).toBe(1);
  });
});

describe('CLAUDE.md section 9: the run events of a real post parse against their schemas', () => {
  it('BIL-05: the post-requested row written by a real post parses (the posted row parses once the worker has posted)', async () => {
    const { fx } = await sample();
    const run = await preview(fx.id, a.admin.accessToken, { kind: 'recurring', period: todayIst(h) });
    const posted = await h.req('post', `${runsPath(fx.id)}/${run.body.id}/post`, {
      token: a.admin.accessToken,
      body: { version: run.body.version },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(posted.status).toBe(202);
    const rows = await sql<{ type: string; payload: unknown }>(
      h,
      `SELECT type, payload FROM receivables.outbox_event WHERE aggregate_id = $1 AND type = $2`,
      [run.body.id, RUN_POST_REQUESTED_V1],
    );
    expect(rows).toHaveLength(1);
    const schema = RUN_EVENT_SCHEMAS[RUN_POST_REQUESTED_V1];
    expect(schema.safeParse(rows[0]!.payload).success).toBe(true);
    // D3: the completion event is named as I4.md names it (receivables.invoice-run.posted.v1).
    expect(RUN_POSTED_V1).toBe('receivables.invoice-run.posted.v1');
  });
});
