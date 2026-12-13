/**
 * Published interface of the communications context (ADR-0005, ADR-0018): interfaces and plain DTOs only. Other contexts
 * import this file and nothing else of communications.
 *
 * Notices are never requested through here: a producing context writes `<context>.notification.requested.v1` to its own
 * outbox through its unit of work (ADR-0018, OQ-342). The one synchronous command ADR-0005 allows into Communications is
 * `SecretMessageCommand` (ADR-0005 addendum A, OQ-331, OQ-343), because an OTP or an invitation link is a secret that must never
 * be stored in an outbox, a table, a job or a log.
 */

/** OQ-331: what a secret message carries. */
export const SecretMessagePurposes = ['otp', 'invitation'] as const;
export type SecretMessagePurpose = (typeof SecretMessagePurposes)[number];

export const isSecretMessagePurpose = (value: unknown): value is SecretMessagePurpose =>
  typeof value === 'string' && (SecretMessagePurposes as readonly string[]).includes(value);

/** Channels a secret may travel on: email in I7; SMS stays on the identity fake until LG-03; WhatsApp waits for Q-08. */
export type SecretMessageChannel = 'email' | 'sms' | 'whatsapp';

export interface SecretMessageRequest {
  /**
   * Null for a sign-in OTP before a tenant is chosen (identity users are global). A tenantless request leaves no message row:
   * it is sent and counted in metrics only (OQ-343).
   */
  readonly tenantId: string | null;
  readonly propertyId: string | null;
  /**
   * The id of this issuance of the OTP or invitation link, unique per issuance: a resend is a new issuance with a new id (OQ-343).
   * With the destination and channel, the idempotency key of the command.
   */
  readonly sourceId: string;
  readonly purpose: SecretMessagePurpose;
  readonly channel: SecretMessageChannel;
  /**
   * The destination address or number. Stored only as a keyed HMAC (for the idempotency key) and a masked form for the delivery
   * log; never in clear (OQ-343).
   */
  readonly to: string;
  /** Passed to the provider in memory only: never stored, logged, traced or put in an event or job (OQ-331). */
  readonly secret: string;
  /** ISO 8601 UTC; when the secret stops working (shown in the message). */
  readonly expiresAt: string;
  /** I7 slice 5 (additive): the role code an invitation offers (lower-case, shown in the message); absent for an OTP. */
  readonly role?: string | null;
  /** R32 nit (additive): the tenant's name as the caller read it; Communications reads tenancy only when it is absent. */
  readonly tenantName?: string | null;
}

/**
 * `duplicate`: the same (source, destination, channel) was already accepted; nothing is sent again. A tenantless request has no
 * message row, so no message id (OQ-343).
 */
export type SecretMessageOutcome =
  | { readonly status: 'sent' | 'duplicate'; readonly messageId: string }
  | { readonly status: 'sent'; readonly messageId: null };

/**
 * OQ-331 / OQ-343 published command (ADR-0005 addendum A). The caller (identity) calls it after its own transaction commits,
 * never inside it. It runs in Communications' own transaction, is idempotent on (source id, destination HMAC, channel), may fail
 * on its own (the caller keeps its challenge or invitation and may retry or resend), and is one hop: Communications never calls
 * back into identity while serving it.
 */
export interface SecretMessageCommand {
  send(request: SecretMessageRequest): Promise<SecretMessageOutcome>;
}

/**
 * I7 slice 2 (BR-COM-06, OQ-336) published query: whether the tenant's notification volume of the Asia/Kolkata month holding
 * `at` is at or above 100% of its plan. Announcements (slice 7) are refused then (422 PLAN_LIMIT_REACHED); transactional messages
 * are never blocked. Read-only and may be stale.
 */
export interface NotificationQuotaQuery {
  isAnnouncementQuotaExhausted(tenantId: string, at: Date): Promise<boolean>;
}
