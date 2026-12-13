import { describe, expect, it } from 'vitest';
import {
  COMMUNICATIONS_NOTIFICATION_REQUESTED_V1,
  NOTIFICATION_REQUESTED_EVENT_SCHEMAS,
  NotificationRequestedEnvelopeSchema,
  NotificationRequestedPayloadSchema,
  isNotificationRequestedType,
} from '../events/communications';
import { generateOpenApiDocument } from '../openapi-registry';
import { NotificationRuleSchema, UpdateNotificationRuleBody } from './communications';
import { codesOf, V1_ROUTES } from './routes';

/**
 * I7 slice 6 (COM-03, BR-COM-02, BR-COM-03; I7.md "Endpoints"): the dues reminder schedule contract and the request event
 * Communications writes for its own reminders. Transport shapes only; the schedule rules (offsets unique, within -30..90, at
 * most ten) are the domain's and answer 400 VALIDATION_FAILED. Routes are appended at the end (R12).
 */
const OPS = ['getNotificationRule', 'updateNotificationRule'];
const OP = (id: string) => V1_ROUTES.find((r) => r.operationId === id)!;
const RULE = '01936f00-0135-7000-8001-000000000001';
const valid = {
  version: 1,
  offsetsDays: [-3, 0, 3, 7, 15],
  sendTime: '10:00',
  channels: ['in_app', 'email'],
  enabled: true,
};

describe('COM-03 GET/PUT /properties/{propertyId}/notification-rules/{ruleId} contract', () => {
  it('R12: appended after the slice 5 fix pass route (shareInvitation), in this order', () => {
    const at = V1_ROUTES.findIndex((r) => r.operationId === 'shareInvitation');
    expect(at).toBeGreaterThanOrEqual(0);
    expect(V1_ROUTES.slice(at + 1, at + 1 + OPS.length).map((r) => r.operationId)).toEqual(OPS);
  });

  it('COM-03 / BR-ACC-01: authenticated, the property and the rule in the path, the documented statuses', () => {
    expect(OP('getNotificationRule')).toMatchObject({
      method: 'get',
      path: '/properties/{propertyId}/notification-rules/{ruleId}',
      auth: true,
      tag: 'communications',
    });
    expect(OP('updateNotificationRule')).toMatchObject({
      method: 'put',
      path: '/properties/{propertyId}/notification-rules/{ruleId}',
      auth: true,
      tag: 'communications',
    });
    expect(OP('getNotificationRule').errors).toEqual([400, 403, 404]);
    expect(OP('updateNotificationRule').errors).toEqual([400, 403, 404, 409, 422]);
    expect(codesOf(OP('getNotificationRule'))).toMatchObject({
      400: ['VALIDATION_FAILED'],
      403: ['FORBIDDEN', 'MODULE_DISABLED'],
      404: ['NOT_FOUND'],
    });
    expect(codesOf(OP('updateNotificationRule'))).toMatchObject({
      400: ['VALIDATION_FAILED'],
      403: ['FORBIDDEN', 'MODULE_DISABLED'],
      404: ['NOT_FOUND'],
      409: ['VERSION_CONFLICT'],
      422: ['PROPERTY_ARCHIVED'],
    });
    for (const id of OPS) expect(OP(id).requirements, id).toEqual(expect.arrayContaining(['COM-03']));
  });

  it('COM-03: the PUT body (version, offsets, HH:mm send time, MVP channels, enabled) is strict', () => {
    const ok = (b: unknown) => UpdateNotificationRuleBody.safeParse(b).success;
    expect(ok(valid)).toBe(true);
    expect(ok({ ...valid, offsetsDays: [0] })).toBe(true);
    for (const bad of [
      { ...valid, version: 0 },
      { ...valid, offsetsDays: [] },
      { ...valid, offsetsDays: [1.5] },
      { ...valid, offsetsDays: Array.from({ length: 11 }, (_, i) => i) },
      { ...valid, sendTime: '24:00' },
      { ...valid, sendTime: '9:00' },
      { ...valid, channels: ['sms'] },
      { ...valid, channels: [] },
      { ...valid, enabled: 'yes' },
      { ...valid, tenantId: RULE },
      { offsetsDays: [0], sendTime: '10:00', channels: ['email'], enabled: true },
    ])
      expect(ok(bad), JSON.stringify(bad)).toBe(false);
  });

  it('COM-03: the rule answer (scope platform or property) parses its examples; the request example parses the body', () => {
    expect(NotificationRuleSchema.safeParse(OP('getNotificationRule').examples?.response).success).toBe(true);
    expect(NotificationRuleSchema.safeParse(OP('updateNotificationRule').examples?.response).success).toBe(true);
    expect(UpdateNotificationRuleBody.safeParse(OP('updateNotificationRule').examples?.request).success).toBe(true);
    expect(
      NotificationRuleSchema.safeParse({ ...(OP('getNotificationRule').examples?.response as object), scope: 'tenant' })
        .success,
    ).toBe(false);
  });

  it('COM-03: both operations are in the generated OpenAPI document', () => {
    const doc = generateOpenApiDocument() as { paths: Record<string, Record<string, { operationId?: string }>> };
    const path = doc.paths['/api/v1/properties/{propertyId}/notification-rules/{ruleId}'];
    expect(path?.get?.operationId).toBe('getNotificationRule');
    expect(path?.put?.operationId).toBe('updateNotificationRule');
  });
});

describe('COM-03 / ADR-0018 communications.notification.requested.v1 (a dues reminder Communications requests of itself)', () => {
  it('ADR-0018: a request type with the shared payload; the envelope accepts it', () => {
    expect(COMMUNICATIONS_NOTIFICATION_REQUESTED_V1).toBe('communications.notification.requested.v1');
    expect(isNotificationRequestedType(COMMUNICATIONS_NOTIFICATION_REQUESTED_V1)).toBe(true);
    expect(NOTIFICATION_REQUESTED_EVENT_SCHEMAS[COMMUNICATIONS_NOTIFICATION_REQUESTED_V1]).toBe(
      NotificationRequestedPayloadSchema,
    );
    // R1 / OQ-340: the map gains the key at the end.
    expect(Object.keys(NOTIFICATION_REQUESTED_EVENT_SCHEMAS).at(-1)).toBe(COMMUNICATIONS_NOTIFICATION_REQUESTED_V1);
    const id = '01936f00-0000-7000-8000-0000000000a1';
    expect(
      NotificationRequestedEnvelopeSchema.safeParse({
        id,
        type: COMMUNICATIONS_NOTIFICATION_REQUESTED_V1,
        occurredAt: '2027-01-31T04:30:00.000Z',
        tenantId: id,
        propertyId: id,
        aggregateId: id,
        traceparent: null,
        payload: {
          templateKey: 'receivables.dues.reminder',
          idempotencyKey: `dues-reminder:${id}:3`,
          recipient: { kind: 'member', memberId: id },
          channel: null,
          unitId: id,
          data: { invoiceId: id, dueDate: '2027-01-28' },
        },
      }).success,
    ).toBe(true);
  });
});
