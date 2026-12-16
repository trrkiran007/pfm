import { BookingEvents } from '@propsquare/application-bookings';
import { UuidV7Generator } from '@propsquare/platform';
import type { EventEnvelope } from '@propsquare/contracts';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildDispatcher } from '../src/composition/build';
import { startWorkerDb, type WorkerDb } from './support/db';
import { workerDeps } from './support/deps';
import { corePayload, noticeRequests, seedBooking, seedReminder, seedTenant, writeOutbox } from './support/bookings';

/**
 * BKG-10 notification consumer through the real dispatcher, the bookings unit of work and the migrated database.
 * Each event is the envelope the relay delivers for an outbox row the context wrote in its change transaction.
 */
let db: WorkerDb;
const ids = new UuidV7Generator();
const kek = randomBytes(32);
const START = new Date('2026-12-10T04:30:00Z');
const CONSUMER = 'bookings.booking-notifier';
const HOUR = 3_600_000;

beforeAll(async () => {
  db = await startWorkerDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

/**
 * A15 (I7 slice 3, ADR-0018 M4 / OQ-342): the notifier no longer calls a notification port; it writes one notice request into its
 * own outbox in its transaction. "Notified" is read as the request written (who, which template, the idempotency key); the
 * delivery of each request through the worker is proven in communications-pipeline.int.test.ts.
 */
function harness() {
  const dispatcher = buildDispatcher(workerDeps(db, kek));
  return {
    dispatcher,
    notifications: { deliveries: ({ tenantId }: { tenantId: string }) => noticeRequests(db, tenantId) },
  };
}

describe('BKG-10 bookings notification consumer (ADR-0006 inbox, BR-COM-02)', () => {
  it('BKG-10: Given a confirmed booking, When its confirmed event is delivered twice, Then the member is notified once', async () => {
    const { dispatcher, notifications } = harness();
    const tenant = await seedTenant(db);
    const b = await seedBooking(db, tenant, { status: 'confirmed', startsAt: START });
    const event = await writeOutbox(
      db,
      tenant,
      b.scope.property,
      BookingEvents.confirmed,
      b.id,
      corePayload(b, 'confirmed', START),
    );

    const first = await dispatcher.dispatch(event);
    const second = await dispatcher.dispatch(event);

    expect(first).toEqual({ handled: [CONSUMER], unrouted: false });
    expect(second).toEqual({ handled: [CONSUMER], unrouted: false });
    const deliveries = await notifications.deliveries({ tenantId: tenant });
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toMatchObject({
      recipient: { kind: 'member', memberId: b.memberId },
      templateKey: 'booking.confirmed',
      idempotencyKey: event.id,
    });
  });

  it('BKG-10: Given a reminder-due event for a confirmed booking, When it is delivered, Then the member gets the reminder template with its offset and no personal data', async () => {
    const { dispatcher, notifications } = harness();
    const tenant = await seedTenant(db);
    const b = await seedBooking(db, tenant, { status: 'confirmed', startsAt: START });
    const event = await writeOutbox(db, tenant, b.scope.property, BookingEvents.reminderDue, b.id, {
      bookingId: b.id,
      amenityId: b.scope.amenity,
      memberId: b.memberId,
      startsAt: START.toISOString(),
      endsAt: new Date(START.getTime() + HOUR).toISOString(),
      offsetHours: 24,
    });
    await dispatcher.dispatch(event);
    const [delivery] = await notifications.deliveries({ tenantId: tenant });
    expect(delivery).toMatchObject({ templateKey: 'booking.reminder', data: { offsetHours: 24, bookingId: b.id } });
    expect(JSON.stringify(delivery)).not.toMatch(/@|\+91/);
  });

  it('@isolation NFR-08 BKG-10: Given an event of tenant A that names a booking of tenant B, When it is handled, Then nobody of tenant B is notified', async () => {
    const { dispatcher, notifications } = harness();
    const tenantA = await seedTenant(db);
    const tenantB = await seedTenant(db);
    const bookingB = await seedBooking(db, tenantB, { status: 'confirmed', startsAt: START });
    const forged: EventEnvelope = {
      id: ids.next(),
      type: BookingEvents.confirmed,
      occurredAt: new Date().toISOString(),
      tenantId: tenantA,
      propertyId: bookingB.scope.property,
      aggregateId: bookingB.id,
      payload: corePayload(bookingB, 'confirmed', START),
      traceparent: null,
    };
    expect(await dispatcher.dispatch(forged)).toEqual({ handled: [CONSUMER], unrouted: false });
    expect(await notifications.deliveries({ tenantId: tenantB })).toHaveLength(0);
    expect(await notifications.deliveries({ tenantId: tenantA })).toHaveLength(0);
  });

  it('BKG-08: Given a confirmed event that is delivered after the booking was cancelled, When it is handled, Then the stale confirmation is not sent', async () => {
    const { dispatcher, notifications } = harness();
    const tenant = await seedTenant(db);
    const b = await seedBooking(db, tenant, { status: 'cancelled', startsAt: START });
    const event = await writeOutbox(
      db,
      tenant,
      b.scope.property,
      BookingEvents.confirmed,
      b.id,
      corePayload(b, 'confirmed', START),
    );
    await dispatcher.dispatch(event);
    expect(await notifications.deliveries({ tenantId: tenant })).toHaveLength(0);
  });

  it('BKG-10: Given a reminder-due event for a booking cancelled since, When it is delivered, Then nothing is sent', async () => {
    const { dispatcher, notifications } = harness();
    const tenant = await seedTenant(db);
    const b = await seedBooking(db, tenant, { status: 'cancelled', startsAt: START });
    await seedReminder(db, b, 2);
    const event = await writeOutbox(db, tenant, b.scope.property, BookingEvents.reminderDue, b.id, {
      bookingId: b.id,
      amenityId: b.scope.amenity,
      memberId: b.memberId,
      startsAt: START.toISOString(),
      endsAt: new Date(START.getTime() + HOUR).toISOString(),
      offsetHours: 2,
    });
    await dispatcher.dispatch(event);
    expect(await notifications.deliveries({ tenantId: tenant })).toHaveLength(0);
  });

  it('ADR-0006: Given a payload that does not match its schema, When it is delivered, Then the handler fails so the job retries and dead-letters (no silent drop)', async () => {
    const { dispatcher } = harness();
    const tenant = await seedTenant(db);
    const broken: EventEnvelope = {
      id: ids.next(),
      type: BookingEvents.confirmed,
      occurredAt: new Date().toISOString(),
      tenantId: tenant,
      propertyId: ids.next(),
      aggregateId: ids.next(),
      payload: { bookingId: 'not-a-uuid' },
      traceparent: null,
    };
    await expect(dispatcher.dispatch(broken)).rejects.toThrow();
  });
});
