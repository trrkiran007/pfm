/** Events published by the communications context (ADR-0006, ADR-0018). Payloads change additively only. */
export const CommunicationsEvents = {
  /**
   * BR-COM-06 / OQ-336 (I7 slice 2): the tenant's monthly notification volume reached 100% of its plan, once per tenant and
   * Asia/Kolkata month. The intake (slice 3) turns it into the `communications.plan_limit_reached` notice to the tenant admins.
   * Payload: the month (`YYYY-MM`), the limit and the total at the alert; the aggregate is the alert marker.
   */
  PlanLimitReached: 'communications.usage.plan-limit-reached.v1',
  /**
   * I7 slice 3 (ADR-0018): one external message was queued by the intake; the dispatcher's trigger. Payload: the message id, its
   * channel and its hold (`notBefore`, null to send now). Ids and codes only.
   */
  MessageQueued: 'communications.message.queued.v1',
  /**
   * I7 slice 4 (COM-07, ADR-0018 "Webhooks"): a verified provider callback was stored and matched to a message of this tenant;
   * the callback consumer applies it. Payload: the callback id and the message id. Ids only.
   */
  ProviderCallbackReceived: 'communications.provider-callback.received.v1',
  /**
   * I7 slice 6 (COM-03, BR-COM-02): one dues reminder occurrence is due, written by the scheduler with the occurrence in one
   * transaction; Communications' own intake turns it into the notice (as the plan-limit event, BR-COM-06). Ids, a date, an offset
   * and a channel code only.
   */
  DuesReminderDue: 'communications.dues-reminder.due.v1',
  /**
   * I7 slice 7 (COM-04, I7.md "Announcements"): an announcement started sending (sent now, a scheduled one fired, or a stopped
   * fan-out resumed); the fan-out's trigger, written with the state change in one transaction. Payload: the announcement id only.
   */
  AnnouncementSendRequested: 'communications.announcement.send-requested.v1',
  /**
   * I7 slice 7 fix (R47, OQ-434, OQ-435): the tenant job cancelled a due scheduled announcement (plan used up, empty audience, or
   * more than 24 hours late), written with the cancel in one transaction; Communications' own intake turns it into the
   * `communications.announcement.auto_cancelled` notice to the author. Payload: the announcement id, the reason code and the
   * author's user id (null without one). Ids and a code only.
   */
  AnnouncementAutoCancelled: 'communications.announcement.auto-cancelled.v1',
  /**
   * I7 slice 8 fix (R54, COM-09): a queued message's `not_before` was set again by quiet hours (a re-hold at dispatch, a window
   * PUT, a release by the sweep, a property zone change); written with the change in one transaction. The relay delays its
   * dispatch job until `notBefore` (the timed release); the sweep is the safety net. Payload: the message id, its channel and
   * `notBefore`. Ids and codes only.
   */
  MessageRescheduled: 'communications.message.rescheduled.v1',
} as const;

/** ADR-0006: the inbox consumer names of the preference seeding (stable: part of the dedupe key). */
export const PREFERENCE_SEEDER_CONSUMER = 'communications.preferences-seeder';
export const PREFERENCE_MIRROR_CONSUMER = 'communications.preferences-mirror';

/**
 * R15 (OQ-360): the inbox consumer of the one-shot preference backfill. Its event id is deterministic: the member id for a
 * member's seed (so a rerun is a no-op), the tenant id for the tenant's completion marker (so a completed tenant reads no page).
 * Member and tenant ids are distinct UUID v7 values, so the two kinds never collide.
 */
export const PREFERENCE_BACKFILL_CONSUMER = 'communications.preferences-backfill';
