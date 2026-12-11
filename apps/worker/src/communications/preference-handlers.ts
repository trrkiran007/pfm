import {
  PREFERENCE_MIRROR_CONSUMER,
  PREFERENCE_SEEDER_CONSUMER,
  type PreferenceSeeder,
} from '@propsquare/application-communications';
import {
  MEMBER_CREATED_V1,
  MEMBER_NOTIFICATION_PREFS_CHANGED_V1,
  MemberCreatedPayloadSchema,
  MemberNotificationPrefsChangedPayloadSchema,
  type EventEnvelope,
} from '@propsquare/contracts';
import type { EventHandler } from '../dispatcher';

type Seeder = Pick<PreferenceSeeder, 'memberCreated' | 'legacyPrefsChanged'>;

function propertyOf(event: EventEnvelope): string {
  if (event.propertyId === null) throw new Error(`${event.type} without a property: ${event.id}`);
  return event.propertyId;
}

/**
 * OQ-329 (I7 slice 2): `residency.member.created.v1` seeds the member's Communications preferences (email from the I2 flag).
 * Idempotent through the communications inbox; a failure throws so that BullMQ retries and eventually dead-letters the job.
 */
export class MemberCreatedPreferencesHandler implements EventHandler {
  readonly consumer = PREFERENCE_SEEDER_CONSUMER;
  readonly eventType = MEMBER_CREATED_V1;

  constructor(private readonly seeder: Seeder) {}

  async handle(event: EventEnvelope): Promise<void> {
    const parsed = MemberCreatedPayloadSchema.safeParse(event.payload);
    if (!parsed.success) throw new Error(`malformed ${MEMBER_CREATED_V1} payload for event ${event.id}`);
    const propertyId = propertyOf(event);
    const r = await this.seeder.memberCreated({
      consumer: this.consumer,
      eventId: event.id,
      tenantId: event.tenantId,
      propertyId,
      memberId: event.aggregateId,
      legacy: parsed.data.notificationPrefs ?? null,
    });
    if (!r.ok) throw new Error(`${this.consumer} failed for event ${event.id}: ${r.error.code}`);
  }
}

/** OQ-329 expand step (one release): an I2 email flag changed through PATCH /me/profile or the staff edit is mirrored. */
export class MemberNotificationPrefsChangedHandler implements EventHandler {
  readonly consumer = PREFERENCE_MIRROR_CONSUMER;
  readonly eventType = MEMBER_NOTIFICATION_PREFS_CHANGED_V1;

  constructor(private readonly seeder: Seeder) {}

  async handle(event: EventEnvelope): Promise<void> {
    const parsed = MemberNotificationPrefsChangedPayloadSchema.safeParse(event.payload);
    if (!parsed.success)
      throw new Error(`malformed ${MEMBER_NOTIFICATION_PREFS_CHANGED_V1} payload for event ${event.id}`);
    const propertyId = propertyOf(event);
    const r = await this.seeder.legacyPrefsChanged({
      consumer: this.consumer,
      eventId: event.id,
      tenantId: event.tenantId,
      propertyId,
      memberId: event.aggregateId,
      memberVersion: parsed.data.memberVersion,
      before: parsed.data.previousNotificationPrefs,
      after: parsed.data.notificationPrefs,
    });
    if (!r.ok) throw new Error(`${this.consumer} failed for event ${event.id}: ${r.error.code}`);
  }
}

export const preferenceHandlers = (seeder: Seeder): EventHandler[] => [
  new MemberCreatedPreferencesHandler(seeder),
  new MemberNotificationPrefsChangedHandler(seeder),
];
