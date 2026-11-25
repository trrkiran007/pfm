import { describe, expect, it } from 'vitest';
import { createTenancyQueries } from './queries';
import type { TenancyTx, TenancyUnitOfWork } from './ports';

/**
 * I4 slice 4 (BIL-01): the billing profile is the published read that receivables copies the template's default charge
 * heads from at the first billing setup. It answers the template of the property; it never invents a default.
 */
const TENANT = '0195f3a0-0000-7000-8000-0000000000a1';
const PROPERTY = '0195f3a0-0000-7000-8000-0000000000a2';
const UNKNOWN = '0195f3a0-0000-7000-8000-0000000000a3';

function uowWith(templates: { code: string; settings: { defaultChargeHeads?: unknown } }[]): TenancyUnitOfWork {
  const tx = {
    properties: {
      get: async (id: string) =>
        id === PROPERTY ? { id, timezone: 'Asia/Kolkata', type: 'APARTMENT', tenantId: TENANT } : null,
    },
    catalog: { templates: async () => templates },
  } as unknown as TenancyTx;
  return { run: async (_scope, fn) => fn(tx) };
}

describe('BIL-01 the billing profile publishes the template charge heads of the property', () => {
  it('BIL-01: the template heads come back in template order, with rate and tax code', async () => {
    const q = createTenancyQueries(
      uowWith([
        {
          code: 'APARTMENT',
          settings: {
            defaultChargeHeads: [
              { name: 'Maintenance', taxRateBp: 1800, taxCode: null },
              { name: 'Sinking Fund', taxRateBp: 0, taxCode: '997212' },
            ],
          },
        },
      ]),
    );
    expect(await q.getBillingProfile(TENANT, PROPERTY)).toEqual({
      timezone: 'Asia/Kolkata',
      defaultChargeHeads: [
        { name: 'Maintenance', taxRateBp: 1800, taxCode: null },
        { name: 'Sinking Fund', taxRateBp: 0, taxCode: '997212' },
      ],
    });
  });

  it('BIL-01: a template without charge-head defaults gives an empty list, never invented defaults', async () => {
    const q = createTenancyQueries(uowWith([{ code: 'APARTMENT', settings: {} }]));
    expect((await q.getBillingProfile(TENANT, PROPERTY))?.defaultChargeHeads).toEqual([]);
  });

  it('BIL-01: an unknown property has no billing profile', async () => {
    const q = createTenancyQueries(uowWith([]));
    expect(await q.getBillingProfile(TENANT, UNKNOWN)).toBeNull();
  });
});
