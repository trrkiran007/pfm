import { describe, expect, it } from 'vitest';
import {
  CommunicationSettingsSchema,
  NotificationPreferencesSchema,
  NotificationUsageQuery,
  NotificationUsageSchema,
  UpdateCommunicationSettingsBody,
  UpdateNotificationPreferencesBody,
} from './communications';
import { codesOf, V1_ROUTES } from './routes';

/**
 * I7 slice 2 (COM-06, COM-08, BR-COM-06, OQ-330, OQ-336, API-08): the preference, communication-settings and usage contracts.
 * Transport shapes only; the floor and consent rules are the domain's (422). Routes are appended at the end (R12), documented
 * with their codes and synthetic examples.
 */
const I7S1_OPS = [
  'listNotificationTemplates',
  'updateNotificationTemplate',
  'resetNotificationTemplate',
  'previewNotificationTemplate',
  'testSendNotificationTemplate',
  'listWhatsAppTemplateMappings',
  'syncWhatsAppTemplateMappings',
];
const I7S2_OPS = [
  'getMyNotificationPreferences',
  'updateMyNotificationPreferences',
  'getCommunicationSettings',
  'updateCommunicationSettings',
  'getNotificationUsage',
];
const OP = (id: string) => {
  const r = V1_ROUTES.find((x) => x.operationId === id);
  if (!r) throw new Error(`route ${id} missing`);
  return r;
};

describe('COM-06 / COM-08 / BR-COM-06 settings contracts', () => {
  it('COM-06: a preference update carries the version and changes or a consent action; strict', () => {
    expect(
      UpdateNotificationPreferencesBody.parse({
        version: 0,
        changes: [{ type: 'announcement', channel: 'email', enabled: false }],
      }),
    ).toEqual({ version: 0, changes: [{ type: 'announcement', channel: 'email', enabled: false }] });
    expect(
      UpdateNotificationPreferencesBody.parse({ version: 3, changes: [], whatsappConsent: 'revoke' }),
    ).toMatchObject({
      whatsappConsent: 'revoke',
    });
    for (const bad of [
      { changes: [] },
      { version: 0, changes: [] },
      { version: -1, changes: [], whatsappConsent: 'grant' },
      { version: 0, changes: [{ type: 'announcement', channel: 'sms', enabled: true }] },
      { version: 0, changes: [{ type: 'Announcement', channel: 'email', enabled: true }] },
      { version: 0, changes: [{ type: 'announcement', channel: 'email' }] },
      { version: 0, changes: [], whatsappConsent: 'maybe' },
      { version: 0, changes: [], whatsappConsent: 'grant', quietHours: {} },
    ])
      expect(UpdateNotificationPreferencesBody.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });

  it('COM-08: the channel settings take MVP channels only (1 to 3), the version, and no quiet-hours fields', () => {
    expect(UpdateCommunicationSettingsBody.parse({ version: 0, enabledChannels: ['in_app', 'email'] })).toEqual({
      version: 0,
      enabledChannels: ['in_app', 'email'],
    });
    for (const bad of [
      { version: 0, enabledChannels: [] },
      { version: 0, enabledChannels: ['in_app', 'push'] },
      { enabledChannels: ['in_app'] },
      { version: 0, enabledChannels: ['in_app'], quietHoursStart: '22:00' },
    ])
      expect(UpdateCommunicationSettingsBody.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });

  it('BR-COM-06: the usage query takes an optional YYYY-MM month and the read params', () => {
    expect(NotificationUsageQuery.parse({})).toEqual({});
    expect(NotificationUsageQuery.parse({ usageMonth: '2026-12', fields: 'total' })).toMatchObject({
      usageMonth: '2026-12',
    });
    expect(NotificationUsageQuery.safeParse({ usageMonth: '2026-13' }).success).toBe(false);
    expect(NotificationUsageQuery.safeParse({ usageMonth: '202612' }).success).toBe(false);
  });

  it.each([
    ['getMyNotificationPreferences', 'get', '/me/notification-preferences'],
    ['updateMyNotificationPreferences', 'put', '/me/notification-preferences'],
    ['getCommunicationSettings', 'get', '/properties/{propertyId}/communication-settings'],
    ['updateCommunicationSettings', 'put', '/properties/{propertyId}/communication-settings'],
    ['getNotificationUsage', 'get', '/tenant/notification-usage'],
  ] as const)('COM-06 / COM-08 / BR-COM-06: %s is %s %s, authenticated, not idempotent', (id, method, path) => {
    const r = OP(id);
    expect([r.method, r.path, r.status ?? 200, !!r.idempotent, r.auth]).toEqual([method, path, 200, false, true]);
  });

  it('COM-06 / COM-08: the writes document their stable codes', () => {
    expect(codesOf(OP('updateMyNotificationPreferences'))).toMatchObject({
      400: ['VALIDATION_FAILED'],
      409: ['VERSION_CONFLICT'],
      422: ['FINANCIAL_NOTICE_CHANNEL_REQUIRED', 'WHATSAPP_CONSENT_REQUIRED', 'ACTIVE_PROPERTY_REQUIRED'],
    });
    // R14 m3: a consumer without a member in the active property has no matrix to read either.
    expect(codesOf(OP('getMyNotificationPreferences'))).toMatchObject({ 422: ['ACTIVE_PROPERTY_REQUIRED'] });
    // A15 (I7 slice 8, Q-12 / R1): the pinned code lists gain FEATURE_DISABLED and PROPERTY_TIMEZONE_INVALID at the end.
    expect(codesOf(OP('updateCommunicationSettings'))).toMatchObject({
      403: ['FORBIDDEN', 'MODULE_DISABLED'],
      404: ['NOT_FOUND', 'FEATURE_DISABLED'],
      409: ['VERSION_CONFLICT'],
      422: [
        'FINANCIAL_NOTICE_CHANNEL_REQUIRED',
        'CHANNEL_NOT_IN_PLAN',
        'PROPERTY_ARCHIVED',
        'PROPERTY_TIMEZONE_INVALID',
      ],
    });
    expect(codesOf(OP('getNotificationUsage'))).toMatchObject({ 400: ['VALIDATION_FAILED'], 403: ['FORBIDDEN'] });
  });

  it('C2: every example parses with its schema and uses synthetic data only', () => {
    const prefs = NotificationPreferencesSchema.parse(OP('getMyNotificationPreferences').examples?.response);
    expect(prefs.entries.length).toBeGreaterThan(0);
    expect(
      UpdateNotificationPreferencesBody.parse(OP('updateMyNotificationPreferences').examples?.request),
    ).toBeDefined();
    expect(
      CommunicationSettingsSchema.parse(OP('getCommunicationSettings').examples?.response).version,
    ).toBeGreaterThan(0);
    expect(UpdateCommunicationSettingsBody.parse(OP('updateCommunicationSettings').examples?.request)).toBeDefined();
    expect(NotificationUsageSchema.parse(OP('getNotificationUsage').examples?.response).timeZone).toBe('Asia/Kolkata');
    const text = JSON.stringify(I7S2_OPS.map((id) => OP(id).examples));
    expect(text).not.toMatch(/@(?!example\.test)[a-z0-9-]+\.[a-z]/i);
  });

  // A15 (R12 / OQ-354): the last-route pin becomes presence plus relative order once slice 3 appends its routes after these.
  it('R12 / OQ-354: the slice 2 routes are appended after the slice 1 routes, in this order', () => {
    const at = V1_ROUTES.findIndex((r) => r.operationId === I7S1_OPS[0]);
    expect(at).toBeGreaterThanOrEqual(0);
    expect(V1_ROUTES.slice(at, at + I7S1_OPS.length + I7S2_OPS.length).map((r) => r.operationId)).toEqual([
      ...I7S1_OPS,
      ...I7S2_OPS,
    ]);
  });
});

describe('COM-09 quiet hours on the communication settings (I7 slice 8, flag com.quiet_hours)', () => {
  const night = { enabled: true, start: '22:00', end: '07:00' };

  it("COM-09: the update takes optional quiet hours (enabled, start, end, all three; strict); the HH:MM rule is the domain's (400)", () => {
    expect(
      UpdateCommunicationSettingsBody.parse({ version: 1, enabledChannels: ['in_app', 'email'], quietHours: night }),
    ).toEqual({ version: 1, enabledChannels: ['in_app', 'email'], quietHours: night });
    for (const bad of [
      { version: 0, enabledChannels: ['in_app'], quietHours: { start: '22:00', end: '07:00' } },
      { version: 0, enabledChannels: ['in_app'], quietHours: { ...night, bypass: ['announcement'] } },
      { version: 0, enabledChannels: ['in_app'], quietHours: { ...night, enabled: 'yes' } },
      { version: 0, enabledChannels: ['in_app'], quietHours: { ...night, start: 2200 } },
      { version: 0, enabledChannels: ['in_app'], quietHours: null },
    ])
      expect(UpdateCommunicationSettingsBody.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });

  it('COM-09 / Q-12: the settings answer carries quiet hours only while the flag is on (optional; an answer without them parses)', () => {
    const base = {
      propertyId: '01936f00-0000-7000-8000-000000000001',
      enabledChannels: ['in_app', 'email'],
      planChannels: ['in_app', 'email'],
      version: 1,
      updatedAt: '2026-12-14T18:00:00.000Z',
    };
    expect(CommunicationSettingsSchema.parse(base)).toEqual(base);
    expect(CommunicationSettingsSchema.parse({ ...base, quietHours: night }).quietHours).toEqual(night);
  });

  it('COM-09: the GET and PUT descriptions document the flag, the default and the codes; the examples carry quiet hours', () => {
    for (const id of ['getCommunicationSettings', 'updateCommunicationSettings']) {
      expect(OP(id).description).toContain('COM-09');
      expect(OP(id).description).toContain('com.quiet_hours');
      expect(OP(id).requirements).toContain('COM-09');
    }
    expect(OP('updateCommunicationSettings').description).toContain('FEATURE_DISABLED');
    expect(OP('updateCommunicationSettings').description).toContain('PROPERTY_TIMEZONE_INVALID');
    expect(CommunicationSettingsSchema.parse(OP('getCommunicationSettings').examples?.response).quietHours).toEqual({
      enabled: true,
      start: '22:00',
      end: '07:00',
    });
    expect(
      UpdateCommunicationSettingsBody.parse(OP('updateCommunicationSettings').examples?.request).quietHours,
    ).toBeDefined();
  });
});
