import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { address, buildWorld, createStaff, freshToken, type TenantWorld, type World } from './support/world';

/**
 * Independent contract-tester suite for the owner rulings OQ-83, OQ-84, OQ-85 and OQ-86 (accepted after the slice was
 * built). Each test states the ruling it rests on; those the code does not yet meet fail.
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

const bank = {
  accountHolderName: 'Ruling Holder',
  accountNumber: '314159265358',
  ifsc: 'RULE0MARK12',
  bankName: 'Ruling Bank',
};
let keys = 0;
const key = () => `qa-ruling-key-${Date.now().toString(36)}-${++keys}-${Math.random().toString(36).slice(2, 10)}`;
/** The token in use: on a moved clock the administrator signs in again (access tokens last 15 minutes). */
let clockToken: string | null = null;
const admin = () => clockToken ?? a.admin.accessToken;
/** Runs `fn` with the server clock at a fixed instant given as IST wall-clock time. */
async function onClock(istIso: string, fn: () => Promise<void>): Promise<void> {
  h.clock.advanceMs(Date.parse(`${istIso}+05:30`) - h.clock.now().getTime());
  try {
    clockToken = await freshToken(h, a.admin);
    await fn();
  } finally {
    clockToken = null;
    h.clock.reset();
  }
}
const prop = async () => {
  const r = await h.post('/properties', admin(), {
    templateCode: 'RESIDENTIAL_COMMUNITY',
    name: `Ruling ${Math.random().toString(36).slice(2, 8)}`,
    address: address('Ruling Road'),
    timezone: 'Asia/Kolkata',
    currency: 'INR',
  });
  return r.body.id as string;
};
const post = (p: string, b: Record<string, unknown>, idem = key(), token = admin()) =>
  h.req('post', `/properties/${p}/collecting-entities`, {
    token,
    body: { legalName: 'Ruling Trust', bank, ...b },
    headers: { 'Idempotency-Key': idem },
  });
const series = async (p: string) =>
  (await h.get(`/properties/${p}/number-series`, admin())).body.items as {
    id: string;
    series: string;
    prefix: string;
    financialYear: number;
    collectingEntityId: string;
  }[];

describe('OQ-83 default prefix selection', () => {
  it('OQ-83: with no prefix given, the second property of a tenant without a tax registration gets the first free default (INV2, OPN2)', async () => {
    const p1 = await prop();
    const p2 = await prop();
    expect((await post(p1, {})).status).toBe(201);
    const second = await post(p2, {});
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    const rows = await series(p2);
    expect(rows.map((s) => [s.series, s.prefix]).sort()).toEqual([
      ['invoice', 'INV2'],
      ['opening', 'OPN2'],
    ]);
  });

  it('OQ-83: the first free default runs INV, INV2 to INV9, IN10 and on (ten properties, one tenant, one registration)', async () => {
    const reg = '24RULEA0001A1Z5';
    const seen: string[] = [];
    for (let i = 0; i < 11; i++) {
      const p = await prop();
      const r = await post(p, { taxRegistration: reg });
      expect(r.status, `${i}: ${JSON.stringify(r.body)}`).toBe(201);
      seen.push((await series(p)).find((s) => s.series === 'invoice')!.prefix);
    }
    expect(seen).toEqual(['INV', 'INV2', 'INV3', 'INV4', 'INV5', 'INV6', 'INV7', 'INV8', 'INV9', 'IN10', 'IN11']);
  });

  it('OQ-83: a prefix the user enters that clashes stays 409 CONFLICT', async () => {
    const reg = '24RULEB0001A1Z5';
    const p1 = await prop();
    const p2 = await prop();
    expect((await post(p1, { taxRegistration: reg, invoicePrefix: 'ZZ1', openingPrefix: 'ZZ2' })).status).toBe(201);
    const clash = await post(p2, { taxRegistration: reg, invoicePrefix: 'ZZ1', openingPrefix: 'ZZ3' });
    expect(clash.status).toBe(409);
    expect(clash.body.error.code).toBe('CONFLICT');
  });
});

describe('OQ-86 a change names the entity it replaces', () => {
  it('OQ-86: a create without replacesEntityId is 409 once an entity exists, and creates nothing', async () => {
    const p = await prop();
    const first = await post(p, { effectiveFrom: '2024-04-01', taxRegistration: '24RULEC0001A1Z5' });
    expect(first.status).toBe(201);
    const again = await post(p, { taxRegistration: '24RULEC0002A1Z5' });
    expect(again.status, JSON.stringify(again.body)).toBe(409);
    const list = await h.get(`/properties/${p}/collecting-entities`, admin());
    expect(list.body.items).toHaveLength(1);
  });

  it('OQ-86: a change with the replaced entity id and its version is scheduled for the next local day', async () => {
    const p = await prop();
    const first = await post(p, { effectiveFrom: '2024-04-01', taxRegistration: '24RULED0001A1Z5' });
    const change = await post(p, {
      taxRegistration: '24RULED0002A1Z5',
      replacesEntityId: first.body.id,
      replacesVersion: first.body.version,
    });
    expect(change.status, JSON.stringify(change.body)).toBe(201);
    expect(change.body.status).toBe('scheduled');
  });

  it('OQ-86: a change naming a stale version, or an entity that is not the one in force, is 409 and creates nothing', async () => {
    const p = await prop();
    const first = await post(p, { effectiveFrom: '2024-04-01', taxRegistration: '24RULEE0001A1Z5' });
    const stale = await post(p, {
      taxRegistration: '24RULEE0002A1Z5',
      replacesEntityId: first.body.id,
      replacesVersion: first.body.version + 5,
    });
    expect(stale.status).toBe(409);
    const unknown = await post(p, {
      taxRegistration: '24RULEE0003A1Z5',
      replacesEntityId: h.ids.next(),
      replacesVersion: 1,
    });
    expect([404, 409]).toContain(unknown.status);
    expect((await h.get(`/properties/${p}/collecting-entities`, admin())).body.items).toHaveLength(1);
  });
});

describe("OQ-84 opening the next financial year's series", () => {
  it('OQ-84: POST /number-series exists for the tenant administrator and the accountant, needs an Idempotency-Key, and is refused to a property manager', async () => {
    await onClock('2027-02-15T12:00:00', async () => {
      const p = await prop();
      const e = await post(p, { effectiveFrom: '2025-04-01', taxRegistration: '24RULEF0001A1Z5' });
      expect(e.status).toBe(201);
      const pm = await createStaff(h, admin(), 'PROPERTY_MANAGER', [p]);
      const acc = await createStaff(h, admin(), 'ACCOUNTANT', [p]);
      // 15 February 2027 is in the financial year 2026 (April start): the year after it is 2027.
      const body = { collectingEntityId: e.body.id, series: 'invoice', financialYear: 2027 };
      const call = (token: string, idem: string | null, sent: Record<string, unknown> = body) =>
        h.req('post', `/properties/${p}/number-series`, {
          token,
          body: sent,
          headers: idem ? { 'Idempotency-Key': idem } : {},
        });
      expect((await call(admin(), null)).status).toBe(400);
      expect((await call(pm.accessToken, key())).status).toBe(403);
      const ok = await call(acc.accessToken, key());
      expect(ok.status, JSON.stringify(ok.body)).toBe(201);
      expect(ok.body).toMatchObject({ financialYear: 2027, nextNumber: 1, used: false });
      const rows = await series(p);
      expect(rows.some((s) => s.financialYear === 2027 && s.series === 'invoice')).toBe(true);
      // The current year was created with the entity, so opening it again is a conflict.
      const current = await call(acc.accessToken, key(), { ...body, financialYear: 2026 });
      expect(current.status, JSON.stringify(current.body)).toBe(409);
      expect(current.body.error.code).toBe('CONFLICT');
    });
  });
});

describe('OQ-85 bank fields stay encrypted wherever they are persisted', () => {
  it('OQ-85: the stored idempotent response holds no holder name, IFSC or bank name in clear, yet a replay still returns the masked view', async () => {
    const p = await prop();
    const idem = key();
    const first = await post(
      p,
      { effectiveFrom: '2025-01-15', taxRegistration: '24RULEG0001A1Z5', invoicePrefix: 'RG1', openingPrefix: 'RG2' },
      idem,
    );
    expect(first.status).toBe(201);
    const rows = (
      await h.db.superPool.query(
        `SELECT row_to_json(i)::text AS t FROM receivables.idempotency_key i WHERE key LIKE $1`,
        [`%${idem}`],
      )
    ).rows as { t: string }[];
    expect(rows).toHaveLength(1);
    for (const s of ['Ruling Holder', 'RULE0MARK12', 'Ruling Bank', '314159265358'])
      expect(rows[0]!.t, s).not.toContain(s);
    const replay = await post(
      p,
      { effectiveFrom: '2025-01-15', taxRegistration: '24RULEG0001A1Z5', invoicePrefix: 'RG1', openingPrefix: 'RG2' },
      idem,
    );
    expect(replay.status).toBe(201);
    expect(replay.body.bank).toEqual(first.body.bank);
  });

  it('OQ-85: readers of billing setup (property manager, accountant, auditor) see holder name, IFSC and bank name with the account number masked', async () => {
    const p = await prop();
    const e = await post(p, { effectiveFrom: '2025-01-15', taxRegistration: '24RULEH0001A1Z5' });
    const auditor = await createStaff(h, admin(), 'AUDITOR', [p]);
    const res = await h.get(`/properties/${p}/collecting-entities/${e.body.id}`, auditor.accessToken);
    expect(res.body.bank).toEqual({
      accountHolderName: 'Ruling Holder',
      accountNumberMasked: 'XXXXXXXX5358',
      ifsc: 'RULE0MARK12',
      bankName: 'Ruling Bank',
    });
  });
});
