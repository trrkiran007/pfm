import {
  DEFAULT_NOTIFICATION_CHANNEL,
  notificationDedupeKey,
  type NotificationChannel,
  type NotificationData,
  type NotificationOutcome,
  type NotificationPort,
  type NotificationRequest,
} from '@propsquare/application-kernel';
import type { IdGenerator } from '@propsquare/shared-kernel';
import { UuidV7Generator } from '../ids';

/** One recorded delivery. Holds ids and template data only; the contact points are never part of a request. */
export interface RecordedDelivery {
  readonly deliveryId: string;
  readonly tenantId: string;
  readonly propertyId: string | null;
  readonly recipientUserId: string | null;
  readonly recipientMemberId: string | null;
  /** I7 (OQ-332): a staff audience is recorded by its permission; null for a user or member recipient. */
  readonly recipientStaffPermission: string | null;
  readonly channel: NotificationChannel;
  readonly templateKey: string;
  readonly data: NotificationData;
  readonly idempotencyKey: string;
}

export interface DeliveryQuery {
  readonly tenantId?: string;
  readonly recipientUserId?: string;
}

/**
 * Fake notification adapter (OQ-12): records deliveries in memory and dedupes on the BR-COM-02 key
 * (event id, recipient, channel). Tests assert "residents are notified" against `deliveries()`.
 * It writes nothing to logs. The real channels bind in I7 behind the same port.
 */
export class FakeNotificationPort implements NotificationPort {
  private recorded: RecordedDelivery[] = [];
  private byKey = new Map<string, string>();

  constructor(private readonly ids: IdGenerator = new UuidV7Generator()) {}

  async send(request: NotificationRequest): Promise<NotificationOutcome> {
    const key = notificationDedupeKey(request);
    const existing = this.byKey.get(key);
    if (existing !== undefined) return { status: 'duplicate', deliveryId: existing };

    const deliveryId = this.ids.next();
    this.byKey.set(key, deliveryId);
    this.recorded.push({
      deliveryId,
      tenantId: request.tenantId,
      propertyId: request.propertyId,
      recipientUserId: 'userId' in request.recipient ? request.recipient.userId : null,
      recipientMemberId: 'memberId' in request.recipient ? request.recipient.memberId : null,
      recipientStaffPermission: 'staffPermission' in request.recipient ? request.recipient.staffPermission : null,
      channel: request.channel ?? DEFAULT_NOTIFICATION_CHANNEL,
      templateKey: request.templateKey,
      data: { ...request.data },
      idempotencyKey: request.idempotencyKey,
    });
    return { status: 'sent', deliveryId };
  }

  deliveries(query: DeliveryQuery = {}): RecordedDelivery[] {
    return this.recorded.filter(
      (d) =>
        (query.tenantId === undefined || d.tenantId === query.tenantId) &&
        (query.recipientUserId === undefined || d.recipientUserId === query.recipientUserId),
    );
  }

  reset(): void {
    this.recorded = [];
    this.byKey = new Map();
  }
}
