import type { EventEnvelope } from '@propsquare/contracts';
import { RecordedWhatsAppConsent } from '@propsquare/application-communications';
import { redisConnectionFromUrl, SystemClock, UuidV7Generator, withTenantTransaction } from '@propsquare/platform';
import { FixedClock } from '@propsquare/shared-kernel';
import { RedisContainer } from '@testcontainers/redis';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { communicationsScheduledJobs } from '../src/communications/jobs';
import { buildDispatcher, communicationsWorkerPorts } from '../src/composition/build';
import { startWorkerScheduler } from '../src/scheduler/composition';
import { seedTenantRow } from './support/composition';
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

// ---------------------------------------------------------------- I7 slice 2 fix pass (owner rulings R14 to R16) ----------------

const insertMember = (tenantId: string, propertyId: string, memberId: string, email: boolean, status = 'active') =>
  db.superPool.query(
    `INSERT INTO residency.member (id, tenant_id, property_id, name, mobile, email, preferred_language, member_no, status, notification_prefs, version)
     VALUES ($1, $2, $3, 'Synthetic Backfill Member', $4, NULL, 'en', NULL, $5, $6::jsonb, 2)`,
    [
      memberId,
      tenantId,
      propertyId,
      `+9190${Math.floor(Math.random() * 1e8)
        .toString()
        .padStart(8, '0')}`,
      status,
      JSON.stringify({ email, sms: false, push: true }),
    ],
  );

describe('R15 / OQ-360 the preference backfill job in the worker', () => {
  it('@isolation R15 / OQ-360: the scheduler fans out per active tenant (ps_system enumeration only); each child seeds its own tenant’s pre-slice-2 members, email off kept; a later slot adds nothing', async () => {
    const redis = await new RedisContainer('redis:7-alpine').start();
    const connection = redisConnectionFromUrl(redis.getConnectionUrl());
    const [tenantA, tenantB] = [ids.next(), ids.next()];
    await seedTenantRow(db, tenantA);
    await seedTenantRow(db, tenantB);
    const [propertyA, propertyB] = [ids.next(), ids.next()];
    const [a1, a2, archived, b1] = [ids.next(), ids.next(), ids.next(), ids.next()];
    await insertMember(tenantA, propertyA, a1, false);
    await insertMember(tenantA, propertyA, a2, true);
    await insertMember(tenantA, propertyA, archived, true, 'archived');
    await insertMember(tenantB, propertyB, b1, false);
    const ports = communicationsWorkerPorts(workerDeps(db, kek));
    const clock = new FixedClock(new Date('2026-12-11T05:00:00Z'));
    const s = startWorkerScheduler({
      connection,
      appPool: db.appPool,
      systemPool: db.systemPool,
      clock,
      ids,
      alerts: { alert: () => undefined },
      definitions: communicationsScheduledJobs({ backfill: ports.backfill }),
      tickMs: 3_600_000_000,
      onTickError: () => undefined,
    });
    const seededOf = async () =>
      (
        await db.superPool.query(
          `SELECT recipient_id, tenant_id, bool_or(enabled) AS any_email FROM communications.notification_preference
            WHERE recipient_id = ANY($1::uuid[]) AND channel = 'email' GROUP BY recipient_id, tenant_id ORDER BY recipient_id`,
          [[a1, a2, archived, b1]],
        )
      ).rows;
    try {
      await s.tick();
      const deadline = Date.now() + 30_000;
      while ((await seededOf()).length < 3) {
        if (Date.now() > deadline) throw new Error('backfill did not run in time');
        await new Promise((r) => setTimeout(r, 100));
      }
      const doneMarkers = async () =>
        (
          await db.superPool.query(
            `SELECT tenant_id FROM communications.inbox_event WHERE consumer = 'communications.preferences-backfill' AND event_id = tenant_id
              AND tenant_id = ANY($1::uuid[]) ORDER BY tenant_id`,
            [[tenantA, tenantB]],
          )
        ).rows.length;
      const markersDeadline = Date.now() + 30_000;
      while ((await doneMarkers()) < 2) {
        if (Date.now() > markersDeadline) throw new Error('completion markers missing');
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(await seededOf()).toEqual([
        { recipient_id: a1, tenant_id: tenantA, any_email: false },
        { recipient_id: a2, tenant_id: tenantA, any_email: true },
        { recipient_id: b1, tenant_id: tenantB, any_email: false },
      ]);
      const rows = async () =>
        Number(
          (
            await db.superPool.query(
              `SELECT count(*)::int AS n FROM communications.notification_preference WHERE tenant_id = ANY($1::uuid[])`,
              [[tenantA, tenantB]],
            )
          ).rows[0]?.n,
        );
      const before = await rows();
      clock.set(new Date('2026-12-12T05:00:00Z'));
      await s.tick();
      await new Promise((r) => setTimeout(r, 1_500));
      expect(await rows()).toBe(before);
      // A later real member.created for a backfilled member changes nothing.
      const dispatcher = buildDispatcher(workerDeps(db, kek));
      await dispatcher.dispatch(created(tenantA, propertyA, a1, true));
      expect(await emailRows(a1)).toMatchObject({ on: false, v: 1 });
    } finally {
      await s.stop();
      await redis.stop();
    }
  }, 120_000);
});

describe('R16 / OQ-361 and R14 m8 the preference consumers after the fix pass', () => {
  it('R16 / OQ-361: an I2 mirror for a recipient whose set was saved directly changes nothing', async () => {
    const dispatcher = buildDispatcher(workerDeps(db, kek));
    const [tenantId, propertyId, memberId] = [ids.next(), ids.next(), ids.next()];
    await dispatcher.dispatch(created(tenantId, propertyId, memberId, true));
    // The direct save (PUT /me/notification-preferences) stamps every row of the set (migration 0121).
    await db.superPool.query(
      `UPDATE communications.notification_preference SET direct_edited_at = now() WHERE recipient_id = $1`,
      [memberId],
    );
    await dispatcher.dispatch(changed(tenantId, propertyId, memberId, 2, false));
    expect(await emailRows(memberId)).toMatchObject({ on: true, v: 1 });
  });

  it('R14 m8: member.created.v1 without memberNo and status still seeds the matrix', async () => {
    const dispatcher = buildDispatcher(workerDeps(db, kek));
    const [tenantId, propertyId, memberId] = [ids.next(), ids.next(), ids.next()];
    const event = created(tenantId, propertyId, memberId, false);
    await dispatcher.dispatch({ ...event, payload: { notificationPrefs: { email: false, sms: false, push: true } } });
    expect(await emailRows(memberId)).toMatchObject({ on: false, v: 1 });
  });
});
