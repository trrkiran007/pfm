import { describe, expect, it } from 'vitest';
import { createTenancyQueries } from './queries';
import type { TenancyTx, TenancyUnitOfWork } from './ports';

/**
 * I5 slice 6 (RCT-03, RCT-05, OQ-108): two published reads receivables needs for receipts: the property's address (printed on
 * every receipt, RCT-03) and the notification channels the tenant's plan enables (RCT-05: the receipt goes out on them; none
 * enabled is `skipped_no_channel`, OQ-108). Read-only; synthetic values.
 */
const TENANT = '0195f3a0-0000-7000-8000-0000000000b1';
const PROPERTY = '0195f3a0-0000-7000-8000-0000000000b2';
const PLAN = '0195f3a0-0000-7000-8000-0000000000b3';
const ADDRESS = {
  line1: '1 Synthetic Road',
  line2: null,
  city: 'Hyderabad',
  state: 'Telangana',
  postalCode: '500001',
  country: 'IN',
};

function uow(channels: readonly string[] | null): TenancyUnitOfWork {
  const tx = {
    properties: {
      list: async () => ({
        items: [
          {
            id: PROPERTY,
            tenantId: TENANT,
            name: 'Green Meadows',
            type: 'APARTMENT',
            status: 'active',
            timezone: 'Asia/Kolkata',
            address: ADDRESS,
          },
        ],
        nextCursor: null,
      }),
    },
    catalog: {
      templates: async () => [{ code: 'APARTMENT', settings: { hasUnits: true } }],
      plan: async () => (channels === null ? null : { id: PLAN, enabledChannels: channels }),
    },
    tenants: { get: async (id: string) => (id === TENANT ? { id, planId: PLAN } : null) },
  } as unknown as TenancyTx;
  return { run: async (_scope, fn) => fn(tx) };
}

describe('RCT-03 / RCT-05 tenancy publishes the property address and the plan channels', () => {
  it('RCT-03: a property brief carries its address (additive)', async () => {
    const [brief] = await createTenancyQueries(uow([])).getProperties(TENANT, [PROPERTY]);
    expect(brief).toMatchObject({ id: PROPERTY, name: 'Green Meadows', address: ADDRESS });
  });

  it('RCT-05 / OQ-108: the enabled channels are the plan’s, in plan order; an unknown tenant or plan has none', async () => {
    expect(await createTenancyQueries(uow(['in_app', 'email', 'whatsapp'])).getEnabledChannels(TENANT)).toEqual([
      'in_app',
      'email',
      'whatsapp',
    ]);
    expect(await createTenancyQueries(uow(null)).getEnabledChannels(TENANT)).toEqual([]);
    expect(await createTenancyQueries(uow(['email'])).getEnabledChannels(PROPERTY)).toEqual([]);
  });
});
