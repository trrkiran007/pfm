import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { expectInvariants, fyYear, todayIst } from './support/receivables-invariants';
import { buildWorld, createProperty, type TenantWorld } from './support/world';

/**
 * Independent contract-tester suite (second pass), I4 slice 1 races across every write of the slice at once
 * (ADR-0007, ADR-0015, OQ-67, OQ-68, OQ-69, OQ-83, OQ-84, OQ-86, RWA-01, ADM-04, BIL-04). The assertions are on database
 * truth: the invariants the rules promise must hold whatever order the requests ran in, no request may answer 5xx, the
 * database must report no deadlock, and every accepted write has exactly one audit row.
 */
let h: Harness;
let a: TenantWorld;

beforeAll(async () => {
  h = await startHarness();
  a = (await buildWorld(h)).alpha;
}, 300_000);
afterAll(async () => {
  await h?.close();
});

const bank = {
  accountHolderName: 'Storm Test Trust',
  accountNumber: '812345678901',
  ifsc: 'TEST0STORM1',
  bankName: 'Synthetic Test Bank',
};
let serial = 0;
const gstin = () => `24STORM${String(++serial).padStart(4, '0')}S1Z5`;
const key = () => `qa2-key-${h.ids.next()}`;
const admin = () => a.admin.accessToken;
const sql = async <T extends Record<string, unknown>>(text: string, params: unknown[] = []) =>
  (await h.db.superPool.query(text, params)).rows as T[];

/** A small deterministic generator, so a failing storm can be replayed. */
function prng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const postEntity = (p: string, body: Record<string, unknown>, idem = key()) =>
  h.req('post', `/properties/${p}/collecting-entities`, { token: admin(), body, headers: { 'Idempotency-Key': idem } });
const openYear = (p: string, body: Record<string, unknown>, idem = key()) =>
  h.req('post', `/properties/${p}/number-series`, { token: admin(), body, headers: { 'Idempotency-Key': idem } });
const deadlocks = async () =>
  (await sql<{ d: number }>(`SELECT deadlocks::int AS d FROM pg_stat_database WHERE datname = current_database()`))[0]!
    .d;

interface Row {
  status: number;
  body: { error?: { code?: string }; id?: string };
}
interface Tagged extends Row {
  op: string;
}

describe('NFR-02 / ADR-0015 @concurrency every write of the slice against every other', () => {
  it('ADR-0015: the invariant checker itself fails on a carried prefix held twice (negative control for the storm below)', async () => {
    const reg = gstin();
    const [p1, p2] = await Promise.all([
      createProperty(h, admin(), `Control A ${h.ids.next().slice(-6)}`),
      createProperty(h, admin(), `Control B ${h.ids.next().slice(-6)}`),
    ]);
    const one = await postEntity(p1, {
      legalName: 'Control',
      taxRegistration: reg,
      bank,
      invoicePrefix: 'CA1',
      openingPrefix: 'CA2',
    });
    const two = await postEntity(p2, {
      legalName: 'Control',
      taxRegistration: reg,
      bank,
      invoicePrefix: 'CB1',
      openingPrefix: 'CB2',
    });
    expect([one.status, two.status]).toEqual([201, 201]);
    await expectInvariants(h, a.tenantId, [p1, p2], 'control, untouched');
    // Written around the application with the container superuser: the next year of p2 prints the prefix that p1 carries.
    const year = fyYear(todayIst(h), 4) + 1;
    await sql(
      `INSERT INTO receivables.number_series (id, tenant_id, property_id, collecting_entity_id, series, financial_year, tax_registration, prefix)
       VALUES ($1, $2, $3, $4, 'invoice', $5, $6, 'CA1')`,
      [h.ids.next(), a.tenantId, p2, two.body.id, year, reg],
    );
    await expect(expectInvariants(h, a.tenantId, [p1, p2], 'control, tampered')).rejects.toThrow(/printed twice/);
  });

  it('OQ-83 @concurrency: 24 creates on 24 properties of one registration (more than the pool) all succeed with 24 distinct default prefixes', async () => {
    const reg = gstin();
    const props = await Promise.all(
      Array.from({ length: 24 }, (_, i) => createProperty(h, admin(), `Race Default ${i} ${h.ids.next().slice(-6)}`)),
    );
    const before = await deadlocks();
    const rs = await Promise.all(
      props.map((p) => postEntity(p, { legalName: 'Same Registration Trust', taxRegistration: reg, bank })),
    );
    const tally = rs.map((r) => `${r.status}${r.body.error?.code ? ` ${r.body.error.code}` : ''}`);
    expect(rs.filter((r) => r.status >= 500).length, JSON.stringify(tally)).toBe(0);
    expect(
      tally.filter((t) => t !== '201'),
      'a default prefix is chosen again, never refused (OQ-83)',
    ).toEqual([]);
    const rows = await sql<{ prefix: string; series: string }>(
      `SELECT prefix, series FROM receivables.number_series WHERE property_id = ANY($1)`,
      [props],
    );
    expect(rows).toHaveLength(48);
    expect(new Set(rows.map((r) => r.prefix)).size, 'one prefix per series across the registration').toBe(48);
    expect(await deadlocks()).toBe(before);
    await expectInvariants(h, a.tenantId, props, 'default race');
  });

  it('OQ-69 @concurrency: two properties racing to the same typed prefix give one 200 and one 409 CONFLICT, in both request orders', async () => {
    for (let round = 0; round < 8; round++) {
      const reg = gstin();
      const [p1, p2] = await Promise.all([
        createProperty(h, admin(), `Typed A ${round}`),
        createProperty(h, admin(), `Typed B ${round}`),
      ]);
      const [e1, e2] = await Promise.all([
        postEntity(p1, { legalName: 'Typed', taxRegistration: reg, bank, invoicePrefix: 'AA1', openingPrefix: 'AA2' }),
        postEntity(p2, { legalName: 'Typed', taxRegistration: reg, bank, invoicePrefix: 'BB1', openingPrefix: 'BB2' }),
      ]);
      expect([e1.status, e2.status]).toEqual([201, 201]);
      const s1 = (await h.get(`/properties/${p1}/number-series`, admin())).body.items as {
        id: string;
        series: string;
      }[];
      const s2 = (await h.get(`/properties/${p2}/number-series`, admin())).body.items as {
        id: string;
        series: string;
      }[];
      const target = `Z${round}`;
      const calls = [
        h.patch(`/properties/${p1}/number-series/${s1.find((s) => s.series === 'invoice')!.id}`, admin(), {
          version: 1,
          prefix: target,
        }),
        h.patch(`/properties/${p2}/number-series/${s2.find((s) => s.series === 'invoice')!.id}`, admin(), {
          version: 1,
          prefix: target,
        }),
        // The opening series of the first property races for the same prefix across kinds.
        h.patch(`/properties/${p1}/number-series/${s1.find((s) => s.series === 'opening')!.id}`, admin(), {
          version: 1,
          prefix: target,
        }),
      ];
      const rs = round % 2 === 0 ? await Promise.all(calls) : (await Promise.all([...calls].reverse())).reverse();
      const tally = rs.map((r) => `${r.status}${r.body.error?.code ? ` ${r.body.error.code}` : ''}`);
      expect(rs.filter((r) => r.status >= 500).length, JSON.stringify(tally)).toBe(0);
      expect(
        tally.filter((t) => t === '200'),
        JSON.stringify(tally),
      ).toHaveLength(1);
      expect(
        tally.filter((t) => t === '409 CONFLICT'),
        JSON.stringify(tally),
      ).toHaveLength(2);
      const holders = await sql(`SELECT 1 FROM receivables.number_series WHERE tenant_id = $1 AND prefix = $2`, [
        a.tenantId,
        target,
      ]);
      expect(holders).toHaveLength(1);
    }
  });

  it('ADR-0015 @concurrency: three properties of one registration take 3 storms of 60 mixed writes each: no 5xx, no deadlock, invariants hold, one audit row per accepted write', async () => {
    const reg = gstin();
    const reg2 = gstin();
    const props = await Promise.all(
      [0, 1, 2].map((i) => createProperty(h, admin(), `Storm ${i} ${h.ids.next().slice(-6)}`)),
    );
    const created = [] as { p: string; entity: string; series: { id: string; series: string }[] }[];
    for (const p of props) {
      const r = await postEntity(p, {
        legalName: 'Storm Trust',
        taxRegistration: reg,
        bank,
        effectiveFrom: '2024-04-01',
      });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      const list = (await h.get(`/properties/${p}/number-series`, admin())).body.items as {
        id: string;
        series: string;
      }[];
      created.push({ p, entity: r.body.id as string, series: list });
    }
    const baseline = {
      deadlocks: await deadlocks(),
      audit: Object.fromEntries(
        (
          await sql<{ action: string; n: number }>(
            `SELECT action, count(*)::int AS n FROM audit.audit_log WHERE property_id = ANY($1) AND action LIKE 'receivables.%' GROUP BY action`,
            [props],
          )
        ).map((r) => [r.action, r.n]),
      ),
    };
    const rand = prng(20261123);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
    const accepted: Record<string, number> = {};
    const everything: Tagged[] = [];
    const currentYear = fyYear(todayIst(h), 4);
    const PREFIXES = ['P1', 'P2', 'P3', 'INV', 'INV2', 'INV3', 'OPN', 'OPN2', 'OPN3', 'Q1', 'Q2'];
    const countedAs: Record<string, string> = {
      'PATCH settings': 'receivables.billing_settings.updated',
      'POST open': 'receivables.number_series.opened',
      'PATCH series': 'receivables.number_series.updated',
      'POST change': 'receivables.collecting_entity.created',
      'POST cancel': 'receivables.collecting_entity.change_cancelled',
      'PATCH entity': 'receivables.collecting_entity.updated',
    };

    for (let round = 0; round < 3; round++) {
      const state = await Promise.all(
        created.map(async (c) => ({
          ...c,
          entities: (await h.get(`/properties/${c.p}/collecting-entities`, admin())).body.items as {
            id: string;
            status: string;
            version: number;
          }[],
          series: (await h.get(`/properties/${c.p}/number-series`, admin())).body.items as {
            id: string;
            series: string;
            version: number;
          }[],
          settingsVersion: (await h.get(`/properties/${c.p}/billing-settings`, admin())).body.version as number,
        })),
      );
      // 7 times in 10 a request carries the version it just read, so the writers really compete for the same rows.
      const versionOf = (known: number) => (rand() < 0.7 ? known : 1 + Math.floor(rand() * 5));
      const calls: Promise<Tagged>[] = [];
      const tag = (op: string, t: Promise<Row>) => calls.push(t.then((r) => ({ op, status: r.status, body: r.body })));
      for (let i = 0; i < 60; i++) {
        const s = pick(state);
        const anEntity = pick(s.entities);
        const live = s.entities.filter((e) => e.status !== 'cancelled');
        const kind = pick([
          'PATCH settings',
          'PATCH settings',
          'POST open',
          'POST open',
          'PATCH series',
          'PATCH series',
          'POST change',
          'POST cancel',
          'PATCH entity',
          'PATCH entity',
          'GET',
        ]);
        if (kind === 'PATCH settings')
          tag(
            kind,
            h.patch(`/properties/${s.p}/billing-settings`, admin(), {
              version: versionOf(s.settingsVersion),
              financialYearStartMonth: pick([1, 4, 7, 12]),
            }),
          );
        else if (kind === 'POST open')
          tag(
            kind,
            openYear(s.p, {
              collectingEntityId: pick(live).id,
              series: pick(['invoice', 'opening']),
              financialYear: pick([currentYear - 2, currentYear - 1, currentYear, currentYear + 1, currentYear + 2]),
            }),
          );
        else if (kind === 'PATCH series') {
          const row = pick(s.series);
          tag(
            kind,
            h.patch(`/properties/${s.p}/number-series/${row.id}`, admin(), {
              version: versionOf(row.version),
              prefix: pick(PREFIXES),
            }),
          );
        } else if (kind === 'POST change') {
          const named = pick(live);
          tag(
            kind,
            postEntity(s.p, {
              legalName: 'Storm Successor',
              taxRegistration: pick([reg, reg2, null]),
              bank,
              replacesEntityId: named.id,
              replacesVersion: versionOf(named.version),
              ...(rand() < 0.5 ? { invoicePrefix: pick(PREFIXES), openingPrefix: pick(PREFIXES) } : {}),
            }),
          );
        } else if (kind === 'POST cancel')
          tag(
            kind,
            h.post(`/properties/${s.p}/collecting-entities/${anEntity.id}/cancel-change`, admin(), {
              version: versionOf(anEntity.version),
            }),
          );
        else if (kind === 'PATCH entity')
          tag(
            kind,
            h.patch(`/properties/${s.p}/collecting-entities/${anEntity.id}`, admin(), {
              version: versionOf(anEntity.version),
              ...pick([
                { legalName: `Renamed ${i}` },
                { taxRegistration: reg },
                { taxRegistration: reg2 },
                { taxRegistration: null },
              ]),
            }),
          );
        else
          tag(
            'GET',
            h.get(`/properties/${s.p}/${pick(['collecting-entities', 'number-series', 'billing-settings'])}`, admin()),
          );
      }
      const rs = await Promise.all(calls);
      everything.push(...rs);
      const bad = rs.filter((r) => r.status >= 500);
      expect(
        bad.map((r) => `${r.op} ${r.status} ${r.body.error?.code}`),
        `round ${round}`,
      ).toEqual([]);
      for (const r of rs)
        if (r.status < 300 && r.op !== 'GET') accepted[countedAs[r.op]!] = (accepted[countedAs[r.op]!] ?? 0) + 1;
      await expectInvariants(h, a.tenantId, props, `storm round ${round}`);
    }

    // The stress must have exercised something: a storm that only conflicts proves nothing.
    expect(Object.keys(accepted).length, JSON.stringify(accepted)).toBeGreaterThanOrEqual(4);
    // 404 is legitimate only for a series that a cancellation retired meanwhile.
    expect(everything.filter((r) => r.status === 404 && r.op !== 'PATCH series').map((r) => r.op)).toEqual([]);
    // Documented answers only (409 codes of the operation, never a bare 5xx class).
    const known = new Set([
      'VERSION_CONFLICT',
      'INVALID_STATE',
      'CONFLICT',
      'ENTITY_CHANGE_PENDING',
      'ENTITY_CHANGE_BLOCKED',
      'NUMBER_SERIES_IN_USE',
      'VALIDATION_FAILED',
      'NOT_FOUND',
      'IDEMPOTENCY_IN_PROGRESS',
      'IDEMPOTENCY_KEY_REUSED',
    ]);
    for (const r of everything.filter((x) => x.status >= 400))
      expect(known.has(r.body.error?.code ?? ''), `${r.op} ${r.status} ${r.body.error?.code}`).toBe(true);

    expect(await deadlocks(), 'the database reported a deadlock').toBe(baseline.deadlocks);
    // Exactly one audit row per accepted write.
    const audit = Object.fromEntries(
      (
        await sql<{ action: string; n: number }>(
          `SELECT action, count(*)::int AS n FROM audit.audit_log WHERE property_id = ANY($1) AND action LIKE 'receivables.%' GROUP BY action`,
          [props],
        )
      ).map((r) => [r.action, r.n]),
    ) as Record<string, number>;
    for (const [action, n] of Object.entries(accepted))
      expect(
        (audit[action] ?? 0) - (baseline.audit[action] ?? 0),
        `${action}: audit rows beyond the ones of setup, accepted ${n}`,
      ).toBe(n);
    // Settings version = 1 + accepted settings writes, nothing in flight.
    const versions = await sql<{ version: number }>(
      `SELECT version FROM receivables.property_billing WHERE property_id = ANY($1)`,
      [props],
    );
    expect(versions.reduce((t, r) => t + r.version - 1, 0)).toBe(accepted['receivables.billing_settings.updated'] ?? 0);
    expect(
      await sql(`SELECT 1 FROM receivables.idempotency_key WHERE tenant_id = $1 AND status_code IS NULL`, [a.tenantId]),
    ).toEqual([]);
    // One outbox event per entity write (created, scheduled, updated, cancelled), no more and no less.
    const events = await sql<{ n: number }>(
      `SELECT count(*)::int AS n FROM receivables.outbox_event WHERE property_id = ANY($1)`,
      [props],
    );
    const entityWrites =
      (accepted['receivables.collecting_entity.created'] ?? 0) +
      (accepted['receivables.collecting_entity.change_cancelled'] ?? 0) +
      (accepted['receivables.collecting_entity.updated'] ?? 0) +
      props.length; // the setup creates
    expect(events[0]!.n).toBe(entityWrites);
  });

  it('OQ-68 / OQ-84 @concurrency: a start-month change racing an open of the next year leaves years that follow the new month, in 12 rounds', async () => {
    for (let round = 0; round < 12; round++) {
      const p = await createProperty(h, admin(), `Rekey ${round} ${h.ids.next().slice(-6)}`);
      const e = await postEntity(p, {
        legalName: 'Rekey Trust',
        taxRegistration: gstin(),
        bank,
        effectiveFrom: '2024-04-01',
      });
      expect(e.status).toBe(201);
      const newMonth = [1, 7, 12, 3][round % 4]!;
      const calls = [
        h.patch(`/properties/${p}/billing-settings`, admin(), { version: 1, financialYearStartMonth: newMonth }),
        openYear(p, { collectingEntityId: e.body.id, series: 'invoice', financialYear: fyYear(todayIst(h), 4) + 1 }),
        openYear(p, {
          collectingEntityId: e.body.id,
          series: 'opening',
          financialYear: fyYear(todayIst(h), newMonth) + 1,
        }),
      ];
      const rs = round % 2 === 0 ? await Promise.all(calls) : (await Promise.all([...calls].reverse())).reverse();
      expect(
        rs.filter((r) => r.status >= 500).map((r) => r.status),
        `round ${round}`,
      ).toEqual([]);
      await expectInvariants(h, a.tenantId, [p], `rekey race ${round}`);
    }
  });
});
