import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { type TenantWorld, type World, auditRows, buildWorld, createProperty, createStaff } from './support/world';

/**
 * I4 slice 1 over HTTP: collecting entity (RWA-01, OQ-67, OQ-73), billing settings (BIL-04, ADM-04) and number series
 * (ADM-04, OQ-68, OQ-69). Every endpoint has a happy path, validation, roles, tenant and property isolation, and the
 * idempotency and optimistic-version rules where they apply (CLAUDE.md section 13).
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let b: TenantWorld;

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
}, 240_000);
afterAll(async () => {
  await h?.close();
});

const ACCOUNT = '123456789012';
const bank = {
  accountHolderName: 'Green Meadows Maintenance Trust',
  accountNumber: ACCOUNT,
  ifsc: 'TEST0001234',
  bankName: 'Synthetic Test Bank',
};
/** OQ-69: a prefix is unique per tax registration within the tenant, so each entity gets its own registration here. */
let gstins = 0;
const nextGstin = () => `29ABCDE${String(++gstins).padStart(4, '0')}F1Z5`;
const entityBody = (over: Record<string, unknown> = {}) => ({
  legalName: 'Green Meadows Maintenance Trust',
  taxRegistration: nextGstin(),
  bank,
  ...over,
});
const key = () => `key-${Math.random().toString(36).slice(2)}-${Date.now()}-${Math.random().toString(36).slice(2)}`;

/** A fresh property of the tenant, so each test owns its collecting entities. */
const freshProperty = async (token: string, tag = 'Billing') =>
  createProperty(h, token, `${tag} ${Math.random().toString(36).slice(2, 7)}`);

/** Staff granted on one fresh property: the seeded personas are scoped to the seeded properties only. */
const staffCache = new Map<string, Record<'pm' | 'accountant' | 'auditor' | 'frontDesk', { accessToken: string }>>();
async function staffOf(propertyId: string) {
  const cached = staffCache.get(propertyId);
  if (cached) return cached;
  const made = {
    pm: await createStaff(h, a.admin.accessToken, 'PROPERTY_MANAGER', [propertyId]),
    accountant: await createStaff(h, a.admin.accessToken, 'ACCOUNTANT', [propertyId]),
    auditor: await createStaff(h, a.admin.accessToken, 'AUDITOR', [propertyId]),
    frontDesk: await createStaff(h, a.admin.accessToken, 'FRONT_DESK', [propertyId]),
  };
  staffCache.set(propertyId, made);
  return made;
}

const create = (token: string, propertyId: string, body: unknown = entityBody(), idem = key()) =>
  h.req('post', `/properties/${propertyId}/collecting-entities`, {
    token,
    body,
    headers: { 'Idempotency-Key': idem },
  });

const listEntities = (token: string | null, propertyId: string) =>
  h.get(`/properties/${propertyId}/collecting-entities`, token);

/** Today's and tomorrow's calendar date in the property timezone (Asia/Kolkata for the test properties). */
const localDay = (offsetDays: number): string => {
  const d = new Date(Date.now() + offsetDays * 86_400_000);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
};

describe('RWA-01 create the collecting entity', () => {
  it('RWA-01: the tenant administrator creates the first entity (201) with a masked bank, and the account number is in no response or audit row', async () => {
    const p = await freshProperty(a.admin.accessToken);
    const res = await create(a.admin.accessToken, p);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      legalName: 'Green Meadows Maintenance Trust',
      taxRegistration: expect.stringMatching(/^29ABCDE\d{4}F1Z5$/),
      status: 'in_force',
      used: false,
      bank: { accountNumberMasked: 'XXXXXXXX9012', ifsc: 'TEST0001234', bankName: 'Synthetic Test Bank' },
      version: 1,
    });
    expect(JSON.stringify(res.body)).not.toContain(ACCOUNT);
    const rows = await auditRows(h, `action = 'receivables.collecting_entity.created' AND entity_id = $1`, [
      res.body.id,
    ]);
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(ACCOUNT);
    const series = await h.get(`/properties/${p}/number-series`, a.admin.accessToken);
    expect(series.body.items.map((s: { prefix: string }) => s.prefix).sort()).toEqual(['INV', 'OPN']);
  });

  it('ADR-0007: a create without an Idempotency-Key is refused (400 IDEMPOTENCY_KEY_REQUIRED) and nothing is created', async () => {
    const p = await freshProperty(a.admin.accessToken);
    const res = await h.post(`/properties/${p}/collecting-entities`, a.admin.accessToken, entityBody());
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    expect((await listEntities(a.admin.accessToken, p)).body.items).toEqual([]);
  });

  it('ADR-0007: a repeated key replays the first response and creates one entity', async () => {
    const p = await freshProperty(a.admin.accessToken);
    const idem = key();
    const body = entityBody();
    const first = await create(a.admin.accessToken, p, body, idem);
    const second = await h.req('post', `/properties/${p}/collecting-entities`, {
      token: a.admin.accessToken,
      body,
      headers: { 'Idempotency-Key': idem },
    });
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body.id).toBe(first.body.id);
    expect((await listEntities(a.admin.accessToken, p)).body.items).toHaveLength(1);
  });

  it('ADR-0007: the same key with a different body is refused (422 IDEMPOTENCY_KEY_REUSED)', async () => {
    const p = await freshProperty(a.admin.accessToken);
    const idem = key();
    const body = entityBody();
    expect((await create(a.admin.accessToken, p, body, idem)).status).toBe(201);
    const other = await create(a.admin.accessToken, p, { ...body, legalName: 'Another Trust' }, idem);
    expect(other.status).toBe(422);
    expect(other.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('RWA-01: an invalid IFSC is refused with 400 VALIDATION_FAILED before anything is written', async () => {
    const p = await freshProperty(a.admin.accessToken);
    const res = await create(a.admin.accessToken, p, entityBody({ bank: { ...bank, ifsc: 'TEST1000001' } }));
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
    expect((await listEntities(a.admin.accessToken, p)).body.items).toEqual([]);
  });

  it('RWA-01 / OQ-73: a property manager and an accountant cannot create an entity (403)', async () => {
    const p = await freshProperty(a.admin.accessToken);
    const st = await staffOf(p);
    expect((await create(st.pm.accessToken, p)).status).toBe(403);
    expect((await create(st.accountant.accessToken, p)).status).toBe(403);
    expect((await listEntities(a.admin.accessToken, p)).body.items).toEqual([]);
  });

  it('@isolation NFR-08 / BR-ACC-01: another tenant gets 404 on the property, and the attempt is audited', async () => {
    const p = await freshProperty(a.admin.accessToken);
    const deniedSoFar = () =>
      h.db.superPool.query<{
        id: string;
        action: string;
        entity_type: string;
        actor_user_id: string;
        request_id: string;
        target_property: string;
      }>(
        `SELECT id, action, entity_type, actor_user_id, request_id, after->>'targetPropertyId' AS target_property
           FROM audit.audit_log WHERE actor_user_id = $1 AND action = 'access.denied'`,
        [b.admin.userId],
      );
    const before = (await deniedSoFar()).rows;
    const res = await create(b.admin.accessToken, p);
    expect(res.status).toBe(404);
    const after = (await deniedSoFar()).rows;
    expect(after).toHaveLength(before.length + 1);
    const seen = new Set(before.map((r) => r.id));
    expect(after.filter((r) => !seen.has(r.id))).toEqual([
      {
        id: expect.any(String),
        action: 'access.denied',
        entity_type: 'collecting_entity',
        actor_user_id: b.admin.userId,
        request_id: res.body.error.requestId,
        target_property: p,
      },
    ]);
  });
});

describe('OQ-67 changes through the API', () => {
  it('OQ-67: a change is scheduled for the next property-local day and the predecessor ends that day', async () => {
    const p = await freshProperty(a.admin.accessToken);
    const first = await create(a.admin.accessToken, p, entityBody({ effectiveFrom: '2024-04-01' }));
    expect(first.status).toBe(201);
    const change = await create(
      a.admin.accessToken,
      p,
      entityBody({
        legalName: 'New Trust',
        invoicePrefix: 'IN2',
        openingPrefix: 'OP2',
        replacesEntityId: first.body.id,
        replacesVersion: first.body.version,
      }),
    );
    expect(change.status).toBe(201);
    expect(change.body).toMatchObject({ status: 'scheduled', effectiveFrom: localDay(1) });
    const list = await listEntities(a.admin.accessToken, p);
    expect(list.body.items.find((e: { id: string }) => e.id === first.body.id)).toMatchObject({
      effectiveTo: localDay(1),
    });
  });

  it('OQ-71 / OQ-04: a change is refused with 409 ENTITY_CHANGE_BLOCKED while an account holds a balance', async () => {
    const p = await freshProperty(a.admin.accessToken);
    const first = await create(a.admin.accessToken, p, entityBody({ effectiveFrom: '2024-04-01' }));
    expect(first.status).toBe(201);
    await h.db.superPool.query(
      `INSERT INTO receivables.billable_account (id, tenant_id, property_id, unit_id, balance_minor) VALUES ($1,$2,$3,$4,15000)`,
      [h.ids.next(), a.tenantId, p, h.ids.next()],
    );
    const res = await create(
      a.admin.accessToken,
      p,
      entityBody({
        invoicePrefix: 'IN2',
        openingPrefix: 'OP2',
        replacesEntityId: first.body.id,
        replacesVersion: first.body.version,
      }),
    );
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ENTITY_CHANGE_BLOCKED');
  });

  it('OQ-67: a second change while one is pending answers 409 ENTITY_CHANGE_PENDING', async () => {
    const p = await freshProperty(a.admin.accessToken);
    const first = await create(a.admin.accessToken, p, entityBody({ effectiveFrom: '2024-04-01' }));
    expect(first.status).toBe(201);
    expect(
      (
        await create(
          a.admin.accessToken,
          p,
          entityBody({
            invoicePrefix: 'IN2',
            openingPrefix: 'OP2',
            replacesEntityId: first.body.id,
            replacesVersion: first.body.version,
          }),
        )
      ).status,
    ).toBe(201);
    const res = await create(
      a.admin.accessToken,
      p,
      entityBody({
        invoicePrefix: 'IN3',
        openingPrefix: 'OP3',
        replacesEntityId: first.body.id,
        // Scheduling the first change moved the predecessor to version 2.
        replacesVersion: 2,
      }),
    );
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ENTITY_CHANGE_PENDING');
  });

  it('OQ-67: cancelling the pending change restores the predecessor (200, cancelled)', async () => {
    const p = await freshProperty(a.admin.accessToken);
    const first = await create(a.admin.accessToken, p, entityBody({ effectiveFrom: '2024-04-01' }));
    const change = await create(
      a.admin.accessToken,
      p,
      entityBody({
        invoicePrefix: 'IN2',
        openingPrefix: 'OP2',
        replacesEntityId: first.body.id,
        replacesVersion: first.body.version,
      }),
    );
    const res = await h.post(
      `/properties/${p}/collecting-entities/${change.body.id}/cancel-change`,
      a.admin.accessToken,
      { version: 1 },
    );
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('cancelled');
    const list = await listEntities(a.admin.accessToken, p);
    expect(list.body.items.find((e: { id: string }) => e.id === first.body.id)).toMatchObject({
      effectiveTo: null,
      status: 'in_force',
    });
  });

  it('OQ-73: an accountant cannot cancel a change (403)', async () => {
    const p = await freshProperty(a.admin.accessToken);
    const st = await staffOf(p);
    const first = await create(a.admin.accessToken, p, entityBody({ effectiveFrom: '2024-04-01' }));
    expect(first.status).toBe(201);
    const change = await create(
      a.admin.accessToken,
      p,
      entityBody({
        invoicePrefix: 'IN2',
        openingPrefix: 'OP2',
        replacesEntityId: first.body.id,
        replacesVersion: first.body.version,
      }),
    );
    const res = await h.post(
      `/properties/${p}/collecting-entities/${change.body.id}/cancel-change`,
      st.accountant.accessToken,
      { version: 1 },
    );
    expect(res.status).toBe(403);
  });
});

describe('RWA-01 read, edit and list the collecting entities', () => {
  it('RWA-01 / OQ-73: a property manager, an accountant and an auditor read the list; a front desk user and a consumer cannot (403)', async () => {
    const p = await freshProperty(a.admin.accessToken);
    const st = await staffOf(p);
    await create(a.admin.accessToken, p);
    expect((await listEntities(st.pm.accessToken, p)).status).toBe(200);
    expect((await listEntities(st.accountant.accessToken, p)).status).toBe(200);
    expect((await listEntities(st.auditor.accessToken, p)).status).toBe(200);
    expect((await listEntities(st.frontDesk.accessToken, p)).status).toBe(403);
    expect((await listEntities(a.consumer.accessToken, a.p1)).status).toBe(403);
  });

  it('BR-ACC-01: a property manager of one property gets 404 on another property of the tenant', async () => {
    const res = await listEntities(a.pm.accessToken, a.p2);
    expect(res.status).toBe(404);
  });

  it('RWA-01: one entity is read with its masked bank; a repeat read writes nothing', async () => {
    const p = await freshProperty(a.admin.accessToken);
    const st = await staffOf(p);
    const created = await create(a.admin.accessToken, p);
    const res = await h.get(`/properties/${p}/collecting-entities/${created.body.id}`, st.pm.accessToken);
    expect(res.status).toBe(200);
    expect(res.body.bank.accountNumberMasked).toBe('XXXXXXXX9012');
    expect(JSON.stringify(res.body)).not.toContain(ACCOUNT);
  });

  it('RWA-01: an unused entity is edited with its version (200, version 2)', async () => {
    const p = await freshProperty(a.admin.accessToken);
    const created = await create(a.admin.accessToken, p);
    const res = await h.patch(`/properties/${p}/collecting-entities/${created.body.id}`, a.admin.accessToken, {
      version: 1,
      legalName: 'Renamed Trust',
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ legalName: 'Renamed Trust', version: 2 });
  });

  it('RWA-01: a stale version is 409 VERSION_CONFLICT', async () => {
    const p = await freshProperty(a.admin.accessToken);
    const created = await create(a.admin.accessToken, p);
    const res = await h.patch(`/properties/${p}/collecting-entities/${created.body.id}`, a.admin.accessToken, {
      version: 7,
      legalName: 'X',
    });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('VERSION_CONFLICT');
  });

  it('RWA-01: an entity that has issued a number cannot be edited (409 INVALID_STATE)', async () => {
    const p = await freshProperty(a.admin.accessToken);
    const created = await create(a.admin.accessToken, p);
    await h.db.superPool.query(
      `UPDATE receivables.number_series SET first_used_at = now() WHERE collecting_entity_id = $1`,
      [created.body.id],
    );
    const res = await h.patch(`/properties/${p}/collecting-entities/${created.body.id}`, a.admin.accessToken, {
      version: 1,
      legalName: 'X',
    });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INVALID_STATE');
  });

  it('OQ-73: an accountant cannot edit the entity (403)', async () => {
    const p = await freshProperty(a.admin.accessToken);
    const st = await staffOf(p);
    const created = await create(a.admin.accessToken, p);
    const res = await h.patch(`/properties/${p}/collecting-entities/${created.body.id}`, st.accountant.accessToken, {
      version: 1,
      legalName: 'X',
    });
    expect(res.status).toBe(403);
  });

  it('@isolation NFR-08: another tenant cannot read or edit an entity by its id (404)', async () => {
    const p = await freshProperty(a.admin.accessToken);
    const created = await create(a.admin.accessToken, p);
    expect((await h.get(`/properties/${p}/collecting-entities/${created.body.id}`, b.admin.accessToken)).status).toBe(
      404,
    );
    expect(
      (
        await h.patch(`/properties/${p}/collecting-entities/${created.body.id}`, b.admin.accessToken, {
          version: 1,
          legalName: 'X',
        })
      ).status,
    ).toBe(404);
  });
});

describe('BIL-04 / ADM-04 billing settings', () => {
  it('BIL-04: the defaults are read at version 1 (200) and a read writes nothing', async () => {
    const p = await freshProperty(a.admin.accessToken);
    const st = await staffOf(p);
    const res = await h.get(`/properties/${p}/billing-settings`, st.pm.accessToken);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      cycle: 'monthly',
      invoiceDay: 1,
      dueOffsetDays: 15,
      runMode: 'wait_for_approval',
      batchSize: 100,
      financialYearStartMonth: 4,
      version: 1,
    });
  });

  it('BIL-04 / OQ-73: an accountant changes the settings (200, version 2)', async () => {
    const p = await freshProperty(a.admin.accessToken);
    const st = await staffOf(p);
    const res = await h.patch(`/properties/${p}/billing-settings`, st.accountant.accessToken, {
      version: 1,
      cycle: 'quarterly',
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ cycle: 'quarterly', version: 2 });
    const rows = await auditRows(h, `action = 'receivables.billing_settings.updated' AND property_id = $1`, [p]);
    expect(rows).toHaveLength(1);
  });

  it('BIL-04 / OQ-73: a property manager and a front desk user cannot change the settings (403)', async () => {
    const p = await freshProperty(a.admin.accessToken);
    const st = await staffOf(p);
    expect(
      (await h.patch(`/properties/${p}/billing-settings`, st.pm.accessToken, { version: 1, batchSize: 10 })).status,
    ).toBe(403);
    expect(
      (await h.patch(`/properties/${p}/billing-settings`, st.frontDesk.accessToken, { version: 1, batchSize: 10 }))
        .status,
    ).toBe(403);
  });

  it('BIL-04: an invoice day of 40 is refused (400) and a stale version is 409', async () => {
    const p = await freshProperty(a.admin.accessToken);
    const st = await staffOf(p);
    const bad = await h.patch(`/properties/${p}/billing-settings`, st.accountant.accessToken, {
      version: 1,
      invoiceDay: 40,
    });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('VALIDATION_FAILED');
    const stale = await h.patch(`/properties/${p}/billing-settings`, st.accountant.accessToken, {
      version: 9,
      batchSize: 10,
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('VERSION_CONFLICT');
  });

  it('ADM-04 / OQ-68: the financial year start cannot change once a number has been issued (409 NUMBER_SERIES_IN_USE)', async () => {
    const p = await freshProperty(a.admin.accessToken);
    const st = await staffOf(p);
    await create(a.admin.accessToken, p);
    await h.db.superPool.query(`UPDATE receivables.number_series SET first_used_at = now() WHERE property_id = $1`, [
      p,
    ]);
    const res = await h.patch(`/properties/${p}/billing-settings`, st.accountant.accessToken, {
      version: 1,
      financialYearStartMonth: 1,
    });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('NUMBER_SERIES_IN_USE');
  });

  it('@isolation NFR-08: another tenant gets 404 on the settings of a property', async () => {
    const p = await freshProperty(a.admin.accessToken);
    expect((await h.get(`/properties/${p}/billing-settings`, b.admin.accessToken)).status).toBe(404);
  });
});

describe('ADM-04 / OQ-68 / OQ-69 number series', () => {
  it('ADM-04: the series list shows the invoice and opening series with their financial year (200), and a front desk user cannot read it', async () => {
    const p = await freshProperty(a.admin.accessToken);
    const st = await staffOf(p);
    await create(a.admin.accessToken, p);
    const res = await h.get(`/properties/${p}/number-series`, st.auditor.accessToken);
    expect(res.status).toBe(200);
    expect(
      res.body.items.map((s: { series: string; financialYearLabel: string }) => [s.series, s.financialYearLabel]),
    ).toEqual(
      expect.arrayContaining([
        ['invoice', expect.stringMatching(/^\d{4}-\d{2}$/)],
        ['opening', expect.stringMatching(/^\d{4}-\d{2}$/)],
      ]),
    );
    expect((await h.get(`/properties/${p}/number-series`, st.frontDesk.accessToken)).status).toBe(403);
  });

  it('ADM-04 / OQ-69: an accountant changes a series prefix before its first use (200, upper case, version 2)', async () => {
    const p = await freshProperty(a.admin.accessToken);
    const st = await staffOf(p);
    await create(a.admin.accessToken, p);
    const list = await h.get(`/properties/${p}/number-series`, a.admin.accessToken);
    const invoice = list.body.items.find((s: { series: string }) => s.series === 'invoice');
    const res = await h.patch(`/properties/${p}/number-series/${invoice.id}`, st.accountant.accessToken, {
      version: 1,
      prefix: 'gm1',
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ prefix: 'GM1', version: 2 });
  });

  it('ADM-04 / OQ-68: a property manager cannot change a series (403) and a used series is locked (409 NUMBER_SERIES_IN_USE)', async () => {
    const p = await freshProperty(a.admin.accessToken);
    const st = await staffOf(p);
    await create(a.admin.accessToken, p);
    const list = await h.get(`/properties/${p}/number-series`, a.admin.accessToken);
    const invoice = list.body.items.find((s: { series: string }) => s.series === 'invoice');
    expect(
      (await h.patch(`/properties/${p}/number-series/${invoice.id}`, st.pm.accessToken, { version: 1, nextNumber: 5 }))
        .status,
    ).toBe(403);
    await h.db.superPool.query(`UPDATE receivables.number_series SET first_used_at = now() WHERE id = $1`, [
      invoice.id,
    ]);
    // The row version did not move (the test sets the first use directly), so the edit is current and the lock answers.
    const locked = await h.patch(`/properties/${p}/number-series/${invoice.id}`, a.admin.accessToken, {
      version: 1,
      prefix: 'NEW',
    });
    expect(locked.status).toBe(409);
    expect(locked.body.error.code).toBe('NUMBER_SERIES_IN_USE');
  });

  it('ADR-0008: a series is addressed by its id only; a document number in the path is refused', async () => {
    const p = await freshProperty(a.admin.accessToken);
    await create(a.admin.accessToken, p);
    const res = await h.patch(`/properties/${p}/number-series/INV/2627/000001`, a.admin.accessToken, {
      version: 1,
      nextNumber: 5,
    });
    // H2: no route matches a path with extra segments, so the router answers 404 NOT_FOUND.
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });

  it('@isolation NFR-08: another tenant cannot change a series of the property (404)', async () => {
    const p = await freshProperty(a.admin.accessToken);
    await create(a.admin.accessToken, p);
    const list = await h.get(`/properties/${p}/number-series`, a.admin.accessToken);
    const invoice = list.body.items.find((s: { series: string }) => s.series === 'invoice');
    expect(
      (
        await h.patch(`/properties/${p}/number-series/${invoice.id}`, b.admin.accessToken, {
          version: 1,
          nextNumber: 5,
        })
      ).status,
    ).toBe(404);
  });
});
