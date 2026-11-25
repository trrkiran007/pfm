import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, twentiethOfThisMonth, type Harness } from './support/harness';
import { drainRunPosts } from './support/e2e-worker';
import { makeProperty, newKey, sql, type PropertyFixture } from './support/receivables-s2';
import { allItems, generateFlats, generateSpaces, unitType } from './support/registry';
import { auditRows, buildWorld, freshToken, type Persona, type TenantWorld, type World } from './support/world';

/**
 * QA probes for I4 slice 9 PRK-09 (OQ-76, OQ-81, BR-PRK-08): parking included, parking billed separately, the two stable
 * exceptions, the snapshot rule, and the parking terms endpoint (version, tenant and property isolation, permission, audit,
 * no delete). Expected paise are computed here, independently, as integers (half-up tax per line, then the sum).
 *
 *   plan line: fixed 50,000 on an 18% head. Parking: 40,001 paise per allotted space on a 12% head.
 *   flat F-ONE has two allotted spaces, F-NONE none, F-THREE one; a fourth space stays free.
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let token: string;
let tokenAt = 0;

beforeAll(async () => {
  h = await startHarness();
  h.clock.setAt(twentiethOfThisMonth());
  w = await buildWorld(h);
  a = w.alpha;
  token = a.admin.accessToken;
  tokenAt = Date.now();
}, 300_000);
afterAll(async () => {
  await h?.close();
});

async function admin(): Promise<string> {
  if (Date.now() - tokenAt > 6 * 60_000) {
    token = await freshToken(h, a.admin);
    tokenAt = Date.now();
  }
  return token;
}

const halfUp = (num: bigint, den: bigint): bigint => (2n * num + den) / (2n * den);
const PLAN = { amt: 50000n, bp: 1800n };
const PARK = { amt: 40001n, bp: 1200n };
const lineTotal = (amt: bigint, bp: bigint) => amt + halfUp(amt * bp, 10000n);
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const at = (offset: number, day: number): string =>
  new Date(Date.UTC(h.clock.now().getUTCFullYear(), h.clock.now().getUTCMonth() + offset, day))
    .toISOString()
    .slice(0, 10);
const daysIn = (): number =>
  new Date(Date.UTC(h.clock.now().getUTCFullYear(), h.clock.now().getUTCMonth() + 1, 0)).getUTCDate();

const setFlag = async (key: string, enabled: boolean) => {
  const r = await h.req('put', '/platform/feature-flags', {
    token: w.platformToken,
    body: { key, enabled, tenantId: a.tenantId },
  });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
};
let serial = 0;
async function head(p: string, name: string, bp: number): Promise<string> {
  const res = await h.post(`/properties/${p}/charge-heads`, await admin(), {
    name: `QA9 ${name} ${h.ids.next().slice(-6)}`,
    taxRateBp: bp,
    hsnSac: '996511',
    ledgerCode: 'GL-PARK',
    allocationPriority: 1 + (++serial % 900),
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}
const patchParking = async (p: string, body: Record<string, unknown>, tok?: string) =>
  h.patch(`/properties/${p}/parking-billing`, tok ?? (await admin()), body);
const patchSettings = async (p: string, body: Record<string, unknown>) => {
  const cur = await h.get(`/properties/${p}/billing-settings`, await admin());
  const res = await h.patch(`/properties/${p}/billing-settings`, await admin(), { version: cur.body.version, ...body });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
};
const preview = async (p: string) =>
  h.req('post', `/properties/${p}/invoice-runs`, {
    token: await admin(),
    body: { kind: 'recurring', period: at(0, 1) },
    headers: { 'Idempotency-Key': newKey(h) },
  });
const post = async (p: string, run: { id: string; version: number }) =>
  h.req('post', `/properties/${p}/invoice-runs/${run.id}/post`, {
    token: await admin(),
    body: { version: run.version },
    headers: { 'Idempotency-Key': newKey(h) },
  });
async function allot(p: string, spaceUnitId: string, flatId: string): Promise<void> {
  const res = await h.post(`/properties/${p}/parking/allotments`, await admin(), {
    spaceUnitId,
    unitId: flatId,
    reason: 'QA9 parking probe',
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
}
interface Item {
  state: string;
  code: string | null;
  total: string;
  lines: Array<{ description: string; amount: string; head: string }>;
}
async function itemOf(runId: string, subjectId: string): Promise<Item> {
  const row = (
    await sql<{ state: string; code: string | null; total: string; snapshot: { lines?: unknown[] } | null }>(
      h,
      `SELECT state, code, total_minor::text AS total, snapshot FROM receivables.invoice_run_item
        WHERE run_id = $1 AND subject_id = $2`,
      [runId, subjectId],
    )
  )[0];
  if (row === undefined) throw new Error(`no run item for subject ${subjectId}`);
  const lines = (row.snapshot?.lines ?? []) as Array<{
    description?: string;
    amountMinor: string | number;
    chargeHeadId: string;
  }>;
  return {
    state: row.state,
    code: row.code,
    total: row.total,
    lines: lines.map((l) => ({
      description: l.description ?? '',
      amount: String(l.amountMinor),
      head: l.chargeHeadId,
    })),
  };
}

interface World9 {
  fx: PropertyFixture;
  planHead: string;
  parkHead: string;
  flats: { one: string; none: string; three: string };
  spaces: Array<{ unitId: string; code: string }>;
}
/** A property of three flats on one plan and four parking spaces; spaces 0 and 1 go to F-ONE, space 2 to F-THREE. */
async function world(): Promise<World9> {
  const fx = await makeProperty(h, await admin(), `QA9 prk ${h.ids.next().slice(-6)}`, {
    unitCodes: ['F-ONE!', 'F-NONE!', 'F-THREE!'],
  });
  const tok = await admin();
  const planHead = await head(fx.id, 'Maintenance', 1800);
  const parkHead = await head(fx.id, 'Parking', 1200);
  const plan = await h.post(`/properties/${fx.id}/fee-plans`, tok, {
    name: `QA9 prk plan ${h.ids.next().slice(-6)}`,
    cycle: 'monthly',
    lines: [{ kind: 'fixed', chargeHeadId: planHead, amountMinor: 50000 }],
  });
  expect(plan.status, JSON.stringify(plan.body)).toBe(201);
  for (const c of ['F-ONE', 'F-NONE', 'F-THREE']) {
    const asg = await h.post(`/properties/${fx.id}/fee-plan-assignments`, tok, {
      feePlanId: plan.body.id,
      targetType: 'unit',
      targetId: fx.units[c],
    });
    expect(asg.status, JSON.stringify(asg.body)).toBe(201);
  }
  const suffix = h.ids.next().slice(-4);
  const tower = (await allItems(h, `/properties/${fx.id}/structure-nodes`, tok)).find((n) => n.name === 'Tower Q');
  expect(tower, 'the flats tower').toBeDefined();
  const flatType = await unitType(h, fx.id, tok, `Basement flat ${suffix}`, 'flat');
  const parkType = await unitType(h, fx.id, tok, `Parking ${suffix}`, 'parking');
  await generateFlats(h, fx.id, tok, tower!.id as string, flatType.id, 'B1..1', 1);
  await generateSpaces(h, fx.id, tok, {
    towerNodeIds: [tower!.id],
    levels: 'B1..B1',
    unitTypeId: parkType.id,
    pattern: 'P{tower}-{floor}{nn}',
    positionsPerLevel: 4,
  });
  const spaces = (await allItems(h, `/properties/${fx.id}/parking/spaces`, tok))
    .slice(0, 4)
    .map((s) => ({ unitId: s.unitId as string, code: s.code as string }));
  expect(spaces.length).toBeGreaterThanOrEqual(4);
  await allot(fx.id, spaces[0]!.unitId, fx.units['F-ONE']!);
  await allot(fx.id, spaces[1]!.unitId, fx.units['F-ONE']!);
  await allot(fx.id, spaces[2]!.unitId, fx.units['F-THREE']!);
  return {
    fx,
    planHead,
    parkHead,
    flats: { one: fx.units['F-ONE']!, none: fx.units['F-NONE']!, three: fx.units['F-THREE']! },
    spaces,
  };
}
const separate = async (x: World9, terms: { head?: boolean; rate?: boolean } = { head: true, rate: true }) => {
  if (terms.head || terms.rate) {
    const r = await patchParking(x.fx.id, {
      version: 1,
      ...(terms.head ? { chargeHeadId: x.parkHead } : {}),
      ...(terms.rate ? { rateMinor: 40001 } : {}),
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  }
  await patchSettings(x.fx.id, { parkingIncluded: false });
};
const FLAT_TOTAL = lineTotal(PLAN.amt, PLAN.bp);

describe('PRK-09 parking included in the plan (OQ-81): no parking line, whatever else is set', () => {
  it('PRK-09: included with terms stored and the flag on adds no line and no exception', async () => {
    await setFlag('prk.billing', true);
    const x = await world();
    expect((await patchParking(x.fx.id, { version: 1, chargeHeadId: x.parkHead, rateMinor: 40001 })).status).toBe(200);
    const run = await preview(x.fx.id);
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    for (const f of [x.flats.one, x.flats.none, x.flats.three]) {
      const item = await itemOf(run.body.id, f);
      expect(item).toMatchObject({ state: 'ready', code: null, total: FLAT_TOTAL.toString() });
      expect(item.lines).toHaveLength(1);
    }
  });

  it('PRK-09: included with the flag off is never an exception (the exception is for separate billing only)', async () => {
    await setFlag('prk.billing', true);
    const x = await world();
    await setFlag('prk.billing', false);
    try {
      const run = await preview(x.fx.id);
      expect(run.status, JSON.stringify(run.body)).toBe(201);
      // Only the three plan flats are billable; the generated basement flats have no plan and the spaces are not billable.
      for (const f of [x.flats.one, x.flats.none, x.flats.three])
        expect((await itemOf(run.body.id, f)).state).toBe('ready');
      expect(
        (
          await sql<{ n: string }>(
            h,
            `SELECT count(*)::text AS n FROM receivables.invoice_run_item WHERE run_id = $1 AND code LIKE 'PARKING_%'`,
            [run.body.id],
          )
        )[0]?.n,
      ).toBe('0');
      expect(await itemOf(run.body.id, x.flats.one)).toMatchObject({ state: 'ready', total: FLAT_TOTAL.toString() });
    } finally {
      await setFlag('prk.billing', true);
    }
  });
});

describe('PRK-09 parking billed separately with terms: one line per allotted space', () => {
  it('PRK-09: each allotted space is one line labelled "Parking space <code>", at the stored head and rate, never an id; the flat total is the sum of its rounded lines', async () => {
    await setFlag('prk.billing', true);
    const x = await world();
    await separate(x);
    const run = await preview(x.fx.id);
    expect(run.status, JSON.stringify(run.body)).toBe(201);

    const one = await itemOf(run.body.id, x.flats.one);
    const parkLines = one.lines.filter((l) => l.head === x.parkHead);
    expect(parkLines.map((l) => l.description).sort()).toEqual(
      [x.spaces[0]!.code, x.spaces[1]!.code].map((c) => `Parking space ${c}`).sort(),
    );
    for (const l of parkLines) {
      expect(l.amount).toBe('40001');
      expect(l.description).not.toMatch(UUID_RE);
    }
    expect(one.lines.filter((l) => l.head === x.planHead)).toHaveLength(1);
    expect(one).toMatchObject({
      state: 'ready',
      code: null,
      total: (FLAT_TOTAL + 2n * lineTotal(PARK.amt, PARK.bp)).toString(),
    });

    const three = await itemOf(run.body.id, x.flats.three);
    expect(three.lines.filter((l) => l.head === x.parkHead).map((l) => l.description)).toEqual([
      `Parking space ${x.spaces[2]!.code}`,
    ]);
    expect(three.total).toBe((FLAT_TOTAL + lineTotal(PARK.amt, PARK.bp)).toString());

    // No allotment, no line: unchanged. The fourth, free space is billed to nobody.
    expect(await itemOf(run.body.id, x.flats.none)).toMatchObject({ state: 'ready', total: FLAT_TOTAL.toString() });

    // Posted: the invoice lines carry the same labels, never an id, and the invoice total equals the item total.
    expect((await post(x.fx.id, run.body)).status).toBe(202);
    await drainRunPosts(h, x.fx.id);
    const lines = await sql<{ description: string; unit_id: string }>(
      h,
      `SELECT l.description, ba.unit_id::text AS unit_id
         FROM receivables.invoice_line l JOIN receivables.invoice i ON i.id = l.invoice_id
         JOIN receivables.billable_account ba ON ba.id = i.account_id
        WHERE i.run_id = $1`,
      [run.body.id],
    );
    expect(lines.filter((l) => l.unit_id === x.flats.one && l.description.startsWith('Parking space'))).toHaveLength(2);
    for (const l of lines) expect(l.description).not.toMatch(UUID_RE);
    const totals = await sql<{ unit_id: string; total_minor: string }>(
      h,
      `SELECT ba.unit_id::text AS unit_id, i.total_minor::text AS total_minor FROM receivables.invoice i
         JOIN receivables.billable_account ba ON ba.id = i.account_id WHERE i.run_id = $1`,
      [run.body.id],
    );
    expect(totals.find((t) => t.unit_id === x.flats.one)?.total_minor).toBe(one.total);
  }, 180_000);

  it('PRK-09 / BIL-14: with a move-in in the period the parking lines are pro-rated like every recurring line', async () => {
    await setFlag('prk.billing', true);
    await setFlag('bil.pro_rata', true);
    const x = await world();
    await separate(x);
    await patchSettings(x.fx.id, { skipVacantUnits: true, proRataEnabled: true });
    const who = h.ids.next();
    await sql(
      h,
      `INSERT INTO residency.member (id, tenant_id, property_id, name, email, status) VALUES ($1,$2,$3,$4,$5,'active')`,
      [who, a.tenantId, x.fx.id, 'QA9 prk mover', `${who}@example.test`],
    );
    const occ = await h.post(`/properties/${x.fx.id}/units/${x.flats.one}/occupancies`, await admin(), {
      memberId: who,
      type: 'owner',
      startDate: at(0, 16),
      isPrimary: true,
    });
    expect(occ.status, JSON.stringify(occ.body)).toBe(201);
    const run = await preview(x.fx.id);
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    const d = BigInt(daysIn());
    const occupied = BigInt(daysIn() - 15);
    const part = (amt: bigint) => halfUp(amt * occupied, d);
    const expected = lineTotal(part(PLAN.amt), PLAN.bp) + 2n * lineTotal(part(PARK.amt), PARK.bp);
    const item = await itemOf(run.body.id, x.flats.one);
    expect(item.total).toBe(expected.toString());
    expect(item.lines.filter((l) => l.head === x.parkHead).every((l) => l.amount === part(PARK.amt).toString())).toBe(
      true,
    );
    // The other flats (no move-in) keep full parking: F-THREE is occupied (status) with no occupancy at all.
    expect((await itemOf(run.body.id, x.flats.three)).total).toBe(
      (FLAT_TOTAL + lineTotal(PARK.amt, PARK.bp)).toString(),
    );
  }, 180_000);
});

describe('PRK-09 / OQ-76 separate parking without terms: PARKING_NOT_CONFIGURED, never billed without the line', () => {
  for (const [label, terms] of [
    ['no head and no rate', {}],
    ['a head but no rate', { head: true }],
    ['a rate but no head', { rate: true }],
  ] as const) {
    it(`PRK-09 / OQ-76: separate with ${label} makes each flat with spaces an exception, and the flat without spaces is billed normally`, async () => {
      await setFlag('prk.billing', true);
      const x = await world();
      await separate(x, terms);
      const run = await preview(x.fx.id);
      expect(run.status, JSON.stringify(run.body)).toBe(201);
      for (const f of [x.flats.one, x.flats.three])
        expect(await itemOf(run.body.id, f)).toMatchObject({
          state: 'exception',
          code: 'PARKING_NOT_CONFIGURED',
          total: '0',
        });
      expect(await itemOf(run.body.id, x.flats.none)).toMatchObject({ state: 'ready', total: FLAT_TOTAL.toString() });
      expect((await post(x.fx.id, run.body)).status).toBe(202);
      await drainRunPosts(h, x.fx.id);
      const billed = await sql<{ unit_id: string }>(
        h,
        `SELECT ba.unit_id::text AS unit_id FROM receivables.invoice i JOIN receivables.billable_account ba ON ba.id = i.account_id WHERE i.run_id = $1`,
        [run.body.id],
      );
      expect(billed.map((r) => r.unit_id)).toEqual([x.flats.none]);
    }, 180_000);
  }
});

describe('PRK-09 / OQ-76 separate parking with prk.billing off: PARKING_FLAG_OFF, nothing billed for that flat', () => {
  it('PRK-09 / OQ-76: the flats with spaces are PARKING_FLAG_OFF exceptions; no invoice, account or ledger row exists for them after the post', async () => {
    await setFlag('prk.billing', true);
    const x = await world();
    await separate(x);
    await setFlag('prk.billing', false);
    try {
      const run = await preview(x.fx.id);
      expect(run.status, JSON.stringify(run.body)).toBe(201);
      for (const f of [x.flats.one, x.flats.three])
        expect(await itemOf(run.body.id, f)).toMatchObject({
          state: 'exception',
          code: 'PARKING_FLAG_OFF',
          total: '0',
        });
      expect(await itemOf(run.body.id, x.flats.none)).toMatchObject({ state: 'ready', total: FLAT_TOTAL.toString() });
      expect((await post(x.fx.id, run.body)).status).toBe(202);
      await drainRunPosts(h, x.fx.id);
      const rows = await sql<{ n: string }>(
        h,
        `SELECT (
           (SELECT count(*) FROM receivables.invoice i JOIN receivables.billable_account ba ON ba.id = i.account_id
             WHERE ba.property_id = $1 AND ba.unit_id = ANY($2::uuid[]))
         + (SELECT count(*) FROM receivables.ledger_entry le JOIN receivables.billable_account ba ON ba.id = le.account_id
             WHERE ba.property_id = $1 AND ba.unit_id = ANY($2::uuid[]))
         )::text AS n`,
        [x.fx.id, [x.flats.one, x.flats.three]],
      );
      expect(rows[0]?.n).toBe('0');
      const done = await sql<{ n: string }>(
        h,
        `SELECT count(*)::text AS n FROM receivables.invoice WHERE run_id = $1`,
        [run.body.id],
      );
      expect(done[0]?.n).toBe('1');
    } finally {
      await setFlag('prk.billing', true);
    }
  }, 180_000);
});

describe('PRK-09 / OQ-76 a space allotted after the snapshot', () => {
  it('PRK-09 / A6: a space allotted after the preview makes the post PREVIEW_STALE with nothing billed; a fresh preview carries the new line', async () => {
    await setFlag('prk.billing', true);
    const x = await world();
    await separate(x);
    const run = await preview(x.fx.id);
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    expect((await itemOf(run.body.id, x.flats.none)).lines).toHaveLength(1);
    await allot(x.fx.id, x.spaces[3]!.unitId, x.flats.none);
    const stale = await post(x.fx.id, run.body);
    expect(stale.status, JSON.stringify(stale.body)).toBe(409);
    expect(stale.body.error.code).toBe('PREVIEW_STALE');
    expect(
      (
        await sql<{ n: string }>(h, `SELECT count(*)::text AS n FROM receivables.invoice WHERE run_id = $1`, [
          run.body.id,
        ])
      )[0]?.n,
    ).toBe('0');
    // The stale run stays live (previewed); discarding it frees the period for a new preview.
    const discarded = await h.post(`/properties/${x.fx.id}/invoice-runs/${run.body.id}/discard`, await admin(), {
      version: run.body.version,
    });
    expect(discarded.status, JSON.stringify(discarded.body)).toBe(200);
    const fresh = await preview(x.fx.id);
    expect(fresh.status, JSON.stringify(fresh.body)).toBe(201);
    const item = await itemOf(fresh.body.id, x.flats.none);
    expect(item.total).toBe((FLAT_TOTAL + lineTotal(PARK.amt, PARK.bp)).toString());
    expect(item.lines.map((l) => l.description)).toContain(`Parking space ${x.spaces[3]!.code}`);
  }, 180_000);

  it('PRK-09 / BR-BIL-01: a space allotted after the run was posted is not billed by a re-run of the same period (the flat is already invoiced)', async () => {
    await setFlag('prk.billing', true);
    const x = await world();
    await separate(x);
    const run = await preview(x.fx.id);
    expect((await post(x.fx.id, run.body)).status).toBe(202);
    await drainRunPosts(h, x.fx.id);
    await allot(x.fx.id, x.spaces[3]!.unitId, x.flats.none);
    const again = await preview(x.fx.id);
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    for (const f of [x.flats.one, x.flats.three])
      expect(await itemOf(again.body.id, f)).toMatchObject({ state: 'skipped', code: 'ALREADY_INVOICED' });
    expect(await itemOf(again.body.id, x.flats.none)).toMatchObject({ state: 'skipped', code: 'ALREADY_INVOICED' });
  }, 180_000);
});

describe('PRK-09 the parking terms endpoint', () => {
  const stored = async (p: string) =>
    sql<{ charge_head_id: string | null; rate_minor: string | null; version: number }>(
      h,
      `SELECT charge_head_id::text, rate_minor::text, version FROM receivables.parking_billing WHERE property_id = $1`,
      [p],
    );

  it('PRK-09: before any change the terms read as nothing configured at version 1, and a stale version is 409 VERSION_CONFLICT that changes nothing', async () => {
    await setFlag('prk.billing', true);
    const x = await world();
    const read = await h.get(`/properties/${x.fx.id}/parking-billing`, await admin());
    expect(read.status, JSON.stringify(read.body)).toBe(200);
    expect(read.body).toEqual({ chargeHeadId: null, rateMinor: null, version: 1 });
    const ok = await patchParking(x.fx.id, { version: 1, chargeHeadId: x.parkHead, rateMinor: 40001 });
    expect(ok.body).toEqual({ chargeHeadId: x.parkHead, rateMinor: 40001, version: 2 });
    for (const stale of [1, 3]) {
      const r = await patchParking(x.fx.id, { version: stale, rateMinor: 99 });
      expect(r.status, JSON.stringify(r.body)).toBe(409);
      expect(r.body.error.code).toBe('VERSION_CONFLICT');
    }
    expect(await stored(x.fx.id)).toEqual([{ charge_head_id: x.parkHead, rate_minor: '40001', version: 2 }]);
  });

  it('PRK-09: a charge head of another property, another tenant, or none at all is 400 VALIDATION_FAILED; a bad rate is 400; nothing is stored', async () => {
    await setFlag('prk.billing', true);
    const x = await world();
    const other = await world();
    const foreign = other.parkHead;
    const betaProp = await makeProperty(h, w.beta.admin.accessToken, `QA9 beta ${h.ids.next().slice(-6)}`, {
      unitCodes: ['BX-001'],
    });
    const betaHead = await h.post(`/properties/${betaProp.id}/charge-heads`, w.beta.admin.accessToken, {
      name: 'QA9 beta head',
      taxRateBp: 1800,
      hsnSac: '996511',
      ledgerCode: 'GL-PARK',
      allocationPriority: 1,
    });
    expect(betaHead.status, JSON.stringify(betaHead.body)).toBe(201);
    const cases: Array<Record<string, unknown>> = [
      { version: 1, chargeHeadId: foreign, rateMinor: 1000 },
      { version: 1, chargeHeadId: betaHead.body.id, rateMinor: 1000 },
      { version: 1, chargeHeadId: h.ids.next(), rateMinor: 1000 },
      { version: 1, rateMinor: -1 },
      { version: 1, rateMinor: 1.5 },
      { version: 1, rateMinor: Number.MAX_SAFE_INTEGER + 2 },
      { version: 1, rateMinor: '4000' },
      { version: 1 },
      { rateMinor: 100 },
    ];
    for (const body of cases) {
      const r = await patchParking(x.fx.id, body);
      expect(r.status, JSON.stringify(body) + JSON.stringify(r.body)).toBe(400);
    }
    expect(await stored(x.fx.id)).toEqual([]);
    const audit = await auditRows(h, `action = 'receivables.parking_billing.updated' AND entity_id = $1`, [x.fx.id]);
    expect(audit).toEqual([]);
  }, 180_000);

  it('PRK-09: a successful change writes one audit row with the before and after terms; a clearing change is allowed', async () => {
    await setFlag('prk.billing', true);
    const x = await world();
    expect((await patchParking(x.fx.id, { version: 1, chargeHeadId: x.parkHead, rateMinor: 40001 })).status).toBe(200);
    expect((await patchParking(x.fx.id, { version: 2, rateMinor: 45000 })).status).toBe(200);
    const cleared = await patchParking(x.fx.id, { version: 3, chargeHeadId: null, rateMinor: null });
    expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);
    expect(cleared.body).toEqual({ chargeHeadId: null, rateMinor: null, version: 4 });
    const rows = await auditRows(h, `action = 'receivables.parking_billing.updated' AND entity_id = $1`, [x.fx.id]);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({
      tenant_id: a.tenantId,
      property_id: x.fx.id,
      entity_type: 'parking_billing',
      actor_user_id: a.admin.userId,
      before: { chargeHeadId: null, rateMinor: null },
      after: { chargeHeadId: x.parkHead, rateMinor: 40001 },
    });
    expect(rows[1]).toMatchObject({
      before: { chargeHeadId: x.parkHead, rateMinor: 40001 },
      after: { chargeHeadId: x.parkHead, rateMinor: 45000 },
    });
    expect(rows[2]).toMatchObject({ after: { chargeHeadId: null, rateMinor: null } });
  }, 180_000);

  it('PRK-09 @isolation: another tenant gets 404 on read and change (nothing of the terms in the body), and the terms are unchanged', async () => {
    await setFlag('prk.billing', true);
    const x = await world();
    expect((await patchParking(x.fx.id, { version: 1, chargeHeadId: x.parkHead, rateMinor: 40001 })).status).toBe(200);
    const foreign = w.beta.admin.accessToken;
    const read = await h.get(`/properties/${x.fx.id}/parking-billing`, foreign);
    const write = await patchParking(x.fx.id, { version: 2, rateMinor: 1 }, foreign);
    for (const r of [read, write]) {
      expect(r.status, JSON.stringify(r.body)).toBe(404);
      expect(JSON.stringify(r.body)).not.toContain(x.parkHead);
      expect(JSON.stringify(r.body)).not.toContain('40001');
    }
    expect(await stored(x.fx.id)).toEqual([{ charge_head_id: x.parkHead, rate_minor: '40001', version: 2 }]);
  });

  describe('permission and property scope (the property the personas are granted)', () => {
    let p1: string;
    let head1: string;

    beforeAll(async () => {
      await setFlag('prk.billing', true);
      p1 = a.p1;
      head1 = await head(p1, 'Parking p1', 1200);
    }, 120_000);

    const asRole = async (p: Persona) => freshToken(h, p);

    it('PRK-09: a role without the billing-settings permission (front desk, consumer) is 403 on read and change; nothing is stored', async () => {
      for (const who of [a.frontDesk, a.consumer]) {
        const tok = await asRole(who);
        const read = await h.get(`/properties/${p1}/parking-billing`, tok);
        expect(read.status, `${who.role} read ${JSON.stringify(read.body)}`).toBe(403);
        const write = await patchParking(p1, { version: 1, chargeHeadId: head1, rateMinor: 7 }, tok);
        expect(write.status, `${who.role} write ${JSON.stringify(write.body)}`).toBe(403);
      }
      expect(await stored(p1)).toEqual([]);
    });

    it('PRK-09: read-only roles (property manager, auditor) read the terms but cannot change them (403)', async () => {
      for (const who of [a.pm, a.auditor]) {
        const tok = await asRole(who);
        const read = await h.get(`/properties/${p1}/parking-billing`, tok);
        expect(read.status, `${who.role} read ${JSON.stringify(read.body)}`).toBe(200);
        const write = await patchParking(p1, { version: 1, chargeHeadId: head1, rateMinor: 7 }, tok);
        expect(write.status, `${who.role} write ${JSON.stringify(write.body)}`).toBe(403);
      }
      expect(await stored(p1)).toEqual([]);
    });

    it('PRK-09: the accountant may change the terms, and the audit row names the accountant', async () => {
      const tok = await asRole(a.accountant);
      const r = await patchParking(p1, { version: 1, chargeHeadId: head1, rateMinor: 12345 }, tok);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      const rows = await auditRows(h, `action = 'receivables.parking_billing.updated' AND entity_id = $1`, [p1]);
      expect(rows.at(-1)).toMatchObject({ actor_user_id: a.accountant.userId });
      expect(await stored(p1)).toEqual([{ charge_head_id: head1, rate_minor: '12345', version: 2 }]);
    });

    it('PRK-09 @isolation: staff of another property of the same tenant get 404 on read and change, and the terms are unchanged', async () => {
      // Compared with what is stored when this test starts, so it holds when run alone (test:isolation runs only @isolation).
      const before = await stored(p1);
      for (const who of [a.pm2, a.frontDesk2]) {
        const tok = await asRole(who);
        const read = await h.get(`/properties/${p1}/parking-billing`, tok);
        expect(read.status, `${who.role} read ${JSON.stringify(read.body)}`).toBe(404);
        const write = await patchParking(p1, { version: 2, rateMinor: 1 }, tok);
        expect(write.status, `${who.role} write ${JSON.stringify(write.body)}`).toBe(404);
      }
      expect(await stored(p1)).toEqual(before);
    });
  });

  it('PRK-09 (BR-ACC-04): the runtime role cannot delete a terms row (permission denied), and the row survives', async () => {
    await setFlag('prk.billing', true);
    const x = await world();
    expect((await patchParking(x.fx.id, { version: 1, rateMinor: 40001 })).status).toBe(200);
    const client = await h.db.appPool.connect();
    let code: string | undefined;
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.tenant_id', $1, true), set_config('app.property_id', $2, true)`, [
        a.tenantId,
        x.fx.id,
      ]);
      try {
        await client.query(`DELETE FROM receivables.parking_billing WHERE property_id = $1`, [x.fx.id]);
      } catch (e) {
        code = (e as { code?: string }).code;
      }
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
    expect(code).toBe('42501');
    expect(await stored(x.fx.id)).toHaveLength(1);
  });

  it('PRK-09: with prk.billing off the terms are 404 FEATURE_DISABLED for read and change, and a stored value stays unchanged', async () => {
    await setFlag('prk.billing', true);
    const x = await world();
    expect((await patchParking(x.fx.id, { version: 1, chargeHeadId: x.parkHead, rateMinor: 40001 })).status).toBe(200);
    await setFlag('prk.billing', false);
    try {
      const read = await h.get(`/properties/${x.fx.id}/parking-billing`, await admin());
      const write = await patchParking(x.fx.id, { version: 2, rateMinor: 1 });
      for (const r of [read, write]) {
        expect(r.status, JSON.stringify(r.body)).toBe(404);
        expect(r.body.error.code).toBe('FEATURE_DISABLED');
      }
    } finally {
      await setFlag('prk.billing', true);
    }
    expect(await stored(x.fx.id)).toEqual([{ charge_head_id: x.parkHead, rate_minor: '40001', version: 2 }]);
  });
});
