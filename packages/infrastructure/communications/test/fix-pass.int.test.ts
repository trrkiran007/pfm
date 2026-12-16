import { SecretMessageErasure, SecretMessagePurge, SecretMessageService } from '@propsquare/application-communications';
import { UuidV7Generator, withRequestTransaction } from '@propsquare/platform';
import { FixedClock } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  FakeEmailChannel,
  HmacDestinationHasher,
  PgSecretMessagePurgeStore,
  PgSecretMessageUnitOfWork,
  PgSharedAlertWindows,
  PLATFORM_DEFAULT_TEMPLATES,
  PLATFORM_WHATSAPP_MAPPINGS,
  resolveDestinationHmacKey,
  SECRET_DESTINATION_HMAC_LABEL,
} from '../src';
import { startDb, type TestDb } from './support/db';

/**
 * I7 slice 5 fix pass (R32, R35) on a real database: the destination HMAC key version stored with each secret message (m7), the
 * erasure of a person's destination (ADM-08) and the 90-day purge on ps_system (m8), the backfill-wait alert window shared
 * across workers (OQ-384), the staff texts naming {{account.label}} (OQ-387), the tenant-level sign-off of the plan-limit email
 * (OQ-388) and the WhatsApp receipt v2 mappings with the receipt link, loaded pending (OQ-388). Synthetic data only.
 */
let db: TestDb;
const ids = new UuidV7Generator();
const clock = new FixedClock(new Date('2026-12-13T04:30:00.000Z'));
const TENANT_A = ids.next();
const TENANT_B = ids.next();
const KEY = Buffer.alloc(32, 7);

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const service = (email = new FakeEmailChannel(), keyVersion = 2) =>
  new SecretMessageService({
    uow: new PgSecretMessageUnitOfWork(db.appPool, { hmacKeyVersion: keyVersion }),
    ids,
    clock,
    email,
    hasher: new HmacDestinationHasher(KEY),
    monitor: { count: () => undefined, alert: () => undefined },
    webBaseUrl: 'https://app.propsquare.test',
    tenantNames: { tenantName: async () => 'Demo Estates' },
  });
const invitation = (tenantId: string, to = 'erase.me@example.test') => ({
  tenantId,
  propertyId: null,
  sourceId: ids.next(),
  purpose: 'invitation' as const,
  channel: 'email' as const,
  to,
  secret: 'SYNTHETIC-SECRET-fix-pass-01',
  expiresAt: '2026-12-20T04:30:00.000Z',
  role: 'consumer',
});

describe('R32 m7 the destination HMAC key', () => {
  it('m7: production requires the dedicated key (32 bytes, base64); development and test may derive it from the pepper under the label', () => {
    expect(SECRET_DESTINATION_HMAC_LABEL).toBe('propsquare/communications/secret-destination/v1');
    const key = Buffer.alloc(32, 3).toString('base64');
    expect(resolveDestinationHmacKey({ key, keyVersion: 2, pepper: 'p'.repeat(24), nodeEnv: 'production' })).toEqual({
      key: Buffer.alloc(32, 3),
      version: 2,
    });
    expect(() => resolveDestinationHmacKey({ key: undefined, pepper: 'p'.repeat(24), nodeEnv: 'production' })).toThrow(
      /COMMUNICATIONS_DESTINATION_HMAC_KEY/,
    );
    expect(() => resolveDestinationHmacKey({ key: 'c2hvcnQ=', pepper: 'p'.repeat(24), nodeEnv: 'production' })).toThrow(
      /32 bytes/,
    );
    const dev = resolveDestinationHmacKey({ key: undefined, pepper: 'p'.repeat(24), nodeEnv: 'development' });
    expect(dev.version).toBe(1);
    expect(dev.key).toHaveLength(32);
  });

  it('m7: each row stores the version of the key its HMAC was made with', async () => {
    await service(new FakeEmailChannel(), 2).send(invitation(TENANT_A, 'versioned@example.test'));
    const { rows } = await db.superPool.query(
      `SELECT hmac_key_version FROM communications.secret_message WHERE tenant_id = $1`,
      [TENANT_A],
    );
    expect(rows.map((r) => r.hmac_key_version)).toEqual([2]);
  });
});

describe('R32 m8 secret_message erasure (ADM-08) and purge (@isolation, R67 T-m1)', () => {
  it('ADM-08: erasing an address clears the HMAC and masked address of its rows in that tenant only', async () => {
    await service().send(invitation(TENANT_A));
    await service().send(invitation(TENANT_B));
    const erasure = new SecretMessageErasure({
      uow: new PgSecretMessageUnitOfWork(db.appPool),
      hasher: new HmacDestinationHasher(KEY),
    });
    expect(await erasure.eraseDestination(TENANT_A, 'Erase.Me@example.test')).toEqual({ erased: 1 });
    const { rows } = await db.superPool.query<{
      tenant_id: string;
      hmac: string | null;
      masked: string | null;
      erased: boolean;
    }>(
      `SELECT tenant_id, destination_hmac AS hmac, masked_destination AS masked, erased_at IS NOT NULL AS erased
         FROM communications.secret_message WHERE tenant_id = ANY($1::uuid[])`,
      [[TENANT_A, TENANT_B]],
    );
    const erased = rows.filter((r) => r.erased);
    expect(erased).toEqual([{ tenant_id: TENANT_A, hmac: null, masked: null, erased: true }]);
    expect(rows.filter((r) => r.tenant_id === TENANT_B).every((r) => /^[0-9a-f]{64}$/.test(r.hmac ?? ''))).toBe(true);
  });

  it('m8 @isolation: the purge (ps_system, definer) deletes rows older than the cutoff across tenants; ps_app still cannot delete', async () => {
    const old = ids.next();
    await db.superPool.query(
      `INSERT INTO communications.secret_message (id, tenant_id, source_id, purpose, channel, destination_hmac, masked_destination,
         template_key, template_version, status, created_at) VALUES ($1, $2, $3, 'invitation', 'email', $4, 'o***@example.test',
         'identity.invitation', 2, 'sent', now() - interval '100 days')`,
      [old, TENANT_B, ids.next(), 'f'.repeat(64)],
    );
    const purge = new SecretMessagePurge({ store: new PgSecretMessagePurgeStore(db.systemPool), clock });
    const out = await purge.run();
    expect(out.purged).toBeGreaterThanOrEqual(1);
    expect(
      (await db.superPool.query(`SELECT 1 FROM communications.secret_message WHERE id = $1`, [old])).rowCount,
    ).toBe(0);
    await expect(
      withRequestTransaction(db.appPool, { tenantId: TENANT_A, propertyId: null, userId: null }, ({ client }) =>
        client.query(`DELETE FROM communications.secret_message`),
      ),
    ).rejects.toThrow(/permission denied/);
  });
});

describe('OQ-384 the shared backfill-wait alert window', () => {
  it('OQ-384: one claim per tenant and window across workers; again after the window; RLS keeps tenants apart', async () => {
    const a = new PgSharedAlertWindows(db.appPool);
    const b = new PgSharedAlertWindows(db.appPool);
    const until = new Date(Date.now() + 30 * 60_000);
    expect(await a.claim('notification_backfill_wait', TENANT_A, until)).toBe(true);
    expect(await b.claim('notification_backfill_wait', TENANT_A, until)).toBe(false);
    expect(await b.claim('notification_backfill_wait', TENANT_B, until)).toBe(true);
    await db.superPool.query(
      `UPDATE communications.alert_window SET claimed_until = now() - interval '1 second' WHERE tenant_id = $1`,
      [TENANT_A],
    );
    expect(await b.claim('notification_backfill_wait', TENANT_A, until)).toBe(true);
    const seen = await withRequestTransaction(
      db.appPool,
      { tenantId: TENANT_B, propertyId: null, userId: null },
      ({ client }) => client.query(`SELECT tenant_id FROM communications.alert_window`),
    );
    expect(seen.rows.map((r) => r.tenant_id)).toEqual([TENANT_B]);
  });
});

describe('OQ-387 / OQ-388 the platform defaults after the fix pass', () => {
  const stored = async (key: string, channel: string) =>
    (
      await db.superPool.query<{ body: string; version: number }>(
        `SELECT body, version FROM communications.notification_template
          WHERE tenant_id IS NULL AND property_id IS NULL AND deleted_at IS NULL AND template_key = $1 AND channel = $2`,
        [key, channel],
      )
    ).rows[0];

  it('OQ-387: the staff confirmation and approval texts name {{account.label}} (never {{term.unit}} {{unit.code}}), as the code defaults do', async () => {
    for (const key of ['staff.payment.confirmation_needed', 'staff.booking.approval_needed'])
      for (const channel of ['in_app', 'email']) {
        const row = await stored(key, channel);
        expect(row?.body).toContain('{{account.label}}');
        expect(row?.body).not.toContain('{{unit.code}}');
        expect(row?.version).toBe(2);
        expect(row?.body).toBe(
          PLATFORM_DEFAULT_TEMPLATES.find((t) => t.templateKey === key && t.channel === channel)?.body,
        );
      }
  });

  it('OQ-388: the plan-limit email signs off with {{tenant.name}} (a tenant-level notice has no property)', async () => {
    const row = await stored('communications.plan_limit_reached', 'email');
    expect(row?.body.endsWith('Regards,\n{{tenant.name}}')).toBe(true);
    expect(row?.body).not.toContain('{{property.name}}');
    expect(row?.version).toBe(2);
  });

  it('OQ-388: each receipt notice has a v2 WhatsApp mapping with the receipt link, loaded pending beside the v1', async () => {
    const { rows } = await db.superPool.query<{
      provider_template_name: string;
      variables: string[];
      approval_status: string;
    }>(
      `SELECT provider_template_name, variables, approval_status FROM communications.whatsapp_template
        WHERE template_key LIKE 'receivables.receipt.%' ORDER BY provider_template_name`,
    );
    const v2 = rows.filter((r) => r.provider_template_name.endsWith('_v2'));
    expect(v2.map((r) => r.provider_template_name)).toEqual([
      'ps_receivables_receipt_cancelled_v2',
      'ps_receivables_receipt_duplicate_v2',
      'ps_receivables_receipt_issued_v2',
      'ps_receivables_receipt_provisional_v2',
    ]);
    for (const r of v2) {
      expect(r.approval_status).toBe('pending');
      expect(r.variables.at(-1)).toBe('receipt.link');
    }
    expect(rows.filter((r) => r.provider_template_name.endsWith('_v1'))).toHaveLength(4);
    // A15 (R46, migration 0141): the receipt keys keep their four `_v2`; the announcement's `_v2` (the link) makes five in all.
    const v2s = PLATFORM_WHATSAPP_MAPPINGS.filter((m) => m.providerTemplateName.endsWith('_v2'));
    expect(v2s.filter((m) => m.templateKey.startsWith('receivables.receipt.'))).toHaveLength(4);
    expect(v2s.map((m) => m.providerTemplateName).filter((n) => !n.startsWith('ps_receivables_receipt_'))).toEqual([
      'ps_communications_announcement_v2',
    ]);
  });
});
