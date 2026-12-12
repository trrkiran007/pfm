import {
  CallbackProcessor,
  DispatchService,
  IntakeService,
  MessagingWebhookService,
  UnmatchedCallbackCheck,
  type DeliveryDeps,
  type MessagingWebhookDeps,
  type MessagingWebhookReader,
  type NoticeRequestInput,
  type WebhookReading,
} from '@propsquare/application-communications';
import type { RequestMeta } from '@propsquare/application-kernel';
import type { NormalizedCallback } from '@propsquare/domain-communications';
import { UuidV7Generator, withRequestTransaction } from '@propsquare/platform';
import type { Clock } from '@propsquare/shared-kernel';
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  FakeEmailChannel,
  FakeWhatsAppChannel,
  PgCallbackScopeResolver,
  PgCommunicationsDeliveryUnitOfWork,
  PgCommunicationsOpsSettings,
  PgUnmatchedCallbackStore,
  ProviderWebhookReader,
  SyntheticAuthority,
  sesEvent,
  signSnsEnvelope,
} from '../src';
import { startDb, type TestDb } from './support/db';

/**
 * I7 slice 4 (COM-07, COM-15, ADR-0018 "Webhooks", OQ-333, NFR-08, NFR-13): migration 0124 and the callback adapters against a
 * real PostgreSQL. The projection holds no address, number or text; the tenant is found only through the SECURITY DEFINER lookup
 * (the runtime role reads no message without a tenant); unmatched callbacks have no tenant and are invisible to every tenant;
 * processing runs under the tenant's RLS and is forward-only with one message_event per transition, also under a storm of 20
 * parallel duplicate and out-of-order callbacks (@concurrency); dispatch re-matches; the grace alert on a simulated clock.
 */
let db: TestDb;
const ids = new UuidV7Generator();
let now = new Date('2026-12-12T04:30:00.000Z');
const clock: Clock = { now: () => now };
const meta: RequestMeta = { requestId: 'req-int', ip: '203.0.113.9', userAgent: null };
const KEK = Buffer.alloc(32, 7);
const TENANT_A = ids.next();
const TENANT_B = ids.next();
const PROPERTY_A = ids.next();
const PROPERTY_B = ids.next();
const MEMBER_A = ids.next();
const MEMBER_B = ids.next();
const INVOICE = ids.next();
const UNIT = ids.next();
const ADDRESS = 'synthetic.callback.resident@example.test';
const MOBILE = '+919800012345';
const ALL_TYPES = ['invoice_posted', 'payment_received', 'booking_confirmed', 'staff_operational'];

let email: FakeEmailChannel;
const alerts: Array<{ name: string; attrs: Record<string, string> }> = [];

function deps(): DeliveryDeps {
  return {
    uow: new PgCommunicationsDeliveryUnitOfWork({ pool: db.appPool, kek: KEK, ids, clock }),
    ids,
    clock,
    jitter: () => 0,
    properties: {
      facts: async (tenantId, list) =>
        [PROPERTY_A, PROPERTY_B]
          .filter((p) => list.includes(p) && (p === PROPERTY_B) === (tenantId === TENANT_B))
          .map((id) => ({
            id,
            name: 'Synthetic Meadows',
            status: 'active',
            timezone: 'Asia/Kolkata',
            notificationTypes: ALL_TYPES,
          })),
    },
    plans: { enabledChannels: async () => ['in_app', 'email', 'whatsapp'], monthlyNotificationLimit: async () => null },
    members: {
      getMembers: async (tenantId, _p, list) =>
        list
          .filter((m) => m === (tenantId === TENANT_A ? MEMBER_A : MEMBER_B))
          .map((id) => ({ id, name: 'Synthetic Resident', email: ADDRESS, mobile: MOBILE, status: 'active' })),
    },
    userContacts: { contacts: async () => new Map() },
    staffNames: { displayNames: async () => new Map() },
    staff: { withPermission: async () => [] },
    consent: { hasConsent: async () => false, consentedUsers: async () => new Set<string>() },
    display: {
      invoices: async (_t, _p, list) =>
        list.includes(INVOICE)
          ? [
              {
                id: INVOICE,
                number: 'SY/2026-27/000009',
                totalMinor: '100000',
                balanceMinor: '100000',
                dueDate: '2026-12-20',
                unitId: UNIT,
              },
            ]
          : [],
      receipts: async () => [],
      payments: async () => [],
      bookings: async () => [],
      unitCodes: async (_t, _p, list) => new Map(list.includes(UNIT) ? [[UNIT, 'A-101'] as const] : []),
      tenantName: async () => 'Synthetic Estates',
    },
    email,
    whatsapp: new FakeWhatsAppChannel(),
    backfill: { isDone: async () => true, schedule: async () => undefined },
    monitor: { count: () => undefined, alert: (name, attrs) => void alerts.push({ name, attrs }) },
    webBaseUrl: 'https://app.propsquare.test',
  };
}

const request = (tenantId = TENANT_A): NoticeRequestInput => {
  const eventId = ids.next();
  return {
    eventId,
    eventType: 'receivables.notification.requested.v1',
    tenantId,
    propertyId: tenantId === TENANT_A ? PROPERTY_A : PROPERTY_B,
    request: {
      templateKey: 'receivables.invoice.issued',
      idempotencyKey: eventId,
      recipient: { kind: 'member', memberId: tenantId === TENANT_A ? MEMBER_A : MEMBER_B },
      channel: null,
      unitId: null,
      data: { invoiceId: INVOICE, dueDate: '2026-12-20', totalMinor: '100000' },
    },
  };
};

const superRows = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) =>
  (await db.superPool.query<T>(sql, params)).rows;

async function queuedEmail(tenantId = TENANT_A): Promise<string> {
  const r = request(tenantId);
  await new IntakeService(deps()).handle(r);
  const [m] = await superRows<{ id: string }>(
    `SELECT id FROM communications.message WHERE source_event_id = $1 AND channel = 'email'`,
    [r.eventId],
  );
  return m!.id;
}

async function sentEmail(tenantId = TENANT_A): Promise<{ id: string; providerId: string }> {
  const id = await queuedEmail(tenantId);
  await new DispatchService(deps()).dispatch({
    tenantId,
    propertyId: tenantId === TENANT_A ? PROPERTY_A : PROPERTY_B,
    messageId: id,
  });
  const [m] = await superRows<{ provider_message_id: string }>(
    `SELECT provider_message_id FROM communications.message WHERE id = $1`,
    [id],
  );
  return { id, providerId: m!.provider_message_id };
}

/** A reader port that hands the service the callbacks given (the signature path is covered by webhooks.test.ts). */
class StubReader implements MessagingWebhookReader {
  next: WebhookReading = { valid: false, reason: 'missing_signature' };
  enabled = () => true;
  read = async () => this.next;
}
let stub: StubReader;

function webhookDeps(reader: MessagingWebhookReader = stub): MessagingWebhookDeps {
  return {
    uow: deps().uow,
    ids,
    clock,
    reader,
    scopes: new PgCallbackScopeResolver(db.appPool),
    unmatched: new PgUnmatchedCallbackStore(db.appPool),
    subscriptions: { confirm: async () => true },
    limiter: { hit: async () => ({ allowed: true }) },
    monitor: deps().monitor,
    settings: new PgCommunicationsOpsSettings(db.appPool),
  };
}

const HASH = (s: string) => createHash('sha256').update(s).digest('hex');
let seq = 0;
const cb = (over: Partial<NormalizedCallback>): NormalizedCallback => ({
  provider: 'ses',
  providerEventId: `sns-${++seq}-${ids.next()}`,
  clientReference: null,
  providerMessageId: null,
  status: 'delivered',
  errorCode: null,
  providerAt: now,
  ...over,
});

async function receive(callbacks: NormalizedCallback[], body = `body-${++seq}`) {
  stub.next = { valid: true, kind: 'callbacks', bodyHash: HASH(body), callbacks };
  return new MessagingWebhookService(webhookDeps()).receive('ses', { rawBody: Buffer.from(body), headers: {} }, meta);
}

/** Process every stored, unprocessed callback of the tenant (as the worker's consumer would, one event each). */
async function processAll(tenantId = TENANT_A, parallel = false) {
  const rows = await superRows<{ id: string; property_id: string | null }>(
    `SELECT id, property_id FROM communications.provider_callback WHERE tenant_id = $1 AND processed_at IS NULL ORDER BY id`,
    [tenantId],
  );
  const p = new CallbackProcessor(deps());
  const run = (r: { id: string; property_id: string | null }) =>
    p.process({ eventId: ids.next(), tenantId, propertyId: r.property_id, callbackId: r.id });
  return parallel
    ? Promise.all(rows.map(run))
    : rows.reduce(async (acc, r) => [...(await acc), await run(r)], Promise.resolve([] as unknown[]));
}

const movesOf = async (id: string) =>
  (
    await superRows<{ m: string }>(
      `SELECT coalesce(from_status, 'null') || '->' || to_status AS m FROM communications.message_event WHERE message_id = $1 ORDER BY at, array_position(ARRAY['queued', 'sent', 'delivered', 'read', 'failed', 'cancelled'], to_status)`,
      [id],
    )
  ).map((r) => r.m);
const statusOf = async (id: string) =>
  (await superRows<{ status: string }>(`SELECT status FROM communications.message WHERE id = $1`, [id]))[0]?.status;

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});
beforeEach(() => {
  email = new FakeEmailChannel();
  stub = new StubReader();
  alerts.length = 0;
  now = new Date('2026-12-12T04:30:00.000Z');
});

describe('ADR-0018 / ADR-0016 migration 0124: the callback projection, its functions and the stored thresholds', () => {
  it('NFR-08: RLS is enabled and forced; the tenant and property policies, plus the owner policies of the definer functions', async () => {
    const rows = await superRows<{ relname: string; on: boolean; forced: boolean }>(
      `SELECT relname, relrowsecurity AS on, relforcerowsecurity AS forced FROM pg_class
        WHERE relnamespace = 'communications'::regnamespace AND relname IN ('provider_callback', 'ops_setting', 'message_ref') ORDER BY 1`,
    );
    expect(rows.map((r) => [r.relname, r.on, r.forced])).toEqual([
      ['message_ref', true, true],
      ['ops_setting', true, true],
      ['provider_callback', true, true],
    ]);
    const policies = await superRows<{ p: string; roles: string }>(
      `SELECT tablename || '.' || policyname AS p, roles::text AS roles FROM pg_policies
        WHERE schemaname = 'communications' AND tablename IN ('provider_callback', 'ops_setting', 'message_ref', 'message')
        ORDER BY 1`,
    );
    expect(policies).toEqual([
      { p: 'message.property_scope', roles: '{public}' },
      { p: 'message.tenant_isolation', roles: '{public}' },
      { p: 'message_ref.message_ref_owner', roles: '{ps_migrator}' },
      { p: 'ops_setting.ops_setting_owner', roles: '{ps_migrator}' },
      { p: 'ops_setting.platform_update', roles: '{public}' },
      { p: 'ops_setting.tenant_read', roles: '{public}' },
      { p: 'provider_callback.property_scope', roles: '{public}' },
      { p: 'provider_callback.tenant_isolation', roles: '{public}' },
      { p: 'provider_callback.unmatched_owner', roles: '{ps_migrator}' },
    ]);
  });

  it('COM-07: the projection has no address, number or text column', async () => {
    const cols = (
      await superRows<{ c: string }>(
        `SELECT column_name AS c FROM information_schema.columns
          WHERE table_schema = 'communications' AND table_name = 'provider_callback' ORDER BY ordinal_position`,
      )
    ).map((r) => r.c);
    expect(cols).toEqual([
      'id',
      'tenant_id',
      'property_id',
      'provider',
      'event_key',
      'message_id',
      'client_reference',
      'provider_message_id',
      'status',
      'error_code',
      'provider_at',
      'body_hash',
      'received_at',
      'matched_at',
      'alerted_at',
      'processed_at',
      'outcome',
      'created_at',
      'updated_at',
      'created_by',
      'updated_by',
      'deleted_at',
      'version',
    ]);
  });

  it('ADR-0016: ps_app never deletes callbacks; reporting and the system role have no access; the functions are definer, ps_app only', async () => {
    expect(
      await superRows(
        `SELECT grantee || ':' || table_name || ':' || privilege_type AS g FROM information_schema.role_table_grants
          WHERE table_schema = 'communications' AND table_name IN ('provider_callback', 'ops_setting', 'message_ref')
            AND (grantee IN ('ps_readonly', 'ps_system') OR (grantee = 'ps_app' AND privilege_type = 'DELETE')
                 OR (grantee = 'ps_app' AND table_name = 'ops_setting' AND privilege_type = 'INSERT')
                 OR (grantee = 'ps_app' AND table_name = 'message_ref' AND privilege_type IN ('INSERT', 'UPDATE')))`,
      ),
    ).toEqual([]);
    const fns = await superRows<{
      name: string;
      definer: boolean;
      app: boolean;
      system: boolean;
      ro: boolean;
      pub: boolean;
    }>(
      `SELECT p.proname AS name, p.prosecdef AS definer,
              has_function_privilege('ps_app', p.oid, 'EXECUTE') AS app,
              has_function_privilege('ps_system', p.oid, 'EXECUTE') AS system,
              has_function_privilege('ps_readonly', p.oid, 'EXECUTE') AS ro,
              coalesce(p.proacl::text LIKE '%=X/%' AND p.proacl::text NOT LIKE '%ps_%=X/%', false) AS pub
         FROM pg_proc p WHERE p.pronamespace = 'communications'::regnamespace
          AND p.proname IN ('callback_scope', 'record_unmatched_callback', 'match_unmatched_callbacks', 'alert_unmatched_callbacks', 'ops_thresholds')
        ORDER BY 1`,
    );
    expect(fns.map((f) => [f.name, f.definer, f.app, f.system, f.ro])).toEqual([
      ['alert_unmatched_callbacks', true, true, false, false],
      ['callback_scope', true, true, false, false],
      ['match_unmatched_callbacks', true, true, false, false],
      ['ops_thresholds', true, true, false, false],
      ['record_unmatched_callback', true, true, false, false],
    ]);
  });

  it('CLAUDE.md 1.12: the stored thresholds default to 15 minutes (unmatched grace) and 30 minutes (backfill wait)', async () => {
    expect(await new PgCommunicationsOpsSettings(db.appPool).get()).toEqual({
      unmatchedGraceMinutes: 15,
      backfillWaitAlertMinutes: 30,
    });
    // NFR-08: the platform row is invisible without a tenant (fail closed); the definer function reads it.
    expect((await db.appPool.query(`SELECT * FROM communications.ops_setting`)).rows).toEqual([]);
  });
});

describe('ADR-0018 the tenant lookup is the SECURITY DEFINER function only', () => {
  it('ADR-0016: without a tenant the runtime role reads no message, yet the lookup answers tenant, property and message only', async () => {
    const { id, providerId } = await sentEmail();
    const tenantless = await withRequestTransaction(
      db.appPool,
      { tenantId: null },
      async ({ client }) => (await client.query(`SELECT id FROM communications.message`)).rows,
    );
    expect(tenantless).toEqual([]);
    // The lookup table holds the row, yet the runtime role reads none of it, with or without a tenant (owner policy only).
    for (const tenantId of [null, TENANT_A]) {
      const refs = await withRequestTransaction(
        db.appPool,
        { tenantId },
        async ({ client }) => (await client.query(`SELECT id FROM communications.message_ref`)).rows,
      );
      expect(refs, String(tenantId)).toEqual([]);
    }
    expect(await superRows(`SELECT id FROM communications.message_ref WHERE id = $1`, [id])).toEqual([{ id }]);
    const r = new PgCallbackScopeResolver(db.appPool);
    const expected = { tenantId: TENANT_A, propertyId: PROPERTY_A, messageId: id };
    expect(await r.resolve({ provider: 'ses', clientReference: id, providerMessageId: null })).toEqual(expected);
    expect(await r.resolve({ provider: 'ses', clientReference: null, providerMessageId: providerId })).toEqual(
      expected,
    );
    // The email message is not a WhatsApp message: another provider finds nothing.
    expect(await r.resolve({ provider: 'touchbaze', clientReference: id, providerMessageId: providerId })).toBeNull();
    expect(await r.resolve({ provider: 'ses', clientReference: ids.next(), providerMessageId: 'nope' })).toBeNull();
  });

  it('NFR-08: a provider id carried by messages of two tenants is ambiguous: nothing is answered', async () => {
    const a = await queuedEmail(TENANT_A);
    const b = await queuedEmail(TENANT_B);
    await db.superPool.query(
      `UPDATE communications.message SET provider_message_id = 'shared-ses-id' WHERE id = ANY($1::uuid[])`,
      [[a, b]],
    );
    expect(
      await new PgCallbackScopeResolver(db.appPool).resolve({
        provider: 'ses',
        clientReference: null,
        providerMessageId: 'shared-ses-id',
      }),
    ).toBeNull();
  });
});

describe('COM-07 / ADR-0018 a verified callback stored, then applied under the tenant (end to end on PostgreSQL)', () => {
  it('COM-07: the projection and its outbox event are written in one transaction; the worker applies sent -> delivered once', async () => {
    const { id } = await sentEmail();
    const r = await receive([cb({ clientReference: id, providerMessageId: 'x' })]);
    expect(r).toEqual({ ok: true, value: { received: 1 } });
    const [row] = await superRows<{ tenant_id: string; message_id: string; status: string; outbox: number }>(
      `SELECT c.tenant_id, c.message_id, c.status,
              (SELECT count(*)::int FROM communications.outbox_event o
                WHERE o.type = 'communications.provider-callback.received.v1' AND o.aggregate_id = c.id) AS outbox
         FROM communications.provider_callback c WHERE c.message_id = $1`,
      [id],
    );
    expect(row).toEqual({ tenant_id: TENANT_A, message_id: id, status: 'delivered', outbox: 1 });
    await processAll();
    expect(await statusOf(id)).toBe('delivered');
    expect(await movesOf(id)).toEqual(['null->queued', 'queued->sent', 'sent->delivered']);
  });

  it('COM-07 (PII): a real SES delivery through the reader stores no address, number or text anywhere in the projection', async () => {
    const { id, providerId } = await sentEmail();
    const authority = new SyntheticAuthority(now);
    const leaf = authority.issue({
      notBefore: new Date(now.getTime() - 60_000),
      notAfter: new Date(now.getTime() + 86_400_000),
    });
    const certUrl = 'https://sns.ap-south-1.amazonaws.com/SimpleNotificationService-synthetic.pem';
    const topic = 'arn:aws:sns:ap-south-1:000000000000:synthetic';
    const reader = new ProviderWebhookReader({
      touchbaze: null,
      ses: { region: 'ap-south-1', topicArn: topic, maxAgeSeconds: 3600, trustAnchorsPem: [authority.pem] },
      certificates: { pem: async () => leaf.pem },
      clock,
    });
    const env = signSnsEnvelope(
      {
        Type: 'Notification',
        MessageId: ids.next(),
        TopicArn: topic,
        Subject: `Delivery to ${ADDRESS}`,
        Message: sesEvent({
          eventType: 'Delivery',
          sesMessageId: providerId,
          ourMessageId: id,
          at: now,
          destination: ADDRESS,
        }),
        Timestamp: now.toISOString(),
      },
      leaf.privateKey,
      { certUrl },
    );
    const body = JSON.stringify(env);
    const r = await new MessagingWebhookService(webhookDeps(reader)).receive(
      'ses',
      { rawBody: Buffer.from(body), headers: {} },
      meta,
    );
    expect(r).toEqual({ ok: true, value: { received: 1 } });
    const stored = JSON.stringify(await superRows(`SELECT * FROM communications.provider_callback`));
    expect(stored).toContain(id);
    for (const pii of [ADDRESS, MOBILE, 'Delivery to']) expect(stored).not.toContain(pii);
    const outbox = JSON.stringify(
      await superRows(
        `SELECT payload FROM communications.outbox_event WHERE type = 'communications.provider-callback.received.v1'`,
      ),
    );
    expect(outbox).not.toContain(ADDRESS);
  });

  it('BR-COM-02: the same provider event twice is stored once (one outbox event)', async () => {
    const { id } = await sentEmail();
    const one = cb({ clientReference: id });
    await receive([one]);
    await receive([one]);
    const [n] = await superRows<{ n: number }>(
      `SELECT count(*)::int AS n FROM communications.provider_callback WHERE message_id = $1`,
      [id],
    );
    expect(n?.n).toBe(1);
  });

  it('ADR-0018: the projection is frozen for the runtime role: status, hash and the processed mark (once) cannot be rewritten', async () => {
    const { id } = await sentEmail();
    await receive([cb({ clientReference: id })]);
    await processAll();
    const [c] = await superRows<{ id: string }>(
      `SELECT id FROM communications.provider_callback WHERE message_id = $1`,
      [id],
    );
    for (const set of [
      `status = 'read'`,
      `body_hash = repeat('0', 64)`,
      `processed_at = now()`,
      `tenant_id = '${TENANT_B}'`,
    ]) {
      await expect(
        withRequestTransaction(db.appPool, { tenantId: TENANT_A }, ({ client }) =>
          client.query(`UPDATE communications.provider_callback SET ${set} WHERE id = $1`, [c!.id]),
        ),
        set,
      ).rejects.toThrow();
    }
  });
});

describe('NFR-08 @isolation: a callback of tenant A never touches tenant B; unmatched callbacks belong to no tenant', () => {
  it('NFR-08 @isolation: tenant B sees no callback of tenant A; a job naming tenant B finds nothing and changes nothing', async () => {
    const { id } = await sentEmail(TENANT_A);
    await receive([cb({ clientReference: id })]);
    const [c] = await superRows<{ id: string }>(
      `SELECT id FROM communications.provider_callback WHERE message_id = $1`,
      [id],
    );
    const visible = await withRequestTransaction(
      db.appPool,
      { tenantId: TENANT_B },
      async ({ client }) => (await client.query(`SELECT id FROM communications.provider_callback`)).rows,
    );
    expect(visible).toEqual([]);
    expect(
      await new CallbackProcessor(deps()).process({
        eventId: ids.next(),
        tenantId: TENANT_B,
        propertyId: null,
        callbackId: c!.id,
      }),
    ).toEqual({ outcome: 'missing', status: null });
    expect(await statusOf(id)).toBe('sent');
    const [p] = await superRows<{ processed_at: Date | null }>(
      `SELECT processed_at FROM communications.provider_callback WHERE id = $1`,
      [c!.id],
    );
    expect(p?.processed_at).toBeNull();
  });

  it('NFR-08 @isolation: an unmatched callback is visible to no tenant and to no tenantless transaction', async () => {
    await receive([cb({ providerMessageId: `unknown-${ids.next()}` })]);
    for (const tenantId of [TENANT_A, TENANT_B, null]) {
      const rows = await withRequestTransaction(
        db.appPool,
        { tenantId },
        async ({ client }) =>
          (await client.query(`SELECT id FROM communications.provider_callback WHERE tenant_id IS NULL`)).rows,
      );
      expect(rows, String(tenantId)).toEqual([]);
    }
    const [n] = await superRows<{ n: number }>(
      `SELECT count(*)::int AS n FROM communications.provider_callback WHERE tenant_id IS NULL`,
    );
    expect(n!.n).toBeGreaterThan(0);
  });

  it('NFR-08 @isolation: transaction 2 of tenant B cannot claim an unmatched callback for a provider id its message does not carry', async () => {
    const providerMessageId = `orphan-${ids.next()}`;
    await receive([cb({ providerMessageId })]);
    const b = await queuedEmail(TENANT_B);
    const claimed = await deps().uow.run({ tenantId: TENANT_B, propertyId: PROPERTY_B, userId: null }, (tx) =>
      tx.callbacks.matchUnmatched('ses', providerMessageId, b),
    );
    expect(claimed).toEqual([]);
    const [row] = await superRows<{ tenant_id: string | null }>(
      `SELECT tenant_id FROM communications.provider_callback WHERE provider_message_id = $1`,
      [providerMessageId],
    );
    expect(row?.tenant_id).toBeNull();
  });
});

describe('ADR-0018 unmatched, then re-matched by dispatch; the grace alert on a simulated clock', () => {
  it('ADR-0018: a callback that came before the provider id was recorded is matched and applied by transaction 2', async () => {
    const id = await queuedEmail();
    // FakeEmailChannel answers fake-email-1 for the first send of this test.
    const r = await receive([cb({ providerMessageId: 'fake-email-1', status: 'delivered' })]);
    expect(r).toEqual({ ok: true, value: { received: 1 } });
    await new DispatchService(deps()).dispatch({ tenantId: TENANT_A, propertyId: PROPERTY_A, messageId: id });
    expect(await statusOf(id)).toBe('delivered');
    expect(await movesOf(id)).toEqual(['null->queued', 'queued->sent', 'sent->delivered']);
    const [c] = await superRows<{ tenant_id: string; message_id: string; outcome: string; matched_at: Date | null }>(
      `SELECT tenant_id, message_id, outcome, matched_at FROM communications.provider_callback WHERE message_id = $1`,
      [id],
    );
    expect(c).toMatchObject({ tenant_id: TENANT_A, message_id: id, outcome: 'applied' });
    expect(c?.matched_at).not.toBeNull();
  });

  it('ADR-0018: a callback still unmatched after 15 minutes alerts webhook_unmatched once (provider and count only)', async () => {
    await db.superPool.query(
      `UPDATE communications.provider_callback SET alerted_at = now() WHERE tenant_id IS NULL AND alerted_at IS NULL`,
    );
    await receive([cb({ providerMessageId: `late-${ids.next()}` }), cb({ providerMessageId: `late-${ids.next()}` })]);
    const check = () => new UnmatchedCallbackCheck(webhookDeps()).run();
    now = new Date(now.getTime() + 14 * 60_000);
    expect(await check()).toEqual({ alerted: 0 });
    now = new Date(now.getTime() + 2 * 60_000);
    expect(await check()).toEqual({ alerted: 2 });
    expect(alerts).toEqual([{ name: 'webhook_unmatched', attrs: { provider: 'ses', count: '2' } }]);
    expect(await check()).toEqual({ alerted: 0 });
  });
});

describe('ADR-0018 @concurrency webhook storm', () => {
  it('ADR-0018 @concurrency: 20 parallel duplicate and out-of-order callbacks end at the highest rank with one message_event per transition', async () => {
    const { id } = await sentEmail();
    const statuses = ['read', 'delivered', 'sent', 'delivered', 'read'] as const;
    const events = statuses.map((status) => cb({ clientReference: id, status }));
    // 20 deliveries: each of the 5 provider events 4 times, in parallel and in a shuffled order.
    const deliveries = Array.from({ length: 20 }, (_, i) => events[(i * 3) % events.length]!);
    await Promise.all(deliveries.map((e, i) => receive([e], `storm-${id}-${e.providerEventId}-${i % 2}`)));
    const [stored] = await superRows<{ n: number }>(
      `SELECT count(*)::int AS n FROM communications.provider_callback WHERE message_id = $1`,
      [id],
    );
    expect(stored?.n).toBe(5);
    await processAll(TENANT_A, true);
    expect(await statusOf(id)).toBe('read');
    expect(await movesOf(id)).toEqual(['null->queued', 'queued->sent', 'sent->delivered', 'delivered->read']);
    const [left] = await superRows<{ n: number }>(
      `SELECT count(*)::int AS n FROM communications.provider_callback WHERE message_id = $1 AND processed_at IS NULL`,
      [id],
    );
    expect(left?.n).toBe(0);
  });
});
