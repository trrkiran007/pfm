import { describe, expect, it } from 'vitest';
import {
  DEFAULT_NOTIFICATION_CHANNEL,
  NotificationChannels,
  notificationDedupeKey,
  type NotificationRecipient,
  type NotificationRequest,
} from './notifications';

/**
 * I7 slice 0 (ADR-0018, COM-01, COM-15, OQ-332, BR-COM-02): the kernel notification port widens additively: the WhatsApp
 * channel and a staff audience named by a permission. Existing member and user requests keep their exact dedupe keys.
 */
const TENANT = '0195f3a0-0000-7000-8000-0000000000a1';
const MEMBER = '0195f3a0-0000-7000-8000-0000000000d1';
const USER = '0195f3a0-0000-7000-8000-0000000000d2';
const EVENT = '0195f3a0-0000-7000-8000-0000000000e1';

const request = (recipient: NotificationRecipient, over: Partial<NotificationRequest> = {}): NotificationRequest => ({
  tenantId: TENANT,
  propertyId: null,
  recipient,
  templateKey: 'booking.confirmed',
  data: {},
  idempotencyKey: EVENT,
  ...over,
});

describe('COM-01 / COM-15 notification channels', () => {
  it('COM-15: WhatsApp is a port channel; the earlier channels keep their place and in-app stays the default', () => {
    expect([...NotificationChannels]).toEqual(['email', 'sms', 'push', 'in_app', 'whatsapp']);
    expect(DEFAULT_NOTIFICATION_CHANNEL).toBe('in_app');
  });
});

describe('BR-COM-02 / OQ-332 dedupe keys', () => {
  it('BR-COM-02: member and user keys are unchanged', () => {
    expect(notificationDedupeKey(request({ memberId: MEMBER }))).toBe(`${EVENT}|member:${MEMBER}|in_app`);
    expect(notificationDedupeKey(request({ userId: USER }, { channel: 'email' }))).toBe(`${EVENT}|user:${USER}|email`);
  });

  it('OQ-332: a staff audience is keyed by its permission, and WhatsApp is its own channel', () => {
    expect(notificationDedupeKey(request({ staffPermission: 'booking:update' }))).toBe(
      `${EVENT}|staff:booking:update|in_app`,
    );
    expect(notificationDedupeKey(request({ memberId: MEMBER }, { channel: 'whatsapp' }))).toBe(
      `${EVENT}|member:${MEMBER}|whatsapp`,
    );
  });
});
