import { createResidencyAudienceQueries } from '@propsquare/application-residency';
import { UuidV7Generator } from '@propsquare/platform';
import { FixedClock } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgResidencyUnitOfWork } from '../src';
import { startDb, type TestDb } from './support/db';

/**
 * I7 slice 7 fix pass (COM-04, owner ruling R50 m3, OQ-429): Residency's published audience reads on PostgreSQL. Each page is one
 * keyset read of member ids (`id > $after ORDER BY id LIMIT`), no PII column; archived members never; occupancies active on the
 * property day; another property or tenant never (the store filters, and RLS backs it). The CT defence-in-depth case (a store
 * answering wider than its scope) is here, at the store, since the application no longer filters rows. Synthetic data only.
 */
let db: TestDb;
const ids = new UuidV7Generator();
const clock = new FixedClock(new Date('2026-12-14T20:00:00Z'));
const log: string[] = [];

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

type Method = (...args: unknown[]) => unknown;
function recordingPool<T extends object>(pool: T): T {
  const wrapClient = (client: object): object =>
    new Proxy(client, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target);
        if (prop === 'query' && typeof v === 'function')
          return (...args: unknown[]) => {
            const first = args[0];
            log.push(typeof first === 'string' ? first : String((first as { text?: unknown }).text ?? ''));
            return (v as Method).apply(target, args);
          };
        return typeof v === 'function' ? (v as Method).bind(target) : v;
      },
    });
  return new Proxy(pool, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target);
      if (prop === 'connect' && typeof v === 'function')
        return async (...args: unknown[]) => wrapClient((await (v as Method).apply(target, args)) as object);
      return typeof v === 'function' ? (v as Method).bind(target) : v;
    },
  });
}

let seq = 0;
async function member(tenant: string, property: string, status = 'active'): Promise<string> {
  const id = ids.next();
  await db.superPool.query(
    `INSERT INTO residency.member (id, tenant_id, property_id, name, mobile, preferred_language, status, version)
     VALUES ($1, $2, $3, 'Audience Member', $4, 'en', $5, 1)`,
    [id, tenant, property, `+9197${String(++seq).padStart(8, '0')}`, status],
  );
  return id;
}
async function occupancy(
  tenant: string,
  property: string,
  memberId: string,
  unitId: string,
  type: string,
  start: string,
  end: string | null = null,
) {
  await db.superPool.query(
    `INSERT INTO residency.occupancy (id, tenant_id, property_id, unit_id, member_id, type, start_date, end_date)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [ids.next(), tenant, property, unitId, memberId, type, start, end],
  );
}

const queries = () =>
  createResidencyAudienceQueries(
    new PgResidencyUnitOfWork({ pool: recordingPool(db.appPool), kek: Buffer.alloc(32, 3), ids, clock }),
    { timezones: async (_t, list) => new Map(list.map((p) => [p, 'Asia/Kolkata'] as const)) },
  );

describe('R50 m3 / OQ-429 the audience keyset read on PostgreSQL', () => {
  it('R50 m3 @isolation: the property: its members not archived, ascending, paged by id; ids only (no PII column read)', async () => {
    const [tenant, other, property, elsewhere] = [ids.next(), ids.next(), ids.next(), ids.next()];
    const mine = [
      await member(tenant, property),
      await member(tenant, property, 'invited'),
      await member(tenant, property),
    ];
    await member(tenant, property, 'archived');
    await member(tenant, elsewhere);
    await member(other, property);
    const q = queries();
    const ask = (after: string | null, limit: number) =>
      q.audienceMemberIds({
        tenantId: tenant,
        propertyId: property,
        asOf: clock.now(),
        filter: { kind: 'property' },
        after,
        limit,
      });
    log.length = 0;
    const p1 = await ask(null, 2);
    expect(p1).toEqual({ items: [...mine].sort().slice(0, 2), next: [...mine].sort()[1] });
    const p2 = await ask(p1.next, 2);
    expect(p2).toEqual({ items: [...mine].sort().slice(2), next: null });
    const reads = log.filter((s) => /residency\.|"member"|"occupancy"/.test(s));
    expect(reads.length).toBeGreaterThan(0);
    for (const s of reads) {
      expect(s).not.toMatch(/\bname\b|\bmobile\b|\bemail\b/);
      expect(s).toMatch(/limit/i);
    }
  });

  it('R50 m3 / BR-MNY-06: units and occupancy types: occupancies active on the property day, of this property only, archived never', async () => {
    const [tenant, property, elsewhere] = [ids.next(), ids.next(), ids.next()];
    const [u1, u2, u3] = [ids.next(), ids.next(), ids.next()];
    const owner = await member(tenant, property);
    const starts = await member(tenant, property);
    const ended = await member(tenant, property);
    const archived = await member(tenant, property, 'archived');
    const stray = await member(tenant, property);
    // 20:00 UTC on the 14th is the 15th in IST.
    await occupancy(tenant, property, owner, u1, 'owner', '2026-01-01');
    await occupancy(tenant, property, starts, u2, 'lessee', '2026-12-15');
    await occupancy(tenant, property, ended, u3, 'owner', '2025-01-01', '2026-12-15');
    await occupancy(tenant, property, archived, u1, 'family', '2026-01-01');
    // A member of this property whose occupancy row is stamped with another property: never in this property's audience.
    await occupancy(tenant, elsewhere, stray, u1, 'owner', '2026-01-01');
    const q = queries();
    const ask = (filter: Parameters<typeof q.audienceMemberIds>[0]['filter']) =>
      q.audienceMemberIds({
        tenantId: tenant,
        propertyId: property,
        asOf: clock.now(),
        filter,
        after: null,
        limit: 100,
      });
    expect((await ask({ kind: 'units', unitIds: [u1, u2, u3] })).items).toEqual([owner, starts].sort());
    expect((await ask({ kind: 'occupancy_types', occupancyTypes: ['owner'] })).items).toEqual([owner]);
    expect((await ask({ kind: 'occupancy_types', occupancyTypes: ['family', 'lessee'] })).items).toEqual([starts]);
    expect(
      await q.activeMemberIds({ tenantId: tenant, propertyId: property, memberIds: [archived, stray, owner, owner] }),
    ).toEqual([owner, stray].sort());
    expect(await q.activeMemberIds({ tenantId: ids.next(), propertyId: property, memberIds: [owner] })).toEqual([]);
  });
});
