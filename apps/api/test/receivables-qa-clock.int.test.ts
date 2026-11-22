import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { type TenantWorld, type World, address, buildWorld, freshToken } from './support/world';

/**
 * Independent contract-tester suite, I4 slice 1 on a simulated clock (OQ-67, BR-MNY-05, BR-MNY-06, RWA-01): the change
 * date is the next property-local day, the entity in force turns over at local midnight (not UTC midnight), and the
 * financial year rolls on 1 April local time. Asia/Kolkata is UTC+05:30, so for 5.5 hours of every day the UTC date and
 * the local date differ; the boundaries below sit in that window.
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let token: string;

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
}, 300_000);
afterAll(async () => {
  h?.clock.reset();
  await h?.close();
});

/** Moves the simulated clock to an instant given as IST wall-clock time, and signs the administrator in again. */
async function jumpTo(istIso: string): Promise<void> {
  const target = Date.parse(`${istIso}+05:30`);
  h.clock.advanceMs(target - h.clock.now().getTime());
  token = await freshToken(h, a.admin);
}
const wait = async (ms: number) => {
  h.clock.advanceMs(ms);
  token = await freshToken(h, a.admin);
};

const bank = {
  accountHolderName: 'Clock Test Trust',
  accountNumber: '400300200100',
  ifsc: 'TEST0CLOCK1',
  bankName: 'Clock Bank',
};
let gstins = 0;
const gstin = () => `07CLOCK${String(++gstins).padStart(4, '0')}C1Z5`;
let keys = 0;
const key = () => `qa-clock-key-${Date.now().toString(36)}-${++keys}-${Math.random().toString(36).slice(2, 10)}`;
const body = (over: Record<string, unknown> = {}) => ({
  legalName: 'Clock Trust',
  taxRegistration: gstin(),
  bank,
  ...over,
});
const post = (p: string, b: unknown) =>
  h.req('post', `/properties/${p}/collecting-entities`, {
    token,
    body: b,
    headers: { 'Idempotency-Key': key() },
  });
const prop = async (tag: string) => {
  const r = await h.post('/properties', token, {
    templateCode: 'RESIDENTIAL_COMMUNITY',
    name: `${tag} ${Math.random().toString(36).slice(2, 8)}`,
    address: address('Clock Road'),
    timezone: 'Asia/Kolkata',
    currency: 'INR',
  });
  if (r.status !== 201) throw new Error(`property: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id as string;
};
const entities = async (p: string) =>
  (await h.get(`/properties/${p}/collecting-entities`, token)).body.items as {
    id: string;
    status: string;
    effectiveFrom: string;
    effectiveTo: string | null;
    version: number;
  }[];
const series = async (p: string) =>
  (await h.get(`/properties/${p}/number-series`, token)).body.items as {
    collectingEntityId: string;
    financialYear: number;
    financialYearLabel: string;
    nextNumber: number;
  }[];

describe('OQ-67 / BR-MNY-05 the financial year turns over at local midnight on 1 April', () => {
  let p1: string;
  let first: string;
  let change: string;

  it('BR-MNY-05 / BR-RWA-02: at 23:59:30 on 31 March the first entity is in FY 2026-27 and the change starts 1 April in FY 2027-28 with a fresh series at 1', async () => {
    await jumpTo('2027-03-31T23:59:30');
    p1 = await prop('Fy');
    const f = await post(p1, body());
    expect(f.status, JSON.stringify(f.body)).toBe(201);
    first = f.body.id;
    expect(f.body.effectiveFrom).toBe('2027-03-31');
    const c = await post(
      p1,
      body({
        invoicePrefix: 'NY1',
        openingPrefix: 'NY2',
        replacesEntityId: f.body.id,
        replacesVersion: f.body.version,
      }),
    );
    expect(c.status, JSON.stringify(c.body)).toBe(201);
    change = c.body.id;
    expect(c.body).toMatchObject({ status: 'scheduled', effectiveFrom: '2027-04-01' });
    const all = await series(p1);
    expect(all.filter((s) => s.collectingEntityId === first).map((s) => s.financialYearLabel)).toEqual([
      '2026-27',
      '2026-27',
    ]);
    expect(
      all
        .filter((s) => s.collectingEntityId === change)
        .map((s) => [s.financialYear, s.financialYearLabel, s.nextNumber]),
    ).toEqual([
      [2027, '2027-28', 1],
      [2027, '2027-28', 1],
    ]);
  });

  it('OQ-67 / BR-MNY-06: at 00:00:15 local on 1 April (18:30:15 UTC on 31 March) the change is in force and the predecessor has ended', async () => {
    await wait(45_000);
    const list = await entities(p1);
    expect(list.find((e) => e.id === first)).toMatchObject({ status: 'ended', effectiveTo: '2027-04-01' });
    expect(list.find((e) => e.id === change)).toMatchObject({ status: 'in_force', effectiveFrom: '2027-04-01' });
  });

  it('OQ-67: a change that is already in force cannot be cancelled (409 INVALID_STATE)', async () => {
    const res = await h.post(`/properties/${p1}/collecting-entities/${change}/cancel-change`, token, { version: 1 });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INVALID_STATE');
  });

  it('OQ-67 / BR-MNY-06: a first entity created at 00:00:20 local starts on the local day (1 April) in FY 2027-28, not on the UTC day', async () => {
    const p2 = await prop('FyNew');
    const f = await post(p2, body());
    expect(f.status, JSON.stringify(f.body)).toBe(201);
    expect(f.body.effectiveFrom).toBe('2027-04-01');
    expect((await series(p2)).map((s) => s.financialYearLabel)).toEqual(['2027-28', '2027-28']);
  });

  it('OQ-67: once the change is in force a further change is allowed and starts the next local day (2 April)', async () => {
    const res = await post(
      p1,
      body({ invoicePrefix: 'NY3', openingPrefix: 'NY4', replacesEntityId: change, replacesVersion: 1 }),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({ status: 'scheduled', effectiveFrom: '2027-04-02' });
  });

  it('OQ-67: yesterday (a back-dated first entity) is accepted at 00:00:30 local and tomorrow is refused', async () => {
    const p3 = await prop('FyBack');
    expect((await post(p3, body({ effectiveFrom: '2027-04-02' }))).status).toBe(400);
    const back = await post(p3, body({ effectiveFrom: '2027-03-31' }));
    expect(back.status, JSON.stringify(back.body)).toBe(201);
    // M1: at 00:00:30 on 1 April 2027 the series are for the financial year of today (2027-28), not of the back-dated start.
    expect((await series(p3)).map((s) => s.financialYearLabel)).toEqual(['2027-28', '2027-28']);
  });
});

describe('OQ-67 the cancellation window closes at local midnight', () => {
  it('OQ-67: a change cancelled at 23:59:50 local succeeds; the same cancellation at 00:00:10 is 409 INVALID_STATE', async () => {
    await jumpTo('2027-06-10T23:59:20');
    const p = await prop('Win');
    const base = await post(p, body({ effectiveFrom: '2027-01-01' }));
    expect(base.status).toBe(201);
    const early = await post(
      p,
      body({
        invoicePrefix: 'WN1',
        openingPrefix: 'WN2',
        replacesEntityId: base.body.id,
        replacesVersion: base.body.version,
      }),
    );
    const late = await post(
      p,
      body({
        invoicePrefix: 'WN3',
        openingPrefix: 'WN4',
        replacesEntityId: base.body.id,
        replacesVersion: base.body.version,
      }),
    );
    expect(early.status).toBe(201);
    // One change at a time: the second is refused while the first is pending.
    expect(late.status).toBe(409);
    await wait(20_000);
    const inTime = await h.post(`/properties/${p}/collecting-entities/${early.body.id}/cancel-change`, token, {
      version: 1,
    });
    expect(inTime.status, JSON.stringify(inTime.body)).toBe(200);
    const again = await post(
      p,
      body({
        invoicePrefix: 'WN5',
        openingPrefix: 'WN6',
        replacesEntityId: base.body.id,
        replacesVersion: base.body.version,
      }),
    );
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expect(again.body.effectiveFrom).toBe('2027-06-11');
    await wait(25_000);
    const tooLate = await h.post(`/properties/${p}/collecting-entities/${again.body.id}/cancel-change`, token, {
      version: 1,
    });
    expect(tooLate.status, 'the change date has arrived in the property timezone').toBe(409);
    expect(tooLate.body.error.code).toBe('INVALID_STATE');
  });
});
