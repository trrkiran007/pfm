import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { todayIst } from './support/receivables-invariants';
import { makeProperty, newKey, sql, type PropertyFixture } from './support/receivables-s2';
import { allItems, generateFlats, generateSpaces, unitType } from './support/registry';
import { buildWorld, type TenantWorld, type World } from './support/world';
import { drainRunPosts } from './support/e2e-worker';

/**
 * I4 slice 9 PRK-09 (OQ-76, OQ-81, BR-PRK-08): parking billed in the plan (the default, no line) or separately (one line per
 * allotted space at the configured charge head and rate per cycle), and the stable exceptions when the flag is off or the
 * terms are not set. Parking spaces are never invoiced on their own. Read back from the database; the expectations are literal.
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

const setFlag = async (key: string, enabled: boolean) => {
  const r = await h.req('put', '/platform/feature-flags', {
    token: w.platformToken,
    body: { key, enabled, tenantId: a.tenantId },
  });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
};
let serial = 0;
async function head(p: string, name = 'Parking'): Promise<string> {
  const res = await h.post(`/properties/${p}/charge-heads`, a.admin.accessToken, {
    name: `S9 ${name} ${h.ids.next().slice(-8)}`,
    taxRateBp: 1800,
    hsnSac: '996511',
    ledgerCode: 'GL-PARK',
    allocationPriority: 1 + (++serial % 900),
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}
async function plan(p: string, headId: string): Promise<string> {
  const res = await h.post(`/properties/${p}/fee-plans`, a.admin.accessToken, {
    name: `S9 parking plan ${h.ids.next().slice(-8)}`,
    cycle: 'monthly',
    lines: [{ kind: 'fixed', chargeHeadId: headId, amountMinor: 50000 }],
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}
async function assignTo(p: string, feePlanId: string, unitId: string): Promise<void> {
  const res = await h.post(`/properties/${p}/fee-plan-assignments`, a.admin.accessToken, {
    feePlanId,
    targetType: 'unit',
    targetId: unitId,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
}
/** Two parking spaces under the flats' tower (BR-PRK-03), returned by their unit ids. */
async function twoSpaces(p: string): Promise<string[]> {
  const token = a.admin.accessToken;
  const suffix = h.ids.next().slice(-4);
  const tower = (await allItems(h, `/properties/${p}/structure-nodes`, token)).find((n) => n.name === 'Tower Q');
  expect(tower, 'the flats tower').toBeDefined();
  const flatType = await unitType(h, p, token, `Basement flat ${suffix}`, 'flat');
  const parkType = await unitType(h, p, token, `Parking ${suffix}`, 'parking');
  await generateFlats(h, p, token, tower!.id as string, flatType.id, 'B1..1', 1);
  await generateSpaces(h, p, token, {
    towerNodeIds: [tower!.id],
    levels: 'B1..B1',
    unitTypeId: parkType.id,
    pattern: 'P{tower}-{floor}{nn}',
    positionsPerLevel: 2,
  });
  const spaces = await allItems(h, `/properties/${p}/parking/spaces`, token);
  expect(spaces.length, 'two parking spaces').toBeGreaterThanOrEqual(2);
  return spaces.slice(0, 2).map((s) => s.unitId as string);
}
async function allot(p: string, spaceId: string, flatId: string): Promise<void> {
  const res = await h.post(`/properties/${p}/parking/allotments`, a.admin.accessToken, {
    spaceUnitId: spaceId,
    unitId: flatId,
    reason: 'S9 parking test',
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
}
const postRun = async (p: string, run: { id: string; version: number }) => {
  const posted = await h.req('post', `/properties/${p}/invoice-runs/${run.id}/post`, {
    token: a.admin.accessToken,
    body: { version: run.version },
    headers: { 'Idempotency-Key': newKey(h) },
  });
  expect(posted.status, JSON.stringify(posted.body)).toBe(202);
  await drainRunPosts(h, p);
};
const patchSettings = (p: string, version: number, body: Record<string, unknown>) =>
  h.patch(`/properties/${p}/billing-settings`, a.admin.accessToken, { version, ...body });
const parkingTerms = (p: string) => h.get(`/properties/${p}/parking-billing`, a.admin.accessToken);
const patchParking = (p: string, body: Record<string, unknown>) =>
  h.patch(`/properties/${p}/parking-billing`, a.admin.accessToken, body);
const preview = (p: string) =>
  h.req('post', `/properties/${p}/invoice-runs`, {
    token: a.admin.accessToken,
    body: { kind: 'recurring', period: todayIst(h) },
    headers: { 'Idempotency-Key': newKey(h) },
  });
const itemOf = async (runId: string, subjectId: string) =>
  (
    await sql<{ state: string; code: string | null; total: string; lines: number }>(
      h,
      `SELECT state, code, total_minor::text AS total, jsonb_array_length(snapshot->'lines') AS lines
         FROM receivables.invoice_run_item WHERE run_id = $1 AND subject_id = $2`,
      [runId, subjectId],
    )
  )[0];
const linesOf = async (runId: string, subjectId: string) =>
  (
    await sql<{ head: string; amount: string }>(
      h,
      `SELECT l->>'chargeHeadId' AS head, l->>'amountMinor' AS amount
         FROM receivables.invoice_run_item, jsonb_array_elements(snapshot->'lines') AS l
        WHERE run_id = $1 AND subject_id = $2 ORDER BY (l->>'amountMinor')::bigint, l->>'chargeHeadId'`,
      [runId, subjectId],
    )
  ).map((l) => [l.head, l.amount] as const);

/** A property with flat P-001 (two parking spaces allotted to it) and flat P-002 (none), both on one plan of 50,000 paise. */
async function property(): Promise<{ fx: PropertyFixture; parkingHead: string; flat: string; flatNone: string }> {
  const fx = await makeProperty(h, a.admin.accessToken, `S9 park ${h.ids.next().slice(-6)}`, {
    unitCodes: ['P-001', 'P-002'],
  });
  const rentHead = await head(fx.id, 'Maintenance');
  const planId = await plan(fx.id, rentHead);
  await assignTo(fx.id, planId, fx.units['P-001']!);
  await assignTo(fx.id, planId, fx.units['P-002']!);
  const spaces = await twoSpaces(fx.id);
  for (const s of spaces) await allot(fx.id, s, fx.units['P-001']!);
  return { fx, parkingHead: await head(fx.id), flat: fx.units['P-001']!, flatNone: fx.units['P-002']! };
}

describe('PRK-09 parking included in the plan (the default): no parking line, and the flat is billed as before', () => {
  it('PRK-09 (OQ-81): the default is included; the allotted flat keeps its plan lines only', async () => {
    await setFlag('prk.billing', true);
    const { fx, flat } = await property();
    const run = await preview(fx.id);
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    // The plan line only (50,000 paise, 18% tax): the allotted spaces add no line while they are included.
    expect(await linesOf(run.body.id, flat)).toHaveLength(1);
    expect(await itemOf(run.body.id, flat)).toMatchObject({ state: 'ready', total: '59000' });
  });
});

describe('PRK-09 parking billed separately: one line per allotted space at the configured head and rate', () => {
  it('PRK-09: separate, flag on, terms set: the flat carries its plan line and one parking line per allotted space (2 x 40,000 paise), taxed at 18%', async () => {
    await setFlag('prk.billing', true);
    const { fx, parkingHead, flat } = await property();
    const terms = await patchParking(fx.id, { version: 1, chargeHeadId: parkingHead, rateMinor: 40000 });
    expect(terms.status, JSON.stringify(terms.body)).toBe(200);
    expect(terms.body).toEqual({ chargeHeadId: parkingHead, rateMinor: 40000, version: 2 });
    expect((await patchSettings(fx.id, 1, { parkingIncluded: false })).status).toBe(200);

    const run = await preview(fx.id);
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    const item = await itemOf(run.body.id, flat);
    // plan 50,000 + two spaces at 40,000 = 130,000 subtotal; tax 18% per line: 9,000 + 7,200 + 7,200 = 23,400; total 153,400.
    expect(item).toMatchObject({ state: 'ready', code: null, total: '153400', lines: 3 });
    expect(await linesOf(run.body.id, flat)).toEqual([
      [parkingHead, '40000'],
      [parkingHead, '40000'],
      [expect.any(String), '50000'],
    ]);
  });

  it('R5: each parking line names its space by display label and never by id', async () => {
    await setFlag('prk.billing', true);
    const { fx, parkingHead, flat } = await property();
    await patchParking(fx.id, { version: 1, chargeHeadId: parkingHead, rateMinor: 40000 });
    await patchSettings(fx.id, 1, { parkingIncluded: false });
    const run = await preview(fx.id);
    const descriptions = (
      await sql<{ d: string }>(
        h,
        `SELECT l->>'description' AS d FROM receivables.invoice_run_item, jsonb_array_elements(snapshot->'lines') AS l
          WHERE run_id = $1 AND subject_id = $2 AND l->>'chargeHeadId' = $3`,
        [run.body.id, flat, parkingHead],
      )
    ).map((r) => r.d);
    expect(descriptions).toHaveLength(2);
    for (const d of descriptions) {
      expect(d).toMatch(/^Parking space \S+/);
      expect(d).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-/);
    }
  });

  it('PRK-09: a parking space is never invoiced on its own (UNIT_NOT_BILLABLE), and a flat with no allotment is unchanged', async () => {
    await setFlag('prk.billing', true);
    const { fx, parkingHead, flatNone } = await property();
    await patchParking(fx.id, { version: 1, chargeHeadId: parkingHead, rateMinor: 40000 });
    await patchSettings(fx.id, 1, { parkingIncluded: false });
    const run = await preview(fx.id);
    expect(await itemOf(run.body.id, flatNone)).toMatchObject({ state: 'ready', total: '59000' });
    const spaces = await sql<{ unit_id: string }>(
      h,
      `SELECT subject_id::text AS unit_id FROM receivables.invoice_run_item WHERE run_id = $1 AND code = 'UNIT_NOT_BILLABLE'`,
      [run.body.id],
    );
    expect(spaces.length).toBe(2);
  });

  it('OQ-76: separate with prk.billing off is a PARKING_FLAG_OFF exception for the flat with spaces, and nothing of it is billed', async () => {
    await setFlag('prk.billing', true);
    const { fx, parkingHead, flat } = await property();
    await patchParking(fx.id, { version: 1, chargeHeadId: parkingHead, rateMinor: 40000 });
    expect((await patchSettings(fx.id, 1, { parkingIncluded: false })).status).toBe(200);
    await setFlag('prk.billing', false);
    try {
      const run = await preview(fx.id);
      expect(run.status, JSON.stringify(run.body)).toBe(201);
      expect(await itemOf(run.body.id, flat)).toMatchObject({
        state: 'exception',
        code: 'PARKING_FLAG_OFF',
        total: '0',
      });
      // Nothing of the flat is posted: the run posts the other flats only.
      await postRun(fx.id, { id: run.body.id, version: run.body.version });
      expect(
        await sql(
          h,
          `SELECT 1 FROM receivables.invoice WHERE run_id = $1 AND account_id IN (
        SELECT id FROM receivables.billable_account WHERE unit_id = $2)`,
          [run.body.id, flat],
        ),
      ).toHaveLength(0);
    } finally {
      await setFlag('prk.billing', true);
    }
  });

  it('OQ-76: separate with the flag on but no charge head or rate is a PARKING_NOT_CONFIGURED exception', async () => {
    await setFlag('prk.billing', true);
    const { fx, flat } = await property();
    expect((await patchSettings(fx.id, 1, { parkingIncluded: false })).status).toBe(200);
    const run = await preview(fx.id);
    expect(await itemOf(run.body.id, flat)).toMatchObject({ state: 'exception', code: 'PARKING_NOT_CONFIGURED' });
  });

  it('PRK-09: the separate parking charge is posted: the invoice of the flat carries the parking lines in the same total', async () => {
    await setFlag('prk.billing', true);
    const { fx, parkingHead, flat } = await property();
    await patchParking(fx.id, { version: 1, chargeHeadId: parkingHead, rateMinor: 40000 });
    await patchSettings(fx.id, 1, { parkingIncluded: false });
    const run = await preview(fx.id);
    const posted = await h.req('post', `/properties/${fx.id}/invoice-runs/${run.body.id}/post`, {
      token: a.admin.accessToken,
      body: { version: run.body.version },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(posted.status, JSON.stringify(posted.body)).toBe(202);
    await drainRunPosts(h, fx.id);
    const invoice = await sql<{ total_minor: string; lines: string }>(
      h,
      `SELECT i.total_minor::text AS total_minor, (SELECT count(*) FROM receivables.invoice_line l WHERE l.invoice_id = i.id)::text AS lines
         FROM receivables.invoice i JOIN receivables.billable_account ba ON ba.id = i.account_id
        WHERE i.run_id = $1 AND ba.unit_id = $2`,
      [run.body.id, flat],
    );
    expect(invoice).toEqual([{ total_minor: '153400', lines: '3' }]);
  });
});

describe('PRK-09 the parking terms: the flag, the charge head, the version', () => {
  it('PRK-09: with prk.billing off, reading or changing the terms is 404 FEATURE_DISABLED and nothing is stored', async () => {
    const { fx, parkingHead } = await property();
    await setFlag('prk.billing', false);
    try {
      const read = await parkingTerms(fx.id);
      expect(read.status).toBe(404);
      expect(read.body.error?.code).toBe('FEATURE_DISABLED');
      const r = await patchParking(fx.id, { version: 1, chargeHeadId: parkingHead, rateMinor: 40000 });
      expect(r.status, JSON.stringify(r.body)).toBe(404);
      expect(r.body.error?.code).toBe('FEATURE_DISABLED');
      const rows = await sql(h, `SELECT 1 FROM receivables.parking_billing WHERE property_id = $1`, [fx.id]);
      expect(rows).toHaveLength(0);
    } finally {
      await setFlag('prk.billing', true);
    }
  });

  it('PRK-09: a charge head of another property is refused with 400 VALIDATION_FAILED', async () => {
    const { fx } = await property();
    const other = await property();
    const foreign = await head(other.fx.id);
    const r = await patchParking(fx.id, { version: 1, chargeHeadId: foreign, rateMinor: 1000 });
    expect(r.status, JSON.stringify(r.body)).toBe(400);
  });

  it('PRK-09: a stale version is 409 VERSION_CONFLICT', async () => {
    const { fx, parkingHead } = await property();
    expect((await patchParking(fx.id, { version: 1, chargeHeadId: parkingHead, rateMinor: 40000 })).status).toBe(200);
    const r = await patchParking(fx.id, { version: 1, rateMinor: 50000 });
    expect(r.status, JSON.stringify(r.body)).toBe(409);
  });

  it('PRK-09: another tenant reads and changes none of these terms (404, never the data)', async () => {
    const { fx, parkingHead } = await property();
    expect((await patchParking(fx.id, { version: 1, chargeHeadId: parkingHead, rateMinor: 40000 })).status).toBe(200);
    const token = w.beta.admin.accessToken;
    const read = await h.get(`/properties/${fx.id}/parking-billing`, token);
    expect(read.status).toBe(404);
    const write = await h.patch(`/properties/${fx.id}/parking-billing`, token, { version: 2, rateMinor: 1 });
    expect(write.status).toBe(404);
  });
});
