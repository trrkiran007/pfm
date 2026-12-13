import { describe, expect, it } from 'vitest';
import { isNotificationRequestedType } from '../events/communications';
import { DUES_REMINDER_DUE_V1, DuesReminderDuePayloadSchema } from '../events/communications-reminders';
import { EVENT_TYPE_RE } from '../events/envelope';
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
    const doc = generateOpenApiDocument('0.0.0-test') as unknown as {
      paths: Record<string, Record<string, { operationId?: string }>>;
    };
    const path = doc.paths['/api/v1/properties/{propertyId}/notification-rules/{ruleId}'];
    expect(path?.get?.operationId).toBe('getNotificationRule');
    expect(path?.put?.operationId).toBe('updateNotificationRule');
  });
});

describe('COM-03 / ADR-0018 communications.dues-reminder.due.v1 (written with each reminder occurrence)', () => {
  const id = '01936f00-0000-7000-8000-0000000000a1';
  const payload = {
    requestKey: `dues-reminder:${id}:-3`,
    invoiceId: id,
    dueDate: '2027-02-03',
    offsetDays: -3,
    memberId: id,
    unitId: id,
    channel: null,
  };
  const ok = (p: unknown) => DuesReminderDuePayloadSchema.safeParse(p).success;

  it('ADR-0018: a Communications event of its own (as the plan-limit event), never a notification request type', () => {
    expect(DUES_REMINDER_DUE_V1).toBe('communications.dues-reminder.due.v1');
    expect(EVENT_TYPE_RE.test(DUES_REMINDER_DUE_V1)).toBe(true);
    expect(isNotificationRequestedType(DUES_REMINDER_DUE_V1)).toBe(false);
    expect(isNotificationRequestedType('communications.notification.requested.v1')).toBe(false);
  });

  it('BR-COM-02 / ADR-0008: ids, the due date, the offset and a channel code only; strict', () => {
    expect(ok(payload)).toBe(true);
    expect(ok({ ...payload, requestKey: `dues-reminder:${id}:-3:email`, channel: 'email', unitId: null })).toBe(true);
    for (const bad of [
      { ...payload, requestKey: `dues-reminder:GM-42:-3` },
      { ...payload, requestKey: `dues-reminder:${id}:-3:sms` },
      { ...payload, dueDate: '2027-02-30x' },
      { ...payload, offsetDays: 91 },
      { ...payload, channel: 'sms' },
      { ...payload, invoiceNumber: 'GM/2026-27/0001' },
      { ...payload, memberName: 'Synthetic Resident' },
      { ...payload, balanceMinor: '1250000' },
    ])
      expect(ok(bad), JSON.stringify(bad)).toBe(false);
  });
});
