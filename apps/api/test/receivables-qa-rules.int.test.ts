import { RECEIVABLES_EVENT_SCHEMAS } from '@propsquare/contracts';
import { allocateSeriesNumber } from '@propsquare/infrastructure-receivables';
import { withRequestTransaction } from '@propsquare/platform';
import { financialYearOf, type LocalDate } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import {
  address,
  auditRows,
  buildWorld,
  createProperty,
  freshToken,
  type TenantWorld,
  type World,
} from './support/world';

/**
 * Independent contract-tester suite, I4 slice 1 business rules (RWA-01, OQ-04, OQ-67, OQ-01, OQ-68, OQ-69, ADM-04,
 * BIL-04, BR-RWA-02, BR-MNY-05, BR-MNY-06): what a tenant gets with default settings, the change guard, cancellation,
 * lock after first use, financial-year handling and property-local days in unusual timezones.
 */
let h: Harness;
let w: World;
let a: TenantWorld;

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
}, 300_000);
afterAll(async () => {
  await h?.close();
});

const bank = {
  accountHolderName: 'Rules Test Trust',
  accountNumber: '100200300400',
  ifsc: 'TEST0RULES1',
  bankName: 'Rules Bank',
};
let gstins = 0;
const gstin = () => `19RULES${String(++gstins).padStart(4, '0')}R1Z5`;
let keys = 0;
const key = () => `qa-rules-key-${Date.now().toString(36)}-${++keys}-${Math.random().toString(36).slice(2, 10)}`;
/** The token in use: on a moved clock the administrator signs in again (access tokens last 15 minutes). */
let clockToken: string | null = null;
const admin = () => clockToken ?? a.admin.accessToken;
/** Runs `fn` with the server clock at a fixed instant given as IST wall-clock time. */
async function onClock(istIso: string, fn: () => Promise<void>): Promise<void> {
  h.clock.advanceMs(Date.parse(`${istIso}+05:30`) - h.clock.now().getTime());
  try {
    clockToken = await freshToken(h, a.admin);
    await fn();
  } finally {
    clockToken = null;
    h.clock.reset();
  }
}
const body = (over: Record<string, unknown> = {}) => ({
  legalName: 'Rules Trust',
  taxRegistration: gstin(),
  bank,
  ...over,
});
/** Defaults only: no registration, no prefixes, no date. */
const defaults = () => ({ legalName: 'Rules Trust', bank });
const post = (propertyId: string, b: unknown, idem: string = key(), token: string = admin()) =>
  h.req('post', `/properties/${propertyId}/collecting-entities`, {
    token,
    body: b,
    headers: { 'Idempotency-Key': idem },
  });
const prop = (tag = 'Rules', tz = 'Asia/Kolkata') =>
  h
    .post('/properties', admin(), {
      templateCode: 'RESIDENTIAL_COMMUNITY',
      name: `${tag} ${Math.random().toString(36).slice(2, 8)}`,
      address: address('Rules Road'),
      timezone: tz,
      currency: 'INR',
    })
    .then((r) => {
      if (r.status !== 201) throw new Error(`property: ${r.status} ${JSON.stringify(r.body)}`);
      return r.body.id as string;
    });
const sql = async <T extends Record<string, unknown>>(text: string, params: unknown[] = []) =>
  (await h.db.superPool.query(text, params)).rows as T[];
const series = async (p: string) =>
  (await h.get(`/properties/${p}/number-series`, admin())).body.items as {
    id: string;
    collectingEntityId: string;
    series: string;
    financialYear: number;
    financialYearLabel: string;
    prefix: string;
    nextNumber: number;
    used: boolean;
    version: number;
  }[];
const entities = async (p: string) =>
  (await h.get(`/properties/${p}/collecting-entities`, admin())).body.items as {
    id: string;
    status: string;
    effectiveFrom: string;
    effectiveTo: string | null;
    version: number;
    used: boolean;
  }[];
const localDay = (tz: string, offsetDays: number): string => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(Date.now() + offsetDays * 86_400_000));
  const get = (t: string) => parts.find((x) => x.type === t)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
};
const useNumber = (p: string, seriesId: string) =>
  withRequestTransaction(h.db.appPool, { tenantId: a.tenantId, propertyId: p }, ({ client }) =>
    allocateSeriesNumber(client, { tenantId: a.tenantId, propertyId: p, seriesId, now: new Date() }),
  );

describe('OQ-67 the first entity and the change date', () => {
  it('RWA-01 / OQ-66: the first entity may be back-dated; its series are for the financial year of today (M1, not of the start date)', async () => {
    const p = await prop();
    const res = await post(p, body({ effectiveFrom: '2024-04-01' }));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({ effectiveFrom: '2024-04-01', status: 'in_force', effectiveTo: null });
    const today = financialYearOf(localDay('Asia/Kolkata', 0) as LocalDate, 4);
    const year = Number(today.start.slice(0, 4));
    expect((await series(p)).map((s) => [s.series, s.financialYear, s.financialYearLabel]).sort()).toEqual([
      ['invoice', year, today.label],
      ['opening', year, today.label],
    ]);
  });

  it('OQ-67: a first entity with no date starts on the property-local today, and tomorrow is refused', async () => {
    const p = await prop();
    const future = await post(p, body({ effectiveFrom: localDay('Asia/Kolkata', 1) }));
    expect(future.status).toBe(400);
    const ok = await post(p, body());
    expect(ok.body.effectiveFrom).toBe(localDay('Asia/Kolkata', 0));
  });

  it('OQ-67: a change cannot carry its own date (400): it always takes effect the next property-local day', async () => {
    const p = await prop();
    const first = await post(p, body({ effectiveFrom: '2024-04-01' }));
    expect(first.status).toBe(201);
    const res = await post(
      p,
      body({
        effectiveFrom: localDay('Asia/Kolkata', 5),
        invoicePrefix: 'CH1',
        openingPrefix: 'CH2',
        replacesEntityId: first.body.id,
        replacesVersion: first.body.version,
      }),
    );
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('BR-RWA-02: a change starts new series at number 1 beside the old ones, and the old entity ends on the change date', async () => {
    const p = await prop();
    const first = await post(p, body({ effectiveFrom: '2024-04-01' }));
    const change = await post(
      p,
      body({
        invoicePrefix: 'NW1',
        openingPrefix: 'NW2',
        replacesEntityId: first.body.id,
        replacesVersion: first.body.version,
      }),
    );
    expect(change.status, JSON.stringify(change.body)).toBe(201);
    expect(change.body).toMatchObject({ status: 'scheduled', effectiveFrom: localDay('Asia/Kolkata', 1) });
    const list = await entities(p);
    expect(list.find((e) => e.id === first.body.id)?.effectiveTo).toBe(localDay('Asia/Kolkata', 1));
    const all = await series(p);
    expect(all).toHaveLength(4);
    const fresh = all.filter((s) => s.collectingEntityId === change.body.id);
    expect(fresh.map((s) => [s.series, s.prefix, s.nextNumber, s.used]).sort()).toEqual([
      ['invoice', 'NW1', 1, false],
      ['opening', 'NW2', 1, false],
    ]);
  });

  it('RWA-01: every change emits collecting-entity.changed.v1 that matches its published schema and carries ids and dates only', async () => {
    const p = await prop();
    const first = await post(p, body({ effectiveFrom: '2024-04-01' }));
    const change = await post(
      p,
      body({
        invoicePrefix: 'EV1',
        openingPrefix: 'EV2',
        replacesEntityId: first.body.id,
        replacesVersion: first.body.version,
      }),
    );
    await h.patch(`/properties/${p}/collecting-entities/${change.body.id}`, admin(), {
      version: 1,
      legalName: 'Edited',
    });
    await h.post(`/properties/${p}/collecting-entities/${change.body.id}/cancel-change`, admin(), { version: 2 });
    const rows = await sql<{
      type: string;
      payload: Record<string, unknown>;
      aggregate_id: string;
      tenant_id: string;
      property_id: string;
    }>(
      `SELECT type, payload, aggregate_id, tenant_id, property_id FROM receivables.outbox_event WHERE property_id = $1 ORDER BY id`,
      [p],
    );
    expect(rows.map((r) => (r.payload as { change: string }).change)).toEqual([
      'created',
      'scheduled',
      'updated',
      'cancelled',
    ]);
    for (const r of rows) {
      expect(r.type).toBe('receivables.collecting-entity.changed.v1');
      expect(RECEIVABLES_EVENT_SCHEMAS['receivables.collecting-entity.changed.v1'].safeParse(r.payload).success).toBe(
        true,
      );
      expect(Object.keys(r.payload).sort()).toEqual(['change', 'collectingEntityId', 'effectiveFrom', 'effectiveTo']);
      expect(r.tenant_id).toBe(a.tenantId);
      expect(r.property_id).toBe(p);
    }
    expect(rows[0]!.aggregate_id).toBe(first.body.id);
  });

  it('ADM-01: every write is audited once with actor, tenant, property and the entity id, and a read writes nothing', async () => {
    const p = await prop();
    const first = await post(p, body({ effectiveFrom: '2024-04-01' }));
    await h.get(`/properties/${p}/collecting-entities`, admin());
    await h.get(`/properties/${p}/billing-settings`, admin());
    await h.get(`/properties/${p}/number-series`, admin());
    await h.patch(`/properties/${p}/billing-settings`, admin(), { version: 1, cycle: 'quarterly' });
    const inv = (await series(p)).find((s) => s.series === 'invoice')!;
    await h.patch(`/properties/${p}/number-series/${inv.id}`, admin(), { version: 1, nextNumber: 9 });
    await h.patch(`/properties/${p}/collecting-entities/${first.body.id}`, admin(), {
      version: 1,
      legalName: 'Edited',
    });
    const rows = await auditRows(h, `property_id = $1 AND action LIKE 'receivables.%'`, [p]);
    expect(rows.map((r) => r.action).sort()).toEqual([
      'receivables.billing_settings.updated',
      'receivables.collecting_entity.created',
      'receivables.collecting_entity.updated',
      'receivables.number_series.updated',
    ]);
    for (const r of rows) {
      expect(r.actor_user_id).toBe(a.admin.userId);
      expect(r.tenant_id).toBe(a.tenantId);
      expect(r.entity_id).not.toBeNull();
    }
    const upd = rows.find((r) => r.action === 'receivables.number_series.updated')!;
    expect(upd.before).toMatchObject({ prefix: 'INV', nextNumber: 1 });
    expect(upd.after).toMatchObject({ prefix: 'INV', nextNumber: 9 });
  });
});

describe('OQ-01 / OQ-69 what a tenant gets with default settings', () => {
  it('OQ-69: a second property of the tenant gets its collecting entity with the defaults (no registration, default prefixes)', async () => {
    const p1 = await prop('DefaultsA');
    const p2 = await prop('DefaultsB');
    const one = await post(p1, defaults());
    expect(one.status, JSON.stringify(one.body)).toBe(201);
    const two = await post(p2, defaults());
    expect(
      two.status,
      `a tenant with more than one property cannot create the second entity with defaults: ${JSON.stringify(two.body)}`,
    ).toBe(201);
  });

  it('BR-RWA-02: a change of entity works with the defaults when neither entity has a tax registration', async () => {
    const p = await prop('DefaultsChange');
    const first = await post(p, { ...defaults(), effectiveFrom: '2024-04-01' });
    expect(first.status).toBe(201);
    const change = await post(p, {
      ...defaults(),
      replacesEntityId: first.body.id,
      replacesVersion: first.body.version,
    });
    expect(change.status, `the change with defaults is refused: ${JSON.stringify(change.body)}`).toBe(201);
  });

  it('BR-RWA-02: a change to an entity with its own tax registration works with default prefixes', async () => {
    const p = await prop('DefaultsReg');
    const first = await post(p, body({ effectiveFrom: '2024-04-01' }));
    expect(first.status).toBe(201);
    const change = await post(p, {
      legalName: 'Successor Trust',
      taxRegistration: gstin(),
      bank,
      replacesEntityId: first.body.id,
      replacesVersion: first.body.version,
    });
    expect(change.status, JSON.stringify(change.body)).toBe(201);
  });

  it('OQ-69: the same registration in two properties needs distinct prefixes: the default clash is a clear 409 and leaves nothing behind', async () => {
    const p1 = await prop('SameRegA');
    const p2 = await prop('SameRegB');
    const reg = gstin();
    expect((await post(p1, { legalName: 'Shared GSTIN', taxRegistration: reg, bank })).status).toBe(201);
    // Setup (OQ-83): the defaults of p2 would be free (INV2, OPN2), so the clash is made by naming p1's prefixes.
    const clash = await post(p2, {
      legalName: 'Shared GSTIN',
      taxRegistration: reg,
      bank,
      invoicePrefix: 'INV',
      openingPrefix: 'OPN',
    });
    expect(clash.status).toBe(409);
    expect(clash.body.error.code).toBe('CONFLICT');
    expect(clash.body.error.message).toMatch(/prefix/i);
    expect(await entities(p2)).toEqual([]);
    expect(
      (
        await post(p2, {
          legalName: 'Shared GSTIN',
          taxRegistration: reg,
          bank,
          invoicePrefix: 'SR2',
          openingPrefix: 'SR3',
        })
      ).status,
    ).toBe(201);
  });

  it('@isolation OQ-69 / NFR-08: another tenant can use the same registration and prefixes, and learns nothing from a clash', async () => {
    const pa = await prop('IsoA');
    const pb = await createProperty(h, w.beta.admin.accessToken, `Iso B ${Math.random().toString(36).slice(2, 7)}`);
    const reg = gstin();
    expect((await post(pa, { legalName: 'Same', taxRegistration: reg, bank })).status).toBe(201);
    const other = await post(pb, { legalName: 'Same', taxRegistration: reg, bank }, key(), w.beta.admin.accessToken);
    expect(other.status, JSON.stringify(other.body)).toBe(201);
  });

  it('OQ-69: the invoice and the opening series of one entity cannot be given the same prefix at creation', async () => {
    const p = await prop('SamePrefix');
    const res = await post(p, body({ invoicePrefix: 'ABC', openingPrefix: 'ABC' }));
    expect([400, 409], `identical prefixes accepted: ${res.status} ${JSON.stringify(res.body)}`).toContain(res.status);
  });

  it("OQ-69: a series cannot be edited to the prefix of the entity's other series (two documents would carry one number)", async () => {
    const p = await prop('SamePrefixEdit');
    expect((await post(p, body())).status).toBe(201);
    const [inv, opn] = [
      (await series(p)).find((s) => s.series === 'invoice')!,
      (await series(p)).find((s) => s.series === 'opening')!,
    ];
    const res = await h.patch(`/properties/${p}/number-series/${opn.id}`, admin(), {
      version: opn.version,
      prefix: inv.prefix,
    });
    expect([400, 409], `opening series edited to the invoice prefix: ${res.status}`).toContain(res.status);
  });

  it('OQ-69: editing a prefix to one the tenant already holds under the registration is 409 CONFLICT, and the series is unchanged', async () => {
    const p1 = await prop('EditClashA');
    const p2 = await prop('EditClashB');
    const reg = gstin();
    expect(
      (await post(p1, { legalName: 'E', taxRegistration: reg, bank, invoicePrefix: 'EC1', openingPrefix: 'EC2' }))
        .status,
    ).toBe(201);
    expect(
      (await post(p2, { legalName: 'E', taxRegistration: reg, bank, invoicePrefix: 'EC3', openingPrefix: 'EC4' }))
        .status,
    ).toBe(201);
    const inv = (await series(p2)).find((s) => s.series === 'invoice')!;
    const res = await h.patch(`/properties/${p2}/number-series/${inv.id}`, admin(), { version: 1, prefix: 'ec1' });
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.error.code).toBe('CONFLICT');
    expect((await series(p2)).find((s) => s.id === inv.id)).toMatchObject({ prefix: 'EC3', version: 1 });
  });

  it("OQ-69: changing an entity's registration to one that clashes is 409 CONFLICT, not a server error, and changes nothing", async () => {
    const p1 = await prop('RegClashA');
    const p2 = await prop('RegClashB');
    const reg = gstin();
    expect(
      (await post(p1, { legalName: 'E', taxRegistration: reg, bank, invoicePrefix: 'RC1', openingPrefix: 'RC2' }))
        .status,
    ).toBe(201);
    const second = await post(p2, {
      legalName: 'E',
      taxRegistration: gstin(),
      bank,
      invoicePrefix: 'RC1',
      openingPrefix: 'RC2',
    });
    expect(second.status).toBe(201);
    const res = await h.patch(`/properties/${p2}/collecting-entities/${second.body.id}`, admin(), {
      version: 1,
      taxRegistration: reg,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect((await entities(p2))[0]).toMatchObject({ version: 1 });
  });
});

describe('OQ-04 / OQ-71 the change guard', () => {
  const account = (p: string, balance: number, advance: number) =>
    h.db.superPool.query(
      `INSERT INTO receivables.billable_account (id, tenant_id, property_id, unit_id, balance_minor, advance_balance_minor) VALUES ($1,$2,$3,$4,$5,$6)`,
      [h.ids.next(), a.tenantId, p, h.ids.next(), balance, advance],
    );
  const change = (p: string, n: number, replaced: { replacesEntityId: string; replacesVersion: number }) =>
    post(p, body({ invoicePrefix: `G${n}A`, openingPrefix: `G${n}B`, ...replaced }));

  it('OQ-04: an advance balance blocks the change with 409 ENTITY_CHANGE_BLOCKED naming the blocker', async () => {
    const p = await prop('GuardAdvance');
    const first = await post(p, body({ effectiveFrom: '2024-04-01' }));
    expect(first.status).toBe(201);
    await account(p, 0, 500);
    const res = await change(p, 1, { replacesEntityId: first.body.id, replacesVersion: first.body.version });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ENTITY_CHANGE_BLOCKED');
    expect(JSON.stringify(res.body.error.details)).toContain('advance');
    expect(JSON.stringify(res.body.error.details)).not.toContain('balance');
    expect(await entities(p)).toHaveLength(1);
  });

  it('OQ-04: a balance and an advance together name both blockers', async () => {
    const p = await prop('GuardBoth');
    const first = await post(p, body({ effectiveFrom: '2024-04-01' }));
    expect(first.status).toBe(201);
    await account(p, 100, 0);
    await account(p, 0, 100);
    const res = await change(p, 2, { replacesEntityId: first.body.id, replacesVersion: first.body.version });
    expect(res.status).toBe(409);
    expect(JSON.stringify(res.body.error.details)).toContain('balance');
    expect(JSON.stringify(res.body.error.details)).toContain('advance');
  });

  it('OQ-04: accounts at zero do not block, nor do balances of another property of the tenant', async () => {
    const p = await prop('GuardClear');
    const other = await prop('GuardOther');
    const first = await post(p, body({ effectiveFrom: '2024-04-01' }));
    expect(first.status).toBe(201);
    await account(p, 0, 0);
    await account(other, 9900, 9900);
    const res = await change(p, 3, { replacesEntityId: first.body.id, replacesVersion: first.body.version });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  });

  it('OQ-04: a refused change leaves the idempotency key free: after the balance is cleared the same key and body succeed', async () => {
    const p = await prop('GuardRetry');
    const first = await post(p, body({ effectiveFrom: '2024-04-01' }));
    expect(first.status).toBe(201);
    const accountId = h.ids.next();
    await h.db.superPool.query(
      `INSERT INTO receivables.billable_account (id, tenant_id, property_id, unit_id, balance_minor) VALUES ($1,$2,$3,$4,700)`,
      [accountId, a.tenantId, p, h.ids.next()],
    );
    const idem = key();
    const b = body({
      invoicePrefix: 'GR1',
      openingPrefix: 'GR2',
      replacesEntityId: first.body.id,
      replacesVersion: first.body.version,
    });
    expect((await post(p, b, idem)).status).toBe(409);
    await h.db.superPool.query(`UPDATE receivables.billable_account SET balance_minor = 0 WHERE id = $1`, [accountId]);
    const again = await post(p, b, idem);
    expect(again.status, JSON.stringify(again.body)).toBe(201);
  });
});

describe('OQ-67 cancelling a scheduled change', () => {
  it("OQ-67: cancelling restores the predecessor, retires the change's series and frees its prefixes for a new change", async () => {
    const p = await prop('Cancel1');
    const first = await post(p, body({ effectiveFrom: '2024-04-01' }));
    const reg = gstin();
    const change = await post(p, {
      legalName: 'Successor',
      taxRegistration: reg,
      bank,
      invoicePrefix: 'CN1',
      openingPrefix: 'CN2',
      replacesEntityId: first.body.id,
      replacesVersion: first.body.version,
    });
    const cancelled = await h.post(`/properties/${p}/collecting-entities/${change.body.id}/cancel-change`, admin(), {
      version: 1,
    });
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    expect(cancelled.body).toMatchObject({ status: 'cancelled', version: 2, used: false });
    expect(cancelled.body.bank.accountNumberMasked).toBe('XXXXXXXX0400');
    expect((await entities(p)).find((e) => e.id === first.body.id)).toMatchObject({
      status: 'in_force',
      effectiveTo: null,
    });
    expect((await series(p)).every((s) => s.collectingEntityId === first.body.id)).toBe(true);
    const retired = (
      await sql<{ id: string }>(`SELECT id FROM receivables.number_series WHERE collecting_entity_id = $1`, [
        change.body.id,
      ])
    ).map((r) => r.id);
    expect(retired).toHaveLength(2);
    for (const id of retired) {
      expect(
        (await h.patch(`/properties/${p}/number-series/${id}`, admin(), { version: 1, nextNumber: 3 })).status,
      ).toBe(404);
    }
    const again = await post(p, {
      legalName: 'Successor',
      taxRegistration: reg,
      bank,
      invoicePrefix: 'CN1',
      openingPrefix: 'CN2',
      replacesEntityId: first.body.id,
      // Scheduling and then cancelling moved the predecessor to version 3.
      replacesVersion: 3,
    });
    expect(again.status, JSON.stringify(again.body)).toBe(201);
  });

  it('OQ-67: the entity in force cannot be cancelled, and a cancelled change cannot be cancelled twice (409 INVALID_STATE)', async () => {
    const p = await prop('Cancel2');
    const first = await post(p, body({ effectiveFrom: '2024-04-01' }));
    const inForce = await h.post(`/properties/${p}/collecting-entities/${first.body.id}/cancel-change`, admin(), {
      version: 1,
    });
    expect(inForce.status).toBe(409);
    expect(inForce.body.error.code).toBe('INVALID_STATE');
    const change = await post(
      p,
      body({
        invoicePrefix: 'CT1',
        openingPrefix: 'CT2',
        replacesEntityId: first.body.id,
        replacesVersion: first.body.version,
      }),
    );
    expect(
      (await h.post(`/properties/${p}/collecting-entities/${change.body.id}/cancel-change`, admin(), { version: 1 }))
        .status,
    ).toBe(200);
    const twice = await h.post(`/properties/${p}/collecting-entities/${change.body.id}/cancel-change`, admin(), {
      version: 2,
    });
    expect(twice.status).toBe(409);
    expect(twice.body.error.code).toBe('INVALID_STATE');
  });

  it('OQ-67: after the cancellation another change can be scheduled and the no-overlap rule holds in the database', async () => {
    const p = await prop('Cancel3');
    const first = await post(p, body({ effectiveFrom: '2024-04-01' }));
    const c1 = await post(
      p,
      body({
        invoicePrefix: 'CX1',
        openingPrefix: 'CX2',
        replacesEntityId: first.body.id,
        replacesVersion: first.body.version,
      }),
    );
    await h.post(`/properties/${p}/collecting-entities/${c1.body.id}/cancel-change`, admin(), { version: 1 });
    const c2 = await post(
      p,
      body({
        invoicePrefix: 'CX3',
        openingPrefix: 'CX4',
        replacesEntityId: first.body.id,
        replacesVersion: 3,
      }),
    );
    expect(c2.status, JSON.stringify(c2.body)).toBe(201);
    const live = await sql<{ n: number }>(
      `SELECT count(*)::int AS n FROM receivables.collecting_entity WHERE property_id = $1 AND cancelled_at IS NULL`,
      [p],
    );
    expect(live[0]!.n).toBe(2);
  });
});

describe('RWA-01 editing an entity', () => {
  it('RWA-01: a scheduled change can be edited, but only the first entity may move its date (409 INVALID_STATE)', async () => {
    const p = await prop('Edit1');
    const first = await post(p, body({ effectiveFrom: '2024-04-01' }));
    const change = await post(
      p,
      body({
        invoicePrefix: 'ED1',
        openingPrefix: 'ED2',
        replacesEntityId: first.body.id,
        replacesVersion: first.body.version,
      }),
    );
    const rename = await h.patch(`/properties/${p}/collecting-entities/${change.body.id}`, admin(), {
      version: 1,
      legalName: 'Successor Renamed',
    });
    expect(rename.status).toBe(200);
    const move = await h.patch(`/properties/${p}/collecting-entities/${change.body.id}`, admin(), {
      version: 2,
      effectiveFrom: localDay('Asia/Kolkata', 0),
    });
    expect(move.status).toBe(409);
    expect(move.body.error.code).toBe('INVALID_STATE');
    const moveFirst = await h.patch(`/properties/${p}/collecting-entities/${first.body.id}`, admin(), {
      // Scheduling the change moved the first entity to version 2.
      version: 2,
      effectiveFrom: '2024-05-01',
    });
    expect(moveFirst.status, JSON.stringify(moveFirst.body)).toBe(200);
    expect(moveFirst.body.effectiveFrom).toBe('2024-05-01');
  });

  it('RWA-01 / OQ-66: the first entity may move its date into another financial year, but not into the future or before the year 2000', async () => {
    const p = await prop('Edit2');
    const first = await post(p, body({ effectiveFrom: '2024-04-01' }));
    // M1: the start date may move to another financial year; the series keep their year (no edit rule).
    const otherYear = await h.patch(`/properties/${p}/collecting-entities/${first.body.id}`, admin(), {
      version: 1,
      effectiveFrom: '2024-03-31',
    });
    expect(otherYear.status, JSON.stringify(otherYear.body)).toBe(200);
    const future = await h.patch(`/properties/${p}/collecting-entities/${first.body.id}`, admin(), {
      version: 2,
      effectiveFrom: localDay('Asia/Kolkata', 1),
    });
    expect(future.status).toBe(400);
    const outOfRange = await h.patch(`/properties/${p}/collecting-entities/${first.body.id}`, admin(), {
      version: 2,
      effectiveFrom: '1999-04-01',
    });
    expect(outOfRange.status, `date before the supported years: ${outOfRange.status}`).toBe(400);
  });

  it('RWA-01: a cancelled change cannot be edited (409 INVALID_STATE)', async () => {
    const p = await prop('Edit3');
    const first = await post(p, body({ effectiveFrom: '2024-04-01' }));
    const change = await post(
      p,
      body({
        invoicePrefix: 'ED5',
        openingPrefix: 'ED6',
        replacesEntityId: first.body.id,
        replacesVersion: first.body.version,
      }),
    );
    await h.post(`/properties/${p}/collecting-entities/${change.body.id}/cancel-change`, admin(), { version: 1 });
    const res = await h.patch(`/properties/${p}/collecting-entities/${change.body.id}`, admin(), {
      version: 2,
      legalName: 'Too late',
    });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INVALID_STATE');
  });

  it('RWA-01: new bank details are re-sealed, shown masked, and the stored account digits move with them', async () => {
    const p = await prop('Edit4');
    const first = await post(p, body());
    const before = (
      await sql<{ bank_sealed: Buffer }>(`SELECT bank_sealed FROM receivables.collecting_entity WHERE id = $1`, [
        first.body.id,
      ])
    )[0]!.bank_sealed;
    const res = await h.patch(`/properties/${p}/collecting-entities/${first.body.id}`, admin(), {
      version: 1,
      bank: { ...bank, accountNumber: '555566667777' },
    });
    expect(res.status).toBe(200);
    expect(res.body.bank.accountNumberMasked).toBe('XXXXXXXX7777');
    const after = (
      await sql<{ bank_sealed: Buffer; account_last4: string }>(
        `SELECT bank_sealed, account_last4 FROM receivables.collecting_entity WHERE id = $1`,
        [first.body.id],
      )
    )[0]!;
    expect(after.account_last4).toBe('7777');
    expect(Buffer.compare(before, after.bank_sealed)).not.toBe(0);
    expect(
      (await h.get(`/properties/${p}/collecting-entities/${first.body.id}`, admin())).body.bank.accountNumberMasked,
    ).toBe('XXXXXXXX7777');
  });

  it('RWA-01: a patch that sets the registration to null clears it and the series copies follow', async () => {
    const p = await prop('Edit5');
    const first = await post(p, body({ invoicePrefix: 'NU1', openingPrefix: 'NU2' }));
    const res = await h.patch(`/properties/${p}/collecting-entities/${first.body.id}`, admin(), {
      version: 1,
      taxRegistration: null,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.taxRegistration).toBeNull();
    const rows = await sql<{ tax_registration: string | null }>(
      `SELECT tax_registration FROM receivables.number_series WHERE collecting_entity_id = $1`,
      [first.body.id],
    );
    expect(rows.every((r) => r.tax_registration === null)).toBe(true);
  });
});

describe('ADM-04 / OQ-68 lock after first use', () => {
  it('ADM-04 / OQ-68: after the first number the series, its entity and the start month are locked; other settings and the unused series are not', async () => {
    const p = await prop('Lock1');
    const first = await post(p, body({ effectiveFrom: '2024-04-01', invoicePrefix: 'LK1', openingPrefix: 'LK2' }));
    const [inv, opn] = [
      (await series(p)).find((s) => s.series === 'invoice')!,
      (await series(p)).find((s) => s.series === 'opening')!,
    ];
    const n = await useNumber(p, inv.id);
    // M1: the series is for the financial year of today, whatever the start date.
    expect(n).toMatchObject({
      sequence: 1,
      prefix: 'LK1',
      financialYear: Number(financialYearOf(localDay('Asia/Kolkata', 0) as LocalDate, 4).start.slice(0, 4)),
    });

    const after = (await series(p)).find((s) => s.id === inv.id)!;
    expect(after).toMatchObject({ used: true, nextNumber: 2 });
    for (const patch of [{ prefix: 'NEW' }, { nextNumber: 1 }, { nextNumber: 50 }]) {
      const res = await h.patch(`/properties/${p}/number-series/${inv.id}`, admin(), {
        version: after.version,
        ...patch,
      });
      expect(res.status, JSON.stringify(patch)).toBe(409);
      expect(res.body.error.code).toBe('NUMBER_SERIES_IN_USE');
    }
    const entity = await h.patch(`/properties/${p}/collecting-entities/${first.body.id}`, admin(), {
      version: 1,
      legalName: 'Locked',
    });
    expect(entity.status).toBe(409);
    expect(entity.body.error.code).toBe('INVALID_STATE');
    expect((await entities(p))[0]).toMatchObject({ used: true });
    const month = await h.patch(`/properties/${p}/billing-settings`, admin(), {
      version: 1,
      financialYearStartMonth: 1,
    });
    expect(month.status).toBe(409);
    expect(month.body.error.code).toBe('NUMBER_SERIES_IN_USE');
    const cycle = await h.patch(`/properties/${p}/billing-settings`, admin(), { version: 1, cycle: 'yearly' });
    expect(cycle.status, JSON.stringify(cycle.body)).toBe(200);
    const sameMonth = await h.patch(`/properties/${p}/billing-settings`, admin(), {
      version: 2,
      financialYearStartMonth: 4,
    });
    expect(sameMonth.status, 'restating the start month is not a change').toBe(200);
    // The opening series has issued nothing: its prefix is still editable (OQ-68, per series row).
    const free = await h.patch(`/properties/${p}/number-series/${opn.id}`, admin(), {
      version: opn.version,
      prefix: 'LK9',
    });
    expect(free.status, JSON.stringify(free.body)).toBe(200);
  });

  it('OQ-68: the lock is per property: a property that has issued nothing can still change its start month', async () => {
    const used = await prop('Lock2a');
    const free = await prop('Lock2b');
    await post(used, body({ effectiveFrom: '2024-04-01' }));
    await post(free, body({ effectiveFrom: '2024-04-01' }));
    await useNumber(used, (await series(used)).find((s) => s.series === 'invoice')!.id);
    expect(
      (await h.patch(`/properties/${free}/billing-settings`, admin(), { version: 1, financialYearStartMonth: 1 }))
        .status,
    ).toBe(200);
  });

  it('ADM-04: a stale series version after the first use is 409 VERSION_CONFLICT, and the use of a number moves the version', async () => {
    const p = await prop('Lock3');
    await post(p, body());
    const inv = (await series(p)).find((s) => s.series === 'invoice')!;
    await useNumber(p, inv.id);
    const res = await h.patch(`/properties/${p}/number-series/${inv.id}`, admin(), {
      version: inv.version,
      nextNumber: 5,
    });
    expect(res.status).toBe(409);
    expect(['VERSION_CONFLICT', 'NUMBER_SERIES_IN_USE']).toContain(res.body.error.code);
  });
});

describe('BR-MNY-05 / ADM-04 the financial year follows the start month', () => {
  it("ADM-04: changing the start month before any number is issued moves the entity's series to the matching financial year", async () => {
    await onClock('2027-02-15T12:00:00', async () => {
      const p = await prop('Fy1');
      expect((await post(p, body({ effectiveFrom: '2025-01-15' }))).status).toBe(201);
      // M1 / OQ-66: the series are for the year of today. 15 February 2027 is in 2026 when the year starts in April.
      expect((await series(p)).map((s) => s.financialYear)).toEqual([2026, 2026]);
      const res = await h.patch(`/properties/${p}/billing-settings`, admin(), {
        version: 1,
        financialYearStartMonth: 1,
      });
      expect(res.status).toBe(200);
      expect(
        (await series(p)).map((s) => s.financialYear),
        'the unused series were re-keyed to the January-start year (2027) when the start month changed to January',
      ).toEqual([2027, 2027]);
      const stored = await sql<{ financial_year: number }>(
        `SELECT financial_year FROM receivables.number_series WHERE property_id = $1`,
        [p],
      );
      expect(stored.map((r) => r.financial_year)).toEqual([2027, 2027]);
    });
  });

  it('BR-MNY-05: a series created under a January start month is labelled with its one calendar year, as the shared financial year is', async () => {
    await onClock('2027-02-15T12:00:00', async () => {
      const p = await prop('Fy2');
      expect(
        (await h.patch(`/properties/${p}/billing-settings`, admin(), { version: 1, financialYearStartMonth: 1 }))
          .status,
      ).toBe(200);
      expect((await post(p, body({ effectiveFrom: '2025-01-15' }))).status).toBe(201);
      const labels = (await series(p)).map((s) => [s.financialYear, s.financialYearLabel]);
      expect(labels).toEqual([
        [2027, '2027'],
        [2027, '2027'],
      ]);
    });
  });

  it.each([
    ['2027-02-15T12:00:00', 2026, '2026-27'],
    ['2027-04-02T12:00:00', 2027, '2027-28'],
  ] as const)(
    'OQ-66 / OQ-82: on a fixed clock at %s a back-dated entity gets the series year %i, labelled %s',
    async (at, year, label) => {
      await onClock(at, async () => {
        const p = await prop('Fy5');
        expect((await post(p, body({ effectiveFrom: '2024-04-01' }))).status).toBe(201);
        expect((await series(p)).map((s) => [s.series, s.financialYear, s.financialYearLabel]).sort()).toEqual([
          ['invoice', year, label],
          ['opening', year, label],
        ]);
      });
    },
  );

  it('BR-MNY-05: with the default April start the label is the start and end years', async () => {
    const p = await prop('Fy3');
    await post(p, body({ effectiveFrom: '2024-04-01' }));
    // M1: the series are for the financial year of today (April start), labelled start-end.
    expect((await series(p)).map((s) => s.financialYearLabel)).toEqual([
      financialYearOf(localDay('Asia/Kolkata', 0) as LocalDate, 4).label,
      financialYearOf(localDay('Asia/Kolkata', 0) as LocalDate, 4).label,
    ]);
  });

  it('OQ-68: a first entity back-dated to an earlier year still leaves a series for the current financial year whose prefix and number can be set before its first use', async () => {
    const p = await prop('Fy4');
    expect(
      (await post(p, body({ effectiveFrom: '2024-04-01', invoicePrefix: 'RO1', openingPrefix: 'RO2' }))).status,
    ).toBe(201);
    const today = localDay('Asia/Kolkata', 0) as LocalDate;
    const current = Number(financialYearOf(today, 4).start.slice(0, 4));
    expect(
      (await series(p)).some((s) => s.financialYear === current),
      `only the series of 2024 exist; the series of the current financial year (${current}) cannot be configured before its first number`,
    ).toBe(true);
  });

  it('BIL-04: the defaults are read at version 1 without storing anything, and the first change stores the row at version 2', async () => {
    const p = await prop('Settings1');
    const read = await h.get(`/properties/${p}/billing-settings`, admin());
    expect(read.body).toEqual({
      cycle: 'monthly',
      invoiceDay: 1,
      dueOffsetDays: 15,
      skipVacantUnits: false,
      roundOffEnabled: false,
      runMode: 'wait_for_approval',
      batchSize: 100,
      proRataEnabled: false,
      parkingIncluded: true,
      financialYearStartMonth: 4,
      signedLinkSeconds: 300,
      version: 1,
    });
    expect(await sql(`SELECT 1 FROM receivables.property_billing WHERE property_id = $1`, [p])).toHaveLength(0);
    const changed = await h.patch(`/properties/${p}/billing-settings`, admin(), { version: 1, runMode: 'auto_post' });
    expect(changed.body).toMatchObject({ runMode: 'auto_post', cycle: 'monthly', version: 2 });
    expect(await sql(`SELECT 1 FROM receivables.property_billing WHERE property_id = $1`, [p])).toHaveLength(1);
  });

  it("BIL-04: settings of two properties are independent, and one property's change never shows in the other", async () => {
    const p1 = await prop('Settings2a');
    const p2 = await prop('Settings2b');
    await h.patch(`/properties/${p1}/billing-settings`, admin(), { version: 1, cycle: 'yearly', batchSize: 7 });
    expect((await h.get(`/properties/${p2}/billing-settings`, admin())).body).toMatchObject({
      cycle: 'monthly',
      batchSize: 100,
      version: 1,
    });
  });
});

describe('BR-MNY-06 the property-local day in unusual timezones', () => {
  it.each(['Pacific/Kiritimati', 'Pacific/Pago_Pago', 'Asia/Kathmandu', 'America/Los_Angeles'])(
    'BR-MNY-06 / OQ-67: in %s the first entity starts on the local day, tomorrow is refused and a change starts the next local day',
    async (tz) => {
      const p = await prop('Tz', tz);
      const refused = await post(p, body({ effectiveFrom: localDay(tz, 1) }));
      expect(refused.status, `${tz} local tomorrow ${localDay(tz, 1)}`).toBe(400);
      const first = await post(p, body({ effectiveFrom: localDay(tz, 0) }));
      expect(first.status, `${tz} local today ${localDay(tz, 0)}: ${JSON.stringify(first.body)}`).toBe(201);
      expect(first.body.effectiveFrom).toBe(localDay(tz, 0));
      const change = await post(
        p,
        body({
          invoicePrefix: 'TZ1',
          openingPrefix: 'TZ2',
          replacesEntityId: first.body.id,
          replacesVersion: first.body.version,
        }),
      );
      expect(change.status, JSON.stringify(change.body)).toBe(201);
      expect(change.body.effectiveFrom).toBe(localDay(tz, 1));
      const list = await entities(p);
      expect(list.map((e) => e.status).sort()).toEqual(['in_force', 'scheduled']);
    },
  );
});
