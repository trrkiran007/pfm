import {
  ANNOUNCEMENT_AUTO_CANCELLED_CONSUMER,
  ANNOUNCEMENT_FANOUT_CONSUMER,
  type AnnouncementFanOut,
  COMMUNICATIONS_INTAKE_CONSUMER,
  DUES_REMINDER_CONSUMER,
  PLAN_LIMIT_NOTICE_CONSUMER,
  PROVIDER_CALLBACK_CONSUMER,
  type CallbackProcessor,
  type DispatchService,
  type IntakeService,
  QUIET_HOURS_ZONE_CONSUMER,
} from '@propsquare/application-communications';
import {
  ANNOUNCEMENT_AUTO_CANCELLED_V1,
  ANNOUNCEMENT_SEND_REQUESTED_V1,
  AnnouncementAutoCancelledPayloadSchema,
  AnnouncementSendRequestedPayloadSchema,
  BOOKINGS_NOTIFICATION_REQUESTED_V1,
  DUES_REMINDER_DUE_V1,
  DuesReminderDuePayloadSchema,
  IDENTITY_NOTIFICATION_REQUESTED_V1,
  MESSAGE_QUEUED_V1,
  MESSAGE_RESCHEDULED_V1,
  MessageQueuedPayloadSchema,
  MessageRescheduledPayloadSchema,
  PropertyUpdatedPayloadSchema,
  TENANCY_PROPERTY_UPDATED_V1,
  parseNotificationRequestedLeniently,
  PLAN_LIMIT_REACHED_V1,
  PlanLimitReachedPayloadSchema,
  PROVIDER_CALLBACK_RECEIVED_V1,
  ProviderCallbackReceivedPayloadSchema,
  RECEIVABLES_NOTIFICATION_REQUESTED_V1,
  type EventEnvelope,
} from '@propsquare/contracts';
import type { EventHandler } from '../dispatcher';

/** ADR-0018: the inbox consumer name of the dispatcher (one send attempt per queued message). */
export const COMMUNICATIONS_DISPATCH_CONSUMER = 'communications.dispatch';

type Intake = Pick<IntakeService, 'handle' | 'planLimitReached'>;
type Dispatch = Pick<DispatchService, 'dispatch'>;
type Zones = Pick<DispatchService, 'propertyChanged'>;
type Callbacks = Pick<CallbackProcessor, 'process'>;
type Reminders = Pick<IntakeService, 'duesReminderDue'>;
type AnnouncementNotices = Pick<IntakeService, 'announcementAutoCancelled'>;
type Announcements = Pick<AnnouncementFanOut, 'run'>;

/**
 * I7 slice 3 (COM-01, OQ-128, OQ-341, OQ-342): one producing context's `notification.requested.v1`, parsed leniently (keys of a
 * later additive change are ignored; known fields are still checked) and handed to intake, which dedupes on its inbox. A payload
 * outside the contract throws (ids only in the message), so the queue retries and dead-letters it: no silent drop.
 */
export class NoticeRequestedHandler implements EventHandler {
  readonly consumer = COMMUNICATIONS_INTAKE_CONSUMER;

  constructor(
    readonly eventType: string,
    private readonly intake: Intake,
  ) {}

  async handle(event: EventEnvelope): Promise<void> {
    const parsed = parseNotificationRequestedLeniently(event.payload);
    if (!parsed.success) throw new Error(`malformed ${this.eventType} payload for event ${event.id}`);
    if (parsed.data.recipient.kind === 'staff' && event.propertyId === null)
      throw new Error(`${this.eventType} names a staff audience without a property: event ${event.id}`);
    await this.intake.handle({
      eventId: event.id,
      eventType: this.eventType,
      tenantId: event.tenantId,
      propertyId: event.propertyId,
      // R26 (OQ-371): when the producer requested the notice, for the backfill-wait alert.
      occurredAt: event.occurredAt,
      request: {
        templateKey: parsed.data.templateKey,
        idempotencyKey: parsed.data.idempotencyKey,
        recipient: parsed.data.recipient,
        channel: parsed.data.channel,
        unitId: parsed.data.unitId,
        data: parsed.data.data,
      },
    });
  }
}

/** BR-COM-06 (OQ-336): the month's plan-limit alert becomes the `communications.plan_limit_reached` notice to the tenant admins. */
export class PlanLimitNoticeHandler implements EventHandler {
  readonly consumer = PLAN_LIMIT_NOTICE_CONSUMER;
  readonly eventType = PLAN_LIMIT_REACHED_V1;

  constructor(private readonly intake: Intake) {}

  async handle(event: EventEnvelope): Promise<void> {
    const parsed = PlanLimitReachedPayloadSchema.safeParse(event.payload);
    if (!parsed.success) throw new Error(`malformed ${PLAN_LIMIT_REACHED_V1} payload for event ${event.id}`);
    await this.intake.planLimitReached({ eventId: event.id, tenantId: event.tenantId, payload: parsed.data });
  }
}

/**
 * I7 slice 3 (BR-COM-02, BR-COM-04, ADR-0018 "Dispatch"): one send attempt of a queued message. The lease makes a duplicate
 * delivery a no-op; a provider failure is recorded by the attempt (retried by the sweep after the backoff, or failed) and does not
 * throw. Anything unexpected throws, so the queue retries and dead-letters the job with an alert.
 */
export class MessageQueuedHandler implements EventHandler {
  readonly consumer = COMMUNICATIONS_DISPATCH_CONSUMER;
  readonly eventType = MESSAGE_QUEUED_V1;

  constructor(private readonly dispatcher: Dispatch) {}

  async handle(event: EventEnvelope): Promise<void> {
    const parsed = MessageQueuedPayloadSchema.safeParse(event.payload);
    if (!parsed.success) throw new Error(`malformed ${MESSAGE_QUEUED_V1} payload for event ${event.id}`);
    await this.dispatcher.dispatch({
      tenantId: event.tenantId,
      propertyId: event.propertyId,
      messageId: parsed.data.messageId,
    });
  }
}

/**
 * I7 slice 4 (COM-07, ADR-0018 "Webhooks", NFR-08): a stored provider callback applied to its message under the tenant the event
 * names (RLS: a callback of another tenant is simply not found). The processor dedupes on its inbox and the callback's processed
 * mark. A malformed payload throws (ids only), so the queue retries and dead-letters it.
 */
export class ProviderCallbackHandler implements EventHandler {
  readonly consumer = PROVIDER_CALLBACK_CONSUMER;
  readonly eventType = PROVIDER_CALLBACK_RECEIVED_V1;

  constructor(private readonly callbacks: Callbacks) {}

  async handle(event: EventEnvelope): Promise<void> {
    const parsed = ProviderCallbackReceivedPayloadSchema.safeParse(event.payload);
    if (!parsed.success) throw new Error(`malformed ${PROVIDER_CALLBACK_RECEIVED_V1} payload for event ${event.id}`);
    await this.callbacks.process({
      eventId: event.id,
      tenantId: event.tenantId,
      propertyId: event.propertyId,
      callbackId: parsed.data.callbackId,
    });
  }
}

/**
 * I7 slice 6 (COM-03, BR-COM-02): a due dues reminder occurrence becomes the notice through intake, under its own inbox consumer.
 * Parsed strictly (a Communications event: ids, a date, an offset and a channel code); a malformed payload, or one without a
 * property, throws (ids only), so the queue retries and dead-letters it.
 */
export class DuesReminderDueHandler implements EventHandler {
  readonly consumer = DUES_REMINDER_CONSUMER;
  readonly eventType = DUES_REMINDER_DUE_V1;

  constructor(private readonly reminders: Reminders) {}

  async handle(event: EventEnvelope): Promise<void> {
    const parsed = DuesReminderDuePayloadSchema.safeParse(event.payload);
    if (!parsed.success) throw new Error(`malformed ${DUES_REMINDER_DUE_V1} payload for event ${event.id}`);
    if (event.propertyId === null) throw new Error(`${DUES_REMINDER_DUE_V1} without a property: event ${event.id}`);
    await this.reminders.duesReminderDue({
      eventId: event.id,
      tenantId: event.tenantId,
      propertyId: event.propertyId,
      payload: parsed.data,
    });
  }
}

/**
 * I7 slice 7 (COM-04, BR-COM-02): `communications.announcement.send-requested.v1` runs the fan-out of one sending announcement
 * under its own inbox consumer. Parsed strictly (the announcement id only); a malformed payload, or one without a property, throws
 * (ids only), so the queue retries and dead-letters it. The fan-out is resumable: a deferral (preference backfill) is retried by the
 * queue; `in_progress` (another worker holds the remaining recipients) returns, that worker finishes or the tenant job resumes it.
 */
export class AnnouncementSendRequestedHandler implements EventHandler {
  readonly consumer = ANNOUNCEMENT_FANOUT_CONSUMER;
  readonly eventType = ANNOUNCEMENT_SEND_REQUESTED_V1;

  constructor(private readonly announcements: Announcements) {}

  async handle(event: EventEnvelope): Promise<void> {
    const parsed = AnnouncementSendRequestedPayloadSchema.safeParse(event.payload);
    if (!parsed.success) throw new Error(`malformed ${ANNOUNCEMENT_SEND_REQUESTED_V1} payload for event ${event.id}`);
    if (event.propertyId === null)
      throw new Error(`${ANNOUNCEMENT_SEND_REQUESTED_V1} without a property: event ${event.id}`);
    await this.announcements.run({
      tenantId: event.tenantId,
      propertyId: event.propertyId,
      announcementId: parsed.data.announcementId,
      eventId: event.id,
    });
  }
}

/**
 * I7 slice 7 fix pass (owner ruling R47, OQ-434): `communications.announcement.auto-cancelled.v1` (the system cancelled a due
 * scheduled announcement) becomes the author's in-app notice through intake, under its own inbox consumer. Parsed strictly (ids
 * and the reason only); a malformed payload, or one without a property, throws (ids only), so the queue retries and dead-letters it.
 */
export class AnnouncementAutoCancelledHandler implements EventHandler {
  readonly consumer = ANNOUNCEMENT_AUTO_CANCELLED_CONSUMER;
  readonly eventType = ANNOUNCEMENT_AUTO_CANCELLED_V1;

  constructor(private readonly notices: AnnouncementNotices) {}

  async handle(event: EventEnvelope): Promise<void> {
    const parsed = AnnouncementAutoCancelledPayloadSchema.safeParse(event.payload);
    if (!parsed.success) throw new Error(`malformed ${ANNOUNCEMENT_AUTO_CANCELLED_V1} payload for event ${event.id}`);
    if (event.propertyId === null)
      throw new Error(`${ANNOUNCEMENT_AUTO_CANCELLED_V1} without a property: event ${event.id}`);
    await this.notices.announcementAutoCancelled({
      eventId: event.id,
      tenantId: event.tenantId,
      propertyId: event.propertyId,
      payload: parsed.data,
    });
  }
}

/**
 * I7 slice 8 fix (R54, COM-09; ADR-0018 Amendment G1): the timed dispatch of one held message. The job of its rescheduled event is
 * delayed by the relay until `notBefore` (timedDispatchJobOf); it then makes one dispatch attempt, which is a no-op when the message
 * was sent meanwhile or is held later (a duplicate job sends nothing). A malformed payload throws (ids only).
 */
export class MessageRescheduledHandler implements EventHandler {
  readonly consumer = COMMUNICATIONS_DISPATCH_CONSUMER;
  readonly eventType = MESSAGE_RESCHEDULED_V1;

  constructor(private readonly dispatcher: Dispatch) {}

  async handle(event: EventEnvelope): Promise<void> {
    const parsed = MessageRescheduledPayloadSchema.safeParse(event.payload);
    if (!parsed.success) throw new Error(`malformed ${MESSAGE_RESCHEDULED_V1} payload for event ${event.id}`);
    await this.dispatcher.dispatch({
      tenantId: event.tenantId,
      propertyId: event.propertyId,
      messageId: parsed.data.messageId,
    });
  }
}

/**
 * I7 slice 8 fix (R57, COM-09): Tenancy changed a property (its timezone among the fields): the property's quiet-hours holds move
 * to the window end in its current zone (DispatchService.propertyChanged, deduplicated on its inbox). Parsed leniently; a payload
 * outside the contract or an event without a property throws (ids only), so the queue retries and dead-letters it.
 */
export class PropertyZoneHandler implements EventHandler {
  readonly consumer = QUIET_HOURS_ZONE_CONSUMER;
  readonly eventType = TENANCY_PROPERTY_UPDATED_V1;

  constructor(private readonly zones: Zones) {}

  async handle(event: EventEnvelope): Promise<void> {
    if (!PropertyUpdatedPayloadSchema.safeParse(event.payload).success)
      throw new Error(`malformed ${TENANCY_PROPERTY_UPDATED_V1} payload for event ${event.id}`);
    if (event.propertyId === null)
      throw new Error(`${TENANCY_PROPERTY_UPDATED_V1} without a property: event ${event.id}`);
    await this.zones.propertyChanged({ eventId: event.id, tenantId: event.tenantId, propertyId: event.propertyId });
  }
}

/**
 * I7 slice 8 fix (R54): the job of a held `message.queued.v1` (notBefore set) or of a `message.rescheduled.v1` waits until
 * `notBefore` and is keyed `<messageId>@<notBefore epoch ms>`, so the same timed dispatch is queued once however often it is
 * named (BullMQ 5 refuses a custom id with a single ':'). Every other event keeps `jobId = event id` and runs at once (null).
 */
export function timedDispatchJobOf(
  event: EventEnvelope,
  nowMs: number,
): { readonly jobId: string; readonly delayMs: number } | null {
  if (event.type !== MESSAGE_QUEUED_V1 && event.type !== MESSAGE_RESCHEDULED_V1) return null;
  const p = event.payload as { readonly messageId?: unknown; readonly notBefore?: unknown };
  if (typeof p.messageId !== 'string' || typeof p.notBefore !== 'string') return null;
  const at = Date.parse(p.notBefore);
  if (Number.isNaN(at)) return null;
  return { jobId: `${p.messageId}@${at}`, delayMs: Math.max(0, at - nowMs) };
}

export const deliveryHandlers = (s: {
  readonly intake: Intake;
  readonly dispatch: Dispatch;
  /** I7 slice 4: the callback processor (appended after the slice 3 consumers when given). */
  readonly callbacks?: Callbacks;
  /** I7 slice 6: the dues reminder consumer (appended last when given). */
  readonly reminders?: Reminders;
  /** I7 slice 7: the announcement fan-out consumer (appended last when given). */
  readonly announcements?: Announcements;
  /** I7 slice 7 fix (R47): the author's notice of an auto-cancelled announcement (appended last when given). */
  readonly announcementNotices?: AnnouncementNotices;
  /** I7 slice 8 fix (R54): the timed dispatch of held messages (appended last when given). */
  readonly timedDispatch?: Dispatch;
  /** I7 slice 8 fix (R57): the property zone consumer of the quiet-hours holds (appended last when given). */
  readonly zones?: Zones;
}): EventHandler[] => [
  new NoticeRequestedHandler(BOOKINGS_NOTIFICATION_REQUESTED_V1, s.intake),
  new NoticeRequestedHandler(RECEIVABLES_NOTIFICATION_REQUESTED_V1, s.intake),
  new NoticeRequestedHandler(IDENTITY_NOTIFICATION_REQUESTED_V1, s.intake),
  new PlanLimitNoticeHandler(s.intake),
  new MessageQueuedHandler(s.dispatch),
  ...(s.callbacks ? [new ProviderCallbackHandler(s.callbacks)] : []),
  ...(s.reminders ? [new DuesReminderDueHandler(s.reminders)] : []),
  ...(s.announcements ? [new AnnouncementSendRequestedHandler(s.announcements)] : []),
  ...(s.announcementNotices ? [new AnnouncementAutoCancelledHandler(s.announcementNotices)] : []),
  ...(s.timedDispatch ? [new MessageRescheduledHandler(s.timedDispatch)] : []),
  ...(s.zones ? [new PropertyZoneHandler(s.zones)] : []),
];
