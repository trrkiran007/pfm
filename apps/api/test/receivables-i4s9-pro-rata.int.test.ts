import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, twentiethOfThisMonth, type Harness } from './support/harness';
import { makeProperty, newKey, sql, type PropertyFixture } from './support/receivables-s2';
import { buildWorld, type TenantWorld, type World } from './support/world';
import { drainRunPosts } from './support/e2e-worker';

/**
 * I4 slice 9 BIL-14 (OQ-75, BR-BIL-07): the pro-rata of a move-in, through the public API and read back from the database.
 * The expectations below are computed here from the plan definition (not from the server): the occupied days of a move-in on
 * the 16th of the period, the half-up rounding per line, and the tax per line at 18%.
 *
 *   plan: fixed 50,000 paise + 300 paise per sq ft; unit area 1,000 sq ft; head at 18%.
 */
let h: Harness;
let w: World;
let a: TenantWorld;

beforeAll(async () => {
  h = await startHarness();
  // Pinned before any token is issued, so move-in days never depend on the real date (CLAUDE.md section 13).
  h.clock.setAt(twentiethOfThisMonth());
  w = await buildWorld(h);
  a = w.alpha;
}, 300_000);
afterAll(async () => {
  await h?.close();
});

/**
 * The first day of the current period and a move-in on the 16th. The harness clock reads the 20th (beforeAll), so the
 * move-in is before the run's day (BIL-14).
 */
function periodOf(): { start: string; move: string; days: number; occupied: number } {
  const now = h.clock.now();
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth() + 1;
  const start = `${y}-${String(m).padStart(2, '0')}-01`;
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const moveDay = 16;
  return {
    start,
    move: `${y}-${String(m).padStart(2, '0')}-${String(moveDay).padStart(2, '0')}`,
    days,
    occupied: days - moveDay + 1,
  };
}
/** Half-up division of a non-negative paise product (independent of the server's rounding helper). */
const halfUp = (num: bigint, den: bigint): bigint => (2n * num + den) / (2n * den);
const prorate = (amount: bigint, occupied: number, days: number): bigint =>
  halfUp(amount * BigInt(occupied), BigInt(days));
const taxOf = (amount: bigint): bigint => halfUp(amount * 1800n, 10000n);

let serial = 0;
async function head(p: string): Promise<string> {
  const res = await h.post(`/properties/${p}/charge-heads`, a.admin.accessToken, {
    name: `S9 head ${h.ids.next().slice(-8)}`,
    taxRateBp: 1800,
    hsnSac: '997212',
    ledgerCode: 'GL-4100',
    allocationPriority: 1 + (++serial % 900),
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}
async function plan(p: string, headId: string): Promise<string> {
  const res = await h.post(`/properties/${p}/fee-plans`, a.admin.accessToken, {
    name: `S9 plan ${h.ids.next().slice(-8)}`,
    cycle: 'monthly',
    lines: [
      { kind: 'fixed', chargeHeadId: headId, amountMinor: 50000 },
      { kind: 'per_area', chargeHeadId: headId, ratePerUnitMinor: 300, rateUom: 'sqft' },
    ],
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}
async function assignTo(p: string, feePlanId: string, targetType: string, targetId: string): Promise<void> {
  const res = await h.post(`/properties/${p}/fee-plan-assignments`, a.admin.accessToken, {
    feePlanId,
    targetType,
    targetId,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
}
async function memberOf(p: string, name: string): Promise<string> {
  const id = h.ids.next();
  await sql(
    h,
    `INSERT INTO residency.member (id, tenant_id, property_id, name, email, status) VALUES ($1,$2,$3,$4,$5,'active')`,
    [id, a.tenantId, p, name, `${id}@example.test`],
  );
  return id;
}
async function occupy(
  p: string,
  unitId: string,
  memberId: string,
  startDate: string,
  isPrimary: boolean,
): Promise<void> {
  const res = await h.post(`/properties/${p}/units/${unitId}/occupancies`, a.admin.accessToken, {
    memberId,
    type: isPrimary ? 'owner' : 'tenant_occupant',
    startDate,
    isPrimary,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
}
const setFlag = async (key: string, enabled: boolean) => {
  const r = await h.req('put', '/platform/feature-flags', {
    token: w.platformToken,
    body: { key, enabled, tenantId: a.tenantId },
  });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
};
const patchSettings = (p: string, version: number, body: Record<string, unknown>) =>
  h.patch(`/properties/${p}/billing-settings`, a.admin.accessToken, { version, ...body });
const runsPath = (p: string) => `/properties/${p}/invoice-runs`;
const preview = (p: string, period: string) =>
  h.req('post', runsPath(p), {
    token: a.admin.accessToken,
    body: { kind: 'recurring', period },
    headers: { 'Idempotency-Key': newKey(h) },
  });
const postRun = async (p: string, run: { id: string; version: number }) => {
  const posted = await h.req('post', `${runsPath(p)}/${run.id}/post`, {
    token: a.admin.accessToken,
    body: { version: run.version },
    headers: { 'Idempotency-Key': newKey(h) },
  });
  expect(posted.status, JSON.stringify(posted.body)).toBe(202);
  await drainRunPosts(h, p);
};
const itemOf = async (runId: string, subjectId: string) => {
  const row = (
    await sql<{ state: string; code: string | null; total: string; snapshot: { occupancyStart?: string } | null }>(
      h,
      `SELECT state, code, total_minor::text AS total, snapshot FROM receivables.invoice_run_item
        WHERE run_id = $1 AND subject_id = $2`,
      [runId, subjectId],
    )
  )[0];
  if (row === undefined) throw new Error(`no run item for subject ${subjectId}`);
  return row;
};
const invoicesOf = (runId: string) =>
  sql<{ subject_id: string; total_minor: string; subtotal_minor: string; tax_minor: string }>(
    h,
    `SELECT ba.unit_id::text AS subject_id, i.total_minor::text AS total_minor,
            i.subtotal_minor::text AS subtotal_minor, i.tax_minor::text AS tax_minor
       FROM receivables.invoice i JOIN receivables.billable_account ba ON ba.id = i.account_id
      WHERE i.run_id = $1`,
    [runId],
  );

/**
 * A property with two flats of 1,000 sq ft on one plan. A code ending in '!' is an occupied flat (the registry status, which
 * skip vacant reads); by default P-001 is occupied and P-002 vacant.
 */
async function property(codes: string[] = ['P-001!', 'P-002']): Promise<{ fx: PropertyFixture; planId: string }> {
  const fx = await makeProperty(h, a.admin.accessToken, `S9 pr ${h.ids.next().slice(-6)}`, {
    unitCodes: codes,
    unitArea: 1000,
  });
  const planId = await plan(fx.id, await head(fx.id));
  await assignTo(fx.id, planId, 'unit', fx.units['P-001']!);
  await assignTo(fx.id, planId, 'unit', fx.units['P-002']!);
  return { fx, planId };
}

describe('BIL-14 pro-rata of a move-in: the flat is pro-rated only with "skip vacant units" on (OQ-75)', () => {
  it('BIL-14: with the flag and the setting on and skip vacant on, a flat moved in on the 16th is billed for its occupied days, and the snapshot stores the move-in day', async () => {
    await setFlag('bil.pro_rata', true);
    const { fx } = await property();
    const period = periodOf();
    const occupant = await memberOf(fx.id, 'S9 Occupant');
    await occupy(fx.id, fx.units['P-001']!, occupant, period.move, true);
    expect((await patchSettings(fx.id, 1, { skipVacantUnits: true, proRataEnabled: true })).status).toBe(200);

    const run = await preview(fx.id, period.start);
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    const item = await itemOf(run.body.id, fx.units['P-001']!);
    const lineA = prorate(50000n, period.occupied, period.days);
    const lineB = prorate(300000n, period.occupied, period.days);
    const subtotal = lineA + lineB;
    const total = subtotal + taxOf(lineA) + taxOf(lineB);
    expect(item).toMatchObject({ state: 'ready', code: null, total: total.toString() });
    expect(item.snapshot?.occupancyStart).toBe(period.move);
    // The vacant flat is skipped as a vacant unit (skip on), never pro-rated into an invoice.
    expect(await itemOf(run.body.id, fx.units['P-002']!)).toMatchObject({ state: 'skipped', code: 'VACANT_SKIPPED' });

    await postRun(fx.id, { id: run.body.id, version: run.body.version });
    const invoices = await invoicesOf(run.body.id);
    expect(invoices).toEqual([
      {
        subject_id: fx.units['P-001']!,
        total_minor: total.toString(),
        subtotal_minor: subtotal.toString(),
        tax_minor: (total - subtotal).toString(),
      },
    ]);
  });

  it('R5: a pro-rated line states the days it bills from the server ("N of D days")', async () => {
    await setFlag('bil.pro_rata', true);
    const { fx } = await property();
    const period = periodOf();
    const occupant = await memberOf(fx.id, 'S9 Days Occupant');
    await occupy(fx.id, fx.units['P-001']!, occupant, period.move, true);
    expect((await patchSettings(fx.id, 1, { skipVacantUnits: true, proRataEnabled: true })).status).toBe(200);
    const run = await preview(fx.id, period.start);
    const descriptions = (
      await sql<{ d: string }>(
        h,
        `SELECT l->>'description' AS d FROM receivables.invoice_run_item, jsonb_array_elements(snapshot->'lines') AS l
          WHERE run_id = $1 AND subject_id = $2`,
        [run.body.id, fx.units['P-001']!],
      )
    ).map((r) => r.d);
    expect(descriptions).toHaveLength(2);
    for (const d of descriptions) expect(d).toContain(`(${period.occupied} of ${period.days} days)`);
  });

  it('BIL-14 (OQ-75): with skip vacant off, a flat is billed in full even with a move-in in the period', async () => {
    await setFlag('bil.pro_rata', true);
    const { fx } = await property();
    const period = periodOf();
    const occupant = await memberOf(fx.id, 'S9 Full Occupant');
    await occupy(fx.id, fx.units['P-001']!, occupant, period.move, true);
    expect((await patchSettings(fx.id, 1, { skipVacantUnits: false, proRataEnabled: true })).status).toBe(200);

    const run = await preview(fx.id, period.start);
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    const item = await itemOf(run.body.id, fx.units['P-001']!);
    expect(item).toMatchObject({ state: 'ready', total: '413000' });
    expect(item.snapshot?.occupancyStart).toBeUndefined();
  });

  it('BIL-14 (OQ-75): a member account is pro-rated for its move-in in the period, with skip vacant off', async () => {
    await setFlag('bil.pro_rata', true);
    const { fx } = await property();
    const period = periodOf();
    const member = await memberOf(fx.id, 'S9 Member Mover');
    await occupy(fx.id, fx.units['P-002']!, member, period.move, false);
    // A member plan prices fixed lines only (a per-area line needs a unit, LINE_NEEDS_UNIT): one fixed line of 50,000 paise.
    const memberPlan = await h.post(`/properties/${fx.id}/fee-plans`, a.admin.accessToken, {
      name: `S9 member plan ${h.ids.next().slice(-8)}`,
      cycle: 'monthly',
      lines: [{ kind: 'fixed', chargeHeadId: await head(fx.id), amountMinor: 50000 }],
    });
    expect(memberPlan.status, JSON.stringify(memberPlan.body)).toBe(201);
    await assignTo(fx.id, memberPlan.body.id as string, 'member', member);
    expect((await patchSettings(fx.id, 1, { skipVacantUnits: false, proRataEnabled: true })).status).toBe(200);

    const run = await preview(fx.id, period.start);
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    const item = await itemOf(run.body.id, member);
    const lineA = prorate(50000n, period.occupied, period.days);
    expect(item).toMatchObject({ state: 'ready', total: (lineA + taxOf(lineA)).toString() });
    expect(item.snapshot?.occupancyStart).toBe(period.move);
  });

  it('BIL-14 (Q-12): with bil.pro_rata off the same setting bills the full cycle, as before slice 9', async () => {
    await setFlag('bil.pro_rata', true);
    const { fx } = await property();
    const period = periodOf();
    const occupant = await memberOf(fx.id, 'S9 Off Occupant');
    await occupy(fx.id, fx.units['P-001']!, occupant, period.move, true);
    expect((await patchSettings(fx.id, 1, { skipVacantUnits: true, proRataEnabled: true })).status).toBe(200);
    await setFlag('bil.pro_rata', false);
    try {
      const run = await preview(fx.id, period.start);
      expect(run.status, JSON.stringify(run.body)).toBe(201);
      expect(await itemOf(run.body.id, fx.units['P-001']!)).toMatchObject({ state: 'ready', total: '413000' });
    } finally {
      await setFlag('bil.pro_rata', true);
    }
  });

  it('BIL-14 (BR-BIL-01): a move-in after posting is picked up by a re-run of the period, which invoices only that flat', async () => {
    await setFlag('bil.pro_rata', true);
    const { fx } = await property(['P-001', 'P-002']);
    const period = periodOf();
    expect((await patchSettings(fx.id, 1, { skipVacantUnits: true, proRataEnabled: true })).status).toBe(200);

    const first = await preview(fx.id, period.start);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    await postRun(fx.id, { id: first.body.id, version: first.body.version });
    expect(await invoicesOf(first.body.id)).toEqual([]);

    const occupant = await memberOf(fx.id, 'S9 Late Mover');
    await occupy(fx.id, fx.units['P-002']!, occupant, period.move, true);
    const status = await h.patch(`/properties/${fx.id}/units/${fx.units['P-002']!}`, a.admin.accessToken, {
      status: 'occupied',
      version: 1,
    });
    expect(status.status, JSON.stringify(status.body)).toBe(200);
    const second = await preview(fx.id, period.start);
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    expect(second.body.counts).toMatchObject({ ready: 1, skipped: 1 });
    await postRun(fx.id, { id: second.body.id, version: second.body.version });
    const invoices = await invoicesOf(second.body.id);
    expect(invoices.map((i) => i.subject_id)).toEqual([fx.units['P-002']!]);
    const lineA = prorate(50000n, period.occupied, period.days);
    const lineB = prorate(300000n, period.occupied, period.days);
    expect(invoices[0]?.total_minor).toBe((lineA + lineB + taxOf(lineA) + taxOf(lineB)).toString());

    const third = await preview(fx.id, period.start);
    expect(third.body.counts).toMatchObject({ ready: 0, skipped: 2 });
    const total = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.invoice WHERE tenant_id = $1 AND property_id = $2`,
      [a.tenantId, fx.id],
    );
    expect(total[0]?.n).toBe('1');
  });
});
