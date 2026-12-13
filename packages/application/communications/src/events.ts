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
   * I7 slice 6 (COM-03, ADR-0018 "Request"): a notice Communications requests of itself (a dues reminder occurrence), written by
   * the scheduler with the occurrence in one transaction; the intake consumes it like any `<context>.notification.requested.v1`
   * (the shared payload schema). Ids, dates and codes only.
   */
  NoticeRequested: 'communications.notification.requested.v1',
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
