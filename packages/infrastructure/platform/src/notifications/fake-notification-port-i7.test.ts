import type { NotificationRequest } from '@propsquare/application-kernel';
import { describe, expect, it } from 'vitest';
import { FakeNotificationPort } from './fake-notification-port';

/**
 * I7 slice 0 (ADR-0018, COM-15, OQ-332, BR-COM-02): the fake adapter carries the widened port: a staff audience is recorded by
 * its permission (no member or user), WhatsApp is recorded as its channel, and the BR-COM-02 dedupe still holds.
 */
const TENANT = '0195f3a0-0000-7000-8000-0000000000a1';
const PROPERTY = '0195f3a0-0000-7000-8000-0000000000c1';
const MEMBER = '0195f3a0-0000-7000-8000-0000000000d1';
const EVENT = '0195f3a0-0000-7000-8000-0000000000e1';

const request = (over: Partial<NotificationRequest> = {}): NotificationRequest => ({
  tenantId: TENANT,
  propertyId: PROPERTY,
  recipient: { staffPermission: 'booking:update' },
  templateKey: 'staff.booking.approval_needed',
  data: { bookingId: EVENT },
  idempotencyKey: EVENT,
  ...over,
});

describe('OQ-332 / COM-15 fake notification port, widened', () => {
  it('OQ-332: a staff audience is recorded with its permission and no member or user', async () => {
    const port = new FakeNotificationPort();
    await port.send(request());
    expect(port.deliveries()[0]).toMatchObject({
      recipientUserId: null,
      recipientMemberId: null,
      recipientStaffPermission: 'booking:update',
      channel: 'in_app',
    });
  });

  it('COM-15: a WhatsApp request is recorded on the WhatsApp channel; a member keeps a null staff permission', async () => {
    const port = new FakeNotificationPort();
    await port.send(request({ recipient: { memberId: MEMBER }, channel: 'whatsapp' }));
    expect(port.deliveries()[0]).toMatchObject({
      recipientMemberId: MEMBER,
      recipientStaffPermission: null,
      channel: 'whatsapp',
    });
  });

  it('BR-COM-02: the same staff audience, event and channel twice is one delivery; another permission is another', async () => {
    const port = new FakeNotificationPort();
    const first = await port.send(request());
    expect(await port.send(request())).toEqual({ status: 'duplicate', deliveryId: first.deliveryId });
    expect((await port.send(request({ recipient: { staffPermission: 'invoice:approve' } }))).status).toBe('sent');
    expect(port.deliveries()).toHaveLength(2);
  });
});
