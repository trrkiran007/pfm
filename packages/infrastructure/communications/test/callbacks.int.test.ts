import {
  CallbackProcessor,
  CallbackPurge,
  DispatchService,
  IntakeService,
  MessagingWebhookService,
  UnmatchedCallbackCheck,
  type DeliveryDeps,
  type MessagingWebhookDeps,
  type MessagingWebhookReader,
  type UnmatchedCallbackCheckDeps,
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
} from '../src';
import { SyntheticAuthority, sesEvent, signSnsEnvelope } from '../src/sns-test-kit';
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
    // R44 m3: required; no dues reminder is sent in this suite (every invoice reads as posted).
    invoiceStatus: { forInvoices: async (_t, _p, list) => list.map((invoiceId) => ({ invoiceId, state: 'posted' })) },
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
    subscriptions: { confirm: async () => true },
    limiter: { hit: async () => ({ allowed: true }), peek: async () => ({ allowed: true }) },
    monitor: deps().monitor,
    settings: new PgCommunicationsOpsSettings(db.appPool),
  };
}

/** R28 M1 / nit: the platform check runs its definer calls as ps_system (enumerate and fan out) and re-matches as ps_app. */
function checkDeps(): UnmatchedCallbackCheckDeps {
  return {
    uow: deps().uow,
    unmatched: new PgUnmatchedCallbackStore(db.systemPool),
    settings: new PgCommunicationsOpsSettings(db.systemPool),
    clock,
    monitor: deps().monitor,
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
  const reading: WebhookReading = { valid: true, kind: 'callbacks', bodyHash: HASH(body), callbacks };
  stub.next = reading;
  // Each delivery reads its own body (parallel deliveries in the storm must not share the stub's slot).
  const own: MessagingWebhookReader = { enabled: () => true, read: async () => reading };
  return new MessagingWebhookService(webhookDeps(own)).receive(
    'ses',
    { rawBody: Buffer.from(body), headers: {} },
    meta,
  );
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
      // A15 (R30 / OQ-381): the purge's owner policies (SELECT and DELETE of matched rows only) are added by 0125.
      { p: 'provider_callback.matched_purge_owner', roles: '{ps_migrator}' },
      { p: 'provider_callback.matched_purge_read_owner', roles: '{ps_migrator}' },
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
    // A15 (R29 nit): the platform job's alert function moved to ps_system only; the thresholds are read by both runtime roles.
    expect(fns.map((f) => [f.name, f.definer, f.app, f.system, f.ro])).toEqual([
      ['alert_unmatched_callbacks', true, false, true, false],
      ['callback_scope', true, true, false, false],
      ['match_unmatched_callbacks', true, true, false, false],
      ['ops_thresholds', true, true, true, false],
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
    const check = () => new UnmatchedCallbackCheck(checkDeps()).run();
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

describe('ADR-0016 / ADR-0018 migration 0124 definer functions (contract-tester additions, slice 4)', () => {
  it('ADR-0016: every SECURITY DEFINER function of 0124 pins search_path to communications, pg_temp', async () => {
    const rows = await superRows<{ name: string; config: string[] | null }>(
      `SELECT p.proname AS name, p.proconfig AS config FROM pg_proc p
        WHERE p.pronamespace = 'communications'::regnamespace AND p.prosecdef
          AND p.proname IN ('callback_scope', 'record_unmatched_callback', 'match_unmatched_callbacks',
                            'alert_unmatched_callbacks', 'ops_thresholds', 'message_ref_sync')
        ORDER BY 1`,
    );
    expect(rows.map((r) => [r.name, r.config])).toEqual([
      ['alert_unmatched_callbacks', ['search_path=communications, pg_temp']],
      ['callback_scope', ['search_path=communications, pg_temp']],
      ['match_unmatched_callbacks', ['search_path=communications, pg_temp']],
      ['message_ref_sync', ['search_path=communications, pg_temp']],
      ['ops_thresholds', ['search_path=communications, pg_temp']],
      ['record_unmatched_callback', ['search_path=communications, pg_temp']],
    ]);
  });

  it('NFR-08 @isolation: transaction 2 of tenant B naming a message of tenant A claims nothing and does not fail', async () => {
    const { id: aMessage } = await sentEmail(TENANT_A);
    const providerId = `cross-${ids.next()}`;
    await db.superPool.query(`UPDATE communications.message SET provider_message_id = $2 WHERE id = $1`, [
      aMessage,
      providerId,
    ]);
    // An unmatched callback carrying tenant A's provider id (as if it arrived before A's transaction 2 recorded it).
    await db.superPool.query(
      `SELECT communications.record_unmatched_callback($1, 'ses', $2, NULL, $3, 'delivered', NULL, now(), repeat('a', 64), now())`,
      [ids.next(), `id:x-${ids.next()}`, providerId],
    );
    const claimed = await deps().uow.run({ tenantId: TENANT_B, propertyId: PROPERTY_B, userId: null }, (tx) =>
      tx.callbacks.matchUnmatched('ses', providerId, aMessage),
    );
    expect(claimed).toEqual([]);
    const rows = await superRows<{ tenant_id: string | null }>(
      `SELECT tenant_id FROM communications.provider_callback WHERE provider_message_id = $1 AND tenant_id IS NULL`,
      [providerId],
    );
    expect(rows).toHaveLength(1);
  });
});

describe('ADR-0018 a callback matched on arrival (contract-tester additions, slice 4)', () => {
  it('ADR-0018: a callback matched when it arrives records matched_at at its receipt instant (matched once, never re-matched)', async () => {
    const { id } = await sentEmail();
    await receive([cb({ clientReference: id })]);
    const [row] = await superRows<{ matched_at: Date | null; received_at: Date }>(
      `SELECT matched_at, received_at FROM communications.provider_callback WHERE message_id = $1`,
      [id],
    );
    expect(row?.matched_at).not.toBeNull();
    expect(row?.matched_at?.toISOString()).toBe(row?.received_at.toISOString());
  });
});

describe('NFR-08 callback_scope answers nothing for an ambiguous provider id (contract-tester additions, slice 4)', () => {
  it('NFR-08 @isolation: the definer function itself returns no row (no tenant of either message) when two messages share the id', async () => {
    const a = await queuedEmail(TENANT_A);
    const b = await queuedEmail(TENANT_B);
    const shared = `shared-${ids.next()}`;
    await db.superPool.query(`UPDATE communications.message SET provider_message_id = $2 WHERE id = ANY($1::uuid[])`, [
      [a, b],
      shared,
    ]);
    const rows = await withRequestTransaction(
      db.appPool,
      { tenantId: null },
      async ({ client }) =>
        (await client.query(`SELECT * FROM communications.callback_scope('email', NULL, $1)`, [shared])).rows,
    );
    expect(rows).toEqual([]);
  });
});

describe('ADR-0018 migration 0124 guards and boundaries (contract-tester additions, slice 4)', () => {
  it('ADR-0018: the re-match moves only callbacks of the provider of the message channel (a touchbaze callback never lands on an email)', async () => {
    const id = await queuedEmail();
    const providerId = `chan-${ids.next()}`;
    await db.superPool.query(`UPDATE communications.message SET provider_message_id = $2 WHERE id = $1`, [
      id,
      providerId,
    ]);
    await db.superPool.query(
      `SELECT communications.record_unmatched_callback($1, 'touchbaze', $2, NULL, $3, 'delivered', NULL, now(), repeat('a', 64), now())`,
      [ids.next(), `id:tb-${ids.next()}`, providerId],
    );
    const claimed = await deps().uow.run({ tenantId: TENANT_A, propertyId: PROPERTY_A, userId: null }, (tx) =>
      tx.callbacks.matchUnmatched('touchbaze', providerId, id),
    );
    expect(claimed).toEqual([]);
  });

  it('ADR-0018: a callback received exactly at the grace boundary (15 minutes) is not alerted yet', async () => {
    await db.superPool.query(
      `UPDATE communications.provider_callback SET alerted_at = now() WHERE tenant_id IS NULL AND alerted_at IS NULL`,
    );
    await receive([cb({ providerMessageId: `edge-${ids.next()}` })]);
    now = new Date(now.getTime() + 15 * 60_000);
    expect(await new UnmatchedCallbackCheck(checkDeps()).run()).toEqual({ alerted: 0 });
    now = new Date(now.getTime() + 1);
    expect(await new UnmatchedCallbackCheck(checkDeps()).run()).toEqual({ alerted: 1 });
  });

  it('ADR-0018: a matched callback cannot be re-pointed (message_id or matched_at) by the runtime role, even within its tenant', async () => {
    const { id } = await sentEmail();
    const other = await queuedEmail();
    await receive([cb({ clientReference: id })]);
    const [c] = await superRows<{ id: string }>(
      `SELECT id FROM communications.provider_callback WHERE message_id = $1`,
      [id],
    );
    for (const set of [`message_id = '${other}'`, `matched_at = now() + interval '1 hour'`]) {
      await expect(
        withRequestTransaction(db.appPool, { tenantId: TENANT_A }, ({ client }) =>
          client.query(`UPDATE communications.provider_callback SET ${set} WHERE id = $1`, [c!.id]),
        ),
        set,
      ).rejects.toThrow();
    }
  });

  it('ADR-0018: an unmatched callback is alerted once: the alerted mark cannot be moved, even by the owner', async () => {
    await receive([cb({ providerMessageId: `once-${ids.next()}` })]);
    now = new Date(now.getTime() + 16 * 60_000);
    await new UnmatchedCallbackCheck(checkDeps()).run();
    const [row] = await superRows<{ id: string }>(
      `SELECT id FROM communications.provider_callback WHERE tenant_id IS NULL AND alerted_at IS NOT NULL ORDER BY received_at DESC LIMIT 1`,
    );
    await expect(
      db.superPool.query(
        `UPDATE communications.provider_callback SET alerted_at = alerted_at + interval '1 minute' WHERE id = $1`,
        [row!.id],
      ),
    ).rejects.toThrow(/alerted once/);
  });
});

describe('BR-COM-02 / ADR-0018 unmatched retries and the matched shape (contract-tester additions, slice 4)', () => {
  it('BR-COM-02: the same unmatched provider event delivered twice is 200 both times and stored once (no unique-violation 500)', async () => {
    const event = cb({ providerMessageId: `retry-${ids.next()}` });
    const body = `retry-body-${ids.next()}`;
    expect(await receive([event], body)).toEqual({ ok: true, value: { received: 1 } });
    expect(await receive([event], body)).toEqual({ ok: true, value: { received: 1 } });
    const [n] = await superRows<{ n: number }>(
      `SELECT count(*)::int AS n FROM communications.provider_callback WHERE provider_message_id = $1`,
      [event.providerMessageId],
    );
    expect(n?.n).toBe(1);
  });

  it('ADR-0018: a row with a tenant but no message (or a message but no tenant) is refused by the database', async () => {
    for (const [tenant, message] of [
      [TENANT_A, null],
      [null, (await sentEmail()).id],
    ] as const) {
      await expect(
        db.superPool.query(
          `INSERT INTO communications.provider_callback (id, tenant_id, provider, event_key, message_id, status, body_hash, received_at)
           VALUES ($1, $2, 'ses', $3, $4, 'delivered', repeat('a', 64), now())`,
          [ids.next(), tenant, `id:shape-${ids.next()}`, message],
        ),
        String(tenant),
      ).rejects.toThrow(/provider_callback_matched/);
    }
  });
});

/** Waits until `n` sessions wait for an advisory lock (the barrier of the interleaving tests). */
async function lockWaiters(n: number): Promise<void> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const [r] = await superRows<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`,
    );
    if ((r?.n ?? 0) >= n) return;
    if (Date.now() > deadline) throw new Error(`fewer than ${n} lock waiters`);
    await new Promise((res) => setTimeout(res, 20));
  }
}

/** Holds the provider-id lock in a superuser session until released (the barrier). */
async function holdLock(provider: string, providerMessageId: string) {
  const c = await db.superPool.connect();
  await c.query('BEGIN');
  await c.query(`SELECT pg_advisory_xact_lock(hashtext($1 || ':' || $2))`, [provider, providerMessageId]);
  return async () => {
    await c.query('COMMIT');
    c.release();
  };
}

describe('R28 M1 the webhook lookup and dispatch transaction 2 serialise on the provider-id lock', () => {
  // The fake provider numbers its sends per test (fake-email-1 first): earlier messages keep that id, which would make the id
  // ambiguous for the lookup. They get another id here (as their own provider would have given).
  beforeEach(async () => {
    await db.superPool.query(
      `UPDATE communications.message SET provider_message_id = 'retired-' || id WHERE provider_message_id = 'fake-email-1'`,
    );
  });

  it('ADR-0018: the webhook gets the lock first (looks up before transaction 2 commits): it records unmatched; transaction 2 then re-matches and applies it', async () => {
    const id = await queuedEmail();
    const release = await holdLock('ses', 'fake-email-1');
    const hook = receive([cb({ providerMessageId: 'fake-email-1', status: 'delivered' })]);
    await lockWaiters(1);
    const dispatch = new DispatchService(deps()).dispatch({
      tenantId: TENANT_A,
      propertyId: PROPERTY_A,
      messageId: id,
    });
    await lockWaiters(2);
    await release();
    expect(await hook).toEqual({ ok: true, value: { received: 1 } });
    expect(await dispatch).toMatchObject({ status: 'sent' });
    expect(await statusOf(id)).toBe('delivered');
    expect(await movesOf(id)).toEqual(['null->queued', 'queued->sent', 'sent->delivered']);
    const rows = await superRows<{ tenant_id: string | null; outcome: string | null }>(
      `SELECT tenant_id, outcome FROM communications.provider_callback WHERE provider_message_id = 'fake-email-1' AND message_id = $1`,
      [id],
    );
    expect(rows).toEqual([{ tenant_id: TENANT_A, outcome: 'applied' }]);
  });

  it('ADR-0018: transaction 2 gets the lock first: the webhook then finds the message and stores the callback matched', async () => {
    const id = await queuedEmail();
    const release = await holdLock('ses', 'fake-email-1');
    const dispatch = new DispatchService(deps()).dispatch({
      tenantId: TENANT_A,
      propertyId: PROPERTY_A,
      messageId: id,
    });
    await lockWaiters(1);
    const hook = receive([cb({ providerMessageId: 'fake-email-1', status: 'delivered' })]);
    await lockWaiters(2);
    await release();
    await dispatch;
    expect(await hook).toEqual({ ok: true, value: { received: 1 } });
    await processAll();
    expect(await statusOf(id)).toBe('delivered');
    expect(await movesOf(id)).toEqual(['null->queued', 'queued->sent', 'sent->delivered']);
  });

  it('ADR-0018 (defect F1 probe, adapted): a callback left unmatched for a message that has its provider id is re-matched by the platform check before any alert', async () => {
    // Earlier tests' unmatched callbacks are alerted already (this test counts its own alerts only).
    await db.superPool.query(
      `UPDATE communications.provider_callback SET alerted_at = now() WHERE tenant_id IS NULL AND alerted_at IS NULL`,
    );
    const { id, providerId } = await sentEmail();
    // As if it slipped past the lock (or was stored before this fix): unmatched, for a provider id a message carries.
    await withRequestTransaction(db.appPool, { tenantId: null }, ({ client }) =>
      client.query(
        `SELECT communications.record_unmatched_callback($1, 'ses', $2, NULL, $3, 'delivered', NULL, $4, repeat('a', 64), $4)`,
        [ids.next(), `id:slip-${ids.next()}`, providerId, now],
      ),
    );
    alerts.length = 0;
    now = new Date(now.getTime() + 16 * 60_000);
    await new UnmatchedCallbackCheck(checkDeps()).run();
    await processAll();
    expect(alerts.filter((a) => a.name === 'webhook_unmatched')).toEqual([]);
    expect(await statusOf(id)).toBe('delivered');
    expect(await movesOf(id)).toEqual(['null->queued', 'queued->sent', 'sent->delivered']);
  });
});

describe('R29 nit the platform functions belong to ps_system', () => {
  it('ADR-0016: rematch_candidates, purge_provider_callbacks and alert_unmatched_callbacks run as ps_system only; definer with a pinned path', async () => {
    const fns = await superRows<{
      name: string;
      definer: boolean;
      app: boolean;
      system: boolean;
      config: string[] | null;
    }>(
      `SELECT p.proname AS name, p.prosecdef AS definer, p.proconfig AS config,
              has_function_privilege('ps_app', p.oid, 'EXECUTE') AS app,
              has_function_privilege('ps_system', p.oid, 'EXECUTE') AS system
         FROM pg_proc p WHERE p.pronamespace = 'communications'::regnamespace
          AND p.proname IN ('rematch_candidates', 'purge_provider_callbacks', 'alert_unmatched_callbacks')
        ORDER BY 1`,
    );
    expect(fns.map((f) => [f.name, f.definer, f.app, f.system, f.config])).toEqual([
      ['alert_unmatched_callbacks', true, false, true, ['search_path=communications, pg_temp']],
      ['purge_provider_callbacks', true, false, true, ['search_path=communications, pg_temp']],
      ['rematch_candidates', true, false, true, ['search_path=communications, pg_temp']],
    ]);
    await expect(
      withRequestTransaction(db.appPool, { tenantId: null }, ({ client }) =>
        client.query(`SELECT * FROM communications.rematch_candidates(10)`),
      ),
    ).rejects.toThrow(/permission denied/);
  });
});

describe('R29 m9 message_ref follows only provider id changes', () => {
  it('ADR-0018: the update trigger fires only when the provider id changes (a status move does not touch message_ref)', async () => {
    const defs = await superRows<{ def: string }>(
      `SELECT pg_get_triggerdef(t.oid) AS def FROM pg_trigger t
        WHERE t.tgrelid = 'communications.message'::regclass AND t.tgname LIKE 'message_ref_sync%' ORDER BY t.tgname`,
    );
    expect(defs.map((d) => d.def.replace(/^CREATE TRIGGER \S+ /, ''))).toEqual([
      'AFTER INSERT ON communications.message FOR EACH ROW EXECUTE FUNCTION communications.message_ref_sync()',
      'AFTER UPDATE OF provider_message_id ON communications.message FOR EACH ROW WHEN ((old.provider_message_id IS DISTINCT FROM new.provider_message_id)) EXECUTE FUNCTION communications.message_ref_sync()',
    ]);
    const { id } = await sentEmail();
    const before = await superRows<{ version: number }>(
      `SELECT version FROM communications.message_ref WHERE id = $1`,
      [id],
    );
    const cbId = (await receive([cb({ clientReference: id, status: 'delivered' })])) && id;
    await processAll();
    expect(await statusOf(cbId)).toBe('delivered');
    expect(await superRows(`SELECT version FROM communications.message_ref WHERE id = $1`, [id])).toEqual(before);
  });
});

describe('R30 / OQ-382 message_ref in the isolation suite', () => {
  it('NFR-08 @isolation: message_ref holds rows of two tenants, yet ps_app reads none of them under either tenant or none', async () => {
    await queuedEmail(TENANT_A);
    await queuedEmail(TENANT_B);
    const per = await superRows<{ tenant_id: string; n: number }>(
      `SELECT tenant_id, count(*)::int AS n FROM communications.message_ref WHERE tenant_id = ANY($1::uuid[]) GROUP BY 1`,
      [[TENANT_A, TENANT_B]],
    );
    expect(per.length).toBe(2);
    for (const tenantId of [TENANT_A, TENANT_B, null])
      expect(
        await withRequestTransaction(
          db.appPool,
          { tenantId },
          async ({ client }) =>
            (await client.query(`SELECT count(*)::int AS n FROM communications.message_ref`)).rows[0],
        ),
        String(tenantId),
      ).toEqual({ n: 0 });
  });
});

describe('R30 / OQ-381 the callback purge (definer function, platform job, injected clock)', () => {
  it('OQ-381: unmatched callbacks 30 days after their alert and matched ones 90 days after processing are deleted; younger ones stay', async () => {
    const { id } = await sentEmail();
    const at = (days: number) => new Date(now.getTime() - days * 86_400_000);
    const unmatched = async (alertedDaysAgo: number) => {
      const cid = ids.next();
      await db.superPool.query(
        `INSERT INTO communications.provider_callback (id, provider, event_key, provider_message_id, status, body_hash, received_at, alerted_at)
         VALUES ($1, 'ses', $2, $3, 'delivered', repeat('a', 64), $4, $4)`,
        [cid, `id:purge-${cid}`, `purge-${cid}`, at(alertedDaysAgo)],
      );
      return cid;
    };
    const matched = async (processedDaysAgo: number | null, matchedDaysAgo: number) => {
      const cid = ids.next();
      await db.superPool.query(
        `INSERT INTO communications.provider_callback (id, tenant_id, property_id, provider, event_key, message_id, status, body_hash,
           received_at, matched_at, processed_at, outcome)
         VALUES ($1, $2, $3, 'ses', $4, $5, 'delivered', repeat('a', 64), $6, $6, $7, $8)`,
        [
          cid,
          TENANT_A,
          PROPERTY_A,
          `id:purge-${cid}`,
          id,
          at(matchedDaysAgo),
          processedDaysAgo === null ? null : at(processedDaysAgo),
          processedDaysAgo === null ? null : 'applied',
        ],
      );
      return cid;
    };
    const gone = [await unmatched(31), await matched(91, 92), await matched(null, 91)];
    const kept = [await unmatched(29), await matched(89, 95), await matched(null, 89)];
    const r = await new CallbackPurge({ unmatched: new PgUnmatchedCallbackStore(db.systemPool), clock }).run();
    expect(r.unmatched).toBeGreaterThanOrEqual(1);
    expect(r.matched).toBeGreaterThanOrEqual(2);
    const left = await superRows<{ id: string }>(
      `SELECT id FROM communications.provider_callback WHERE id = ANY($1::uuid[]) ORDER BY id`,
      [[...gone, ...kept]],
    );
    expect(left.map((x) => x.id)).toEqual([...kept].sort());
  });
});

describe('R67 / T-m1 @isolation the platform callback jobs across two tenants (I7 exit fix pass)', () => {
  /** A sent email whose provider id is then recorded as `pid` (as if the send's answer came after the callback). */
  async function sentAs(tenantId: typeof TENANT_A, pid: string) {
    const m = await sentEmail(tenantId);
    await db.superPool.query(`UPDATE communications.message SET provider_message_id = $2 WHERE id = $1`, [m.id, pid]);
    return m.id;
  }
  const pidOf = async (messageId: string) =>
    (
      await superRows<{ pid: string }>(`SELECT provider_message_id AS pid FROM communications.message WHERE id = $1`, [
        messageId,
      ])
    )[0]!.pid;

  it('T-m1 @isolation: the re-match matches A’s and B’s callbacks each under its own tenant, with its event there; each is processed only under its tenant', async () => {
    const pidA = `rematch-a-${ids.next()}`;
    const pidB = `rematch-b-${ids.next()}`;
    // The callbacks arrive before either provider id is recorded: stored unmatched (no tenant).
    await receive([
      cb({ providerMessageId: pidA, status: 'delivered' }),
      cb({ providerMessageId: pidB, status: 'delivered' }),
    ]);
    const before = await superRows<{ id: string; pid: string; tenant_id: string | null }>(
      `SELECT id, provider_message_id AS pid, tenant_id FROM communications.provider_callback WHERE provider_message_id = ANY($1)`,
      [[pidA, pidB]],
    );
    expect(before.map((r) => r.tenant_id)).toEqual([null, null]);
    const msgA = await sentAs(TENANT_A, pidA);
    const msgB = await sentAs(TENANT_B, pidB);
    await new UnmatchedCallbackCheck(checkDeps()).run();
    const after = await superRows<{ id: string; pid: string; tenant_id: string; message_id: string }>(
      `SELECT id, provider_message_id AS pid, tenant_id, message_id FROM communications.provider_callback
        WHERE provider_message_id = ANY($1) ORDER BY provider_message_id`,
      [[pidA, pidB]],
    );
    expect(after.map((r) => [r.pid, r.tenant_id, r.message_id])).toEqual([
      [pidA, TENANT_A, msgA],
      [pidB, TENANT_B, msgB],
    ]);
    const events = await superRows<{ tenant_id: string; aggregate_id: string; type: string }>(
      `SELECT tenant_id, aggregate_id, type FROM communications.outbox_event WHERE aggregate_id = ANY($1::uuid[]) ORDER BY tenant_id`,
      [after.map((r) => r.id)],
    );
    expect(events.map((e) => [e.aggregate_id, e.tenant_id])).toEqual(
      expect.arrayContaining([
        [after[0]!.id, TENANT_A],
        [after[1]!.id, TENANT_B],
      ]),
    );
    expect(events).toHaveLength(2);
    expect(new Set(events.map((e) => e.type)).size).toBe(1);
    // A's callback named under tenant B is not found there (RLS): nothing moves; under its own tenant it applies.
    const p = new CallbackProcessor(deps());
    const wrong = ids.next();
    expect(await p.process({ eventId: wrong, tenantId: TENANT_B, propertyId: null, callbackId: after[0]!.id })).toEqual(
      {
        outcome: 'missing',
        status: null,
      },
    );
    expect(await statusOf(msgA)).toBe('sent');
    const evA = ids.next();
    const evB = ids.next();
    expect(
      (await p.process({ eventId: evA, tenantId: TENANT_A, propertyId: PROPERTY_A, callbackId: after[0]!.id })).status,
    ).toBe('delivered');
    expect(
      (await p.process({ eventId: evB, tenantId: TENANT_B, propertyId: PROPERTY_B, callbackId: after[1]!.id })).status,
    ).toBe('delivered');
    const inbox = await superRows<{ event_id: string; tenant_id: string }>(
      `SELECT event_id, tenant_id FROM communications.inbox_event WHERE event_id = ANY($1::uuid[]) ORDER BY tenant_id`,
      [[wrong, evA, evB]],
    );
    expect(inbox).toEqual(
      expect.arrayContaining([
        { event_id: wrong, tenant_id: TENANT_B },
        { event_id: evA, tenant_id: TENANT_A },
        { event_id: evB, tenant_id: TENANT_B },
      ]),
    );
    expect([await statusOf(msgA), await statusOf(msgB)]).toEqual(['delivered', 'delivered']);
  });

  it('T-m1 @isolation: the callback purge (ps_system, definer) deletes only rows past their cutoffs, in both tenants; ps_app is denied', async () => {
    const t0 = now;
    const day = 86_400_000;
    // Old: an unmatched callback alerted at t0, and matched callbacks of A and B processed at t0.
    const oldUnmatched = `purge-old-u-${ids.next()}`;
    await receive([cb({ providerMessageId: oldUnmatched })]);
    now = new Date(t0.getTime() + 16 * 60_000);
    await new UnmatchedCallbackCheck(checkDeps()).run();
    // Unique provider ids (the fake channel's ids repeat across tests and would be ambiguous).
    const oldA = { id: await sentAs(TENANT_A, `purge-old-a-${ids.next()}`) };
    const oldB = { id: await sentAs(TENANT_B, `purge-old-b-${ids.next()}`) };
    await receive([cb({ providerMessageId: await pidOf(oldA.id) }), cb({ providerMessageId: await pidOf(oldB.id) })]);
    await processAll(TENANT_A);
    await processAll(TENANT_B);
    // Recent (70 days later): an unmatched callback alerted then (within 30 days of the purge), and matched callbacks of A and B
    // processed then (within 90 days).
    now = new Date(t0.getTime() + 70 * day);
    const newUnmatched = `purge-new-u-${ids.next()}`;
    await receive([cb({ providerMessageId: newUnmatched })]);
    now = new Date(now.getTime() + 16 * 60_000);
    await new UnmatchedCallbackCheck(checkDeps()).run();
    const newA = { id: await sentAs(TENANT_A, `purge-new-a-${ids.next()}`) };
    const newB = { id: await sentAs(TENANT_B, `purge-new-b-${ids.next()}`) };
    await receive([cb({ providerMessageId: await pidOf(newA.id) }), cb({ providerMessageId: await pidOf(newB.id) })]);
    await processAll(TENANT_A);
    await processAll(TENANT_B);
    const rowsOf = async (pids: string[]) =>
      (
        await superRows<{ pid: string }>(
          `SELECT provider_message_id AS pid FROM communications.provider_callback WHERE provider_message_id = ANY($1)`,
          [pids],
        )
      ).map((r) => r.pid);
    const oldMatched = await superRows<{ id: string }>(
      `SELECT id FROM communications.provider_callback WHERE message_id = ANY($1::uuid[])`,
      [[oldA.id, oldB.id]],
    );
    const newMatched = await superRows<{ id: string }>(
      `SELECT id FROM communications.provider_callback WHERE message_id = ANY($1::uuid[])`,
      [[newA.id, newB.id]],
    );
    expect([oldMatched.length, newMatched.length]).toEqual([2, 2]);
    // ps_app may not delete a callback even within its tenant, nor call the purge.
    for (const statement of [
      `DELETE FROM communications.provider_callback`,
      `SELECT * FROM communications.purge_provider_callbacks(now(), now())`,
    ])
      await expect(
        withRequestTransaction(db.appPool, { tenantId: TENANT_A, propertyId: null, userId: null }, ({ client }) =>
          client.query(statement),
        ),
      ).rejects.toThrow(/permission denied/);
    // 91 days after t0: the old matched (past 90 days) and the old unmatched (alerted past 30 days) go; the recent stay.
    now = new Date(t0.getTime() + 91 * day);
    const out = await new CallbackPurge(checkDeps()).run();
    expect(out.unmatched).toBeGreaterThanOrEqual(1);
    expect(out.matched).toBeGreaterThanOrEqual(2);
    expect(await rowsOf([oldUnmatched, newUnmatched])).toEqual([newUnmatched]);
    const left = await superRows<{ id: string; tenant_id: string }>(
      `SELECT id, tenant_id FROM communications.provider_callback WHERE id = ANY($1::uuid[]) ORDER BY tenant_id`,
      [[...oldMatched, ...newMatched].map((r) => r.id)],
    );
    expect(left.map((r) => r.id).sort()).toEqual(newMatched.map((r) => r.id).sort());
    expect(new Set(left.map((r) => r.tenant_id))).toEqual(new Set([TENANT_A, TENANT_B]));
  });
});
