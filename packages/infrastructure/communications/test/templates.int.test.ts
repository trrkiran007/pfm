import { NOTICE_CATALOGUE } from '@propsquare/domain-communications';
import { UuidV7Generator, withRequestTransaction, type Pool, type RequestDbContext } from '@propsquare/platform';
import { FixedClock } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  COMMUNICATIONS_TEMPLATE_TABLES,
  PLATFORM_DEFAULT_TEMPLATES,
  PLATFORM_WHATSAPP_MAPPINGS,
  PgCommunicationsUnitOfWork,
  seedPlatformTemplates,
} from '../src';
import { startDb, type TestDb } from './support/db';

/**
 * I7 slice 1 (COM-05, COM-15, OQ-334, ADR-0004, NFR-08): migration 0115 and the template repositories. Platform defaults
 * (tenant NULL) are readable by every tenant and in platform scope, never without a context (fail closed), and written only in
 * platform scope; overrides follow the tenant and property policies; WhatsApp mappings are platform rows. The unit of work's
 * repositories implement the application ports (versions, the unique live override, soft-delete reset, approval sync).
 */
let db: TestDb;
const ids = new UuidV7Generator();
const clock = new FixedClock(new Date('2026-12-10T04:30:00.000Z'));
const TENANT_A = ids.next();
const TENANT_B = ids.next();
const A_P1 = ids.next();
const A_P2 = ids.next();
const B_P1 = ids.next();
const KEK = Buffer.alloc(32, 7);
let uow: PgCommunicationsUnitOfWork;
let firstSeed: { mappings: number };

const asApp = <T>(ctx: RequestDbContext, sql: string, params: unknown[] = []) =>
  withRequestTransaction(db.appPool, ctx, async ({ client }) => client.query(sql, params) as Promise<T>);
const countAs = async (ctx: RequestDbContext, table: string, where = 'true', params: unknown[] = []) =>
  Number(
    (
      await asApp<{ rows: { n: number }[] }>(
        ctx,
        `SELECT count(*)::int AS n FROM communications.${table} WHERE ${where}`,
        params,
      )
    ).rows[0]?.n,
  );
// R8 / OQ-350: the secret notices have no platform row (their texts are domain constants).
const TEXT_DEFAULTS = NOTICE_CATALOGUE.filter((e) => !e.secret).flatMap((e) =>
  e.channels.filter((c) => c !== 'whatsapp'),
).length;
const WA_DEFAULTS = NOTICE_CATALOGUE.filter((e) => e.channels.includes('whatsapp')).length;
/**
 * A15 (R32 / OQ-388, migration 0132): the four receipt keys add a pending `_v2` mapping beside their v1. A15 (R46, migration
 * 0141): the announcement adds its pending `_v2` (the link).
 */
const WA_MAPPINGS = WA_DEFAULTS + 5;

async function override(tenantId: string, propertyId: string, key = 'booking.confirmed'): Promise<string> {
  const id = ids.next();
  await db.superPool.query(
    `INSERT INTO communications.notification_template (id, tenant_id, property_id, template_key, channel, language, subject, body)
     VALUES ($1, $2, $3, $4, 'email', 'en', 'Override subject', 'Override body')`,
    [id, tenantId, propertyId, key],
  );
  return id;
}

beforeAll(async () => {
  db = await startDb();
  uow = new PgCommunicationsUnitOfWork({ pool: db.appPool, kek: KEK, ids, clock });
  // Seeded here, not in a test, so a filtered run (-t @isolation) still has the platform defaults.
  firstSeed = await seedPlatformTemplates(db.appPool, { ids, clock });
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

describe('COM-05 / COM-15 migration 0115 and the platform defaults', () => {
  it('COM-05: migration 0117 loads one default per key, channel and language and one mapping per WhatsApp key; the dev and test seeder only sets the fake provider statuses, idempotently (R6 / OQ-348)', async () => {
    const approved = PLATFORM_WHATSAPP_MAPPINGS.filter((m) => m.approvalStatus !== 'pending').length;
    expect(firstSeed).toEqual({ mappings: approved });
    expect(PLATFORM_DEFAULT_TEMPLATES).toHaveLength(TEXT_DEFAULTS);
    expect(PLATFORM_WHATSAPP_MAPPINGS).toHaveLength(WA_MAPPINGS);
    const again = await seedPlatformTemplates(db.appPool, { ids, clock });
    expect(again).toEqual({ mappings: 0 });
    const { rows } = await db.superPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM communications.notification_template WHERE tenant_id IS NULL`,
    );
    expect(rows[0]?.n).toBe(TEXT_DEFAULTS + WA_DEFAULTS);
  });

  it('ADR-0004: RLS is enabled and forced on both tables; ps_app may not DELETE; ps_readonly and ps_system have no access', async () => {
    const { rows } = await db.superPool.query<{ relname: string; on: boolean; forced: boolean }>(
      `SELECT relname, relrowsecurity AS on, relforcerowsecurity AS forced FROM pg_class
        WHERE relnamespace = 'communications'::regnamespace AND relname = ANY($1::text[]) ORDER BY 1`,
      [[...COMMUNICATIONS_TEMPLATE_TABLES]],
    );
    expect(rows).toEqual([
      { relname: 'notification_template', on: true, forced: true },
      { relname: 'whatsapp_template', on: true, forced: true },
    ]);
    const grants = await db.superPool.query<{ g: string }>(
      `SELECT grantee || ':' || table_name || ':' || privilege_type AS g FROM information_schema.role_table_grants
        WHERE table_schema = 'communications' AND table_name = ANY($1::text[])
          AND (grantee IN ('ps_readonly', 'ps_system') OR (grantee = 'ps_app' AND privilege_type = 'DELETE'))`,
      [[...COMMUNICATIONS_TEMPLATE_TABLES]],
    );
    expect(grants.rows).toEqual([]);
  });

  it('@isolation NFR-08: every tenant reads the platform defaults; no tenant context (and not platform scope) reads none', async () => {
    expect(await countAs({ tenantId: TENANT_A }, 'notification_template', 'tenant_id IS NULL')).toBe(
      TEXT_DEFAULTS + WA_DEFAULTS,
    );
    expect(await countAs({ tenantId: TENANT_B, propertyId: B_P1 }, 'notification_template', 'tenant_id IS NULL')).toBe(
      TEXT_DEFAULTS + WA_DEFAULTS,
    );
    expect(await countAs({ tenantId: TENANT_A }, 'whatsapp_template')).toBe(WA_MAPPINGS);
    const client = await db.appPool.connect();
    try {
      await client.query('BEGIN');
      for (const t of COMMUNICATIONS_TEMPLATE_TABLES)
        expect((await client.query(`SELECT count(*)::int AS n FROM communications.${t}`)).rows[0].n, t).toBe(0);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });

  it('@isolation NFR-08: a tenant never writes a platform default or mapping (insert refused, updates touch 0 rows)', async () => {
    await expect(
      asApp(
        { tenantId: TENANT_A },
        `INSERT INTO communications.notification_template (id, template_key, channel, subject, body)
         VALUES ($1, 'booking.confirmed', 'email', 's', 'b')`,
        [ids.next()],
      ),
    ).rejects.toMatchObject({ code: '42501' });
    const upd = await asApp<{ rowCount: number }>(
      { tenantId: TENANT_A },
      `UPDATE communications.notification_template SET body = 'hijacked' WHERE tenant_id IS NULL AND channel = 'email'`,
    );
    expect(upd.rowCount).toBe(0);
    const wa = await asApp<{ rowCount: number }>(
      { tenantId: TENANT_A },
      `UPDATE communications.whatsapp_template SET approval_status = 'approved'`,
    );
    expect(wa.rowCount).toBe(0);
    await expect(
      asApp(
        { tenantId: TENANT_A },
        `INSERT INTO communications.whatsapp_template (id, template_key, provider_template_name, body_preview)
         VALUES ($1, 'booking.confirmed', 'ps_forged_v1', 'x')`,
        [ids.next()],
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('@isolation NFR-08: overrides: tenant B never sees or writes tenant A; with a property in context, another property is invisible', async () => {
    const a1 = await override(TENANT_A, A_P1);
    await override(TENANT_A, A_P2);
    await override(TENANT_B, B_P1);
    expect(await countAs({ tenantId: TENANT_B }, 'notification_template', 'tenant_id = $1', [TENANT_A])).toBe(0);
    expect(await countAs({ tenantId: TENANT_A }, 'notification_template', 'tenant_id = $1', [TENANT_A])).toBe(2);
    expect(
      await countAs({ tenantId: TENANT_A, propertyId: A_P1 }, 'notification_template', 'tenant_id IS NOT NULL'),
    ).toBe(1);
    expect(await countAs({ tenantId: TENANT_A, propertyId: A_P2 }, 'notification_template', 'id = $1', [a1])).toBe(0);
    const upd = await asApp<{ rowCount: number }>(
      { tenantId: TENANT_B },
      `UPDATE communications.notification_template SET body = 'x' WHERE id = $1`,
      [a1],
    );
    expect(upd.rowCount).toBe(0);
    await expect(
      asApp(
        { tenantId: TENANT_B },
        `INSERT INTO communications.notification_template (id, tenant_id, property_id, template_key, channel, subject, body)
         VALUES ($1, $2, $3, 'booking.approved', 'email', 's', 'b')`,
        [ids.next(), TENANT_A, A_P1],
      ),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      asApp(
        { tenantId: TENANT_A, propertyId: A_P1 },
        `INSERT INTO communications.notification_template (id, tenant_id, property_id, template_key, channel, subject, body)
         VALUES ($1, $2, $3, 'booking.approved', 'email', 's', 'b')`,
        [ids.next(), TENANT_A, A_P2],
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('COM-05 / OQ-334: the row shape is enforced: one live row per scope and key; a WhatsApp row names a mapping and no text', async () => {
    await expect(override(TENANT_A, A_P1)).rejects.toMatchObject({ code: '23505' });
    const [m] = (await db.superPool.query<{ id: string }>(`SELECT id FROM communications.whatsapp_template LIMIT 1`))
      .rows;
    await expect(
      db.superPool.query(
        `INSERT INTO communications.notification_template (id, tenant_id, property_id, template_key, channel, body, whatsapp_template_id)
         VALUES ($1, $2, $3, 'booking.approved', 'whatsapp', 'free text', $4)`,
        [ids.next(), TENANT_A, A_P1, m?.id],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      db.superPool.query(
        `INSERT INTO communications.notification_template (id, tenant_id, property_id, template_key, channel, subject, body)
         VALUES ($1, $2, NULL, 'booking.approved', 'email', 's', 'b')`,
        [ids.next(), TENANT_A],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      db.superPool.query(
        `INSERT INTO communications.notification_template (id, template_key, channel, subject, body)
         VALUES ($1, 'booking.approved', 'email', 'two
lines', 'b')`,
        [ids.next()],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      db.superPool.query(`UPDATE communications.whatsapp_template SET approval_status = 'unknown' WHERE id = $1`, [
        m?.id,
      ]),
    ).rejects.toMatchObject({ code: '23514' });
  });
});

describe('COM-05 / COM-15 the communications unit of work', () => {
  const T = '0195f3a0-0000-7000-8000-0000000000c1';
  const P = '0195f3a0-0000-7000-8000-0000000000c2';
  const P2 = '0195f3a0-0000-7000-8000-0000000000c3';
  const USER = '0195f3a0-0000-7000-8000-0000000000c4';
  const scope = { tenantId: T, propertyId: P, userId: USER };

  it('COM-05: listVisible answers the defaults and the property overrides; get answers a default by id', async () => {
    const rows = await uow.run(scope, (tx) => tx.templates.listVisible({ templateKey: 'booking.confirmed' }));
    expect(rows.map((r) => r.channel).sort()).toEqual(['email', 'in_app', 'whatsapp']);
    expect(rows.every((r) => r.tenantId === null && r.version === 1)).toBe(true);
    const wa = rows.find((r) => r.channel === 'whatsapp');
    expect(wa?.whatsappTemplateId).toEqual(expect.any(String));
    const got = await uow.run(scope, (tx) => tx.templates.get(rows[0]!.id, { forUpdate: true }));
    expect(got?.id).toBe(rows[0]!.id);
  });

  it('COM-05: insertOverride creates the live override once; a second for the same key is refused (false); findOverride finds it', async () => {
    const row = {
      id: ids.next(),
      tenantId: T,
      propertyId: P,
      templateKey: 'booking.approved',
      channel: 'email' as const,
      language: 'en',
      subject: 'Approved {{booking.amenity}}',
      body: 'Body',
      whatsappTemplateId: null,
      version: 1,
    };
    expect(await uow.run(scope, (tx) => tx.templates.insertOverride(row))).toBe(true);
    expect(await uow.run(scope, (tx) => tx.templates.insertOverride({ ...row, id: ids.next() }))).toBe(false);
    const found = await uow.run(scope, (tx) => tx.templates.findOverride('booking.approved', 'email', 'en'));
    expect(found).toMatchObject({ id: row.id, tenantId: T, propertyId: P, subject: row.subject });
    expect(found?.updatedAt).toBeInstanceOf(Date);
    // Another property of the tenant does not see it.
    expect(
      await uow.run({ ...scope, propertyId: P2 }, (tx) => tx.templates.findOverride('booking.approved', 'email', 'en')),
    ).toBeNull();
  });

  it('COM-05: update bumps the version and refuses a stale one; softDelete hides the override and the default is visible again', async () => {
    const o = await uow.run(scope, (tx) => tx.templates.findOverride('booking.approved', 'email', 'en'));
    if (!o) throw new Error('override');
    const u = await uow.run(scope, (tx) =>
      tx.templates.update(o.id, { subject: 'New', body: 'New body', whatsappTemplateId: null }, 1),
    );
    expect(u).toMatchObject({ id: o.id, subject: 'New', version: 2 });
    expect(
      await uow.run(scope, (tx) => tx.templates.update(o.id, { subject: 'X', body: 'X', whatsappTemplateId: null }, 1)),
    ).toBeNull();
    expect(await uow.run(scope, (tx) => tx.templates.softDelete(o.id, 1, clock.now()))).toBe(false);
    expect(await uow.run(scope, (tx) => tx.templates.softDelete(o.id, 2, clock.now()))).toBe(true);
    expect(await uow.run(scope, (tx) => tx.templates.get(o.id))).toBeNull();
    const visible = await uow.run(scope, (tx) =>
      tx.templates.listVisible({ templateKey: 'booking.approved', channel: 'email' }),
    );
    expect(visible.map((r) => r.tenantId)).toEqual([null]);
    // A reset frees the key: a new override may be created.
    expect(
      await uow.run(scope, (tx) =>
        tx.templates.insertOverride({ ...o, id: ids.next(), version: 1, subject: 'Again', body: 'Again' }),
      ),
    ).toBe(true);
  });

  it('COM-15: the mappings are listed in every scope; setStatus works only in platform scope, versioned', async () => {
    const list = await uow.run(scope, (tx) => tx.whatsapp.list());
    expect(list).toHaveLength(WA_MAPPINGS);
    const m = list.find((x) => x.templateKey === 'booking.confirmed');
    if (!m) throw new Error('mapping');
    expect(m).toMatchObject({ provider: 'touchbaze', language: 'en', approvalStatus: 'approved', tenantId: null });
    expect((await uow.run(scope, (tx) => tx.whatsapp.getMany([m.id]))).map((x) => x.id)).toEqual([m.id]);
    expect(await uow.run(scope, (tx) => tx.whatsapp.setStatus(m.id, 'paused', clock.now(), m.version))).toBe(false);
    const platform = { tenantId: null, scope: 'platform' as const, userId: USER };
    expect(await uow.run(platform, (tx) => tx.whatsapp.setStatus(m.id, 'paused', clock.now(), m.version + 5))).toBe(
      false,
    );
    expect(await uow.run(platform, (tx) => tx.whatsapp.setStatus(m.id, 'paused', clock.now(), m.version))).toBe(true);
    const [after] = await uow.run(scope, (tx) => tx.whatsapp.getMany([m.id]));
    expect(after).toMatchObject({ approvalStatus: 'paused', version: m.version + 1, statusSyncedAt: clock.now() });
  });

  it('ADR-0007: the idempotency ledger keeps one key layout per actor; audit rows are written in the transaction (claims, release and the lease: platform-templates.int.test.ts, R10 / OQ-352)', async () => {
    const claim = { key: 'test-send-0001-abcd', tenantId: T, actorId: USER, requestHash: 'h1', now: clock.now() };
    await uow.run(scope, async (tx) => {
      expect(await tx.idempotency.claim(claim)).toEqual({ kind: 'proceed' });
      await tx.idempotency.complete(claim, { status: 200, body: { ok: 1 } });
      await tx.audit.record({
        action: 'communications.template.test-sent',
        entityType: 'notification_template',
        entityId: P,
        tenantId: T,
        propertyId: P,
        actorUserId: USER,
        actorKind: 'user',
        meta: { requestId: 'r1', ip: null, userAgent: null },
      });
    });
    expect(await uow.run(scope, (tx) => tx.idempotency.claim(claim))).toEqual({
      kind: 'replay',
      status: 200,
      body: { ok: 1 },
    });
    expect(await uow.run(scope, (tx) => tx.idempotency.claim({ ...claim, actorId: ids.next() }))).toEqual({
      kind: 'proceed',
    });
    const { rows } = await db.superPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM audit.audit_log WHERE tenant_id = $1 AND action = 'communications.template.test-sent'`,
      [T],
    );
    expect(rows[0]?.n).toBe(1);
  });
});

/** Keeps the pool type referenced for the helper signature. */
export type _Pool = Pool;
