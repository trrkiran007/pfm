import { PREFERENCE_BACKFILL_CONSUMER, RecordedWhatsAppConsent } from '@propsquare/application-communications';
import type { EventEnvelope } from '@propsquare/contracts';
import { FakeEmailChannel, FakeWhatsAppChannel } from '@propsquare/infrastructure-communications';
import { UuidV7Generator } from '@propsquare/platform';
import type { Clock } from '@propsquare/shared-kernel';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildDispatcher, communicationsWorkerPorts, type WorkerDeps } from '../src/composition/build';
import { seedTenant } from './support/bookings';
import { startWorkerDb, type WorkerDb } from './support/db';
import { workerDeps } from './support/deps';

/**
 * I7 slice 9 fix pass (owner ruling R64 M2; finding F1; COM-06, BR-COM-01, OQ-330, R14 m4, NFR-10): WhatsApp consent through the
 * worker's own composition. The consent port and the communications store are the worker's (RecordedWhatsAppConsent over
 * PgCommunicationsSettingsUnitOfWork, the member link read through Residency's published query on the migrated database); only
 * the provider adapters and the other contexts' facts (property, plan channels, contacts) are faked at their boundary, as the
 * other worker communications suites do. A consenting member, a staff user who consented as a user and a staff user who
 * consented as their member in the property each get the invoice notice on WhatsApp, `sent`. Before F1 was fixed, none did.
 * Synthetic data only (mobiles outside the Indian range).
 */
let db: WorkerDb;
const ids = new UuidV7Generator();
const kek = randomBytes(32);
const now = new Date('2026-12-11T06:30:00.000Z');
const clock: Clock = { now: () => now };
const ALL_TYPES = ['invoice_posted', 'payment_received', 'dues_reminder', 'announcement', 'staff_operational'];
let serial = 0;
const mobile = () => `+9100${String(Date.now() % 1_000_000).padStart(6, '0')}${String(++serial).padStart(2, '0')}`;

beforeAll(async () => {
  db = await startWorkerDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

function harness(contacts: Map<string, string>) {
  const whatsapp = new FakeWhatsAppChannel();
  const deps: WorkerDeps = {
    ...workerDeps(db, kek),
    clock,
    jitter: () => 0,
    messaging: { email: new FakeEmailChannel(), whatsapp },
    // The other contexts' facts at their boundary; consent is NOT overridden (the worker's recorded consent is under test).
    deliveryQueries: {
      properties: {
        facts: async (_t, list) =>
          list.map((id) => ({
            id,
            name: 'Synthetic Meadows',
            status: 'active',
            timezone: 'Asia/Kolkata',
            notificationTypes: ALL_TYPES,
          })),
      },
      plans: {
        enabledChannels: async () => ['in_app', 'email', 'whatsapp'],
        monthlyNotificationLimit: async () => null,
      },
      members: {
        getMembers: async (_t, _p, list) =>
          list.map((id) => ({
            id,
            name: 'Synthetic Resident',
            email: null,
            mobile: contacts.get(id) ?? null,
            status: 'active',
            memberNo: null,
          })),
      },
      userContacts: {
        contacts: async (_t, list) =>
          new Map(list.map((id) => [id, { email: null, mobile: contacts.get(id) ?? null }] as const)),
      },
      staffNames: {
        displayNames: async (_t, list) => new Map(list.map((id) => [id, 'Synthetic Staff'] as const)),
      },
      display: {
        invoices: async (_t, _p, list) =>
          list.map((id) => ({
            id,
            number: 'SY/2026-27/000042',
            totalMinor: '1250000',
            balanceMinor: '1250000',
            dueDate: '2026-12-15',
            unitId: null,
          })),
        receipts: async () => [],
        payments: async () => [],
        bookings: async () => [],
        unitCodes: async () => new Map(),
        tenantName: async () => 'Synthetic Estates',
      },
    },
  };
  return { deps, whatsapp, dispatcher: buildDispatcher(deps), ports: communicationsWorkerPorts(deps) };
}

async function consent(tenantId: string, propertyId: string | null, kind: 'member' | 'user', recipientId: string) {
  await db.superPool.query(
    `INSERT INTO communications.channel_consent
       (id, tenant_id, property_id, recipient_kind, recipient_id, channel, action, consented_at, source)
     VALUES ($1, $2, $3, $4, $5, 'whatsapp', 'granted', now(), 'seed')`,
    [ids.next(), tenantId, propertyId, kind, recipientId],
  );
}

async function wantsWhatsApp(tenantId: string, propertyId: string, kind: 'member' | 'user', recipientId: string) {
  await db.superPool.query(
    `INSERT INTO communications.notification_preference (id, tenant_id, property_id, recipient_kind, recipient_id,
       notification_type, channel, enabled)
     VALUES ($1, $2, $3, $4, $5, 'invoice_posted', 'whatsapp', true)`,
    // A user's preferences are tenant-wide (notification_preference_scope); a member's are its property's.
    [ids.next(), tenantId, kind === 'user' ? null : propertyId, kind, recipientId],
  );
}

async function request(tenantId: string, propertyId: string, recipient: Record<string, string>): Promise<string> {
  const id = ids.next();
  await db.superPool.query(
    `INSERT INTO receivables.outbox_event (id, tenant_id, property_id, type, aggregate_id, payload, occurred_at)
     VALUES ($1, $2, $3, 'receivables.notification.requested.v1', $4, $5::jsonb, now())`,
    [
      id,
      tenantId,
      propertyId,
      ids.next(),
      JSON.stringify({
        templateKey: 'receivables.invoice.issued',
        idempotencyKey: id,
        recipient,
        channel: null,
        unitId: null,
        data: { invoiceId: ids.next(), dueDate: '2026-12-15', totalMinor: '1250000' },
      }),
    ],
  );
  return id;
}

/** The relay of this test: every unseen outbox row of the tenant (receivables, then communications), until drained. */
async function pump(dispatcher: ReturnType<typeof buildDispatcher>, tenantId: string) {
  const seen = new Set<string>();
  for (let round = 0; round < 10; round += 1) {
    const fresh: EventEnvelope[] = [];
    for (const schema of ['receivables', 'communications'] as const) {
      const { rows } = await db.superPool.query<{
        id: string;
        type: string;
        property_id: string | null;
        aggregate_id: string;
        payload: Record<string, unknown>;
      }>(
        `SELECT id, type, property_id, aggregate_id, payload FROM ${schema}.outbox_event WHERE tenant_id = $1 ORDER BY id`,
        [tenantId],
      );
      for (const r of rows)
        if (!seen.has(r.id))
          fresh.push({
            id: r.id,
            type: r.type,
            occurredAt: now.toISOString(),
            tenantId,
            propertyId: r.property_id,
            aggregateId: r.aggregate_id,
            payload: r.payload,
            traceparent: null,
          });
    }
    if (fresh.length === 0) return;
    for (const e of fresh) {
      seen.add(e.id);
      await dispatcher.deliver(e, 1, async () => undefined);
    }
  }
  throw new Error('the outboxes did not drain');
}

describe('R64 M2 / F1 WhatsApp consent through the worker composition', () => {
  it('OQ-330 / R14 m4 / BR-COM-01: a consenting member, a staff user consented as a user and a staff user consented as their member each get WhatsApp sent', async () => {
    const tenantId = await seedTenant(db);
    const propertyId = ids.next();
    // R25 M4: the tenant's preference backfill ran (the marker), as for every tenant once the job ran.
    await db.superPool.query(
      `INSERT INTO communications.inbox_event (consumer, event_id, tenant_id) VALUES ($1, $2, $2)`,
      [PREFERENCE_BACKFILL_CONSUMER, tenantId],
    );
    const [member, staffUser, staffMemberUser, staffMember, silentUser] = [
      ids.next(),
      ids.next(),
      ids.next(),
      ids.next(),
      ids.next(),
    ];
    const contacts = new Map([member, staffUser, staffMemberUser, silentUser].map((id) => [id, mobile()] as const));
    // The staff user who consented as their member: the member row linked to the user (Residency, read through its query).
    await db.superPool.query(
      `INSERT INTO residency.member (id, tenant_id, property_id, name, mobile, email, preferred_language, notification_prefs,
                                     status, user_id, version)
       VALUES ($1, $2, $3, 'Synthetic Staff Resident', $4, NULL, 'en', '{"email": true, "sms": false, "push": true}',
               'active', $5, 1)`,
      [staffMember, tenantId, propertyId, mobile(), staffMemberUser],
    );
    // The property's own channel setting allows WhatsApp (the default leaves it off, BR-COM-01 row 1).
    await db.superPool.query(
      `INSERT INTO communications.property_channel_setting (id, tenant_id, property_id, enabled_channels)
       VALUES ($1, $2, $3, ARRAY['in_app', 'email', 'whatsapp'])`,
      [ids.next(), tenantId, propertyId],
    );
    // Fixture: the platform WhatsApp mapping of the invoice notice is approved (OQ-334; this suite's own database).
    await db.superPool.query(
      `UPDATE communications.whatsapp_template SET approval_status = 'approved' WHERE template_key = 'receivables.invoice.issued'`,
    );
    await consent(tenantId, propertyId, 'member', member);
    await consent(tenantId, null, 'user', staffUser);
    await consent(tenantId, propertyId, 'member', staffMember);
    await wantsWhatsApp(tenantId, propertyId, 'member', member);
    for (const u of [staffUser, staffMemberUser, silentUser]) await wantsWhatsApp(tenantId, propertyId, 'user', u);

    const h = harness(contacts);
    expect(h.ports.consent).toBeInstanceOf(RecordedWhatsAppConsent);
    expect(
      [
        ...(await h.ports.consent.consentedUsers(tenantId, [staffUser, staffMemberUser, silentUser], propertyId)),
      ].sort(),
    ).toEqual([staffUser, staffMemberUser].sort());
    await request(tenantId, propertyId, { kind: 'member', memberId: member });
    await request(tenantId, propertyId, { kind: 'user', userId: staffUser });
    await request(tenantId, propertyId, { kind: 'user', userId: staffMemberUser });
    // Control: a staff user who never consented gets no WhatsApp message.
    await request(tenantId, propertyId, { kind: 'user', userId: silentUser });
    await pump(h.dispatcher, tenantId);

    const { rows } = await db.superPool.query<{ recipient_id: string; status: string }>(
      `SELECT recipient_id::text, status FROM communications.message WHERE tenant_id = $1 AND channel = 'whatsapp'
        ORDER BY recipient_id`,
      [tenantId],
    );
    expect(rows).toEqual(
      [member, staffUser, staffMemberUser].sort().map((recipient_id) => ({ recipient_id, status: 'sent' })),
    );
    expect(h.whatsapp.sent.map((m) => m.to).sort()).toEqual(
      [member, staffUser, staffMemberUser].map((id) => contacts.get(id)).sort(),
    );
  });
});
