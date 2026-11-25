import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { makeProperty, sql } from './support/receivables-s2';
import { buildWorld, type World } from './support/world';

/**
 * I4 slice 5 (R2, OQ-64): the published query of billable members is tenant and property isolated (NFR-08, ADR-0004), and
 * answers only the members that are not archived. Read through the composed services, on the real PostgreSQL.
 */
let h: Harness;
let w: World;

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
}, 300_000);
afterAll(async () => {
  await h?.close();
});

describe('R2 (OQ-64, NFR-08): getBillableMembers lists the members of the property that are not archived', () => {
  it('R2: other properties, other tenants and archived members are never listed', async () => {
    const a = w.alpha;
    const b = w.beta;
    const p1 = await makeProperty(h, a.admin.accessToken, `R2 ${h.ids.next().slice(-6)}`);
    const p2 = await makeProperty(h, a.admin.accessToken, `R2b ${h.ids.next().slice(-6)}`);
    const pb = await makeProperty(h, b.admin.accessToken, `R2c ${h.ids.next().slice(-6)}`);
    const insert = (tenant: string, property: string, name: string, status: string) =>
      sql(
        h,
        `INSERT INTO residency.member (id, tenant_id, property_id, name, email, status) VALUES ($1,$2,$3,$4,$5,$6)`,
        [h.ids.next(), tenant, property, name, `${h.ids.next()}@example.test`, status],
      );
    await insert(a.tenantId, p1.id, 'R2 Active', 'active');
    await insert(a.tenantId, p1.id, 'R2 Invited', 'invited');
    await insert(a.tenantId, p1.id, 'R2 Archived', 'archived');
    await insert(a.tenantId, p2.id, 'R2 Other Property', 'active');
    await insert(b.tenantId, pb.id, 'R2 Other Tenant', 'active');
    const queries = h.built.services.residencyQueries;
    const mine = await queries.getBillableMembers(a.tenantId, p1.id);
    expect(mine.map((m) => m.name).sort()).toEqual(['R2 Active', 'R2 Invited']);
    expect(await queries.getBillableMembers(a.tenantId, pb.id)).toEqual([]);
    expect(await queries.getBillableMembers(b.tenantId, p1.id)).toEqual([]);
  });
});
