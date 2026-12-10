/**
 * Published interface of the communications context (ADR-0005, ADR-0018): interfaces and plain DTOs only. Other contexts
 * import this file and nothing else of communications.
 *
 * Notices are never requested through here: a producing context writes `<context>.notification.requested.v1` to its own
 * outbox (ADR-0005 forbids synchronous calls into Communications for notices). The one published command is
 * `SecretMessageCommand` (OQ-331), because an OTP or an invitation link is a secret that must never be stored in an outbox,
 * a table, a job or a log.
 */

/** OQ-331: what a secret message carries. */
export const SecretMessagePurposes = ['otp', 'invitation'] as const;
export type SecretMessagePurpose = (typeof SecretMessagePurposes)[number];

export const isSecretMessagePurpose = (value: unknown): value is SecretMessagePurpose =>
  typeof value === 'string' && (SecretMessagePurposes as readonly string[]).includes(value);

/** Channels a secret may travel on: email in I7; SMS stays on the identity fake until LG-03; WhatsApp waits for Q-08. */
export type SecretMessageChannel = 'email' | 'sms' | 'whatsapp';

export interface SecretMessageRequest {
  /** Null for a sign-in OTP before a tenant is chosen (identity users are global). */
  readonly tenantId: string | null;
  readonly propertyId: string | null;
  /** The OTP challenge or invitation id. With the destination and channel, the idempotency key of the command. */
  readonly sourceId: string;
  readonly purpose: SecretMessagePurpose;
  readonly channel: SecretMessageChannel;
  /** The destination address or number. Never stored in clear; only a masked form reaches the delivery log. */
  readonly to: string;
  /** Passed to the provider in memory only: never stored, logged, traced or put in an event or job (OQ-331). */
  readonly secret: string;
  /** ISO 8601 UTC; when the secret stops working (shown in the message). */
  readonly expiresAt: string;
}

export interface SecretMessageOutcome {
  /** `duplicate`: the same (source, destination, channel) was already accepted; nothing is sent again. */
  readonly status: 'sent' | 'duplicate';
  readonly messageId: string;
}

/**
 * OQ-331 published command. Runs in Communications' own transaction, is idempotent on (source id, destination, channel) and may
 * fail on its own; the caller (identity) keeps its challenge or invitation and may retry.
 */
export interface SecretMessageCommand {
  send(request: SecretMessageRequest): Promise<SecretMessageOutcome>;
}
