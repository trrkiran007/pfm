import type { NotificationRequest } from '@propsquare/application-kernel';
import { describe, expect, it } from 'vitest';
import { FakeNotificationPort } from './fake-notification-port';

const TENANT = '0193a1c2-7b4e-7c1d-9f00-0000000000a1';
const PROPERTY = '0193a1c2-7b4e-7c1d-9f00-0000000000c1';
const USER = '0193a1c2-7b4e-7c1d-9f00-0000000000d1';
const EVENT = '0193a1c2-7b4e-7c1d-9f00-0000000000e1';

const request = (over: Partial<NotificationRequest> = {}): NotificationRequest => ({
  tenantId: TENANT,
  propertyId: PROPERTY,
  recipient: { userId: USER },
  templateKey: 'booking.reminder.24h',
  data: { bookingId: 'b-1', startsAt: '2026-11-23T10:00:00Z' },
  idempotencyKey: EVENT,
  ...over,
});

describe('OQ-12 notification port: fake adapter for tests and until I7', () => {
  it('OQ-12: Given a notification, When sent, Then the delivery is recorded and queryable by tenant and recipient', async () => {
    const port = new FakeNotificationPort();
    const outcome = await port.send(request());
    expect(outcome.status).toBe('sent');
    expect(port.deliveries()).toHaveLength(1);
    expect(port.deliveries({ tenantId: TENANT, recipientUserId: USER })).toHaveLength(1);
    expect(port.deliveries({ tenantId: '0193a1c2-7b4e-7c1d-9f00-0000000000ff' })).toHaveLength(0);
    expect(port.deliveries()[0]).toMatchObject({
      deliveryId: outcome.deliveryId,
      templateKey: 'booking.reminder.24h',
      channel: 'in_app',
    });
  });

  it('BR-COM-02: Given the same event, recipient and channel sent twice, Then the second is a duplicate and nothing new is recorded', async () => {
    const port = new FakeNotificationPort();
    const first = await port.send(request());
    const second = await port.send(request());
    expect(second).toEqual({ status: 'duplicate', deliveryId: first.deliveryId });
    expect(port.deliveries()).toHaveLength(1);
  });

  it('BR-COM-02: Given the same event to another channel or another recipient, Then each is its own delivery', async () => {
    const port = new FakeNotificationPort();
    await port.send(request());
    expect((await port.send(request({ channel: 'email' }))).status).toBe('sent');
    expect((await port.send(request({ recipient: { memberId: USER } }))).status).toBe('sent');
    expect(port.deliveries()).toHaveLength(3);
  });

  it('OQ-12: Given a member recipient, Then it is recorded with the member id and the channel hint is kept', async () => {
    const port = new FakeNotificationPort();
    await port.send(request({ recipient: { memberId: USER }, channel: 'sms' }));
    expect(port.deliveries()[0]).toMatchObject({ recipientMemberId: USER, channel: 'sms', recipientUserId: null });
  });

  it('OQ-12: Given a test reset, Then deliveries are cleared and the same event can be sent again', async () => {
    const port = new FakeNotificationPort();
    await port.send(request());
    port.reset();
    expect(port.deliveries()).toHaveLength(0);
    expect((await port.send(request())).status).toBe('sent');
  });
});
