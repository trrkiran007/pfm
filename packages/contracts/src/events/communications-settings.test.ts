import { describe, expect, it } from 'vitest';
import { EVENT_TYPE_RE } from './envelope';
import {
  MEMBER_CREATED_V1,
  MEMBER_NOTIFICATION_PREFS_CHANGED_V1,
  MemberCreatedPayloadSchema,
  MemberNotificationPrefsChangedPayloadSchema,
  PLAN_LIMIT_REACHED_V1,
  PlanLimitReachedPayloadSchema,
} from './communications-settings';

/**
 * I7 slice 2 (OQ-329, BR-COM-06, OQ-336, ADR-0006): the payloads Communications consumes to seed and mirror preferences, and the
 * plan-limit event it publishes. Additive only; booleans, versions, months and counts, never personal data.
 */
const flags = { email: true, sms: false, push: true };

describe('OQ-329 / BR-COM-06 communications settings event payloads', () => {
  it('OQ-329: the event types follow the envelope rule', () => {
    for (const t of [MEMBER_CREATED_V1, MEMBER_NOTIFICATION_PREFS_CHANGED_V1, PLAN_LIMIT_REACHED_V1])
      expect(EVENT_TYPE_RE.test(t), t).toBe(true);
    expect([MEMBER_CREATED_V1, MEMBER_NOTIFICATION_PREFS_CHANGED_V1, PLAN_LIMIT_REACHED_V1]).toEqual([
      'residency.member.created.v1',
      'residency.member.notification-prefs-changed.v1',
      'communications.usage.plan-limit-reached.v1',
    ]);
  });

  it('OQ-329: member.created.v1 parses with and without the additive notificationPrefs (events written before slice 2)', () => {
    expect(MemberCreatedPayloadSchema.parse({ memberNo: null, status: 'active' })).toEqual({
      memberNo: null,
      status: 'active',
    });
    expect(MemberCreatedPayloadSchema.parse({ memberNo: 'M-1', status: 'invited', notificationPrefs: flags })).toEqual({
      memberNo: 'M-1',
      status: 'invited',
      notificationPrefs: flags,
    });
    expect(
      MemberCreatedPayloadSchema.safeParse({ memberNo: null, status: 'active', notificationPrefs: { email: 'yes' } })
        .success,
    ).toBe(false);
  });

  it('R14 m8: the communications consumer reads member.created.v1 without memberNo and status (both optional to it)', () => {
    expect(MemberCreatedPayloadSchema.parse({})).toEqual({});
    expect(MemberCreatedPayloadSchema.parse({ notificationPrefs: flags })).toEqual({ notificationPrefs: flags });
  });

  it('OQ-329: notification-prefs-changed.v1 needs a positive member version and both flag sets', () => {
    const ok = { memberVersion: 2, notificationPrefs: flags, previousNotificationPrefs: { ...flags, email: false } };
    expect(MemberNotificationPrefsChangedPayloadSchema.parse(ok)).toEqual(ok);
    expect(MemberNotificationPrefsChangedPayloadSchema.safeParse({ ...ok, memberVersion: 0 }).success).toBe(false);
    expect(
      MemberNotificationPrefsChangedPayloadSchema.safeParse({ memberVersion: 2, notificationPrefs: flags }).success,
    ).toBe(false);
  });

  it('BR-COM-06: plan-limit-reached.v1 carries the month and the counts only', () => {
    const ok = { usageMonth: '2026-12', limitCount: 10000, totalCount: 10000 };
    expect(PlanLimitReachedPayloadSchema.parse(ok)).toEqual(ok);
    expect(PlanLimitReachedPayloadSchema.safeParse({ ...ok, usageMonth: '2026-13' }).success).toBe(false);
    expect(PlanLimitReachedPayloadSchema.safeParse({ ...ok, tenantName: 'x' }).success).toBe(false);
  });
});
