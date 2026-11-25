import { describe, expect, it } from 'vitest';
import type { ReceivablesDeps } from './ports';
import { UnitInvoiceQuery } from './unit-invoices';

/**
 * PRP-07: the unit detail's invoices come from one batched read of receivables (no N+1), a draft is never listed, the
 * overdue flag follows BR-BIL-06 in the property's timezone, and the read is scoped to the tenant and property asked.
 */
const TENANT = '0196f3a0-0000-7aaa-8bbb-0000000000a1';
const PROPERTY = '0196f3a0-0000-7aaa-8bbb-0000000000b1';
const U1 = '0196f3a0-0000-7aaa-8bbb-000000000011';
const U2 = '0196f3a0-0000-7aaa-8bbb-000000000012';

function row(id: string, over: Record<string, unknown>) {
  return {
    id,
    number: 'INV/2026-27/000001',
    status: 'posted',
    issueDate: '2026-11-01',
    dueDate: '2026-11-15',
    totalMinor: 118000n,
    amountPaidMinor: 0n,
    ...over,
  };
}

function fakeDeps(now: Date) {
  const calls: { unitIds: readonly string[] }[] = [];
  const scopes: unknown[] = [];
  const stored = [
    { unitId: U1, row: row('0196f3a0-0000-7aaa-8bbb-0000000000i1', {}) },
    {
      unitId: U2,
      row: row('0196f3a0-0000-7aaa-8bbb-0000000000i2', { status: 'partially_paid', dueDate: '2026-11-30' }),
    },
    { unitId: U1, row: row('0196f3a0-0000-7aaa-8bbb-0000000000i3', { status: 'paid', dueDate: '2026-10-01' }) },
  ];
  const deps = {
    clock: { now: () => now },
    properties: { find: async () => ({ timezone: 'Asia/Kolkata', archived: false }) },
    uow: {
      run: async (scope: unknown, fn: (tx: unknown) => Promise<unknown>) => {
        scopes.push(scope);
        return fn({
          invoices: {
            ofUnits: async (unitIds: readonly string[]) => {
              calls.push({ unitIds });
              return stored.filter((s) => unitIds.includes(s.unitId));
            },
          },
        });
      },
    },
  } as unknown as ReceivablesDeps;
  return { deps, calls, scopes };
}

describe('PRP-07 unit invoices read by the registry through one published query', () => {
  it('PRP-07: several units are read in one batched call, and the answer carries each unit id', async () => {
    const { deps, calls } = fakeDeps(new Date('2026-11-24T06:00:00Z'));
    const out = await new UnitInvoiceQuery(deps).invoicesOfUnits(TENANT, PROPERTY, [U1, U2]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.unitIds).toEqual([U1, U2]);
    expect(out.map((i) => i.unitId)).toEqual([U1, U2, U1]);
  });

  it('PRP-07 / BR-BIL-06: a posted invoice past its due date is overdue; a paid one is not', async () => {
    const { deps } = fakeDeps(new Date('2026-11-24T06:00:00Z'));
    const out = await new UnitInvoiceQuery(deps).invoicesOfUnits(TENANT, PROPERTY, [U1, U2]);
    const byId = Object.fromEntries(out.map((i) => [i.id, i]));
    expect(byId['0196f3a0-0000-7aaa-8bbb-0000000000i1']!.isOverdue).toBe(true);
    expect(byId['0196f3a0-0000-7aaa-8bbb-0000000000i2']!.isOverdue).toBe(false);
    expect(byId['0196f3a0-0000-7aaa-8bbb-0000000000i3']!.isOverdue).toBe(false);
  });

  it('PRP-07 / BR-MNY-01: amounts are integer paise and the read is scoped to the tenant and property asked', async () => {
    const { deps, scopes } = fakeDeps(new Date('2026-11-24T06:00:00Z'));
    const out = await new UnitInvoiceQuery(deps).invoicesOfUnits(TENANT, PROPERTY, [U1]);
    expect(out[0]).toMatchObject({ totalMinor: 118000, amountPaidMinor: 0 });
    expect(scopes).toEqual([{ tenantId: TENANT, propertyId: PROPERTY, userId: null }]);
  });

  it('PRP-07: no unit ids means no read at all', async () => {
    const { deps, calls } = fakeDeps(new Date('2026-11-24T06:00:00Z'));
    expect(await new UnitInvoiceQuery(deps).invoicesOfUnits(TENANT, PROPERTY, [])).toEqual([]);
    expect(calls).toHaveLength(0);
  });
});
