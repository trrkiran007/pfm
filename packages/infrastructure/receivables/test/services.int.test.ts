import { createHash } from 'node:crypto';
import {
  CollectingEntityService,
  BillingSettingsService,
  NumberSeriesService,
  type ReceivablesDeps,
} from '@propsquare/application-receivables';
import { PgAccessDenialLog } from '@propsquare/infrastructure-audit';
import { UuidV7Generator, withRequestTransaction } from '@propsquare/platform';
import type { Actor, Grant } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { allocateSeriesNumber } from '../src/allocation';
import { ReceivablesBankVault, parseReceivablesKek } from '../src/bank-vault';
import { ReceivablesGatewayVault } from '../src/gateway-vault';
import { PgReceivablesUnitOfWork } from '../src/unit-of-work';
import { startDb, type TestDb } from './support/db';

/**
 * The receivables use cases over real PostgreSQL: RLS, locks, idempotency and concurrency (RWA-01, OQ-67, ADM-04,
 * OQ-68, OQ-69, OQ-73, ADR-0007, NFR-08). Each test seeds its own tenant and properties.
 */
let db: TestDb;
const ids = new UuidV7Generator();
const KEK = parseReceivablesKek(Buffer.alloc(32, 9).toString('base64'));
const NOW = new Date('2026-11-22T10:00:00Z');
const clock = { now: () => NOW };
const BANK = {
  accountHolderName: 'Green Meadows Maintenance Trust',
  accountNumber: '123456789012',
  ifsc: 'TEST0001234',
  bankName: 'Synthetic Test Bank',
};
const META = { requestId: '0195f3a0-0000-7000-8000-0000000000ff', ip: null, userAgent: null };

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

interface World {
  readonly tenant: string;
  readonly property: string;
  readonly admin: Actor;
  readonly accountant: Actor;
  readonly pm: Actor;
  readonly svc: { entities: CollectingEntityService; settings: BillingSettingsService; series: NumberSeriesService };
  readonly deps: ReceivablesDeps;
}

const actorOf = (tenant: string, role: Grant['role'], propertyId: string | null): Actor => ({
  userId: ids.next(),
  sessionId: ids.next(),
  isPlatformAdmin: false,
  activeTenantId: tenant,
  activePropertyId: propertyId,
  grants: [{ role, tenantId: tenant, propertyId }],
});

/** A tenant with one property, the billing module on, and a deps bundle over the runtime pool (ps_app, RLS on). */
function world(property: string = ids.next(), tenant: string = ids.next()): World {
  const deps: ReceivablesDeps = {
    // I4 slice 5 (OQ-66): the digest of a run snapshot (SHA-256, as composition binds it).
    digest: (text: string) => createHash('sha256').update(text).digest('hex'),
    uow: new PgReceivablesUnitOfWork({ pool: db.appPool, kek: KEK, ids, clock }),
    denials: new PgAccessDenialLog(db.appPool, { kek: KEK, ids, clock }),
    ids,
    clock,
    properties: {
      find: async (t, p) =>
        t === tenant && p === property ? { timezone: 'Asia/Kolkata', archived: false, name: 'Green Meadows' } : null,
    },
    modules: { isEnabled: async () => true },
    bank: new ReceivablesBankVault(KEK),
    gatewaySecrets: new ReceivablesGatewayVault(KEK),
    flags: { isEnabled: async () => true },
    numberLookups: { hit: async () => ({ allowed: true }) },
    // I4 slice 2: no billing party is read by these I4 slice 1 scenarios.
    // I4 slice 4 (BIL-01): the template's charge heads are read at the first billing setup; none here.
    parties: {
      allUnits: async () => [],
      units: async () => [],
      primaryOccupants: async () => [],
      parkingAllotments: async () => [],
      occupanciesOverlapping: async () => [],
      billableMembers: async () => [],
      members: async () => [],
      templateChargeHeads: async () => [],
      structureNodeIds: async () => [],
      existingUnitIds: async () => [],
      unitTypeIds: async () => [],
    },
  };
  return {
    tenant,
    property,
    admin: actorOf(tenant, 'TENANT_ADMIN', null),
    accountant: actorOf(tenant, 'ACCOUNTANT', property),
    pm: actorOf(tenant, 'PROPERTY_MANAGER', property),
    deps,
    svc: {
      entities: new CollectingEntityService(deps),
      settings: new BillingSettingsService(deps),
      series: new NumberSeriesService(deps),
    },
  };
}

const create = (w: World, key: string, over: Record<string, unknown> = {}) =>
  w.svc.entities.create(
    w.admin,
    w.property,
    {
      legalName: 'Green Meadows Maintenance Trust',
      taxRegistration: '29ABCDE1234F1Z5',
      bank: BANK,
      idempotency: { key, requestHash: `hash-${key}` },
      ...over,
    },
    META,
  );

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * H3: resolves once a backend of this database is waiting on a lock while running a `FOR UPDATE` on `table`. It polls the
 * server's own view (pg_stat_activity), so a test proves that the second transaction waited, not that a timer ran out.
 */
async function untilLockWait(table: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const { rows } = await db.superPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid()
          AND wait_event_type = 'Lock' AND query ILIKE $1 AND query ILIKE '%for update%'`,
      [`%${table}%`],
    );
    if ((rows[0]?.n ?? 0) > 0) return;
    if (Date.now() > deadline) throw new Error(`no backend waited on a FOR UPDATE of ${table}`);
    await sleep(10);
  }
}

/** OQ-86: the id of a created entity, named by a later change (replacesEntityId with its version 1). */
const replaces = (r: unknown) => ({
  replacesEntityId: (r as { value: { body: { id: string } } }).value.body.id,
  replacesVersion: 1,
});

describe('RWA-01 create and read the collecting entity under RLS', () => {
  it('ADM-01 / BR-ACC-01: the common columns carry the acting user: created_by and updated_by on the entity and its series, updated_by moves on an edit', async () => {
    const w = world();
    const r = await create(w, 'common-1');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const actor = w.admin.userId;
    const entity = await db.superPool.query(
      'SELECT created_by, updated_by FROM receivables.collecting_entity WHERE id = $1',
      [r.value.body.id],
    );
    expect(entity.rows[0]).toEqual({ created_by: actor, updated_by: actor });
    const series = await db.superPool.query(
      'SELECT created_by, updated_by FROM receivables.number_series WHERE collecting_entity_id = $1',
      [r.value.body.id],
    );
    expect(series.rows.every((x) => x.created_by === actor && x.updated_by === actor)).toBe(true);
    const other = { ...w.admin, userId: ids.next() };
    const edit = await w.svc.entities.update(
      other,
      w.property,
      r.value.body.id,
      { legalName: 'Renamed Trust' },
      1,
      META,
    );
    expect(edit.ok).toBe(true);
    const after = await db.superPool.query(
      'SELECT created_by, updated_by FROM receivables.collecting_entity WHERE id = $1',
      [r.value.body.id],
    );
    expect(after.rows[0]).toEqual({ created_by: actor, updated_by: other.userId });
  });

  it('RWA-01 @isolation NFR-08: the first entity is stored for its tenant and property, the account number is sealed, and the list is masked', async () => {
    const w = world();
    const r = await create(w, 'create-1');
    expect(r.ok).toBe(true);
    const { rows } = await db.superPool.query(
      'SELECT tenant_id, property_id, account_last4, bank_sealed FROM receivables.collecting_entity WHERE property_id = $1',
      [w.property],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.tenant_id).toBe(w.tenant);
    expect(rows[0]?.account_last4).toBe('9012');
    expect(Buffer.from(rows[0]?.bank_sealed).includes(Buffer.from('123456789012'))).toBe(false);
    const list = await w.svc.entities.list(w.pm, w.property, META);
    expect(list.ok && list.value[0]?.bank.accountNumberMasked).toBe('XXXXXXXX9012');
  });

  it('ADR-0007 @concurrency: a repeated key returns the first response; 20 parallel repeats create one entity', async () => {
    const w = world();
    const results = await Promise.all(Array.from({ length: 20 }, () => create(w, 'same-key')));
    expect(results.every((r) => r.ok)).toBe(true);
    const { rows } = await db.superPool.query(
      'SELECT count(*)::int AS n FROM receivables.collecting_entity WHERE property_id = $1',
      [w.property],
    );
    expect(rows[0]?.n).toBe(1);
    expect(results.filter((r) => r.ok && r.value.replayed)).toHaveLength(19);
  });

  it('ADR-0007: the same key with another request is IDEMPOTENCY_KEY_REUSED', async () => {
    const w = world();
    await create(w, 'reuse-1');
    const r = await w.svc.entities.create(
      w.admin,
      w.property,
      { legalName: 'Other', bank: BANK, idempotency: { key: 'reuse-1', requestHash: 'different' } },
      META,
    );
    expect(!r.ok && r.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('OQ-69 (tenant-wide prefix rule, enforced by the index): a second property of the tenant under the same registration and an explicit prefix already held answers CONFLICT', async () => {
    const tenant = ids.next();
    const a = world(ids.next(), tenant);
    const b = world(ids.next(), tenant);
    expect((await create(a, 'prefix-a')).ok).toBe(true);
    const r = await create(b, 'prefix-b', { invoicePrefix: 'INV', openingPrefix: 'OPN' });
    expect(!r.ok && r.error.code).toBe('CONFLICT');
  });
});

describe('OQ-67 changes, the gate and the change guard', () => {
  it('OQ-67 @concurrency: two changes at once: exactly one is scheduled, the other answers ENTITY_CHANGE_PENDING', async () => {
    const w = world();
    const first = await create(w, 'first');
    expect(first.ok).toBe(true);
    // A change under the same registration and year needs its own prefixes (OQ-69): the default INV and OPN are taken.
    const results = await Promise.all([
      create(w, 'change-a', { invoicePrefix: 'IN2', openingPrefix: 'OP2', ...replaces(first) }),
      create(w, 'change-b', { invoicePrefix: 'IN3', openingPrefix: 'OP3', ...replaces(first) }),
    ]);
    const ok = results.filter((r) => r.ok);
    const pending = results.filter((r) => !r.ok && r.error.code === 'ENTITY_CHANGE_PENDING');
    expect(ok).toHaveLength(1);
    expect(pending).toHaveLength(1);
  });

  it('OQ-67 @concurrency: a change waits for a posting that holds the gate for share, then completes', async () => {
    const w = world();
    const gateFirst = await create(w, 'gate-first');
    expect(gateFirst.ok).toBe(true);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holder = withRequestTransaction(
      db.appPool,
      { tenantId: w.tenant, propertyId: w.property },
      async ({ client }) => {
        await client.query('SELECT 1 FROM receivables.property_billing WHERE property_id = $1 FOR SHARE', [w.property]);
        await held;
      },
    );
    let finished = false;
    let change: Promise<unknown> = Promise.resolve(undefined);
    try {
      await sleep(100);
      change = create(w, 'gate-change', { invoicePrefix: 'IN2', openingPrefix: 'OP2', ...replaces(gateFirst) }).then(
        (r) => {
          finished = true;
          return r;
        },
      );
      // H3: the change is blocked on the gate's row lock (the server reports the wait), and so has not finished.
      await untilLockWait('property_billing');
      expect(finished).toBe(false);
    } finally {
      // Always release the holder, so a failing run cannot leave a transaction (and a pool connection) open.
      release();
      await holder.catch(() => undefined);
    }
    expect(((await change) as { ok: boolean }).ok).toBe(true);
  });

  it('OQ-71 / OQ-04: a change is refused with ENTITY_CHANGE_BLOCKED while an account holds a balance', async () => {
    const w = world();
    const blockedFirst = await create(w, 'blocked-first');
    expect(blockedFirst.ok).toBe(true);
    await db.superPool.query(
      `INSERT INTO receivables.billable_account (id, tenant_id, property_id, unit_id, balance_minor) VALUES ($1,$2,$3,$4,15000)`,
      [ids.next(), w.tenant, w.property, ids.next()],
    );
    const r = await create(w, 'blocked-change', {
      invoicePrefix: 'IN2',
      openingPrefix: 'OP2',
      ...replaces(blockedFirst),
    });
    expect(!r.ok && r.error.code).toBe('ENTITY_CHANGE_BLOCKED');
  });
});

describe('BIL-04 / ADM-04 / OQ-68 settings and series', () => {
  it('BIL-04: the defaults are read without a write, and the first change creates the row at version 2', async () => {
    const w = world();
    const before = await w.svc.settings.get(w.pm, w.property, META);
    expect(before.ok && before.value.version).toBe(1);
    const { rows: none } = await db.superPool.query(
      'SELECT count(*)::int AS n FROM receivables.property_billing WHERE property_id = $1',
      [w.property],
    );
    expect(none[0]?.n).toBe(0);
    const r = await w.svc.settings.update(w.accountant, w.property, { cycle: 'quarterly' }, 1, META);
    expect(r.ok && r.value.version).toBe(2);
  });

  it('OQ-68 @concurrency: a series edit racing the first use waits, then answers NUMBER_SERIES_IN_USE', async () => {
    const w = world();
    expect((await create(w, 'use-first')).ok).toBe(true);
    const { rows } = await db.superPool.query(
      `SELECT id FROM receivables.number_series WHERE property_id = $1 AND series = 'invoice'`,
      [w.property],
    );
    const seriesId = rows[0]?.id as string;
    const holder = withRequestTransaction(
      db.appPool,
      { tenantId: w.tenant, propertyId: w.property },
      async ({ client }) => {
        await allocateSeriesNumber(client, { tenantId: w.tenant, propertyId: w.property, seriesId, now: new Date() });
        await sleep(300);
      },
    );
    await sleep(100);
    // H3: the edit is started while the allocation holds the row, and the server must report it waiting on that row.
    const staleEdit = w.svc.series.update(w.accountant, w.property, seriesId, { prefix: 'NEW' }, 1, META);
    await untilLockWait('number_series');
    const stale = await staleEdit;
    await holder;
    // The allocation bumped the row version, so the edit based on version 1 is stale; a fresh read sees the lock.
    expect(!stale.ok && stale.error.code).toBe('VERSION_CONFLICT');
    const fresh = await w.svc.series.update(w.accountant, w.property, seriesId, { prefix: 'NEW' }, 2, META);
    expect(!fresh.ok && fresh.error.code).toBe('NUMBER_SERIES_IN_USE');
  });

  it('ADM-04 / OQ-68: an edit before the first use lets the year start at the edited number', async () => {
    const w = world();
    expect((await create(w, 'edit-first')).ok).toBe(true);
    const { rows } = await db.superPool.query(
      `SELECT id FROM receivables.number_series WHERE property_id = $1 AND series = 'invoice'`,
      [w.property],
    );
    const seriesId = rows[0]?.id as string;
    expect((await w.svc.series.update(w.accountant, w.property, seriesId, { nextNumber: 50 }, 1, META)).ok).toBe(true);
    const n = await withRequestTransaction(db.appPool, { tenantId: w.tenant, propertyId: w.property }, ({ client }) =>
      allocateSeriesNumber(client, { tenantId: w.tenant, propertyId: w.property, seriesId, now: new Date() }),
    );
    expect(n.sequence).toBe(50);
  });

  it('@concurrency: more requests than pool connections all complete (8 connections, 40 list requests)', async () => {
    const w = world();
    expect((await create(w, 'pool-first')).ok).toBe(true);
    const results = await Promise.all(Array.from({ length: 40 }, () => w.svc.series.list(w.pm, w.property, META)));
    expect(results.every((r) => r.ok)).toBe(true);
  });
});

describe('NFR-08 / BR-ACC-01 tenant isolation through the use cases', () => {
  it('@isolation NFR-08: another tenant admin gets NOT_FOUND, and the attempt is audited after the transaction closes', async () => {
    const w = world();
    expect((await create(w, 'iso-first')).ok).toBe(true);
    const intruder = actorOf(ids.next(), 'TENANT_ADMIN', null);
    const r = await w.svc.entities.list(intruder, w.property, META);
    expect(!r.ok && r.error.code).toBe('NOT_FOUND');
    // The denial is one audit row: action access.denied, the collecting entity type, the intruder and this request.
    const { rows } = await db.superPool.query(
      `SELECT action, entity_type, actor_user_id FROM audit.audit_log WHERE request_id = $1 AND action = 'access.denied'`,
      [META.requestId],
    );
    expect(rows).toEqual([
      { action: 'access.denied', entity_type: 'collecting_entity', actor_user_id: intruder.userId },
    ]);
  });

  it('@isolation NFR-08: a series list for a property of another tenant is empty: the policy hides every row', async () => {
    const w = world();
    expect((await create(w, 'iso-second')).ok).toBe(true);
    const other = world(w.property, ids.next());
    const r = await other.svc.series.list(other.pm, w.property, META);
    expect(r.ok && r.value).toEqual([]);
  });
});
