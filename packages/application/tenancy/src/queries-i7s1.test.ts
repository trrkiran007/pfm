import { describe, expect, it } from 'vitest';
import { createTenancyQueries } from './queries';
import type { TenancyTx, TenancyUnitOfWork } from './ports';

/**
 * I7 slice 1 (COM-08, ORG-05, ORG-07; ADR-0005): the published read Communications needs for templates: per property its name,
 * status, timezone, the notification types its template copied (COM-08) and its terminology labels (merge fields). Batched by
 * property ids, read-only; synthetic values.
 */
const TENANT = '0195f3a0-0000-7000-8000-0000000000d1';
const P1 = '0195f3a0-0000-7000-8000-0000000000d2';
const P2 = '0195f3a0-0000-7000-8000-0000000000d3';

function uow(calls: unknown[]): TenancyUnitOfWork {
  const property = (id: string, status: string, types: string[]) => ({
    id,
    tenantId: TENANT,
    name: `Property ${id.slice(-2)}`,
    type: 'RESIDENTIAL_COMMUNITY',
    status,
    timezone: 'Asia/Kolkata',
    settings: { notificationTypes: types },
    terminology: { unit: 'Flat', member: 'Resident' },
  });
  const tx = {
    properties: {
      list: async (filter: { ids: readonly string[] | null }) => {
        calls.push(filter.ids);
        return {
          items: [property(P1, 'active', ['invoice_posted', 'announcement']), property(P2, 'archived', [])].filter(
            (p) => (filter.ids ?? []).includes(p.id),
          ),
          nextCursor: null,
        };
      },
    },
  } as unknown as TenancyTx;
  return { run: async (_scope, fn) => fn(tx) };
}

describe('COM-08 tenancy publishes the messaging facts of properties', () => {
  it('COM-08: one read answers each property with its copied notificationTypes, status, timezone and terminology', async () => {
    const calls: unknown[] = [];
    const facts = await createTenancyQueries(uow(calls)).getPropertyMessagingFacts(TENANT, [P1, P2]);
    expect(facts).toEqual([
      {
        id: P1,
        name: 'Property d2',
        status: 'active',
        timezone: 'Asia/Kolkata',
        notificationTypes: ['invoice_posted', 'announcement'],
        terminology: { unit: 'Flat', member: 'Resident' },
      },
      {
        id: P2,
        name: 'Property d3',
        status: 'archived',
        timezone: 'Asia/Kolkata',
        notificationTypes: [],
        terminology: { unit: 'Flat', member: 'Resident' },
      },
    ]);
    expect(calls).toEqual([[P1, P2]]);
  });

  it('COM-08: an empty id list reads nothing', async () => {
    const calls: unknown[] = [];
    expect(await createTenancyQueries(uow(calls)).getPropertyMessagingFacts(TENANT, [])).toEqual([]);
    expect(calls).toEqual([]);
  });
});
