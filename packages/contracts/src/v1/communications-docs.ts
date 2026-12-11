/**
 * C1 and C2 for the I7 slice 1 operations (COM-05, COM-15): stable codes and synthetic examples. The UUIDs, names, links and
 * addresses below belong to no real property or person.
 */
const TEMPLATE = '0196f3e0-1111-7aaa-8bbb-000000000001';
const OVERRIDE = '0196f3e0-1111-7aaa-8bbb-000000000002';
const WA_TEMPLATE = '0196f3e0-1111-7aaa-8bbb-000000000003';
const MAPPING = '0196f3e1-2222-7aaa-8bbb-000000000004';
const MAPPING_PAUSED = '0196f3e1-2222-7aaa-8bbb-000000000005';
const AT = '2026-12-10T04:30:00.000Z';
const BOOKING_FIELDS = [
  'recipient.name',
  'property.name',
  'term.unit',
  'term.member',
  'term.amenity',
  'term.maintenance',
  'unit.code',
  'booking.amenity',
  'booking.start',
  'booking.end',
  'booking.link',
];

const emailDefault = {
  id: TEMPLATE,
  templateKey: 'booking.confirmed',
  notificationType: 'booking_confirmed',
  channel: 'email',
  language: 'en',
  source: 'platform',
  subject: 'Booking confirmed: {{booking.amenity}}',
  body: 'Dear {{recipient.name}},\n\nYour booking of {{booking.amenity}} from {{booking.start}} to {{booking.end}} is confirmed. Details: {{booking.link}}\n\nRegards,\n{{property.name}}',
  mergeFields: BOOKING_FIELDS,
  version: 1,
  updatedAt: AT,
  whatsapp: null,
};

const mapping = {
  id: MAPPING,
  templateKey: 'booking.confirmed',
  provider: 'touchbaze',
  providerTemplateName: 'ps_booking_confirmed_v1',
  language: 'en',
  variables: ['recipient.name', 'property.name', 'booking.amenity', 'booking.start'],
  bodyPreview: 'Hello {{1}}, Booking confirmed at {{2}}: {{3}}, {{4}}.',
  approvalStatus: 'approved',
  statusSyncedAt: AT,
  version: 2,
  updatedAt: AT,
};

const whatsappDefault = {
  ...emailDefault,
  id: WA_TEMPLATE,
  channel: 'whatsapp',
  subject: null,
  body: null,
  whatsapp: {
    mappingId: MAPPING,
    providerTemplateName: mapping.providerTemplateName,
    language: 'en',
    variables: mapping.variables,
    bodyPreview: mapping.bodyPreview,
    approvalStatus: 'approved',
    usable: true,
    choices: [
      {
        id: MAPPING,
        providerTemplateName: mapping.providerTemplateName,
        language: 'en',
        variables: mapping.variables,
        bodyPreview: mapping.bodyPreview,
      },
    ],
  },
};

export const codes = {
  listNotificationTemplates: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
  },
  updateNotificationTemplate: {
    400: ['VALIDATION_FAILED', 'TEMPLATE_MERGE_FIELD_UNKNOWN'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['VERSION_CONFLICT'],
    422: ['TEMPLATE_NOT_APPROVED', 'PROPERTY_ARCHIVED'],
  },
  resetNotificationTemplate: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['INVALID_STATE', 'VERSION_CONFLICT', 'TEMPLATE_DEFAULT_MISSING'],
    422: ['PROPERTY_ARCHIVED'],
  },
  previewNotificationTemplate: {
    400: ['VALIDATION_FAILED', 'TEMPLATE_MERGE_FIELD_UNKNOWN'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    422: ['TEMPLATE_NOT_APPROVED'],
  },
  testSendNotificationTemplate: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['INVALID_STATE'],
    422: ['UNVERIFIED_IDENTIFIER', 'WHATSAPP_CONSENT_REQUIRED', 'TEMPLATE_NOT_APPROVED', 'PROPERTY_ARCHIVED'],
    429: ['RATE_LIMITED'],
    503: ['CHANNEL_UNAVAILABLE'],
  },
  listWhatsAppTemplateMappings: { 400: ['VALIDATION_FAILED'], 404: ['NOT_FOUND'] },
  syncWhatsAppTemplateMappings: { 404: ['NOT_FOUND'], 409: ['VERSION_CONFLICT'], 503: ['CHANNEL_UNAVAILABLE'] },
  // I7 slice 2 (COM-06, COM-08, BR-COM-06).
  // R14 m3: a consumer without a member in the active property is 422 ACTIVE_PROPERTY_REQUIRED (proposed code).
  getMyNotificationPreferences: { 404: ['NOT_FOUND'], 422: ['ACTIVE_PROPERTY_REQUIRED'] },
  updateMyNotificationPreferences: {
    400: ['VALIDATION_FAILED'],
    404: ['NOT_FOUND'],
    409: ['VERSION_CONFLICT'],
    422: ['FINANCIAL_NOTICE_CHANNEL_REQUIRED', 'WHATSAPP_CONSENT_REQUIRED', 'ACTIVE_PROPERTY_REQUIRED'],
  },
  getCommunicationSettings: { 403: ['FORBIDDEN', 'MODULE_DISABLED'], 404: ['NOT_FOUND'] },
  updateCommunicationSettings: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['VERSION_CONFLICT'],
    422: ['FINANCIAL_NOTICE_CHANNEL_REQUIRED', 'CHANNEL_NOT_IN_PLAN', 'PROPERTY_ARCHIVED'],
  },
  getNotificationUsage: { 400: ['VALIDATION_FAILED'], 403: ['FORBIDDEN'], 404: ['NOT_FOUND'] },
} as const;

const PROPERTY = '0196f3e2-3333-7aaa-8bbb-000000000006';
const MEMBER_PREFS = {
  recipient: { kind: 'member', propertyId: PROPERTY },
  entries: [
    { type: 'invoice_posted', category: 'financial', channel: 'in_app', enabled: true, locked: true },
    { type: 'invoice_posted', category: 'financial', channel: 'email', enabled: true, locked: false },
    { type: 'invoice_posted', category: 'financial', channel: 'whatsapp', enabled: false, locked: false },
    { type: 'announcement', category: 'announcement', channel: 'in_app', enabled: true, locked: false },
    { type: 'announcement', category: 'announcement', channel: 'email', enabled: false, locked: false },
    { type: 'announcement', category: 'announcement', channel: 'whatsapp', enabled: false, locked: false },
  ],
  whatsappConsent: { granted: false, at: null },
  version: 2,
  updatedAt: AT,
};
const SETTINGS = {
  propertyId: PROPERTY,
  enabledChannels: ['in_app', 'email', 'whatsapp'],
  planChannels: ['in_app', 'email', 'whatsapp'],
  version: 1,
  updatedAt: AT,
};

export const examples = {
  listNotificationTemplates: {
    response: { items: [emailDefault, whatsappDefault], pageInfo: { nextCursor: null, hasNextPage: false } },
  },
  updateNotificationTemplate: {
    request: {
      version: 1,
      subject: 'Your {{booking.amenity}} booking is confirmed',
      body: 'Hello {{recipient.name}}, see you at {{booking.amenity}} on {{booking.start}}. {{booking.link}}',
    },
    response: {
      ...emailDefault,
      id: OVERRIDE,
      source: 'property',
      subject: 'Your {{booking.amenity}} booking is confirmed',
      body: 'Hello {{recipient.name}}, see you at {{booking.amenity}} on {{booking.start}}. {{booking.link}}',
    },
  },
  resetNotificationTemplate: { request: { version: 2 }, response: emailDefault },
  previewNotificationTemplate: {
    request: {},
    response: {
      templateId: TEMPLATE,
      templateKey: 'booking.confirmed',
      channel: 'email',
      rendered: {
        channel: 'email',
        subject: 'Booking confirmed: Party Hall',
        text: 'Dear Asha Example,\n\nYour booking of Party Hall from 20-12-2026 18:00 to 20-12-2026 21:00 is confirmed. Details: https://app.propsquare.test/me/bookings/01950000-0000-7000-8000-000000000004\n\nRegards,\nSample Residency',
        html: 'Dear Asha Example,<br>\n<br>\nYour booking of Party Hall from 20-12-2026 18:00 to 20-12-2026 21:00 is confirmed. Details: https://app.propsquare.test/me/bookings/01950000-0000-7000-8000-000000000004<br>\n<br>\nRegards,<br>\nSample Residency',
      },
    },
  },
  testSendNotificationTemplate: {
    response: {
      templateId: TEMPLATE,
      templateKey: 'booking.confirmed',
      channel: 'email',
      sentTo: 'm•••@e•••.test',
      sentAt: AT,
    },
  },
  listWhatsAppTemplateMappings: {
    response: {
      items: [
        mapping,
        {
          ...mapping,
          id: MAPPING_PAUSED,
          templateKey: 'booking.reminder',
          providerTemplateName: 'ps_booking_reminder_v1',
          bodyPreview: 'Hello {{1}}, Reminder at {{2}}: {{3}}, {{4}}.',
          approvalStatus: 'paused',
        },
      ],
      pageInfo: { nextCursor: null, hasNextPage: false },
    },
  },
  syncWhatsAppTemplateMappings: { response: { changed: 1, items: [mapping] } },
  getMyNotificationPreferences: { response: MEMBER_PREFS },
  updateMyNotificationPreferences: {
    request: { version: 1, changes: [{ type: 'announcement', channel: 'email', enabled: false }] },
    response: MEMBER_PREFS,
  },
  getCommunicationSettings: { response: SETTINGS },
  updateCommunicationSettings: {
    request: { version: 0, enabledChannels: ['in_app', 'email', 'whatsapp'] },
    response: SETTINGS,
  },
  getNotificationUsage: {
    response: {
      usageMonth: '2026-12',
      timeZone: 'Asia/Kolkata',
      limit: 10000,
      total: 7450,
      percent: 74,
      quotaExhausted: false,
      byChannel: [
        { channel: 'email', count: 6200 },
        { channel: 'whatsapp', count: 1250 },
      ],
      alertedAt: null,
    },
  },
} as const;
