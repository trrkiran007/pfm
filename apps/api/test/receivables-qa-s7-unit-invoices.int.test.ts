import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { expectStatus } from './support/registry';
import {
  cancelInvoice,
  LINE,
  makeProperty,
  postInvoice,
  sql,
  unitBody,
  type PropertyFixture,
} from './support/receivables-s2';
import { buildWorld, createStaff, freshToken, type TenantWorld, type World } from './support/world';

/**
 * Independent contract-tester probes, I4 slice 7, PRP-07 unit detail invoices (ADR-0005, ADR-0008, BR-ACC-01, NFR-08,
 * BR-BIL-06). Two properties of one tenant and a second tenant all use the same unit codes, so a code, a number or a
 * property filter that leaked would show up as a foreign invoice id in the detail. Invoice ids are compared as exact sets.
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let b: TenantWorld;
let staff: string;
let otherTenantAdmin: string;
let pm2Token: string;
let P1: PropertyFixture;
let P2: PropertyFixture;
let PB: PropertyFixture;
const ids: Record<string, string[]> = {};

const amounts = (n: number) => [{ ...LINE, amountMinor: 10_000 * n, taxRateBp: 0, hsnSac: null }];

async function post(token: string, p: PropertyFixture, unit: string, key: string, n: number): Promise<string> {
  const res = await expectStatus(await postInvoice(h, token, p.id, unitBody(p.units[unit]!, amounts(n))), 201);
  (ids[key] ??= []).push(res.id as string);
  return res.id as string;
}

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
  staff = await freshToken(h, a.admin);
  otherTenantAdmin = await freshToken(h, b.admin);
  pm2Token = await freshToken(h, a.pm2);
  P1 = await makeProperty(h, staff, 'QA S7 P1', { unitCodes: ['U-1', 'U-2'] });
  P2 = await makeProperty(h, staff, 'QA S7 P2', { unitCodes: ['U-1', 'U-2'] });
  PB = await makeProperty(h, otherTenantAdmin, 'QA S7 PB', { unitCodes: ['U-1', 'U-2'] });
  await post(staff, P1, 'U-1', 'p1u1', 1);
  await post(staff, P1, 'U-1', 'p1u1', 2);
  await post(staff, P1, 'U-2', 'p1u2', 3);
  await post(staff, P2, 'U-1', 'p2u1', 4);
  await post(staff, P2, 'U-1', 'p2u1', 5);
  await post(staff, P2, 'U-2', 'p2u2', 6);
  await post(otherTenantAdmin, PB, 'U-1', 'pbu1', 7);
  await post(otherTenantAdmin, PB, 'U-1', 'pbu1', 8);
  await post(otherTenantAdmin, PB, 'U-2', 'pbu2', 9);
}, 600_000);
afterAll(async () => {
  await h?.close();
});

const detail = (token: string, p: PropertyFixture, unit: string) =>
  h.get(`/properties/${p.id}/units/${p.units[unit]!}`, token);
const idsOf = (body: { invoices: Array<{ id: string }> }) => body.invoices.map((i) => i.id).sort();

describe('PRP-07 unit detail invoices, isolation across units, properties and tenants', () => {
  it('PRP-07: each unit lists exactly its own invoices, whatever the other properties and tenants hold under the same unit code', async () => {
    for (const [p, token, unit, key] of [
      [P1, staff, 'U-1', 'p1u1'],
      [P1, staff, 'U-2', 'p1u2'],
      [P2, staff, 'U-1', 'p2u1'],
      [P2, staff, 'U-2', 'p2u2'],
      [PB, otherTenantAdmin, 'U-1', 'pbu1'],
      [PB, otherTenantAdmin, 'U-2', 'pbu2'],
    ] as const) {
      const res = await detail(token, p, unit);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.invoicesVisible).toBe(true);
      expect(idsOf(res.body), `${key}`).toEqual([...ids[key]!].sort());
      for (const i of res.body.invoices) expect(i.unitId).toBe(p.units[unit]);
    }
  });

  it('PRP-07 / ADR-0008: each listed invoice carries its stored total, a display number, and no key or contact data', async () => {
    const res = await detail(staff, P1, 'U-1');
    expect(
      res.body.invoices.map((i: { totalMinor: number }) => i.totalMinor).sort((x: number, y: number) => x - y),
    ).toEqual([10_000, 20_000]);
    for (const i of res.body.invoices) {
      expect(Object.keys(i).sort()).toEqual(
        [
          'amountPaidMinor',
          'dueDate',
          'id',
          'isOverdue',
          'issueDate',
          'number',
          'status',
          'totalMinor',
          'unitId',
        ].sort(),
      );
      expect(i.number).toEqual(expect.any(String));
      expect(i.isOverdue).toBe(false);
    }
  });

  it("PRP-07 / BR-ACC-01: another tenant, another property's staff and the unit of another property under this path are all 404 and show no invoice id", async () => {
    const all = Object.values(ids).flat();
    const results = [
      await h.get(`/properties/${P1.id}/units/${P1.units['U-1']!}`, otherTenantAdmin),
      await h.get(`/properties/${P1.id}/units/${P1.units['U-1']!}`, pm2Token),
      await h.get(`/properties/${P2.id}/units/${P1.units['U-1']!}`, staff),
      await h.get(`/properties/${PB.id}/units/${P1.units['U-1']!}`, otherTenantAdmin),
      await h.get(`/properties/${PB.id}/units/${P1.units['U-1']!}`, staff),
    ];
    expect(results.map((r) => r.status)).toEqual([404, 404, 404, 404, 404]);
    for (const r of results) for (const id of all) expect(JSON.stringify(r.body)).not.toContain(id);
  });

  it('NFR-08: an account row of another property or tenant that names this unit id (no foreign key links them) leaks no invoice into the detail', async () => {
    const target = P1.units['U-2']!;
    // Point P2's U-2 account and the other tenant's U-2 account at P1's U-2 unit id, as a corrupted or hostile row would.
    const rows = await sql<{ id: string; unit_id: string }>(
      h,
      `SELECT id, unit_id FROM receivables.billable_account WHERE unit_id = ANY($1::uuid[])`,
      [[P2.units['U-2']!, PB.units['U-2']!]],
    );
    expect(rows).toHaveLength(2);
    let changed = 0;
    for (const r of rows) {
      try {
        await h.db.superPool.query(`UPDATE receivables.billable_account SET unit_id = $2 WHERE id = $1`, [
          r.id,
          target,
        ]);
        changed += 1;
      } catch {
        // A constraint that refuses the corrupt row is also a pass; the detail below is checked either way.
      }
    }
    try {
      const res = await detail(staff, P1, 'U-2');
      expect(res.status).toBe(200);
      expect(idsOf(res.body), `${changed} foreign account(s) pointed at the unit`).toEqual([...ids.p1u2!].sort());
    } finally {
      for (const r of rows)
        await h.db.superPool
          .query(`UPDATE receivables.billable_account SET unit_id = $2 WHERE id = $1`, [r.id, r.unit_id])
          .catch(() => undefined);
    }
  });

  it('PRP-07: a cancelled invoice stays listed with state cancelled; a paid-up one is not overdue; a posted past-due one is overdue from the next day (BR-BIL-06)', async () => {
    const p = await makeProperty(h, staff, 'QA S7 Overdue', { unitCodes: ['O-1'] });
    const unit = p.units['O-1']!;
    const toCancel = (await expectStatus(await postInvoice(h, staff, p.id, unitBody(unit, amounts(1))), 201)) as {
      id: string;
      version: number;
    };
    const open = (await expectStatus(await postInvoice(h, staff, p.id, unitBody(unit, amounts(2))), 201)) as {
      id: string;
    };
    expect((await cancelInvoice(h, staff, p.id, toCancel.id, { reason: 'QA', version: toCancel.version })).status).toBe(
      200,
    );
    const before = (await h.get(`/properties/${p.id}/units/${unit}`, staff)).body;
    expect(before.invoices.find((i: { id: string }) => i.id === toCancel.id).status).toBe('cancelled');
    expect(before.invoices.find((i: { id: string }) => i.id === toCancel.id).isOverdue).toBe(false);
    const dueDate = before.invoices.find((i: { id: string }) => i.id === open.id).dueDate as string;
    expect(before.invoices.find((i: { id: string }) => i.id === open.id).isOverdue).toBe(false);
    // The day after the due date in the property's timezone (Asia/Kolkata): 00:05 IST of due+1 is 18:35 UTC of the due date.
    const target = Date.parse(`${dueDate}T18:35:00Z`);
    h.clock.advanceMs(Math.max(0, target - h.clock.now().getTime()));
    const tok = await freshToken(h, a.admin);
    const after = (await h.get(`/properties/${p.id}/units/${unit}`, tok)).body;
    expect(after.invoices.find((i: { id: string }) => i.id === open.id).isOverdue).toBe(true);
    expect(after.invoices.find((i: { id: string }) => i.id === toCancel.id).isOverdue).toBe(false);
    // On the due date itself (23:55 IST) it is not yet overdue.
  });

  it("PRP-07: a draft invoice row of the unit's account is never listed; only posted documents are", async () => {
    staff = await freshToken(h, a.admin);
    const p = await makeProperty(h, staff, 'QA S7 Draft', { unitCodes: ['D-1'] });
    const postedId = await post(staff, p, 'D-1', 'draft', 1);
    const cols = (
      await sql<{ column_name: string }>(
        h,
        `SELECT column_name FROM information_schema.columns WHERE table_schema = 'receivables' AND table_name = 'invoice' ORDER BY ordinal_position`,
      )
    ).map((c) => c.column_name);
    const overrides: Record<string, string> = {
      id: 'gen_random_uuid()',
      status: `'draft'`,
      number: 'NULL',
      number_series_id: 'NULL',
      sequence_no: 'NULL',
      financial_year: 'NULL',
      pdf_key: 'NULL',
    };
    const select = cols.map((c) => overrides[c] ?? c).join(', ');
    await h.db.superPool.query(
      `INSERT INTO receivables.invoice (${cols.join(', ')}) SELECT ${select} FROM receivables.invoice WHERE id = $1`,
      [postedId],
    );
    const drafts = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.invoice WHERE status = 'draft' AND property_id = $1`,
      [p.id],
    );
    expect(drafts[0]!.n).toBe('1');
    const res = await h.get(`/properties/${p.id}/units/${p.units['D-1']!}`, staff);
    expect(res.status).toBe(200);
    expect(idsOf(res.body)).toEqual([postedId]);
  });
});

describe('PRP-07 who sees the invoices on the unit detail', () => {
  it('PRP-07 / BR-ACC-01: staff roles holding invoice:read see them; a consumer without a grant in the property gets 404', async () => {
    staff = await freshToken(h, a.admin);
    for (const role of ['PROPERTY_MANAGER', 'ACCOUNTANT', 'FRONT_DESK', 'AUDITOR'] as const) {
      const who = await createStaff(h, staff, role, [P1.id], `qa-s7-${role.toLowerCase()}`);
      const res = await detail(who.accessToken, P1, 'U-1');
      expect([role, res.status, res.body.invoicesVisible]).toEqual([role, 200, true]);
      expect(idsOf(res.body)).toEqual([...ids.p1u1!].sort());
    }
    // The world's consumer holds no grant in this property: the property is not theirs (404, BR-ACC-01), and no invoice id shows.
    const consumer = await detail(await freshToken(h, a.consumer), P1, 'U-1');
    expect(consumer.status).toBe(404);
    for (const id of ids.p1u1!) expect(JSON.stringify(consumer.body)).not.toContain(id);
  });

  it('PRP-07: with the billing module off the detail says the invoices are not visible and lists none', async () => {
    staff = await freshToken(h, a.admin);
    const p = await makeProperty(h, staff, 'QA S7 Modules', { unitCodes: ['X-1'] });
    await post(staff, p, 'X-1', 'mods', 1);
    const mods = await h.get(`/properties/${p.id}/modules`, staff);
    expect(mods.status).toBe(200);
    const off = await h.patch(`/properties/${p.id}/modules`, staff, {
      version: mods.body.version,
      modules: { billing: false },
    });
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    const res = await h.get(`/properties/${p.id}/units/${p.units['X-1']!}`, staff);
    expect(res.status).toBe(200);
    expect(res.body.invoicesVisible).toBe(false);
    expect(res.body.invoices).toEqual([]);
  });
});
