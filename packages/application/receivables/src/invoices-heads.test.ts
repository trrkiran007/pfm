import { describe, expect, it } from 'vitest';
import type { ChargeHeadRow, ReceivablesTx } from './ports';
import { chargeHeadLines } from './invoices';

/** m-d: the charge heads of a request are read once, not once per line (CLAUDE.md section 4, batch loading). */
const head = (id: string, name: string, taxRateBp: number): ChargeHeadRow =>
  ({
    id,
    name,
    taxRateBp,
    hsnSac: '998313',
    ledgerCode: '4100',
    allocationPriority: 1,
    deletedAt: null,
  }) as unknown as ChargeHeadRow;

const H1 = '0195f3a0-0000-7000-8000-0000000000c1';
const H2 = '0195f3a0-0000-7000-8000-0000000000c2';

function countingHeads(rows: ChargeHeadRow[]) {
  const calls = { get: 0, listLive: 0 };
  const heads = {
    get: async (id: string) => {
      calls.get += 1;
      return rows.find((r) => r.id === id) ?? null;
    },
    listLive: async () => {
      calls.listLive += 1;
      return rows;
    },
  } as unknown as ReceivablesTx['chargeHeads'];
  return { heads, calls };
}

describe('m-d charge head lines of an invoice request', () => {
  it('m-d: three head lines are resolved from one listing with no per-line read', async () => {
    const { heads, calls } = countingHeads([head(H1, 'Maintenance', 1800), head(H2, 'Parking', 0)]);
    const resolved = await chargeHeadLines(heads, [
      { chargeHeadId: H1, description: null, amountMinor: 100000n },
      { chargeHeadId: H2, description: 'Bay 4', amountMinor: 20000n },
      { chargeHeadId: H1, description: 'Again', amountMinor: 5000n },
    ]);
    expect(calls.get).toBe(0);
    expect(calls.listLive).toBe(1);
    expect(resolved.map((l) => [l.chargeHeadId, l.description, l.taxRateBp, l.amountMinor])).toEqual([
      [H1, 'Maintenance', 1800n, 100000n],
      [H2, 'Bay 4', 0n, 20000n],
      [H1, 'Again', 1800n, 5000n],
    ]);
  });

  it('m-d: a request with no head line reads no heads at all', async () => {
    const { heads, calls } = countingHeads([]);
    const resolved = await chargeHeadLines(heads, [
      {
        description: 'Legacy',
        hsnSac: '998313',
        taxRateBp: 1800n,
        amountMinor: 1000n,
        ledgerCode: null,
        allocationPriority: null,
        chargeHeadId: H1,
      },
    ]);
    expect(calls.get + calls.listLive).toBe(0);
    expect(resolved).toHaveLength(1);
  });

  it('m-d: a head that is not live refuses with VALIDATION_FAILED at its line, as before', async () => {
    const { heads } = countingHeads([head(H1, 'Maintenance', 1800)]);
    await expect(
      chargeHeadLines(heads, [
        { chargeHeadId: H1, description: null, amountMinor: 100n },
        { chargeHeadId: H2, description: null, amountMinor: 100n },
      ]),
    ).rejects.toMatchObject({
      error: {
        code: 'VALIDATION_FAILED',
        details: [{ field: 'lines[1].chargeHeadId', message: 'must name a charge head of this property' }],
      },
    });
  });
});
