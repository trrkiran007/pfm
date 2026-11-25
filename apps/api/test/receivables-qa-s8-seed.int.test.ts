import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEMO_BANK, seedDemo, type DemoSeed } from '../scripts/seed-core';
import { startHarness, type Harness } from './support/harness';
import { sql } from './support/receivables-s2';

/**
 * I4 slice 8 contract probes for the demo seed (I4.md Seed, E2E-02 fixtures). Everything is read back from the database as
 * the container owner and compared with the counts and rules written in I4.md and the task, not with the seed's own return
 * value or its DEMO_IDENTIFIERS export (an independent check of what is stored).
 */
let h: Harness;
let seed: DemoSeed;

const run = () =>
  seedDemo({
    services: h.built.services,
    pool: h.built.pool,
    otp: h.otp,
    invites: h.invites,
    migrate: (text, params) => h.db.superPool.query(text, params),
  });

/** Row counts of every table the seed writes to, for the idempotency comparison (outbox and audit grow by design and are excluded). */
async function fingerprint(): Promise<Record<string, string>> {
  const tables = [
    'tenancy.tenant',
    'tenancy.property',
    'identity."user"',
    'identity.role_assignment',
    'identity.platform_admin',
    'property_registry.structure_node',
    'property_registry.unit_type',
    'property_registry.unit',
    'residency.member',
    'residency.occupancy',
    'receivables.collecting_entity',
    'receivables.charge_head',
    'receivables.fee_plan',
    'receivables.fee_plan_line',
    'receivables.fee_plan_assignment',
    'receivables.property_billing',
    'receivables.invoice',
    'receivables.invoice_run',
    'receivables.billable_account',
    'receivables.ledger_entry',
    'receivables.number_series',
    'bookings.amenity',
    'bookings.amenity_blackout',
  ];
  const out: Record<string, string> = {};
  for (const t of tables) out[t] = (await sql<{ n: string }>(h, `SELECT count(*)::text AS n FROM ${t}`))[0]!.n;
  return out;
}

beforeAll(async () => {
  h = await startHarness();
  seed = await run();
}, 600_000);
afterAll(async () => {
  await h?.close();
});

const one = async (text: string, params: unknown[] = []) => (await sql<{ n: string }>(h, text, params))[0]!.n;

describe('E2E-02 seed contract: counts', () => {
  it('E2E-02 seed: Green Meadows has exactly 200 live flats, 100 in each of two towers, all with a positive area, in 2 unit types', async () => {
    expect(
      await one(
        `SELECT count(*)::text AS n FROM property_registry.unit WHERE property_id = $1 AND deleted_at IS NULL`,
        [seed.greenId],
      ),
    ).toBe('200');
    const perTower = await sql<{ name: string; n: string }>(
      h,
      `SELECT t.name, count(u.id)::text AS n
         FROM property_registry.structure_node t
         JOIN property_registry.unit u ON u.structure_node_id = t.id AND u.deleted_at IS NULL
        WHERE t.property_id = $1 AND t.parent_id IS NULL AND t.deleted_at IS NULL GROUP BY t.name ORDER BY t.name`,
      [seed.greenId],
    );
    expect(perTower).toEqual([
      { name: 'Tower A', n: '100' },
      { name: 'Tower B', n: '100' },
    ]);
    expect(
      await one(
        `SELECT count(*)::text AS n FROM property_registry.unit WHERE property_id = $1 AND deleted_at IS NULL AND (area_x100 IS NULL OR area_x100 <= 0)`,
        [seed.greenId],
      ),
    ).toBe('0');
    // Two flat types: 1,050 and 1,450 sq ft (area stored times 100).
    const areas = await sql<{ a: string; n: string }>(
      h,
      `SELECT area_x100::text AS a, count(*)::text AS n FROM property_registry.unit WHERE property_id = $1 AND deleted_at IS NULL GROUP BY area_x100 ORDER BY area_x100`,
      [seed.greenId],
    );
    expect(areas).toEqual([
      { a: '105000', n: '120' },
      { a: '145000', n: '80' },
    ]);
  });

  it('E2E-02 seed: Meadows Club has 150 members, each with a member number, and no units; two collecting entities; two fee plans; no invoice or run', async () => {
    expect(await one(`SELECT count(*)::text AS n FROM residency.member WHERE property_id = $1`, [seed.clubId])).toBe(
      '150',
    );
    expect(
      await one(`SELECT count(*)::text AS n FROM residency.member WHERE property_id = $1 AND member_no IS NOT NULL`, [
        seed.clubId,
      ]),
    ).toBe('150');
    expect(
      await one(
        `SELECT count(*)::text AS n FROM property_registry.unit WHERE property_id = $1 AND deleted_at IS NULL`,
        [seed.clubId],
      ),
    ).toBe('0');
    const both = [seed.greenId, seed.clubId];
    expect(
      await one(
        `SELECT count(*)::text AS n FROM receivables.collecting_entity WHERE property_id = ANY($1) AND deleted_at IS NULL`,
        [both],
      ),
    ).toBe('2');
    expect(
      await one(
        `SELECT count(DISTINCT property_id)::text AS n FROM receivables.collecting_entity WHERE property_id = ANY($1)`,
        [both],
      ),
    ).toBe('2');
    expect(
      await one(
        `SELECT count(*)::text AS n FROM receivables.fee_plan WHERE property_id = ANY($1) AND deleted_at IS NULL`,
        [both],
      ),
    ).toBe('2');
    expect(await one(`SELECT count(*)::text AS n FROM receivables.invoice`)).toBe('0');
    expect(await one(`SELECT count(*)::text AS n FROM receivables.invoice_run`)).toBe('0');
  });

  it('E2E-02 seed: the Green Meadows plan is a fixed 500.00 line plus a 3.00 per sq ft line on one 18 per cent head; the Club plan is one fixed 2,500.00 line', async () => {
    const lines = await sql<{ prop: string; kind: string; amount: string | null; rate: string | null; tax: number }>(
      h,
      `SELECT p.property_id::text AS prop, l.kind, l.amount_minor::text AS amount, l.rate_per_unit_minor::text AS rate, c.tax_rate_bp AS tax
         FROM receivables.fee_plan p JOIN receivables.fee_plan_line l ON l.fee_plan_id = p.id
         JOIN receivables.charge_head c ON c.id = l.charge_head_id
        WHERE p.property_id = ANY($1) ORDER BY p.property_id, l.kind`,
      [[seed.greenId, seed.clubId]],
    );
    const green = lines.filter((l) => l.prop === seed.greenId);
    const club = lines.filter((l) => l.prop === seed.clubId);
    expect(green).toEqual([
      { prop: seed.greenId, kind: 'fixed', amount: '50000', rate: null, tax: 1800 },
      { prop: seed.greenId, kind: 'per_area', amount: null, rate: '300', tax: 1800 },
    ]);
    expect(club).toEqual([{ prop: seed.clubId, kind: 'fixed', amount: '250000', rate: null, tax: 1800 }]);
  });
});

describe('E2E-02 seed contract: idempotent', () => {
  it('E2E-02 seed: a second and third run change no row count of any table the seed writes, and add no invoice', async () => {
    const before = await fingerprint();
    const again = await run();
    expect(again).toEqual(seed);
    expect(await fingerprint()).toEqual(before);
    await run();
    expect(await fingerprint()).toEqual(before);
  });
});

describe('E2E-02 seed contract: identifiers are visibly fake', () => {
  const CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const check = (g: string): string => {
    let sum = 0;
    for (let i = 0; i < 14; i++) {
      const prod = CHARS.indexOf(g[i]!) * (i % 2 === 0 ? 1 : 2);
      sum += Math.floor(prod / 36) + (prod % 36);
    }
    return CHARS[(36 - (sum % 36)) % 36]!;
  };

  it('E2E-02 seed: the stored GSTINs have the GSTIN shape and a WRONG check character (never a valid registration)', async () => {
    const rows = await sql<{ t: string }>(
      h,
      `SELECT tax_registration AS t FROM receivables.collecting_entity WHERE property_id = ANY($1)`,
      [[seed.greenId, seed.clubId]],
    );
    expect(rows).toHaveLength(2);
    for (const { t } of rows) {
      expect(t).toMatch(/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/);
      expect(t.slice(14), `${t} check character must be wrong`).not.toBe(check(t.slice(0, 14)));
    }
  });

  it('E2E-02 seed: the stored bank account is visibly fake (000... account ending 2333) and the bank code of the seed constants is the TEST code', async () => {
    const rows = await sql<{ last4: string }>(
      h,
      `SELECT account_last4 AS last4 FROM receivables.collecting_entity WHERE property_id = ANY($1)`,
      [[seed.greenId, seed.clubId]],
    );
    expect(rows.map((r) => r.last4)).toEqual(['2333', '2333']);
    expect(DEMO_BANK.ifsc.slice(0, 4)).toBe('TEST');
    expect(DEMO_BANK.accountNumber).toMatch(/^0{3,}/);
  });

  it('E2E-02 seed: every stored member email is on example.test (the demo resident aside, on propsquare.test) and no mobile is an Indian mobile number', async () => {
    const members = await sql<{ email: string | null; mobile: string | null }>(
      h,
      `SELECT email, mobile FROM residency.member WHERE property_id = ANY($1)`,
      [[seed.greenId, seed.clubId]],
    );
    expect(members).toHaveLength(200 + 150);
    for (const m of members) {
      if (m.email !== null) expect(m.email, m.email).toMatch(/@(example|propsquare)\.test$/);
      if (m.mobile !== null) expect(m.mobile, 'mobile in the Indian mobile range').not.toMatch(/^\+91[6-9]\d{9}$/);
    }
    const generated = members.filter((m) => m.email !== 'resident@propsquare.test');
    expect(generated.every((m) => m.email?.endsWith('@example.test'))).toBe(true);
    const users = await sql<{ email: string }>(h, `SELECT email FROM identity."user" WHERE email IS NOT NULL`);
    for (const u of users) expect(u.email, u.email).toMatch(/\.test$/);
  });
});

describe('E2E-02 seed contract: the existing demo identities are kept', () => {
  it('E2E-02 seed: one active user per role (manager, accountant, front desk, auditor, consumer) and a tenant admin, scoped as before', async () => {
    const rows = await sql<{ email: string; role: string; property: string | null }>(
      h,
      `SELECT u.email, r.role, p.name AS property
         FROM identity.role_assignment r JOIN identity."user" u ON u.id = r.user_id
         LEFT JOIN tenancy.property p ON p.id = r.property_id
        WHERE r.tenant_id = $1 AND r.status = 'active' ORDER BY u.email, p.name`,
      [seed.tenantId],
    );
    expect(rows).toEqual([
      { email: 'accountant@propsquare.test', role: 'ACCOUNTANT', property: 'Green Meadows' },
      { email: 'accountant@propsquare.test', role: 'ACCOUNTANT', property: 'Meadows Club' },
      { email: 'auditor@propsquare.test', role: 'AUDITOR', property: 'Green Meadows' },
      { email: 'auditor@propsquare.test', role: 'AUDITOR', property: 'Meadows Club' },
      { email: 'frontdesk@propsquare.test', role: 'FRONT_DESK', property: 'Green Meadows' },
      { email: 'manager@propsquare.test', role: 'PROPERTY_MANAGER', property: 'Green Meadows' },
      { email: 'manager@propsquare.test', role: 'PROPERTY_MANAGER', property: 'Meadows Club' },
      { email: 'resident@propsquare.test', role: 'CONSUMER', property: 'Green Meadows' },
      { email: 'tenant.admin@propsquare.test', role: 'TENANT_ADMIN', property: null },
    ]);
  });

  it('E2E-02 seed: the resident of A-101 is Ravi Resident, linked to the user, the only primary billing contact of A-101 (so the flats still have exactly one primary each)', async () => {
    const rows = await sql<{
      name: string;
      email: string;
      user_id: string | null;
      is_primary: boolean;
      end_date: string | null;
    }>(
      h,
      `SELECT m.name, m.email, m.user_id::text, o.is_primary, o.end_date::text
         FROM residency.occupancy o JOIN residency.member m ON m.id = o.member_id
         JOIN property_registry.unit u ON u.id = o.unit_id
        WHERE u.property_id = $1 AND u.code = 'A-101'`,
      [seed.greenId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      name: 'Ravi Resident',
      email: 'resident@propsquare.test',
      is_primary: true,
      end_date: null,
    });
    expect(rows[0]!.user_id).not.toBeNull();
    expect(
      await one(
        `SELECT count(*)::text AS n FROM (SELECT unit_id FROM residency.occupancy WHERE property_id = $1 AND is_primary AND end_date IS NULL GROUP BY unit_id HAVING count(*) = 1) t`,
        [seed.greenId],
      ),
    ).toBe('200');
  });

  it('E2E-02 seed: the six amenities (five at Green Meadows, one at Meadows Club) and one tenant "Demo Estates" with the two properties', async () => {
    expect(
      await one(`SELECT count(*)::text AS n FROM bookings.amenity WHERE tenant_id = $1 AND deleted_at IS NULL`, [
        seed.tenantId,
      ]),
    ).toBe('6');
    const t = await sql<{ legal_name: string }>(h, `SELECT legal_name FROM tenancy.tenant`);
    expect(t.map((x) => x.legal_name)).toEqual(['Demo Estates']);
    const p = await sql<{ name: string }>(h, `SELECT name FROM tenancy.property WHERE tenant_id = $1 ORDER BY name`, [
      seed.tenantId,
    ]);
    expect(p.map((x) => x.name)).toEqual(['Green Meadows', 'Meadows Club']);
  });
});
