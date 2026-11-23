import type { AssignmentRow, ChargeHeadRow, FeePlanLineRow, FeePlanRow } from '@propsquare/application-receivables';
import { type PoolClient, UuidV7Generator, withRequestTransaction } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startDb, type TestDb } from './support/db';
import { makeWorld } from './support/world';

/**
 * I4 slice 4 persistence against PostgreSQL (ADR-0004): the catalogue tables (migration 0033) refuse what the domain
 * refuses, and the repositories persist and read back what their ports promise. Direct SQL runs as ps_app inside a
 * request transaction (RLS as the runtime sees it); the stored facts are read as the superuser.
 */
let db: TestDb;
const ids = new UuidV7Generator();
beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

/** The SQLSTATE of a failing statement, or null when it succeeds. */
const stateOf = async (p: Promise<unknown>): Promise<string | null> => {
  try {
    await p;
    return null;
  } catch (e) {
    return (e as { code?: string }).code ?? 'unknown';
  }
};

const asApp = <T>(tenantId: string, propertyId: string, fn: (c: PoolClient) => Promise<T>) =>
  withRequestTransaction(db.appPool, { tenantId, propertyId, userId: ids.next() }, async ({ client }) => fn(client));

const UUID = () => ids.next() as string;

describe('BIL-01 / BIL-02 / BIL-03 catalogue tables: row-level security and grants (ADR-0004)', () => {
  const TABLES = ['charge_head', 'fee_plan', 'fee_plan_line', 'fee_plan_assignment'];

  it('ADR-0004: every catalogue table enables and forces RLS and carries a tenant policy and a restrictive property policy', async () => {
    const { rows } = await db.superPool.query<{
      relname: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
    }>(
      `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
         WHERE relnamespace = 'receivables'::regnamespace AND relname = ANY($1)`,
      [TABLES],
    );
    expect(rows).toHaveLength(4);
    for (const r of rows)
      expect({ table: r.relname, rls: r.relrowsecurity, forced: r.relforcerowsecurity }).toEqual({
        table: r.relname,
        rls: true,
        forced: true,
      });
    const { rows: policies } = await db.superPool.query<{ tablename: string; policyname: string; permissive: string }>(
      `SELECT tablename, policyname, permissive FROM pg_policies WHERE schemaname = 'receivables' AND tablename = ANY($1)`,
      [TABLES],
    );
    for (const t of TABLES) {
      expect(policies.find((p) => p.tablename === t && p.policyname === 'tenant_isolation')).toBeDefined();
      expect(policies.find((p) => p.tablename === t && p.policyname === 'property_scope')?.permissive).toBe(
        'RESTRICTIVE',
      );
    }
  });

  it('BIL-01 / BIL-02 / BIL-03: the runtime role cannot delete a charge head, a plan, a line or an assignment', async () => {
    const tenant = UUID();
    const property = UUID();
    for (const t of TABLES) {
      const code = await stateOf(asApp(tenant, property, (c) => c.query(`DELETE FROM receivables.${t}`)));
      expect({ table: t, code }).toEqual({ table: t, code: '42501' });
    }
  });

  it('ADR-0004: the reporting role has no privilege on any catalogue table', async () => {
    for (const t of TABLES)
      for (const priv of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
        const { rows } = await db.superPool.query<{ ok: boolean }>(
          `SELECT has_table_privilege('ps_readonly', $1, $2) AS ok`,
          [`receivables.${t}`, priv],
        );
        expect({ table: t, priv, ok: rows[0]?.ok }).toEqual({ table: t, priv, ok: false });
      }
  });

  it('BIL-01: a tenant and a property see none of another tenant or property catalogue (RLS, path swap)', async () => {
    const w = makeWorld(db, '2026-11-22T15:00:00');
    const tenantA = w.tenant;
    const propA = w.property();
    const propB = w.property();
    const scopeA = { tenantId: tenantA, propertyId: propA, userId: w.admin.userId };
    const head: ChargeHeadRow = {
      id: UUID(),
      tenantId: tenantA,
      propertyId: propA,
      name: 'Synthetic Head',
      taxRateBp: 1800,
      hsnSac: null,
      ledgerCode: null,
      allocationPriority: 1,
      version: 1,
      deletedAt: null,
    };
    await w.deps.uow.run(scopeA, (tx) => tx.chargeHeads.insert(head, w.admin.userId));
    // the same tenant, another property: a path swap finds nothing
    expect(
      await w.deps.uow.run({ tenantId: tenantA, propertyId: propB }, (tx) => tx.chargeHeads.get(head.id)),
    ).toBeNull();
    // another tenant, the same property id: nothing either
    const tenantB = UUID();
    expect(
      await w.deps.uow.run({ tenantId: tenantB, propertyId: propA }, (tx) => tx.chargeHeads.get(head.id)),
    ).toBeNull();
    // and the runtime role sees no row through direct SQL either
    const rows = await asApp(
      tenantB,
      propA,
      async (c) => (await c.query(`SELECT id FROM receivables.charge_head`)).rows,
    );
    expect(rows).toEqual([]);
  });
});

describe('BIL-01 charge heads: the database refuses what the domain refuses', () => {
  it('BIL-01: two live heads of one property cannot share a priority; another property may', async () => {
    const tenant = UUID();
    const p1 = UUID();
    const p2 = UUID();
    const insert = (propertyId: string, priority: number, name: string) =>
      asApp(tenant, propertyId, (c) =>
        c.query(
          `INSERT INTO receivables.charge_head (id, tenant_id, property_id, name, tax_rate_bp, allocation_priority, version)
           VALUES ($1, $2, $3, $4, 0, $5, 1)`,
          [UUID(), tenant, propertyId, name, priority],
        ),
      );
    expect(await stateOf(insert(p1, 3, 'First'))).toBeNull();
    expect(await stateOf(insert(p1, 3, 'Second'))).toBe('23505');
    expect(await stateOf(insert(p2, 3, 'Other property'))).toBeNull();
  });

  it('BIL-01: two live heads of one property cannot share a name, whatever the case', async () => {
    const tenant = UUID();
    const p = UUID();
    const insert = (name: string, priority: number) =>
      asApp(tenant, p, (c) =>
        c.query(
          `INSERT INTO receivables.charge_head (id, tenant_id, property_id, name, tax_rate_bp, allocation_priority, version)
           VALUES ($1, $2, $3, $4, 0, $5, 1)`,
          [UUID(), tenant, p, name, priority],
        ),
      );
    expect(await stateOf(insert('Water', 1))).toBeNull();
    expect(await stateOf(insert('WATER', 2))).toBe('23505');
  });

  it('BIL-01 / M1: a tax rate outside 0 to 10000 basis points and an HSN/SAC outside 2 to 8 digits are refused', async () => {
    const tenant = UUID();
    const p = UUID();
    const insert = (rate: number, hsn: string | null) =>
      asApp(tenant, p, (c) =>
        c.query(
          `INSERT INTO receivables.charge_head (id, tenant_id, property_id, name, tax_rate_bp, hsn_sac, allocation_priority, version)
           VALUES ($1, $2, $3, $4, $5, $6, 1, 1)`,
          [UUID(), tenant, p, `Head ${rate}${hsn}`, rate, hsn],
        ),
      );
    expect(await stateOf(insert(10001, null))).toBe('23514');
    expect(await stateOf(insert(-1, null))).toBe('23514');
    expect(await stateOf(insert(0, '1'))).toBe('23514');
    expect(await stateOf(insert(0, 'AB1234'))).toBe('23514');
    expect(await stateOf(insert(0, '1234'))).toBeNull();
  });
});

describe('BIL-02 / BIL-03: composite same-property keys and the shape of each line and assignment', () => {
  const planRow = (tenant: string, property: string, name: string) =>
    asApp(tenant, property, async (c) => {
      const id = UUID();
      await c.query(
        `INSERT INTO receivables.fee_plan (id, tenant_id, property_id, name, cycle, version) VALUES ($1, $2, $3, $4, 'monthly', 1)`,
        [id, tenant, property, name],
      );
      return id;
    });
  const headRow = (tenant: string, property: string, priority: number) =>
    asApp(tenant, property, async (c) => {
      const id = UUID();
      await c.query(
        `INSERT INTO receivables.charge_head (id, tenant_id, property_id, name, tax_rate_bp, allocation_priority, version)
         VALUES ($1, $2, $3, $4, 0, $5, 1)`,
        [id, tenant, property, `Head ${priority}`, priority],
      );
      return id;
    });

  it('BIL-02: a plan line names a charge head of its own property (composite key, 23503 otherwise)', async () => {
    const tenant = UUID();
    const p1 = UUID();
    const p2 = UUID();
    const plan = await planRow(tenant, p1, 'Plan');
    const foreignHead = await headRow(tenant, p2, 1);
    const line = (head: string) =>
      asApp(tenant, p1, (c) =>
        c.query(
          `INSERT INTO receivables.fee_plan_line (id, tenant_id, property_id, fee_plan_id, sort_order, charge_head_id, kind, amount_minor)
           VALUES ($1, $2, $3, $4, 1, $5, 'fixed', 100)`,
          [UUID(), tenant, p1, plan, head],
        ),
      );
    expect(await stateOf(line(foreignHead))).toBe('23503');
  });

  it('BIL-02: each line kind carries exactly its own fields (a per-area line needs a rate and a unit of measure)', async () => {
    const tenant = UUID();
    const p = UUID();
    const plan = await planRow(tenant, p, 'Plan');
    const head = await headRow(tenant, p, 1);
    const line = (kind: string, amount: number | null, rate: number | null, uom: string | null, type: string | null) =>
      asApp(tenant, p, (c) =>
        c.query(
          `INSERT INTO receivables.fee_plan_line (id, tenant_id, property_id, fee_plan_id, sort_order, charge_head_id, kind,
                                                  amount_minor, rate_per_unit_minor, rate_uom, unit_type_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          [UUID(), tenant, p, plan, Math.floor(Math.random() * 1e6) + 1, head, kind, amount, rate, uom, type],
        ),
      );
    expect(await stateOf(line('per_area', null, null, 'sqft', null))).toBe('23514');
    expect(await stateOf(line('per_area', null, 350, null, null))).toBe('23514');
    expect(await stateOf(line('per_area', null, 350, 'sqft', null))).toBeNull();
    expect(await stateOf(line('fixed', 100, 350, null, null))).toBe('23514');
    expect(await stateOf(line('per_unit_type', 100, null, null, null))).toBe('23514');
    expect(await stateOf(line('per_unit_type', 100, null, null, UUID()))).toBeNull();
  });

  it('BIL-03: one live assignment per target is refused by the database; a soft-deleted one frees the target', async () => {
    const tenant = UUID();
    const p = UUID();
    const plan = await planRow(tenant, p, 'Plan');
    const unit = UUID();
    const assign = (id: string) =>
      asApp(tenant, p, (c) =>
        c.query(
          `INSERT INTO receivables.fee_plan_assignment (id, tenant_id, property_id, fee_plan_id, target_type, target_id, version)
           VALUES ($1, $2, $3, $4, 'unit', $5, 1)`,
          [id, tenant, p, plan, unit],
        ),
      );
    const first = UUID();
    expect(await stateOf(assign(first))).toBeNull();
    expect(await stateOf(assign(UUID()))).toBe('23505');
    await db.superPool.query(`UPDATE receivables.fee_plan_assignment SET deleted_at = now() WHERE id = $1`, [first]);
    expect(await stateOf(assign(UUID()))).toBeNull();
  });

  it('BIL-03: an assignment names a plan of its own property (23503 otherwise)', async () => {
    const tenant = UUID();
    const p1 = UUID();
    const p2 = UUID();
    const foreignPlan = await planRow(tenant, p2, 'Foreign');
    const r = await stateOf(
      asApp(tenant, p1, (c) =>
        c.query(
          `INSERT INTO receivables.fee_plan_assignment (id, tenant_id, property_id, fee_plan_id, target_type, target_id, version)
           VALUES ($1, $2, $3, $4, 'unit', $5, 1)`,
          [UUID(), tenant, p1, foreignPlan, UUID()],
        ),
      ),
    );
    expect(r).toBe('23503');
  });

  it('OQ-64: the property default for members targets the property itself (23514 otherwise)', async () => {
    const tenant = UUID();
    const p = UUID();
    const plan = await planRow(tenant, p, 'Plan');
    const insert = (target: string) =>
      asApp(tenant, p, (c) =>
        c.query(
          `INSERT INTO receivables.fee_plan_assignment (id, tenant_id, property_id, fee_plan_id, target_type, target_id, version)
           VALUES ($1, $2, $3, $4, 'property_members', $5, 1)`,
          [UUID(), tenant, p, plan, target],
        ),
      );
    expect(await stateOf(insert(UUID()))).toBe('23514');
    expect(await stateOf(insert(p))).toBeNull();
  });
});

describe('BIL-01 / BIL-02 / BIL-03 repositories persist and read back what their ports promise', () => {
  const headOf = (over: Partial<ChargeHeadRow>, tenantId: string, propertyId: string): ChargeHeadRow => ({
    id: UUID(),
    tenantId,
    propertyId,
    name: 'Synthetic Head',
    taxRateBp: 1800,
    hsnSac: '997212',
    ledgerCode: 'GL-4100',
    allocationPriority: 1,
    version: 1,
    deletedAt: null,
    ...over,
  });

  it('BIL-01: a head round-trips every field; an update is version-checked and a stale one changes nothing', async () => {
    const w = makeWorld(db, '2026-11-22T15:00:00');
    const p = w.property();
    const scope = { tenantId: w.tenant, propertyId: p, userId: w.admin.userId };
    const row = headOf({}, w.tenant, p);
    await w.deps.uow.run(scope, (tx) => tx.chargeHeads.insert(row, w.admin.userId));
    expect(await w.deps.uow.run(scope, (tx) => tx.chargeHeads.get(row.id))).toEqual(row);
    const next = { ...row, taxRateBp: 500, version: 2 };
    expect(await w.deps.uow.run(scope, (tx) => tx.chargeHeads.update(next, 1))).toBe(true);
    expect(await w.deps.uow.run(scope, (tx) => tx.chargeHeads.update({ ...next, taxRateBp: 0, version: 3 }, 1))).toBe(
      false,
    );
    expect(await w.deps.uow.run(scope, (tx) => tx.chargeHeads.get(row.id))).toEqual(next);
  });

  it('API-08: the head list is keyset-paged by id and lists live heads in allocation order', async () => {
    const w = makeWorld(db, '2026-11-22T15:00:00');
    const p = w.property();
    const scope = { tenantId: w.tenant, propertyId: p, userId: w.admin.userId };
    const rows = [
      headOf({ name: 'C', allocationPriority: 3 }, w.tenant, p),
      headOf({ name: 'A', allocationPriority: 1 }, w.tenant, p),
      headOf({ name: 'B', allocationPriority: 2 }, w.tenant, p),
    ];
    for (const r of rows) await w.deps.uow.run(scope, (tx) => tx.chargeHeads.insert(r, null));
    const live = await w.deps.uow.run(scope, (tx) => tx.chargeHeads.listLive());
    expect(live.map((r) => r.name)).toEqual(['A', 'B', 'C']);
    const first = await w.deps.uow.run(scope, (tx) => tx.chargeHeads.page({ limit: 2 }));
    expect(first.items).toHaveLength(2);
    expect(first.nextCursor).not.toBeNull();
    const second = await w.deps.uow.run(scope, (tx) =>
      tx.chargeHeads.page({ limit: 2, cursor: first.nextCursor ?? undefined }),
    );
    expect(second.items).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
  });

  it('BIL-02: a plan round-trips with its lines in sort order; a replacement soft-deletes the old lines and inserts the new', async () => {
    const w = makeWorld(db, '2026-11-22T15:00:00');
    const p = w.property();
    const scope = { tenantId: w.tenant, propertyId: p, userId: w.admin.userId };
    const head = headOf({}, w.tenant, p);
    await w.deps.uow.run(scope, (tx) => tx.chargeHeads.insert(head, null));
    const planId = UUID();
    const plan: FeePlanRow = {
      id: planId,
      tenantId: w.tenant,
      propertyId: p,
      name: 'Standard',
      cycle: 'monthly',
      version: 1,
      deletedAt: null,
    };
    const line = (sortOrder: number, amount: bigint): FeePlanLineRow => ({
      id: UUID(),
      feePlanId: planId,
      sortOrder,
      chargeHeadId: head.id,
      kind: 'fixed',
      amountMinor: amount,
      ratePerUnitMinor: null,
      rateUom: null,
      unitTypeId: null,
      deletedAt: null,
    });
    // M2: one live fixed line per head, so the second line names a second head.
    const second = headOf({ name: 'Second Head', allocationPriority: 2 }, w.tenant, p);
    await w.deps.uow.run(scope, (tx) => tx.chargeHeads.insert(second, null));
    await w.deps.uow.run(scope, (tx) =>
      tx.feePlans.insert(plan, [{ ...line(2, 200n), chargeHeadId: second.id }, line(1, 100n)], null),
    );
    const read = await w.deps.uow.run(scope, (tx) => tx.feePlans.linesOf([planId]));
    expect(read.get(planId)?.map((l) => [l.sortOrder, l.amountMinor])).toEqual([
      [1, 100n],
      [2, 200n],
    ]);
    const replaced = await w.deps.uow.run(scope, (tx) =>
      tx.feePlans.update({ ...plan, version: 2 }, 1, [line(1, 999n)], null),
    );
    expect(replaced).toBe(true);
    const after = await w.deps.uow.run(scope, (tx) => tx.feePlans.linesOf([planId]));
    expect(after.get(planId)?.map((l) => l.amountMinor)).toEqual([999n]);
    const stored = await db.superPool.query<{ live: number; dead: number }>(
      `SELECT (count(*) FILTER (WHERE deleted_at IS NULL))::int AS live, (count(*) FILTER (WHERE deleted_at IS NOT NULL))::int AS dead
         FROM receivables.fee_plan_line WHERE fee_plan_id = $1`,
      [planId],
    );
    expect(stored.rows[0]).toEqual({ live: 1, dead: 2 });
  });

  it('BIL-02: a plan name is found live and ignoring case; a stale plan update changes nothing', async () => {
    const w = makeWorld(db, '2026-11-22T15:00:00');
    const p = w.property();
    const scope = { tenantId: w.tenant, propertyId: p, userId: w.admin.userId };
    const plan: FeePlanRow = {
      id: UUID(),
      tenantId: w.tenant,
      propertyId: p,
      name: 'Club Membership',
      cycle: 'yearly',
      version: 1,
      deletedAt: null,
    };
    await w.deps.uow.run(scope, (tx) => tx.feePlans.insert(plan, [], null));
    expect((await w.deps.uow.run(scope, (tx) => tx.feePlans.findLiveByName('CLUB membership')))?.id).toBe(plan.id);
    expect(
      await w.deps.uow.run(scope, (tx) => tx.feePlans.update({ ...plan, name: 'X', version: 2 }, 5, null, null)),
    ).toBe(false);
  });

  it('BIL-03: an assignment is found by its target, listed while live, and soft-deleted (the row stays)', async () => {
    const w = makeWorld(db, '2026-11-22T15:00:00');
    const p = w.property();
    const scope = { tenantId: w.tenant, propertyId: p, userId: w.admin.userId };
    const planId = UUID();
    await w.deps.uow.run(scope, (tx) =>
      tx.feePlans.insert(
        { id: planId, tenantId: w.tenant, propertyId: p, name: 'Plan', cycle: 'monthly', version: 1, deletedAt: null },
        [],
        null,
      ),
    );
    const target = UUID();
    const row: AssignmentRow = {
      id: UUID(),
      tenantId: w.tenant,
      propertyId: p,
      feePlanId: planId,
      targetType: 'unit',
      targetId: target,
      version: 1,
      deletedAt: null,
    };
    await w.deps.uow.run(scope, (tx) => tx.assignments.insert(row, null));
    expect((await w.deps.uow.run(scope, (tx) => tx.assignments.findLiveByTarget('unit', target)))?.id).toBe(row.id);
    expect(await w.deps.uow.run(scope, (tx) => tx.assignments.softDelete(row.id, null))).toBe(true);
    expect(await w.deps.uow.run(scope, (tx) => tx.assignments.findLiveByTarget('unit', target))).toBeNull();
    expect(await w.deps.uow.run(scope, (tx) => tx.assignments.listLive())).toEqual([]);
    const kept = await db.superPool.query<{ version: number; deleted: boolean }>(
      `SELECT version, deleted_at IS NOT NULL AS deleted FROM receivables.fee_plan_assignment WHERE id = $1`,
      [row.id],
    );
    expect(kept.rows[0]).toEqual({ version: 2, deleted: true });
  });
});

describe('I4 slice 4 fix pass: the database holds the rules the domain holds (M1, M2, M3, m10)', () => {
  it('M1: the HSN/SAC of a head is digits only, 2 to 8; a letter code is 23514 and a 2-digit code passes', async () => {
    const tenant = UUID();
    const p = UUID();
    const insert = (hsn: string) =>
      asApp(tenant, p, (c) =>
        c.query(
          `INSERT INTO receivables.charge_head (id, tenant_id, property_id, name, tax_rate_bp, hsn_sac, allocation_priority, version)
           VALUES ($1, $2, $3, $4, 0, $5, $6, 1)`,
          [UUID(), tenant, p, `Head ${hsn}`, hsn, Math.floor(Math.random() * 900) + 1],
        ),
      );
    expect(await stateOf(insert('AB1234'))).toBe('23514');
    expect(await stateOf(insert('12'))).toBeNull();
  });

  it('M2: a fixed line is one per (plan, head); a per-area line is one per unit of measure; a per-unit-type line is one per type', async () => {
    const tenant = UUID();
    const p = UUID();
    const plan = UUID();
    const head = UUID();
    await asApp(tenant, p, async (c) => {
      await c.query(
        `INSERT INTO receivables.charge_head (id, tenant_id, property_id, name, tax_rate_bp, allocation_priority, version) VALUES ($1, $2, $3, 'H', 0, 1, 1)`,
        [head, tenant, p],
      );
      await c.query(
        `INSERT INTO receivables.fee_plan (id, tenant_id, property_id, name, cycle, version) VALUES ($1, $2, $3, 'P', 'monthly', 1)`,
        [plan, tenant, p],
      );
    });
    let order = 0;
    const line = (kind: string, amount: number | null, rate: number | null, uom: string | null, type: string | null) =>
      asApp(tenant, p, (c) =>
        c.query(
          `INSERT INTO receivables.fee_plan_line (id, tenant_id, property_id, fee_plan_id, sort_order, charge_head_id, kind,
                                                  amount_minor, rate_per_unit_minor, rate_uom, unit_type_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          [UUID(), tenant, p, plan, ++order, head, kind, amount, rate, uom, type],
        ),
      );
    expect(await stateOf(line('fixed', 100, null, null, null))).toBeNull();
    expect(await stateOf(line('fixed', 200, null, null, null))).toBe('23505');
    expect(await stateOf(line('per_area', null, 350, 'sqft', null))).toBeNull();
    expect(await stateOf(line('per_area', null, 350, 'sqft', null))).toBe('23505');
    expect(await stateOf(line('per_area', null, 350, 'sqm', null))).toBeNull();
    const type = UUID();
    expect(await stateOf(line('per_unit_type', 100, null, null, type))).toBeNull();
    expect(await stateOf(line('per_unit_type', 200, null, null, type))).toBe('23505');
    expect(await stateOf(line('per_unit_type', 300, null, null, UUID()))).toBeNull();
  });

  it('M3: a plan amount or rate is above zero in the database too (23514 at zero)', async () => {
    const tenant = UUID();
    const p = UUID();
    const plan = UUID();
    const head = UUID();
    await asApp(tenant, p, async (c) => {
      await c.query(
        `INSERT INTO receivables.charge_head (id, tenant_id, property_id, name, tax_rate_bp, allocation_priority, version) VALUES ($1, $2, $3, 'Z', 0, 1, 1)`,
        [head, tenant, p],
      );
      await c.query(
        `INSERT INTO receivables.fee_plan (id, tenant_id, property_id, name, cycle, version) VALUES ($1, $2, $3, 'Zp', 'monthly', 1)`,
        [plan, tenant, p],
      );
    });
    const zero = await stateOf(
      asApp(tenant, p, (c) =>
        c.query(
          `INSERT INTO receivables.fee_plan_line (id, tenant_id, property_id, fee_plan_id, sort_order, charge_head_id, kind, amount_minor)
           VALUES ($1, $2, $3, $4, 1, $5, 'fixed', 0)`,
          [UUID(), tenant, p, plan, head],
        ),
      ),
    );
    expect(zero).toBe('23514');
  });

  it('m10: the lookup indexes of the assignment and line tables exist', async () => {
    const { rows } = await db.superPool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE schemaname = 'receivables' AND tablename IN ('fee_plan_assignment', 'fee_plan_line')`,
    );
    const names = rows.map((r) => r.indexname);
    expect(names).toContain('fee_plan_assignment_by_plan');
    expect(names).toContain('fee_plan_line_by_head');
  });

  it('M1 / mapping: a check failure on an invoice line is a stable 4xx envelope, never a storage failure (500)', async () => {
    const { mapSqlErrorForTest } = await import('../src/unit-of-work');
    let thrown: unknown = null;
    try {
      mapSqlErrorForTest({ code: '23514', constraint: 'invoice_line_hsn_sac_check', message: 'violates check' });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).not.toBeNull();
    expect(String((thrown as Error).message ?? '')).not.toMatch(/storage failure/);
  });
});
