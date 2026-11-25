import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, twentiethOfThisMonth, type Harness } from './support/harness';
import { makeProperty, newKey, sql, type PropertyFixture } from './support/receivables-s2';
import { buildWorld, freshToken, type TenantWorld, type World } from './support/world';

/**
 * QA probes for I4 slice 9 BIL-14 (OQ-75, OQ-96, BR-MNY-02): what is a genuine move-in, and the exact paise of a pro-rated
 * line. The harness clock is pinned to the 20th of the real month before any token is issued, so the probes pass on any day.
 *
 * Expectations are computed here, independently of the server: integer paise (bigint), each line pro-rated half-up on its
 * own, tax on each pro-rated line half-up, then the sum.
 *
 *   unit plan:   fixed 33,333 on an 18% head, plus per-area 777 paise per sq ft x 1,073 sq ft = 833,721 on a 5% head
 *   member plan: fixed 33,333 on the 18% head, plus fixed 12,345 on the 5% head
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

/** Access tokens last 15 minutes of clock time; sign in again before they could lapse. */
async function admin(): Promise<string> {
  if (Date.now() - tokenAt > 6 * 60_000) {
    token = await freshToken(h, a.admin);
    tokenAt = Date.now();
  }
  return token;
}

// ---- dates (the clock reads the 20th of the current month, 06:00 UTC) ----
const clockNow = () => h.clock.now();
/** A day of the month `offset` months from the clock's month; day 0 is the last day of the previous month. */
const at = (offset: number, day: number): string =>
  new Date(Date.UTC(clockNow().getUTCFullYear(), clockNow().getUTCMonth() + offset, day)).toISOString().slice(0, 10);
const daysIn = (offset: number): number =>
  new Date(Date.UTC(clockNow().getUTCFullYear(), clockNow().getUTCMonth() + offset + 1, 0)).getUTCDate();

// ---- independent money arithmetic ----
const halfUp = (num: bigint, den: bigint): bigint => (2n * num + den) / (2n * den);
interface L {
  readonly amt: bigint;
  readonly bp: bigint;
}
const UNIT_LINES: readonly L[] = [
  { amt: 33333n, bp: 1800n },
  { amt: 777n * 1073n, bp: 500n },
];
const MEMBER_LINES: readonly L[] = [
  { amt: 33333n, bp: 1800n },
  { amt: 12345n, bp: 500n },
];
/** Each line pro-rated half-up on its own (full period: unchanged), then its tax half-up, then summed. */
const linesFor = (lines: readonly L[], occ: number, days: number): bigint[] =>
  lines.map((l) => (occ === days ? l.amt : halfUp(l.amt * BigInt(occ), BigInt(days))));
const totalFor = (lines: readonly L[], occ: number, days: number): bigint =>
  linesFor(lines, occ, days).reduce((t, amt, i) => t + amt + halfUp(amt * lines[i]!.bp, 10000n), 0n);
const sortedStr = (xs: readonly bigint[]) => xs.map((x) => x.toString()).sort();

// ---- fixtures through the public API ----
let serial = 0;
async function head(p: string, bp: number): Promise<string> {
  // A fixed name per rate, so lines of identical properties read the same (heads are unique per property).
  const res = await h.post(`/properties/${p}/charge-heads`, await admin(), {
    name: `QA9 head ${bp}`,
    taxRateBp: bp,
    hsnSac: '997212',
    ledgerCode: 'GL-4100',
    allocationPriority: 1 + (++serial % 900),
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}
async function assign(p: string, feePlanId: string, targetType: string, targetId: string): Promise<void> {
  const res = await h.post(`/properties/${p}/fee-plan-assignments`, await admin(), { feePlanId, targetType, targetId });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
}
async function member(p: string, name: string): Promise<string> {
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
  o: { start: string; end?: string; primary: boolean },
): Promise<void> {
  const res = await h.post(`/properties/${p}/units/${unitId}/occupancies`, await admin(), {
    memberId,
    type: o.primary ? 'owner' : 'tenant_occupant',
    startDate: o.start,
    ...(o.end ? { endDate: o.end } : {}),
    isPrimary: o.primary,
  });
  expect(res.status, `${unitId} ${JSON.stringify(o)} ${JSON.stringify(res.body)}`).toBe(201);
}
async function settings(p: string, body: Record<string, unknown>): Promise<void> {
  const cur = await h.get(`/properties/${p}/billing-settings`, await admin());
  expect(cur.status, JSON.stringify(cur.body)).toBe(200);
  const res = await h.patch(`/properties/${p}/billing-settings`, await admin(), { version: cur.body.version, ...body });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}
const setFlag = async (key: string, enabled: boolean) => {
  const r = await h.req('put', '/platform/feature-flags', {
    token: w.platformToken,
    body: { key, enabled, tenantId: a.tenantId },
  });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
};
const preview = async (p: string, period: string) =>
  h.req('post', `/properties/${p}/invoice-runs`, {
    token: await admin(),
    body: { kind: 'recurring', period },
    headers: { 'Idempotency-Key': newKey(h) },
  });

interface Item {
  state: string;
  code: string | null;
  total: string;
  occupancyStart: string | null;
  lines: Array<{ description: string; amount: string }>;
}
async function itemOf(runId: string, subjectId: string): Promise<Item> {
  const row = (
    await sql<{ state: string; code: string | null; total: string; snapshot: Record<string, unknown> | null }>(
      h,
      `SELECT state, code, total_minor::text AS total, snapshot FROM receivables.invoice_run_item
        WHERE run_id = $1 AND subject_id = $2`,
      [runId, subjectId],
    )
  )[0];
  if (row === undefined) throw new Error(`no run item for subject ${subjectId}`);
  const lines = (row.snapshot?.lines ?? []) as Array<{ description?: string; amountMinor: string | number }>;
  return {
    state: row.state,
    code: row.code,
    total: row.total,
    occupancyStart: (row.snapshot?.occupancyStart as string | undefined) ?? null,
    lines: lines.map((l) => ({ description: l.description ?? '', amount: String(l.amountMinor) })),
  };
}

interface Matrix {
  fx: PropertyFixture;
  units: Record<string, string>;
  members: Record<string, string>;
}

/** A property of flats at 1,073 sq ft, the unit plan on the flat type, one individually assigned member plan. */
async function matrix(period: 'current' | 'previous'): Promise<Matrix> {
  const o = period === 'current' ? 0 : -1;
  const codes = [
    'U-NEW', // vacant at the period start, primary starts on the 16th
    'U-CHG', // tenant change-over: A covers the period start and ends the 16th, B starts the 16th
    'U-TWO', // vacant at the start, two primary stays inside the period (the 5th to the 10th, then the 16th)
    'U-FUT', // primary starts after the run day (the 25th)
    'U-RUN', // primary starts on the run day itself (the 20th)
    'U-END', // the only occupancy ended before the period began
    'U-FIRST', // primary starts on the first day of the period
    'U-WHOLE', // occupied since long before, still open
    'U-NONPRI', // a non-primary stay from the 10th, the primary from the 16th
  ];
  const fx = await makeProperty(h, await admin(), `QA9 mx ${h.ids.next().slice(-6)}`, {
    unitCodes: codes.map((c) => `${c}!`),
    unitArea: 1073,
  });
  const fixed = await head(fx.id, 1800);
  const area = await head(fx.id, 500);
  const plan = await h.post(`/properties/${fx.id}/fee-plans`, await admin(), {
    name: `QA9 unit plan ${h.ids.next().slice(-6)}`,
    cycle: 'monthly',
    lines: [
      { kind: 'fixed', chargeHeadId: fixed, amountMinor: 33333 },
      { kind: 'per_area', chargeHeadId: area, ratePerUnitMinor: 777, rateUom: 'sqft' },
    ],
  });
  expect(plan.status, JSON.stringify(plan.body)).toBe(201);
  const types = await h.get(`/properties/${fx.id}/unit-types`, await admin());
  const flat = (types.body.items as Array<{ id: string; name: string }>).find((t) => t.name === 'Flat');
  await assign(fx.id, plan.body.id as string, 'unit_type', flat!.id);
  const mplan = await h.post(`/properties/${fx.id}/fee-plans`, await admin(), {
    name: `QA9 member plan ${h.ids.next().slice(-6)}`,
    cycle: 'monthly',
    lines: [
      { kind: 'fixed', chargeHeadId: fixed, amountMinor: 33333 },
      { kind: 'fixed', chargeHeadId: area, amountMinor: 12345 },
    ],
  });
  expect(mplan.status, JSON.stringify(mplan.body)).toBe(201);

  const u = (c: string) => fx.units[c]!;
  const long = at(o - 2, 1); // two months before the period
  const own = async (code: string, who: string, start: string, end?: string, primary = true) =>
    occupy(fx.id, u(code), await member(fx.id, who), { start, ...(end ? { end } : {}), primary });
  await own('U-NEW', 'QA9 new', at(o, 16));
  await own('U-CHG', 'QA9 chg A', at(o - 1, 1), at(o, 16));
  await own('U-CHG', 'QA9 chg B', at(o, 16));
  await own('U-TWO', 'QA9 two A', at(o, 5), at(o, 10));
  await own('U-TWO', 'QA9 two B', at(o, 16));
  await own('U-FUT', 'QA9 fut', at(o, 25));
  await own('U-RUN', 'QA9 run', at(o, 20));
  await own('U-END', 'QA9 end', long, at(o - 1, 10));
  await own('U-FIRST', 'QA9 first', at(o, 1));
  await own('U-WHOLE', 'QA9 whole', long);
  await own('U-NONPRI', 'QA9 nonpri', at(o, 10), undefined, false);
  await own('U-NONPRI', 'QA9 nonpri primary', at(o, 16));

  // Members, each on the member plan by an individual assignment (so each is a subject of the run).
  const members: Record<string, string> = {};
  const mem = async (key: string, spans: Array<{ unit: string; start: string; end?: string }>) => {
    const id = await member(fx.id, `QA9 m ${key}`);
    members[key] = id;
    await assign(fx.id, mplan.body.id as string, 'member', id);
    for (const s of spans)
      await occupy(fx.id, u(s.unit), id, { start: s.start, ...(s.end ? { end: s.end } : {}), primary: false });
  };
  // Second flat: lives in U-WHOLE since long ago, takes a second flat from the 16th.
  await mem('SECOND', [
    { unit: 'U-WHOLE', start: long },
    { unit: 'U-FIRST', start: at(o, 16) },
  ]);
  // Transfer: leaves U-WHOLE on the 16th, enters U-NEW the same day (no gap).
  await mem('TRANSFER', [
    { unit: 'U-WHOLE', start: long, end: at(o, 16) },
    { unit: 'U-NEW', start: at(o, 16) },
  ]);
  await mem('NEW', [{ unit: 'U-NEW', start: at(o, 16) }]);
  await mem('NEW_TWO', [
    { unit: 'U-WHOLE', start: at(o, 5), end: at(o, 10) },
    { unit: 'U-NEW', start: at(o, 16) },
  ]);
  await mem('FUTURE', [{ unit: 'U-WHOLE', start: at(o, 25) }]);
  await mem('ENDED', [{ unit: 'U-WHOLE', start: long, end: at(o - 1, 10) }]);
  await mem('FIRSTDAY', [{ unit: 'U-WHOLE', start: at(o, 1) }]);
  return { fx, units: fx.units, members };
}

describe('BIL-14 / OQ-96 which occupancy is a move-in (flag and setting on, skip vacant on)', () => {
  let m: Matrix;
  let runId: string;
  const days = () => daysIn(0);

  beforeAll(async () => {
    await setFlag('bil.pro_rata', true);
    m = await matrix('current');
    await settings(m.fx.id, { skipVacantUnits: true, proRataEnabled: true, roundOffEnabled: false });
    const run = await preview(m.fx.id, at(0, 1));
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    runId = run.body.id as string;
  }, 240_000);

  const expectBilled = async (
    kind: 'unit' | 'member',
    key: string,
    occ: number,
    startOfOccupancy: string | null,
  ): Promise<void> => {
    const lines = kind === 'unit' ? UNIT_LINES : MEMBER_LINES;
    const id = kind === 'unit' ? m.units[key]! : m.members[key]!;
    const item = await itemOf(runId, id);
    expect(item.state, `${key} ${item.code}`).toBe('ready');
    expect(item.total, `${key} total`).toBe(totalFor(lines, occ, days()).toString());
    expect(item.lines.map((l) => l.amount).sort()).toEqual(sortedStr(linesFor(lines, occ, days())));
    expect(item.occupancyStart, `${key} occupancyStart`).toBe(startOfOccupancy);
    for (const l of item.lines) {
      if (occ === days()) expect(l.description).not.toMatch(/of \d+ days/);
      else expect(l.description).toContain(`(${occ} of ${days()} days)`);
    }
  };
  const fromDay = (day: number) => days() - day + 1;

  it('BIL-14: a flat vacant at the period start whose primary moves in on the 16th is pro-rated from the 16th', () =>
    expectBilled('unit', 'U-NEW', fromDay(16), at(0, 16)));
  it('BIL-14 / OQ-96: a tenant change-over inside the period (the flat was occupied at the period start) is billed in full', () =>
    expectBilled('unit', 'U-CHG', days(), null));
  it('BIL-14 / OQ-96: a flat vacant at the start with two stays inside the period is pro-rated from the earliest start (the 5th)', () =>
    expectBilled('unit', 'U-TWO', fromDay(5), at(0, 5)));
  it('BIL-14 / OQ-96: a primary start after the run day (the 25th, the clock reads the 20th) is not a move-in yet: billed in full', () =>
    expectBilled('unit', 'U-FUT', days(), null));
  it('BIL-14: a primary starting on the run day itself is a move-in (the 20th to the month end)', () =>
    expectBilled('unit', 'U-RUN', fromDay(20), at(0, 20)));
  it('BIL-14: an occupancy that ended before the period is not a move-in: the occupied flat is billed in full', () =>
    expectBilled('unit', 'U-END', days(), null));
  it('BIL-14: a move-in on the first day of the period is the full period, with no day note', () =>
    expectBilled('unit', 'U-FIRST', days(), null));
  it('BIL-14: a flat occupied since before the period is billed in full', () =>
    expectBilled('unit', 'U-WHOLE', days(), null));
  it('BIL-14 / OQ-96: only a primary occupancy counts for a flat: a non-primary stay from the 10th does not move the start', () =>
    expectBilled('unit', 'U-NONPRI', fromDay(16), at(0, 16)));

  it('BIL-14 / OQ-96: a member living in one flat who takes a second flat inside the period is billed in full', () =>
    expectBilled('member', 'SECOND', days(), null));
  it('BIL-14 / OQ-96: a member transferred between flats with no gap (an end and a start on the 16th) is billed in full', () =>
    expectBilled('member', 'TRANSFER', days(), null));
  it('BIL-14: a new member whose first occupancy starts on the 16th is pro-rated from the 16th', () =>
    expectBilled('member', 'NEW', fromDay(16), at(0, 16)));
  it('BIL-14 / OQ-96: a new member with two stays inside the period is pro-rated from the earliest start (the 5th)', () =>
    expectBilled('member', 'NEW_TWO', fromDay(5), at(0, 5)));
  it('BIL-14 / OQ-96: a member whose occupancy starts after the run day is billed in full', () =>
    expectBilled('member', 'FUTURE', days(), null));
  it('BIL-14: a member whose only occupancy ended before the period is billed in full (no move-in, no refund)', () =>
    expectBilled('member', 'ENDED', days(), null));
  it('BIL-14: a member whose occupancy starts on the first day is billed in full', () =>
    expectBilled('member', 'FIRSTDAY', days(), null));
});

describe('BIL-14 the first and the last day of a past period (run day after the period)', () => {
  let m: Matrix;
  let runId: string;

  beforeAll(async () => {
    await setFlag('bil.pro_rata', true);
    // Period = the previous month; the clock reads the 20th of this month, so every start in it is on or before the run day.
    m = await matrix('previous');
    await settings(m.fx.id, { skipVacantUnits: true, proRataEnabled: true, roundOffEnabled: false });
    const run = await preview(m.fx.id, at(-1, 1));
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    runId = run.body.id as string;
  }, 240_000);

  it('BIL-14: a move-in on the 16th of the previous month is billed for its occupied days of that month', async () => {
    const d = daysIn(-1);
    const item = await itemOf(runId, m.units['U-NEW']!);
    expect(item.total).toBe(totalFor(UNIT_LINES, d - 16 + 1, d).toString());
    expect(item.occupancyStart).toBe(at(-1, 16));
  });
  it('BIL-14: a move-in on the first day of the period is the full period', async () => {
    const item = await itemOf(runId, m.units['U-FIRST']!);
    expect(item.total).toBe(totalFor(UNIT_LINES, daysIn(-1), daysIn(-1)).toString());
    expect(item.occupancyStart).toBeNull();
  });
});

describe('BIL-14 a move-in on the last day of the period is one occupied day', () => {
  it('BIL-14: a primary starting on the last day of the previous month is billed for 1 of D days, rounded half-up per line', async () => {
    await setFlag('bil.pro_rata', true);
    const fx = await makeProperty(h, await admin(), `QA9 last ${h.ids.next().slice(-6)}`, {
      unitCodes: ['Z-LAST!', 'Z-PRE!'],
      unitArea: 1073,
    });
    const fixed = await head(fx.id, 1800);
    const area = await head(fx.id, 500);
    const plan = await h.post(`/properties/${fx.id}/fee-plans`, await admin(), {
      name: `QA9 last plan ${h.ids.next().slice(-6)}`,
      cycle: 'monthly',
      lines: [
        { kind: 'fixed', chargeHeadId: fixed, amountMinor: 33333 },
        { kind: 'per_area', chargeHeadId: area, ratePerUnitMinor: 777, rateUom: 'sqft' },
      ],
    });
    const types = await h.get(`/properties/${fx.id}/unit-types`, await admin());
    const flat = (types.body.items as Array<{ id: string; name: string }>).find((t) => t.name === 'Flat');
    await assign(fx.id, plan.body.id as string, 'unit_type', flat!.id);
    const d = daysIn(-1);
    await occupy(fx.id, fx.units['Z-LAST']!, await member(fx.id, 'QA9 last'), { start: at(0, 0), primary: true });
    await occupy(fx.id, fx.units['Z-PRE']!, await member(fx.id, 'QA9 pre'), { start: at(-1, d - 1), primary: true });
    await settings(fx.id, { skipVacantUnits: true, proRataEnabled: true, roundOffEnabled: false });
    const run = await preview(fx.id, at(-1, 1));
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    const last = await itemOf(run.body.id as string, fx.units['Z-LAST']!);
    expect(last.total).toBe(totalFor(UNIT_LINES, 1, d).toString());
    expect(last.occupancyStart).toBe(at(-1, d));
    expect(last.lines.map((l) => l.amount).sort()).toEqual(sortedStr(linesFor(UNIT_LINES, 1, d)));
    expect(last.lines.every((l) => l.description.includes(`(1 of ${d} days)`))).toBe(true);
    const pre = await itemOf(run.body.id as string, fx.units['Z-PRE']!);
    expect(pre.total).toBe(totalFor(UNIT_LINES, 2, d).toString());
  }, 120_000);
});

describe('BIL-14 / Q-12 / OQ-75 the two switches: any one off leaves the run exactly as it was before slice 9', () => {
  /** Three identical properties are compared by unit code, never by id. */
  async function twin(): Promise<{ m: Matrix; byCode: Map<string, string> }> {
    const m = await matrix('current');
    return { m, byCode: new Map(Object.entries(m.units).map(([code, id]) => [id, code] as const)) };
  }
  async function outcome(
    m: Matrix,
    byCode: Map<string, string>,
    runBody: { id: string; counts: unknown; totalMinor: unknown },
  ) {
    const rows = await sql<{ subject_id: string; subject_kind: string }>(
      h,
      `SELECT subject_id::text AS subject_id, subject_kind FROM receivables.invoice_run_item WHERE run_id = $1`,
      [runBody.id],
    );
    const memberKey = new Map(Object.entries(m.members).map(([k, id]) => [id, k] as const));
    const out: Record<string, Item> = {};
    for (const r of rows) {
      const key =
        r.subject_kind === 'unit' ? `unit:${byCode.get(r.subject_id)}` : `member:${memberKey.get(r.subject_id)}`;
      out[key] = await itemOf(runBody.id, r.subject_id);
    }
    return { counts: runBody.counts, totalMinor: runBody.totalMinor, items: out };
  }

  it('BIL-14: flag on with the property setting off gives exactly the flags-off result, with no day note and no stored move-in', async () => {
    const [off, settingOff, flagOffSettingOn] = [await twin(), await twin(), await twin()];
    await settings(off.m.fx.id, { skipVacantUnits: true, proRataEnabled: false, roundOffEnabled: false });
    await settings(settingOff.m.fx.id, { skipVacantUnits: true, proRataEnabled: false, roundOffEnabled: false });
    await settings(flagOffSettingOn.m.fx.id, { skipVacantUnits: true, proRataEnabled: true, roundOffEnabled: false });

    await setFlag('bil.pro_rata', false);
    const baseline = await preview(off.m.fx.id, at(0, 1));
    expect(baseline.status, JSON.stringify(baseline.body)).toBe(201);
    const flagOff = await preview(flagOffSettingOn.m.fx.id, at(0, 1));
    expect(flagOff.status, JSON.stringify(flagOff.body)).toBe(201);
    await setFlag('bil.pro_rata', true);
    const onSettingOff = await preview(settingOff.m.fx.id, at(0, 1));
    expect(onSettingOff.status, JSON.stringify(onSettingOff.body)).toBe(201);

    const a0 = await outcome(off.m, off.byCode, baseline.body);
    const a1 = await outcome(settingOff.m, settingOff.byCode, onSettingOff.body);
    const a2 = await outcome(flagOffSettingOn.m, flagOffSettingOn.byCode, flagOff.body);
    expect(a1).toEqual(a0);
    expect(a2).toEqual(a0);

    // The baseline itself is the plain full cycle: every billed flat and member at the full amounts, nothing pro-rated.
    const full = (lines: readonly L[], days: number) => totalFor(lines, days, days).toString();
    const d = daysIn(0);
    for (const [key, item] of Object.entries(a0.items)) {
      expect(item.occupancyStart, key).toBeNull();
      for (const l of item.lines) expect(l.description, key).not.toMatch(/of \d+ days/);
      if (item.state === 'ready')
        expect(item.total, key).toBe(full(key.startsWith('unit:') ? UNIT_LINES : MEMBER_LINES, d));
    }
    expect(Object.values(a0.items).filter((i) => i.state === 'ready').length).toBeGreaterThan(10);
  }, 300_000);

  it('BIL-14: with the flag on and the setting on the same matrix differs from the baseline (the probe can tell the two apart)', async () => {
    const on = await twin();
    await settings(on.m.fx.id, { skipVacantUnits: true, proRataEnabled: true, roundOffEnabled: false });
    await setFlag('bil.pro_rata', true);
    const run = await preview(on.m.fx.id, at(0, 1));
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    const item = await itemOf(run.body.id as string, on.m.units['U-NEW']!);
    expect(item.total).not.toBe(totalFor(UNIT_LINES, daysIn(0), daysIn(0)).toString());
  }, 180_000);
});
