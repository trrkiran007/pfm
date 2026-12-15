import { NOTICE_CATALOGUE } from '@propsquare/domain-communications';
import { seedPlatformTemplates } from '@propsquare/infrastructure-communications';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEMO_GATEWAY_KEY_IDS, DEMO_IDENTIFIERS, seedDemo, type DemoSeed } from '../scripts/seed-core';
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
    greenMembers: await one(`SELECT count(*)::text AS n FROM residency.member WHERE property_id = $1`, [green]),
    greenPrimaryUnits: await one(
      `SELECT count(DISTINCT unit_id)::text AS n FROM residency.occupancy WHERE property_id = $1 AND is_primary AND end_date IS NULL`,
      [green],
    ),
    clubMembers: await one(`SELECT count(*)::text AS n FROM residency.member WHERE property_id = $1`, [club]),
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
    invoices: await one(`SELECT count(*)::text AS n FROM receivables.invoice WHERE property_id = ANY($1::uuid[])`, [
      [green, club],
    ]),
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

  it('E2E-02 seed: one collecting entity per property, billing set up, the fee plan on the two unit types and the membership plan on the Meadows Club members, no invoice run posted by the seed', () => {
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

describe('E2E-03 demo seed: payments (I5 slice 8)', () => {
  it('E2E-03 seed: every collecting entity of Demo Estates has one live fake gateway credential (a synthetic test key id), its webhook route under the tenant', async () => {
    const rows = await sql<{ entity: string; key_id: string | null; n: string }>(
      h,
      `SELECT e.id AS entity, max(c.key_id) AS key_id, count(c.id)::text AS n
         FROM receivables.collecting_entity e
         LEFT JOIN receivables.gateway_credential c ON c.collecting_entity_id = e.id AND c.status = 'live'
        WHERE e.property_id = ANY($1::uuid[]) AND e.deleted_at IS NULL
        GROUP BY e.id`,
      [[first.greenId, first.clubId]],
    );
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r.n, r.entity).toBe('1');
      expect(r.key_id, r.entity).toMatch(/^rzp_test_SEED[A-Z0-9]+$/);
    }
    expect(DEMO_GATEWAY_KEY_IDS).toEqual(expect.arrayContaining(rows.map((r) => r.key_id)));
  });

  it('E2E-03 seed: payment settings stay at the BRD defaults and the seed records no payment, receipt or gateway event', async () => {
    const settings = await sql<Record<string, unknown>>(
      h,
      `SELECT partial_payments_enabled, partial_minimum_minor, credit_on_receipt, front_desk_cash_limit_minor::text AS cash_limit,
              backdate_limit_days, bounce_charge_head_id, bounce_charge_minor, online_order_validity_minutes
         FROM receivables.property_billing WHERE property_id = ANY($1::uuid[])`,
      [[first.greenId, first.clubId]],
    );
    expect(settings).toHaveLength(2);
    for (const s of settings)
      expect(s).toEqual({
        partial_payments_enabled: false,
        partial_minimum_minor: null,
        credit_on_receipt: false,
        cash_limit: '2000000',
        backdate_limit_days: 30,
        bounce_charge_head_id: null,
        bounce_charge_minor: null,
        online_order_validity_minutes: 1440,
      });
    const [n] = await sql<{ n: string }>(
      h,
      `SELECT ((SELECT count(*) FROM receivables.payment WHERE property_id = ANY($1::uuid[]))
             + (SELECT count(*) FROM receivables.receipt WHERE property_id = ANY($1::uuid[]))
             + (SELECT count(*) FROM receivables.gateway_event WHERE property_id = ANY($1::uuid[])))::text AS n`,
      [[first.greenId, first.clubId]],
    );
    expect(n!.n).toBe('0');
  });

  it('E2E-03 seed: a second run keeps one live credential per entity (no replacement, no new row)', async () => {
    const count = async () =>
      (
        await sql<{ n: string }>(
          h,
          `SELECT count(*)::text AS n FROM receivables.gateway_credential WHERE property_id = ANY($1::uuid[])`,
          [[first.greenId, first.clubId]],
        )
      )[0]!.n;
    const before = await count();
    await seedDemo({
      services: h.built.services,
      pool: h.built.pool,
      otp: h.otp,
      invites: h.invites,
      migrate: (text, params) => h.db.superPool.query(text, params),
    });
    expect(await count()).toBe(before);
    expect(before).toBe('2');
  });

  it('E2E-03 seed (I5 slice 8 fix, BR-PAY-09, PAY-08): the stored gateway secrets are envelope-encrypted: AES-GCM shaped, never the plain synthetic values, unique per credential', async () => {
    const rows = await sql<{ id: string; kek: number; dek: Buffer; key: Buffer; hook: Buffer }>(
      h,
      `SELECT id, kek_version AS kek, wrapped_dek AS dek, key_secret_sealed AS key, webhook_secret_sealed AS hook
         FROM receivables.gateway_credential WHERE property_id = ANY($1::uuid[])`,
      [[first.greenId, first.clubId]],
    );
    expect(rows).toHaveLength(2);
    const seen = new Set<string>();
    for (const r of rows) {
      expect(r.kek, r.id).toBe(1);
      // iv (12) + tag (16) + the 32-byte data key; each secret is iv + tag + at least one byte of ciphertext.
      expect(r.dek.length, r.id).toBe(60);
      for (const sealed of [r.key, r.hook]) {
        expect(sealed.length, r.id).toBeGreaterThan(28);
        expect(sealed.toString('utf8'), r.id).not.toContain('seed-synthetic');
        expect(sealed.toString('latin1'), r.id).not.toContain('seed-synthetic');
        const hex = sealed.toString('hex');
        expect(seen.has(hex), r.id).toBe(false);
        seen.add(hex);
      }
    }
  });
});

describe('COM-05 / COM-15 demo seed: platform templates (I7 slice 1)', () => {
  it('COM-05 seed: migration 0117 holds one platform default per non-secret catalogue key and channel (R8 / OQ-350); the seeder sets the fake provider statuses, some not approved; a second run changes nothing', async () => {
    const count = async () =>
      (
        await h.db.superPool.query<{ t: number; m: number; unapproved: number }>(
          `SELECT (SELECT count(*)::int FROM communications.notification_template WHERE tenant_id IS NULL) AS t,
                  (SELECT count(*)::int FROM communications.whatsapp_template) AS m,
                  (SELECT count(*)::int FROM communications.whatsapp_template WHERE approval_status <> 'approved') AS unapproved`,
        )
      ).rows[0];
    const before = await count();
    expect(before?.t).toBe(NOTICE_CATALOGUE.filter((e) => !e.secret).reduce((n, e) => n + e.channels.length, 0));
    // A15 (R32 / OQ-388, migration 0132): the four receipt keys add a pending `_v2` mapping beside their v1.
    // A15 (R46, migration 0141): the announcement adds its pending `_v2` (the link).
    expect(before?.m).toBe(NOTICE_CATALOGUE.filter((e) => e.channels.includes('whatsapp')).length + 5);
    expect(before?.unapproved).toBeGreaterThan(0);
    await seedPlatformTemplates(h.built.pool, { ids: h.ids, clock: h.clock });
    expect(await count()).toEqual(before);
  });
});

describe('COM-06 / COM-08 / OQ-330 demo seed: channels and consent (I7 slice 2)', () => {
  const channels = async (propertyId: string) =>
    (
      await h.db.superPool.query<{ c: string[]; v: number }>(
        `SELECT enabled_channels AS c, version AS v FROM communications.property_channel_setting WHERE property_id = $1`,
        [propertyId],
      )
    ).rows;

  it('COM-08 seed: Green Meadows enables in-app, email and WhatsApp; Meadows Club in-app and email only', async () => {
    expect(await channels(first.greenId)).toEqual([{ c: ['in_app', 'email', 'whatsapp'], v: 1 }]);
    expect(await channels(first.clubId)).toEqual([{ c: ['in_app', 'email'], v: 1 }]);
  });

  it('OQ-330 seed: one synthetic Green Meadows resident has granted WhatsApp consent (source seed) and has WhatsApp on; a second run adds nothing', async () => {
    const consent = async () =>
      (
        await h.db.superPool.query<{ kind: string; property_id: string; action: string; source: string }>(
          `SELECT recipient_kind AS kind, property_id, action, source FROM communications.channel_consent WHERE tenant_id = $1`,
          [first.tenantId],
        )
      ).rows;
    const before = await consent();
    expect(before).toEqual([{ kind: 'member', property_id: first.greenId, action: 'granted', source: 'seed' }]);
    const on = await h.db.superPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM communications.notification_preference
        WHERE tenant_id = $1 AND property_id = $2 AND channel = 'whatsapp' AND enabled`,
      [first.tenantId, first.greenId],
    );
    expect(on.rows[0]?.n).toBeGreaterThan(0);
    await seedDemo({
      services: h.built.services,
      pool: h.built.pool,
      otp: h.otp,
      invites: h.invites,
      migrate: (text, params) => h.db.superPool.query(text, params),
    });
    expect(await consent()).toEqual(before);
    expect(await channels(first.greenId)).toEqual([{ c: ['in_app', 'email', 'whatsapp'], v: 1 }]);
  });
});

describe('I7 slice 9 demo seed: the communications set-up the I7 journey starts from (I7.md Seed)', () => {
  it('COM-03 seed: Green Meadows and Meadows Club run the default dues schedule (the stored platform rule, -3, 0, 3, 7, 15 days at 10:00 on every channel); the seed writes no property rule', async () => {
    const rules = (
      await h.db.superPool.query<{
        tenant_id: string | null;
        property_id: string | null;
        o: number[];
        t: number;
        c: string[];
        e: boolean;
      }>(
        `SELECT tenant_id, property_id, offsets_days AS o, send_time_minutes AS t, channels AS c, enabled AS e
           FROM communications.notification_rule WHERE kind = 'dues_reminder' AND (tenant_id IS NULL OR tenant_id = $1)`,
        [first.tenantId],
      )
    ).rows;
    expect(rules).toEqual([
      { tenant_id: null, property_id: null, o: [-3, 0, 3, 7, 15], t: 600, c: ['in_app', 'email', 'whatsapp'], e: true },
    ]);
  });

  it('COM-15 seed: the WhatsApp mappings the I7 journey sends (invoice posted, receipt issued, booking confirmed) are approved under fake provider names; every approved mapping is a ps_*_v<n> name', async () => {
    const rows = (
      await h.db.superPool.query<{ key: string; name: string; status: string }>(
        `SELECT template_key AS key, provider_template_name AS name, approval_status AS status
           FROM communications.whatsapp_template WHERE tenant_id IS NULL AND provider_template_name LIKE '%\\_v1'`,
      )
    ).rows;
    for (const key of ['receivables.invoice.issued', 'receivables.receipt.issued', 'booking.confirmed'])
      expect(rows.find((r) => r.key === key)?.status, key).toBe('approved');
    expect(rows.filter((r) => r.status === 'approved').every((r) => /^ps_[a-z0-9_]+_v[0-9]+$/.test(r.name))).toBe(true);
  });
});
