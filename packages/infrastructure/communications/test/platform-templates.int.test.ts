import { NOTICE_CATALOGUE } from '@propsquare/domain-communications';
import { UseCaseAbort } from '@propsquare/application-kernel';
import { UuidV7Generator, withRequestTransaction, type RequestDbContext } from '@propsquare/platform';
import { FixedClock } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  COMMUNICATIONS_PENDING_CLAIM_LEASE_MS,
  PLATFORM_DEFAULT_TEMPLATES,
  PLATFORM_WHATSAPP_MAPPINGS,
  PgCommunicationsUnitOfWork,
} from '../src';
import { startDb, type TestDb } from './support/db';

/**
 * I7 slice 1 fix pass (owner rulings 2026-12-10):
 * - R6 / OQ-348: migration 0117 loads the platform default templates and the WhatsApp mappings (pending until a provider sync
 *   approves them); the migrated rows equal the TypeScript catalogue (parity), and no secret notice has a row (R8 / OQ-350).
 * - R7 / OQ-349: migration 0116 adds the append-only notification_template_revision; 0117 writes one `loaded` revision per default;
 *   the unit of work appends revisions; ps_app never updates or deletes one; RLS isolates them like the templates.
 * - R10 / OQ-352: the unit of work's ledger keeps a committed claim in progress, takes it over after the lease and releases it.
 * This file runs on migrations alone: the dev and test seeder is never called here.
 */
let db: TestDb;
const ids = new UuidV7Generator();
const clock = new FixedClock(new Date('2026-12-10T04:30:00.000Z'));
const KEK = Buffer.alloc(32, 7);
const TENANT_A = ids.next();
const TENANT_B = ids.next();
const A_P1 = ids.next();
const A_P2 = ids.next();
const USER = ids.next();
const R = 'communications.notification_template_revision';
let uow: PgCommunicationsUnitOfWork;

const asApp = (ctx: RequestDbContext, sql: string, params: unknown[] = []) =>
  withRequestTransaction(db.appPool, ctx, async ({ client }) => client.query(sql, params));

beforeAll(async () => {
  db = await startDb();
  uow = new PgCommunicationsUnitOfWork({ pool: db.appPool, kek: KEK, ids, clock });
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

describe('OQ-348 migration 0117: the platform defaults and mappings equal the TypeScript catalogue', () => {
  it('OQ-348: one mapping per WhatsApp key with the catalogue name, language, variables and preview, every one pending', async () => {
    const { rows } = await db.superPool.query<{
      template_key: string;
      provider_template_name: string;
      language: string;
      variables: string[];
      body_preview: string;
      approval_status: string;
      tenant_id: string | null;
    }>(
      `SELECT template_key, provider_template_name, language, variables, body_preview, approval_status, tenant_id
         FROM communications.whatsapp_template ORDER BY template_key, provider_template_name`,
    );
    const want = [...PLATFORM_WHATSAPP_MAPPINGS]
      .sort(
        (a, b) =>
          a.templateKey.localeCompare(b.templateKey) || a.providerTemplateName.localeCompare(b.providerTemplateName),
      )
      .map((m) => ({
        template_key: m.templateKey,
        provider_template_name: m.providerTemplateName,
        language: m.language,
        variables: [...m.variables],
        body_preview: m.bodyPreview,
        approval_status: 'pending',
        tenant_id: null,
      }));
    expect(rows).toEqual(want);
  });

  it('OQ-348: one default per non-secret key, text channel and language with the catalogue text; WhatsApp defaults name their key’s mapping', async () => {
    const { rows } = await db.superPool.query<{
      template_key: string;
      channel: string;
      language: string;
      subject: string | null;
      body: string | null;
      mapping_key: string | null;
      tenant_id: string | null;
      property_id: string | null;
      version: number;
    }>(
      `SELECT t.template_key, t.channel, t.language, t.subject, t.body, w.template_key AS mapping_key, t.tenant_id,
              t.property_id, t.version
         FROM communications.notification_template t
         LEFT JOIN communications.whatsapp_template w ON w.id = t.whatsapp_template_id
        WHERE t.deleted_at IS NULL`,
    );
    const text = rows.filter((r) => r.channel !== 'whatsapp');
    const key = (r: { template_key: string; channel: string }) => `${r.template_key}|${r.channel}`;
    expect(text.map((r) => [key(r), r.language, r.subject, r.body]).sort()).toEqual(
      PLATFORM_DEFAULT_TEMPLATES.map((t) => [`${t.templateKey}|${t.channel}`, t.language, t.subject, t.body]).sort(),
    );
    const wa = rows.filter((r) => r.channel === 'whatsapp');
    expect(wa.map((r) => r.template_key).sort()).toEqual(PLATFORM_WHATSAPP_MAPPINGS.map((m) => m.templateKey).sort());
    for (const r of wa) expect([r.mapping_key, r.subject, r.body]).toEqual([r.template_key, null, null]);
    for (const r of rows) expect([r.tenant_id, r.property_id, r.version]).toEqual([null, null, 1]);
  });

  it('OQ-350: no secret notice has a platform row or a mapping (its text is a domain constant)', async () => {
    const secret = NOTICE_CATALOGUE.filter((e) => e.secret).map((e) => e.templateKey);
    expect(secret.length).toBeGreaterThan(0);
    for (const t of ['notification_template', 'whatsapp_template']) {
      const { rows } = await db.superPool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM communications.${t} WHERE template_key = ANY($1::text[])`,
        [secret],
      );
      expect(rows[0]?.n, t).toBe(0);
    }
    expect(PLATFORM_DEFAULT_TEMPLATES.some((t) => secret.includes(t.templateKey))).toBe(false);
  });

  it('OQ-349: each migrated default has exactly one `loaded` revision with its content and version', async () => {
    const { rows } = await db.superPool.query<{ ok: boolean; n: number }>(
      `SELECT bool_and(r.subject IS NOT DISTINCT FROM t.subject AND r.body IS NOT DISTINCT FROM t.body
                       AND r.whatsapp_template_id IS NOT DISTINCT FROM t.whatsapp_template_id AND r.template_version = t.version
                       AND r.template_key = t.template_key AND r.channel = t.channel AND r.language = t.language
                       AND r.tenant_id IS NULL AND r.property_id IS NULL AND r.change = 'loaded') AS ok,
              count(*)::int AS n
         FROM communications.notification_template t JOIN ${R} r ON r.template_id = t.id`,
    );
    expect(rows[0]).toEqual({ ok: true, n: PLATFORM_DEFAULT_TEMPLATES.length + PLATFORM_WHATSAPP_MAPPINGS.length });
  });
});

describe('OQ-349 migration 0116: the append-only template revisions', () => {
  it('ADR-0004: RLS enabled and forced; ps_app may not UPDATE or DELETE; ps_readonly and ps_system have no access', async () => {
    const { rows } = await db.superPool.query<{ on: boolean; forced: boolean }>(
      `SELECT relrowsecurity AS on, relforcerowsecurity AS forced FROM pg_class
        WHERE relnamespace = 'communications'::regnamespace AND relname = 'notification_template_revision'`,
    );
    expect(rows).toEqual([{ on: true, forced: true }]);
    const grants = await db.superPool.query<{ g: string }>(
      `SELECT grantee || ':' || privilege_type AS g FROM information_schema.role_table_grants
        WHERE table_schema = 'communications' AND table_name = 'notification_template_revision'
          AND (grantee IN ('ps_readonly', 'ps_system') OR (grantee = 'ps_app' AND privilege_type IN ('UPDATE', 'DELETE')))`,
    );
    expect(grants.rows).toEqual([]);
  });

  it('ADR-0004 addendum: a revision row has both tenant and property or neither', async () => {
    const [t] = (
      await db.superPool.query<{ id: string }>(`SELECT id FROM communications.notification_template LIMIT 1`)
    ).rows;
    await expect(
      db.superPool.query(
        `INSERT INTO ${R} (id, tenant_id, property_id, template_id, template_version, template_key, channel, language, subject, body, change)
         VALUES ($1, $2, NULL, $3, 9, 'booking.confirmed', 'email', 'en', 's', 'b', 'edited')`,
        [ids.next(), TENANT_A, t?.id],
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('OQ-349: the unit of work appends a revision; ps_app can neither update nor delete it (42501)', async () => {
    const scope = { tenantId: TENANT_A, propertyId: A_P1, userId: USER };
    const templateId = ids.next();
    await uow.run(scope, async (tx) => {
      expect(
        await tx.templates.insertOverride({
          id: templateId,
          tenantId: TENANT_A,
          propertyId: A_P1,
          templateKey: 'booking.cancelled',
          channel: 'email',
          language: 'en',
          subject: 'Cancelled',
          body: 'Body',
          whatsappTemplateId: null,
          version: 1,
        }),
      ).toBe(true);
      await tx.revisions.append({
        id: ids.next(),
        templateId,
        templateVersion: 1,
        tenantId: TENANT_A,
        propertyId: A_P1,
        templateKey: 'booking.cancelled',
        channel: 'email',
        language: 'en',
        subject: 'Cancelled',
        body: 'Body',
        whatsappTemplateId: null,
        change: 'created',
      });
    });
    const { rows } = await db.superPool.query(`SELECT change, created_by FROM ${R} WHERE template_id = $1`, [
      templateId,
    ]);
    expect(rows).toEqual([{ change: 'created', created_by: USER }]);
    await expect(
      asApp({ tenantId: TENANT_A }, `UPDATE ${R} SET body = 'changed' WHERE template_id = $1`, [templateId]),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      asApp({ tenantId: TENANT_A }, `DELETE FROM ${R} WHERE template_id = $1`, [templateId]),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('@isolation NFR-08: revisions: tenant B never reads A’s; another property of A neither; no context reads none; a tenant writes no platform revision', async () => {
    const count = async (ctx: RequestDbContext, where: string, params: unknown[] = []) =>
      Number((await asApp(ctx, `SELECT count(*)::int AS n FROM ${R} WHERE ${where}`, params)).rows[0]?.n);
    // Setup only (self-contained under -t @isolation): one override of tenant A, property 1, with a revision.
    await db.superPool.query(
      `INSERT INTO communications.notification_template (id, tenant_id, property_id, template_key, channel, language, subject, body)
       VALUES ($1, $2, $3, 'receivables.receipt.duplicate', 'in_app', 'en', 'Copy', 'Copy of {{receipt.number}}')
       ON CONFLICT DO NOTHING`,
      [ids.next(), TENANT_A, A_P1],
    );
    await db.superPool.query(
      `INSERT INTO ${R} (id, tenant_id, property_id, template_id, template_version, template_key, channel, language, subject, body, change)
       SELECT $1, t.tenant_id, t.property_id, t.id,
              (SELECT coalesce(max(template_version), 0) + 1 FROM ${R} r WHERE r.template_id = t.id),
              t.template_key, t.channel, t.language, t.subject, t.body, 'edited'
         FROM communications.notification_template t
        WHERE t.tenant_id = $2 AND t.property_id = $3 AND t.deleted_at IS NULL
        LIMIT 1`,
      [ids.next(), TENANT_A, A_P1],
    );
    expect(await count({ tenantId: TENANT_A }, 'tenant_id = $1', [TENANT_A])).toBeGreaterThan(0);
    expect(await count({ tenantId: TENANT_B }, 'tenant_id = $1', [TENANT_A])).toBe(0);
    expect(await count({ tenantId: TENANT_A, propertyId: A_P2 }, 'tenant_id IS NOT NULL')).toBe(0);
    expect(await count({ tenantId: TENANT_B }, 'tenant_id IS NULL')).toBeGreaterThan(0);
    const client = await db.appPool.connect();
    try {
      await client.query('BEGIN');
      expect((await client.query(`SELECT count(*)::int AS n FROM ${R}`)).rows[0].n).toBe(0);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
    const [t] = (
      await db.superPool.query<{ id: string }>(
        `SELECT id FROM communications.notification_template WHERE tenant_id IS NULL LIMIT 1`,
      )
    ).rows;
    await expect(
      asApp(
        { tenantId: TENANT_B },
        `INSERT INTO ${R} (id, template_id, template_version, template_key, channel, language, subject, body, change)
         VALUES ($1, $2, 2, 'booking.confirmed', 'email', 'en', 's', 'b', 'edited')`,
        [ids.next(), t?.id],
      ),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      asApp(
        { tenantId: TENANT_B },
        `INSERT INTO ${R} (id, tenant_id, property_id, template_id, template_version, template_key, channel, language, subject, body, change)
         VALUES ($1, $2, $3, $4, 3, 'booking.confirmed', 'email', 'en', 's', 'b', 'edited')`,
        [ids.next(), TENANT_A, A_P1, t?.id],
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });
});

describe('OQ-352 the unit of work claims, releases and takes over test-send keys', () => {
  const T = TENANT_A;
  const scope = { tenantId: T, propertyId: A_P1, userId: USER };
  const claim = (key: string, now = clock.now()) => ({ key, tenantId: T, actorId: USER, requestHash: 'h1', now });
  const code = async (p: Promise<unknown>) => {
    try {
      await p;
      return 'proceeded';
    } catch (e) {
      if (e instanceof UseCaseAbort) return e.error.code;
      throw e;
    }
  };

  it('OQ-352: a committed claim is in progress for a racer; released, the key is free again', async () => {
    expect(await uow.run(scope, (tx) => tx.idempotency.claim(claim('uow-claim-key-0001')))).toEqual({
      kind: 'proceed',
    });
    expect(await code(uow.run(scope, (tx) => tx.idempotency.claim(claim('uow-claim-key-0001'))))).toBe(
      'IDEMPOTENCY_IN_PROGRESS',
    );
    await uow.run(scope, (tx) => tx.idempotency.release(claim('uow-claim-key-0001')));
    expect(await uow.run(scope, (tx) => tx.idempotency.claim(claim('uow-claim-key-0001')))).toEqual({
      kind: 'proceed',
    });
  });

  it(`OQ-352: a claim left unanswered for the lease (${COMMUNICATIONS_PENDING_CLAIM_LEASE_MS} ms) is taken over`, async () => {
    expect(COMMUNICATIONS_PENDING_CLAIM_LEASE_MS).toBe(120_000);
    await uow.run(scope, (tx) => tx.idempotency.claim(claim('uow-lease-key-0001')));
    const later = new Date(clock.now().getTime() + COMMUNICATIONS_PENDING_CLAIM_LEASE_MS);
    expect(await uow.run(scope, (tx) => tx.idempotency.claim(claim('uow-lease-key-0001', later)))).toEqual({
      kind: 'proceed',
    });
  });

  it('ADR-0007: a completed claim is replayed to the same actor and invisible to another tenant', async () => {
    await uow.run(scope, async (tx) => {
      await tx.idempotency.claim(claim('uow-done-key-0001'));
      await tx.idempotency.complete(claim('uow-done-key-0001'), { status: 200, body: { ok: 1 } });
    });
    expect(await uow.run(scope, (tx) => tx.idempotency.claim(claim('uow-done-key-0001')))).toEqual({
      kind: 'replay',
      status: 200,
      body: { ok: 1 },
    });
    const other = { tenantId: TENANT_B, propertyId: null, userId: USER };
    expect(
      await uow.run(other, (tx) => tx.idempotency.claim({ ...claim('uow-done-key-0001'), tenantId: TENANT_B })),
    ).toEqual({ kind: 'proceed' });
  });
});
