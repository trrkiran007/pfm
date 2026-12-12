import { UuidV7Generator } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startDbAt, type TestDb } from './support/db';

/**
 * I7 slice 4 fix (R29 M22, ADR-0018, NFR-08): migration 0124 on data written before it. The database is migrated through 0123,
 * a message is written as it existed then (sent, with a provider id), and the rest of the stream is applied: the message gets its
 * message_ref row, so a callback for a message sent before the upgrade is still matched.
 */
let db: TestDb & { readonly migrate: () => Promise<string[]> };
const ids = new UuidV7Generator();

beforeAll(async () => {
  db = await startDbAt('0123');
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

describe('R29 M22 migration 0124 backfills message_ref for messages written before it', () => {
  it('ADR-0018: a sent message written at 0123 has its message_ref row (tenant, property, channel, provider id) after 0124', async () => {
    const [tenant, property, notification, message] = [ids.next(), ids.next(), ids.next(), ids.next()];
    expect((await db.superPool.query(`SELECT 1 FROM ps_migrations.applied WHERE name LIKE '0124_%'`)).rows).toEqual([]);
    await db.superPool.query(
      `INSERT INTO communications.notification (id, tenant_id, property_id, source_event_id, source_type, template_key,
         recipient_key, data, decisions)
       VALUES ($1, $2, $3, $4, 'receivables.notification.requested.v1', 'receivables.invoice.issued', $5, '{}'::jsonb, '[]'::jsonb)`,
      [notification, tenant, property, ids.next(), `member:${ids.next()}`],
    );
    await db.superPool.query(
      `INSERT INTO communications.message (id, tenant_id, property_id, notification_id, source_event_id, recipient_kind,
         recipient_id, channel, template_key, data, status, attempts, provider_message_id)
       VALUES ($1, $2, $3, $4, $5, 'member', $6, 'email', 'receivables.invoice.issued', '{}'::jsonb, 'sent', 1, 'ses-before-0124')`,
      [message, tenant, property, notification, ids.next(), ids.next()],
    );
    const applied = await db.migrate();
    expect(applied[0]).toMatch(/^0124_/);
    const { rows } = await db.superPool.query(
      `SELECT tenant_id, property_id, channel, provider_message_id FROM communications.message_ref WHERE id = $1`,
      [message],
    );
    expect(rows).toEqual([
      { tenant_id: tenant, property_id: property, channel: 'email', provider_message_id: 'ses-before-0124' },
    ]);
  });
});
