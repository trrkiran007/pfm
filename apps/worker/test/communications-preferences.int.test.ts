import type { EventEnvelope } from '@propsquare/contracts';
import { RecordedWhatsAppConsent } from '@propsquare/application-communications';
import { SystemClock, UuidV7Generator, withTenantTransaction } from '@propsquare/platform';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildDispatcher, communicationsWorkerPorts } from '../src/composition/build';
import { startWorkerDb, type WorkerDb } from './support/db';
import { workerDeps } from './support/deps';

/**
 * I7 slice 2 (OQ-329, OQ-330, OQ-355, ADR-0006, NFR-08): the preference seeder and mirror run through the real dispatcher, the
 * communications settings unit of work and the migrated database; the worker's WhatsApp consent port is the recorded consent.
 */
let db: WorkerDb;
const ids = new UuidV7Generator();
const clock = new SystemClock();
const kek = randomBytes(32);

beforeAll(async () => {
  db = await startWorkerDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const created = (tenantId: string, propertyId: string, memberId: string, email: boolean): EventEnvelope => ({
  id: ids.next(),
  type: 'residency.member.created.v1',
  occurredAt: clock.now().toISOString(),
  tenantId,
  propertyId,
  aggregateId: memberId,
  payload: { memberNo: null, status: 'active', notificationPrefs: { email, sms: false, push: true } },
  traceparent: null,
});
const changed = (
  tenantId: string,
  propertyId: string,
  memberId: string,
  memberVersion: number,
  email: boolean,
): EventEnvelope => ({
  id: ids.next(),
  type: 'residency.member.notification-prefs-changed.v1',
  occurredAt: clock.now().toISOString(),
  tenantId,
  propertyId,
  aggregateId: memberId,
  payload: {
    memberVersion,
    notificationPrefs: { email, sms: false, push: true },
    previousNotificationPrefs: { email: !email, sms: false, push: true },
  },
  traceparent: null,
});

const emailRows = async (memberId: string) =>
  (
    await db.superPool.query(
      `SELECT bool_and(enabled) AS on, count(*)::int AS n, max(version) AS v
         FROM communications.notification_preference WHERE recipient_id = $1 AND channel = 'email'`,
      [memberId],
    )
  ).rows[0];

describe('OQ-329 / ADR-0006 the preference consumers in the worker', () => {
  it('OQ-329: member.created.v1 seeds the matrix once; a redelivery is deduplicated by the inbox', async () => {
    const dispatcher = buildDispatcher(workerDeps(db, kek));
    const [tenantId, propertyId, memberId] = [ids.next(), ids.next(), ids.next()];
    const event = created(tenantId, propertyId, memberId, false);
    expect(await dispatcher.dispatch(event)).toEqual({
      handled: ['communications.preferences-seeder'],
      unrouted: false,
    });
    await dispatcher.dispatch(event);
    expect(await emailRows(memberId)).toMatchObject({ on: false, v: 1 });
    const inbox = await db.superPool.query(
      `SELECT count(*)::int AS n FROM communications.inbox_event WHERE event_id = $1`,
      [event.id],
    );
    expect(inbox.rows[0]?.n).toBe(1);
  });

  it('OQ-329: mirrors arriving out of order end at the newest member version', async () => {
    const dispatcher = buildDispatcher(workerDeps(db, kek));
    const [tenantId, propertyId, memberId] = [ids.next(), ids.next(), ids.next()];
    await dispatcher.dispatch(changed(tenantId, propertyId, memberId, 3, false));
    await dispatcher.dispatch(changed(tenantId, propertyId, memberId, 2, true));
    await dispatcher.dispatch(created(tenantId, propertyId, memberId, true));
    expect(await emailRows(memberId)).toMatchObject({ on: false, v: 1 });
  });

  it('@isolation NFR-08: a consumer writes under the event’s tenant only; the other tenant reads none of it', async () => {
    const dispatcher = buildDispatcher(workerDeps(db, kek));
    const [tenantA, tenantB, propertyA, propertyB] = [ids.next(), ids.next(), ids.next(), ids.next()];
    const memberA = ids.next();
    const memberB = ids.next();
    await dispatcher.dispatch(created(tenantA, propertyA, memberA, true));
    await dispatcher.dispatch(created(tenantB, propertyB, memberB, true));
    const tenants = await db.superPool.query(
      `SELECT DISTINCT recipient_id, tenant_id, property_id FROM communications.notification_preference
        WHERE recipient_id = ANY($1::uuid[]) ORDER BY tenant_id`,
      [[memberA, memberB]],
    );
    expect(tenants.rows).toEqual(
      expect.arrayContaining([
        { recipient_id: memberA, tenant_id: tenantA, property_id: propertyA },
        { recipient_id: memberB, tenant_id: tenantB, property_id: propertyB },
      ]),
    );
    const seenByB = await withTenantTransaction(db.appPool, { tenantId: tenantB }, async (tx) =>
      Number(
        (
          await tx.client.query(
            `SELECT count(*)::int AS n FROM communications.notification_preference WHERE recipient_id = $1`,
            [memberA],
          )
        ).rows[0]?.n,
      ),
    );
    expect(seenByB).toBe(0);
  });
});

describe('OQ-330 / OQ-355 the worker binds the recorded WhatsApp consent (not NoRecordedConsent)', () => {
  it('OQ-355: the consent port is RecordedWhatsAppConsent and answers from the store', async () => {
    const ports = communicationsWorkerPorts(workerDeps(db, kek));
    expect(ports.consent).toBeInstanceOf(RecordedWhatsAppConsent);
    const [tenantId, userId] = [ids.next(), ids.next()];
    expect(await ports.consent.hasConsent(tenantId, userId)).toBe(false);
    await db.superPool.query(
      `INSERT INTO communications.channel_consent
         (id, tenant_id, property_id, recipient_kind, recipient_id, channel, action, consented_at, source)
       VALUES ($1, $2, NULL, 'user', $3, 'whatsapp', 'granted', now(), 'seed')`,
      [ids.next(), tenantId, userId],
    );
    expect(await ports.consent.hasConsent(tenantId, userId)).toBe(true);
    expect(await ports.consent.hasConsent(ids.next(), userId)).toBe(false);
  });
});
