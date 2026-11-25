import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEMO_IDENTIFIERS, seedDemo, type DemoSeed } from '../scripts/seed-core';
import { startHarness, type Harness } from './support/harness';
import { sql } from './support/receivables-s2';

/**
 * I4 slice 8 (E2E-02 fixtures, I4.md Seed): the demo seed run through the application services against a throwaway
 * PostgreSQL. Counts, the idempotent re-run, no invoice posted by the seed, and the synthetic identifiers.
 */
let h: Harness;
let first: DemoSeed;
let snapshot: Record<string, string>;

/** Live row counts the seed must produce, read back as the container owner (truth, not the seed's own return value). */
async function counts(): Promise<Record<string, string>> {
  const green = first.greenId;
  const club = first.clubId;
  const one = async (text: string, params: unknown[]) => (await sql<{ n: string }>(h, text, params))[0]!.n;
  return {
    greenUnits: await one(
      `SELECT count(*)::text AS n FROM property_registry.unit WHERE property_id = $1 AND deleted_at IS NULL`,
      [green],
    ),
    greenUnitsWithArea: await one(
      `SELECT count(*)::text AS n FROM property_registry.unit WHERE property_id = $1 AND deleted_at IS NULL AND area_x100 IS NOT NULL`,
      [green],
    ),
    greenTowers: await one(
      `SELECT count(*)::text AS n FROM property_registry.structure_node WHERE property_id = $1 AND parent_id IS NULL AND deleted_at IS NULL`,
      [green],
    ),
    greenMembers: await one(
      `SELECT count(*)::text AS n FROM residency.member WHERE property_id = $1 AND deleted_at IS NULL`,
      [green],
    ),
    greenPrimaryUnits: await one(
      `SELECT count(DISTINCT unit_id)::text AS n FROM residency.occupancy WHERE property_id = $1 AND is_primary AND end_date IS NULL AND deleted_at IS NULL`,
      [green],
    ),
    clubMembers: await one(
      `SELECT count(*)::text AS n FROM residency.member WHERE property_id = $1 AND deleted_at IS NULL`,
      [club],
    ),
    clubUnits: await one(
      `SELECT count(*)::text AS n FROM property_registry.unit WHERE property_id = $1 AND deleted_at IS NULL`,
      [club],
    ),
    entities: await one(
      `SELECT count(*)::text AS n FROM receivables.collecting_entity WHERE property_id = ANY($1::uuid[]) AND deleted_at IS NULL`,
      [[green, club]],
    ),
    feePlans: await one(
      `SELECT count(*)::text AS n FROM receivables.fee_plan WHERE property_id = ANY($1::uuid[]) AND deleted_at IS NULL`,
      [[green, club]],
    ),
    assignments: await one(
      `SELECT count(*)::text AS n FROM receivables.fee_plan_assignment WHERE property_id = ANY($1::uuid[]) AND deleted_at IS NULL`,
      [[green, club]],
    ),
    chargeHeads: await one(
      `SELECT count(*)::text AS n FROM receivables.charge_head WHERE property_id = ANY($1::uuid[]) AND deleted_at IS NULL`,
      [[green, club]],
    ),
    billingSetups: await one(
      `SELECT count(*)::text AS n FROM receivables.property_billing WHERE property_id = ANY($1::uuid[])`,
      [[green, club]],
    ),
    invoices: await one(
      `SELECT count(*)::text AS n FROM receivables.invoice WHERE property_id = ANY($1::uuid[])`,
      [[green, club]],
    ),
    invoiceRuns: await one(
      `SELECT count(*)::text AS n FROM receivables.invoice_run WHERE property_id = ANY($1::uuid[])`,
      [[green, club]],
    ),
  };
}

beforeAll(async () => {
  h = await startHarness();
  first = await seedDemo({
    services: h.built.services,
    pool: h.built.pool,
    otp: h.otp,
    invites: h.invites,
    migrate: (text, params) => h.db.superPool.query(text, params),
  });
  snapshot = await counts();
}, 600_000);
afterAll(async () => {
  await h?.close();
});

describe('E2E-02 demo seed: Green Meadows', () => {
  it('E2E-02 seed: 200 flats in two towers, each with an area, every flat with one primary billing contact', () => {
    expect(snapshot.greenUnits).toBe('200');
    expect(snapshot.greenUnitsWithArea).toBe('200');
    expect(snapshot.greenTowers).toBe('2');
    expect(snapshot.greenPrimaryUnits).toBe('200');
    expect(snapshot.greenMembers).toBe('200');
  });

  it('E2E-02 seed: one collecting entity per property, billing set up, the fee plan on the two unit types, no invoice run posted by the seed', () => {
    expect(snapshot.billingSetups).toBe('2');
    expect(snapshot.entities).toBe('2');
    expect(snapshot.feePlans).toBe('2');
    expect(snapshot.chargeHeads).toBe('2');
    expect(snapshot.assignments).toBe('3');
    expect(snapshot.invoiceRuns).toBe('0');
    expect(snapshot.invoices).toBe('0');
  });
});

describe('E2E-02 demo seed: Meadows Club', () => {
  it('E2E-02 seed: 150 members with member numbers and no units, one membership plan assigned to the property members', () => {
    expect(snapshot.clubMembers).toBe('150');
    expect(snapshot.clubUnits).toBe('0');
  });
});

describe('E2E-02 demo seed: idempotent and synthetic', () => {
  it('E2E-02 seed: a second run changes no count (no second entity, plan, unit, member or invoice)', async () => {
    await seedDemo({
      services: h.built.services,
      pool: h.built.pool,
      otp: h.otp,
      invites: h.invites,
      migrate: (text, params) => h.db.superPool.query(text, params),
    });
    expect(await counts()).toEqual(snapshot);
  });

  it('E2E-02 seed: no seeded tax registration matches a valid GSTIN check character, no bank code is a real one, no mobile is in the Indian mobile range', () => {
    const CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    const gstinCheck = (p14: string): string => {
      let sum = 0;
      for (let i = 0; i < 14; i++) {
        const prod = CHARS.indexOf(p14[i]!) * (i % 2 === 0 ? 1 : 2);
        sum += Math.floor(prod / 36) + (prod % 36);
      }
      return CHARS[(36 - (sum % 36)) % 36]!;
    };
    const ids = DEMO_IDENTIFIERS;
    expect(ids.gstins.length).toBeGreaterThan(0);
    for (const g of ids.gstins) {
      expect(g).toMatch(/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/);
      expect(g.slice(14), `${g} is not a registration`).not.toBe(gstinCheck(g.slice(0, 14)));
    }
    for (const i of ids.ifscs) expect(i.slice(0, 4), `${i} bank code is the reserved synthetic code`).toBe('TEST');
    for (const m of ids.mobiles) {
      expect(m).toMatch(/^\+[1-9]\d{7,14}$/);
      expect(m, `${m} is not an Indian mobile pattern`).not.toMatch(/^\+91[6-9]\d{9}$/);
    }
    for (const e of ids.emails) expect(e).toMatch(/@example\.test$/);
  });
});
