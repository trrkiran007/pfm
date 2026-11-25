import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, twentiethOfThisMonth, type Harness } from './support/harness';
import { todayIst } from './support/receivables-invariants';
import { makeProperty, newKey, sql } from './support/receivables-s2';
import { buildWorld, type TenantWorld, type World } from './support/world';

/**
 * I4 slice 9 R4 (CLAUDE.md sections 5 and 6, ADR-0004, BIL-14, PRK-09): the parking terms and the move-in read never cross a
 * tenant or a property. Checked through the API, through row-level security as the runtime role, and through the run's
 * behaviour across two properties.
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let b: TenantWorld;

beforeAll(async () => {
  h = await startHarness();
  // Pinned before any token is issued, so move-in days never depend on the real date (CLAUDE.md section 13).
  h.clock.setAt(twentiethOfThisMonth());
  w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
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

describe("R4 @isolation the parking terms are the tenant's and the property's, never another", () => {
  it("R4 @isolation: another tenant reads and changes none of a property's parking terms (404), and the terms stay as they were", async () => {
    await setFlag('prk.billing', true);
    const fx = await makeProperty(h, a.admin.accessToken, `S9 iso ${h.ids.next().slice(-6)}`, { unitCodes: ['I-001'] });
    const stored = await h.patch(`/properties/${fx.id}/parking-billing`, a.admin.accessToken, {
      version: 1,
      rateMinor: 40000,
    });
    expect(stored.status, JSON.stringify(stored.body)).toBe(200);
    const read = await h.get(`/properties/${fx.id}/parking-billing`, b.admin.accessToken);
    expect(read.status).toBe(404);
    const write = await h.patch(`/properties/${fx.id}/parking-billing`, b.admin.accessToken, {
      version: 2,
      rateMinor: 1,
    });
    expect(write.status).toBe(404);
    const row = await sql<{ rate_minor: string }>(
      h,
      `SELECT rate_minor::text AS rate_minor FROM receivables.parking_billing WHERE property_id = $1`,
      [fx.id],
    );
    expect(row).toEqual([{ rate_minor: '40000' }]);
  });

  it('R4 @isolation: row-level security as the runtime role shows no parking row of another tenant or another property', async () => {
    const fx = await makeProperty(h, a.admin.accessToken, `S9 rls ${h.ids.next().slice(-6)}`, { unitCodes: ['L-001'] });
    const other = await makeProperty(h, a.admin.accessToken, `S9 rls2 ${h.ids.next().slice(-6)}`, {
      unitCodes: ['L-001'],
    });
    expect(
      (await h.patch(`/properties/${fx.id}/parking-billing`, a.admin.accessToken, { version: 1, rateMinor: 1000 }))
        .status,
    ).toBe(200);
    const asRole = async (tenant: string, property: string | null) => {
      const client = await h.db.appPool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SELECT set_config('app.tenant_id', $1, true), set_config('app.property_id', $2, true)`, [
          tenant,
          property ?? '',
        ]);
        const { rows } = await client.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM receivables.parking_billing WHERE property_id = $1`,
          [fx.id],
        );
        await client.query('COMMIT');
        return rows[0]?.n;
      } finally {
        client.release();
      }
    };
    expect(await asRole(a.tenantId, fx.id)).toBe('1');
    expect(await asRole(a.tenantId, other.id)).toBe('0');
    expect(await asRole(b.tenantId, fx.id)).toBe('0');
    expect(await asRole(a.tenantId, null)).toBe('1');
    expect(await asRole('', null)).toBe('0');
  });

  it('R4 @isolation: a move-in in one property never pro-rates the flat of another property', async () => {
    await setFlag('bil.pro_rata', true);
    const period = todayIst(h).slice(0, 8) + '01';
    // A move-in on the 16th, or on today when today is earlier in the month (a move-in after the run's day is not one yet).
    const moveDay = 16;
    const move = todayIst(h).slice(0, 8) + String(moveDay).padStart(2, '0');
    const mover = await makeProperty(h, a.admin.accessToken, `S9 mover ${h.ids.next().slice(-6)}`, {
      unitCodes: ['M-001'],
    });
    const moverUnit = mover.units['M-001']!;
    const member = h.ids.next();
    await sql(
      h,
      `INSERT INTO residency.member (id, tenant_id, property_id, name, email, status) VALUES ($1,$2,$3,$4,$5,'active')`,
      [member, a.tenantId, mover.id, 'S9 iso mover', `${member}@example.test`],
    );
    expect(
      (
        await h.post(`/properties/${mover.id}/units/${moverUnit}/occupancies`, a.admin.accessToken, {
          memberId: member,
          type: 'owner',
          startDate: move,
          isPrimary: true,
        })
      ).status,
    ).toBe(201);
    const flat = await makeProperty(h, a.admin.accessToken, `S9 flat ${h.ids.next().slice(-6)}`, {
      unitCodes: ['F-001!'],
      unitArea: 1000,
    });
    const head = await h.post(`/properties/${flat.id}/charge-heads`, a.admin.accessToken, {
      name: `S9 iso head ${h.ids.next().slice(-6)}`,
      taxRateBp: 1800,
      hsnSac: '997212',
      ledgerCode: 'GL-4100',
      allocationPriority: 1,
    });
    const plan = await h.post(`/properties/${flat.id}/fee-plans`, a.admin.accessToken, {
      name: `S9 iso plan ${h.ids.next().slice(-6)}`,
      cycle: 'monthly',
      lines: [{ kind: 'fixed', chargeHeadId: head.body.id, amountMinor: 50000 }],
    });
    expect(
      (
        await h.post(`/properties/${flat.id}/fee-plan-assignments`, a.admin.accessToken, {
          feePlanId: plan.body.id,
          targetType: 'unit',
          targetId: flat.units['F-001']!,
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await h.patch(`/properties/${flat.id}/billing-settings`, a.admin.accessToken, {
          version: 1,
          skipVacantUnits: true,
          proRataEnabled: true,
        })
      ).status,
    ).toBe(200);
    const run = await h.req('post', `/properties/${flat.id}/invoice-runs`, {
      token: a.admin.accessToken,
      body: { kind: 'recurring', period },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    const item = await sql<{ total: string; snapshot: { occupancyStart?: string } | null }>(
      h,
      `SELECT total_minor::text AS total, snapshot FROM receivables.invoice_run_item WHERE run_id = $1 AND subject_id = $2`,
      [run.body.id, flat.units['F-001']!],
    );
    expect(item[0]?.snapshot?.occupancyStart).toBeUndefined();
    // Not pro-rated: the plan line alone (50,000 paise, 18%) = 59,000 paise.
    expect(item[0]?.total).toBe('59000');
  });
});

describe('M3 @isolation the residency move-in read answers only for its own tenant and property', () => {
  it('M3 @isolation: the overlap read returns an occupancy for its own tenant and property, and nothing for another tenant or another property', async () => {
    const day = todayIst(h);
    const from = `${day.slice(0, 8)}01`;
    const to = `${day.slice(0, 8)}28`;
    const own = await makeProperty(h, a.admin.accessToken, `S9 m3 ${h.ids.next().slice(-6)}`, { unitCodes: ['N-001'] });
    const elsewhere = await makeProperty(h, a.admin.accessToken, `S9 m3b ${h.ids.next().slice(-6)}`, {
      unitCodes: ['N-001'],
    });
    const member = h.ids.next();
    await sql(
      h,
      `INSERT INTO residency.member (id, tenant_id, property_id, name, email, status) VALUES ($1,$2,$3,$4,$5,'active')`,
      [member, a.tenantId, own.id, 'S9 m3 member', `${member}@example.test`],
    );
    const occ = await h.post(`/properties/${own.id}/units/${own.units['N-001']!}/occupancies`, a.admin.accessToken, {
      memberId: member,
      type: 'owner',
      startDate: from,
      isPrimary: true,
    });
    expect(occ.status, JSON.stringify(occ.body)).toBe(201);

    const q = h.built.services.residencyQueries;
    const mine = await q.getOccupanciesOverlapping(a.tenantId, own.id, from, to);
    expect(mine).toEqual([
      expect.objectContaining({ unitId: own.units['N-001'], memberId: member, isPrimary: true, startDate: from }),
    ]);
    expect(await q.getOccupanciesOverlapping(b.tenantId, own.id, from, to)).toEqual([]);
    expect(await q.getOccupanciesOverlapping(a.tenantId, elsewhere.id, from, to)).toEqual([]);
  });
});
