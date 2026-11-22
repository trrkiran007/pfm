/**
 * Notification port (OQ-12). Contexts send through this port; the real channels (email, SMS, push) bind in I7.
 * Until then the platform's fake adapter records deliveries so tests can assert "residents are notified".
 *
 * Privacy: a request carries ids and template data only, never addresses or numbers. The adapter resolves the
 * recipient's contact points itself, and nothing in this port may be logged with personal data (CLAUDE.md section 10).
 */

export type NotificationRecipient = { readonly userId: string } | { readonly memberId: string };

export type NotificationChannel = 'email' | 'sms' | 'push' | 'in_app';

export const DEFAULT_NOTIFICATION_CHANNEL: NotificationChannel = 'in_app';

/** Template data: identifiers, dates, counts and short non-personal values only. */
export type NotificationData = Readonly<Record<string, string | number | boolean | null>>;

export interface NotificationRequest {
  readonly tenantId: string;
  readonly propertyId: string | null;
  readonly recipient: NotificationRecipient;
  /** Stable template key, e.g. `booking.reminder.24h`. Templates themselves arrive in I7. */
  readonly templateKey: string;
  /** Channel hint; the adapter may choose another channel the recipient allows. */
  readonly channel?: NotificationChannel;
  readonly data: NotificationData;
  /** Event id (or command id) that caused the notification. Dedupe key part (BR-COM-02). */
  readonly idempotencyKey: string;
}

export interface NotificationOutcome {
  /** `duplicate`: the same (idempotency key, recipient, channel) was already delivered; nothing was sent again. */
  readonly status: 'sent' | 'duplicate';
  readonly deliveryId: string;
}

/** Port. Adapters throw on transport failure; the caller's job retries (BR-COM-04). */
export interface NotificationPort {
  send(request: NotificationRequest): Promise<NotificationOutcome>;
}

/** BR-COM-02 shape: one delivery per (event, recipient, channel). */
export function notificationDedupeKey(request: NotificationRequest): string {
  const recipient =
    'userId' in request.recipient ? `user:${request.recipient.userId}` : `member:${request.recipient.memberId}`;
  return [request.idempotencyKey, recipient, request.channel ?? DEFAULT_NOTIFICATION_CHANNEL].join('|');
}
