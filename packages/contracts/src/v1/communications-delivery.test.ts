import { describe, expect, it } from 'vitest';
import {
  InAppNotificationListQuery,
  InAppNotificationsResponse,
  MessageListQuery,
  MessageSchema,
  MessagesResponse,
  UnreadNotificationCountSchema,
} from './communications';
import { generateOpenApiDocument } from '../openapi-registry';
import { V1_ROUTES } from './routes';

/**
 * I7 slice 3 (COM-01, COM-07, API-08, R12): the in-app centre and the delivery log contracts. Routes are appended at the end, after
 * the slice 2 routes, documented with their stable codes and synthetic examples; lists page by cursor and honour `fields`.
 */
const I7S2_LAST = 'getNotificationUsage';
const I7S3_OPS = [
  'listMyNotifications',
  'getMyUnreadNotificationCount',
  'markMyNotificationRead',
  'markAllMyNotificationsRead',
  'listPropertyMessages',
  'getPropertyMessage',
];
const OP = (id: string) => {
  const r = V1_ROUTES.find((x) => x.operationId === id);
  if (!r) throw new Error(`route ${id} missing`);
  return r;
};
const M = '0196f3e2-3333-7aaa-8bbb-000000000001';

describe('COM-01 / COM-07 delivery contracts', () => {
  it('COM-01: the in-app list takes a limit (1 to 200, default 50), a cursor and the read params', () => {
    expect(InAppNotificationListQuery.parse({})).toMatchObject({ limit: 50 });
    expect(InAppNotificationListQuery.parse({ limit: '20', cursor: 'abc', fields: 'id,title' })).toMatchObject({
      limit: 20,
      cursor: 'abc',
    });
    for (const bad of [{ limit: 0 }, { limit: 201 }, { limit: 'x' }, { cursor: '' }])
      expect(InAppNotificationListQuery.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });

  it('COM-07: the delivery log filters by status, channel, type, member, unit and a period; unknown values are 400', () => {
    expect(
      MessageListQuery.parse({
        status: 'failed',
        channel: 'whatsapp',
        notificationType: 'invoice_posted',
        memberId: M,
        unitId: M,
        from: '2026-12-01T00:00:00.000Z',
        to: '2026-12-31T00:00:00.000Z',
      }),
    ).toMatchObject({ status: 'failed', channel: 'whatsapp', limit: 50 });
    for (const bad of [
      { status: 'lost' },
      { channel: 'in_app' },
      { channel: 'pigeon' },
      { memberId: 'm-1' },
      { from: '2026-12-01' },
      { notificationType: 'Invoice' },
    ])
      expect(MessageListQuery.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });

  it('COM-07: a message carries a masked destination and codes, never an address, number or text', () => {
    const shape = Object.keys(MessageSchema.shape).sort();
    expect(shape).toEqual(
      [
        'attempts',
        'channel',
        'createdAt',
        'events',
        'failureCode',
        'id',
        'maskedDestination',
        'notBefore',
        'notificationId',
        'notificationType',
        'propertyId',
        'providerMessageId',
        'recipient',
        'status',
        'templateKey',
        'unitId',
        'updatedAt',
      ].sort(),
    );
    expect(shape.some((k) => /email|mobile|phone|address$|body|text|subject/i.test(k))).toBe(false);
  });

  it('C1 / C2: every slice 3 operation documents codes and a synthetic example that parses with its schema', () => {
    for (const id of I7S3_OPS) {
      const r = OP(id);
      expect(r.codes, id).toBeDefined();
      expect(r.examples?.response, id).toBeDefined();
    }
    expect(InAppNotificationsResponse.safeParse(OP('listMyNotifications').examples?.response).success).toBe(true);
    expect(UnreadNotificationCountSchema.safeParse(OP('getMyUnreadNotificationCount').examples?.response).success).toBe(
      true,
    );
    expect(MessagesResponse.safeParse(OP('listPropertyMessages').examples?.response).success).toBe(true);
    expect(MessageSchema.safeParse(OP('getPropertyMessage').examples?.response).success).toBe(true);
    const text = JSON.stringify(I7S3_OPS.map((id) => OP(id).examples));
    expect(text).not.toMatch(/@(?!example\.test)[a-z0-9-]+\.[a-z]/i);
    expect(text).not.toMatch(/\+91\d{10}/);
  });

  it('R12 / OQ-354: the slice 3 routes are appended after the slice 2 routes, in this order', () => {
    const at = V1_ROUTES.findIndex((r) => r.operationId === I7S2_LAST);
    expect(at).toBeGreaterThanOrEqual(0);
    expect(V1_ROUTES.slice(at + 1, at + 1 + I7S3_OPS.length).map((r) => r.operationId)).toEqual(I7S3_OPS);
    // A15 (R12 / OQ-354, as slice 2 did for slice 1's pin): later slices append after this block, so "last" became "contiguous,
    // with every later route after it".
    const last = V1_ROUTES.findIndex((r) => r.operationId === I7S3_OPS.at(-1));
    expect(last).toBe(at + I7S3_OPS.length);
  });

  it('BR-ACC-01: the delivery log is staff-only (auth) and every path names the property; /me routes address the caller only', () => {
    expect(OP('listPropertyMessages').path).toBe('/properties/{propertyId}/messages');
    expect(OP('getPropertyMessage').path).toBe('/properties/{propertyId}/messages/{messageId}');
    for (const id of I7S3_OPS) expect(OP(id).auth, id).toBe(true);
    expect(OP('markMyNotificationRead').path).toBe('/me/notifications/{itemId}/read');
  });
});

describe('R24 / OQ-368 and R25 m3 delivery documentation (I7 slice 3 fix pass)', () => {
  it('R24 / OQ-368: the delivery log names its permission, notification_message read, on both operations', () => {
    for (const id of ['listPropertyMessages', 'getPropertyMessage'])
      expect(OP(id).description, id).toMatch(/notification_message read/);
  });

  it('R25 m1: the in-app list keeps its documented maximum of 200 (lowering a request maximum is breaking for oasdiff)', () => {
    expect(InAppNotificationListQuery.safeParse({ limit: 200 }).success).toBe(true);
    expect(OP('listMyNotifications').description).toMatch(/`limit` 1 to 200, default 50/);
  });

  it('R25 m3: a copy’s deliveryOutcome `sent` is documented as handed to Communications, not as delivered', () => {
    const doc = generateOpenApiDocument('0.0.0-test') as unknown as {
      components: { schemas: Record<string, { properties: Record<string, { description?: string }> }> };
    };
    expect(doc.components.schemas.ReceiptReprint!.properties.deliveryOutcome!.description).toMatch(
      /handed to Communications/,
    );
  });
});
