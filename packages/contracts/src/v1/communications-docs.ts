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

const IN_APP_ITEM = {
  id: '0196f3e2-3333-7aaa-8bbb-000000000001',
  templateKey: 'receivables.invoice.issued',
  notificationType: 'invoice_posted',
  propertyId: '0196f3e2-3333-7aaa-8bbb-000000000002',
  unitId: '0196f3e2-3333-7aaa-8bbb-000000000003',
  title: 'Invoice SY/2026-27/000042 for Flat A-101',
  body: 'Invoice SY/2026-27/000042 of ₹12,500.00 is due on 15-12-2026.',
  readAt: null,
  createdAt: AT,
};
const MESSAGE = {
  id: '0196f3e2-3333-7aaa-8bbb-000000000004',
  notificationId: '0196f3e2-3333-7aaa-8bbb-000000000005',
  propertyId: '0196f3e2-3333-7aaa-8bbb-000000000002',
  channel: 'email',
  templateKey: 'receivables.invoice.issued',
  notificationType: 'invoice_posted',
  recipient: { kind: 'member', id: '0196f3e2-3333-7aaa-8bbb-000000000006' },
  unitId: '0196f3e2-3333-7aaa-8bbb-000000000003',
  status: 'sent',
  attempts: 1,
  maskedDestination: 'r•••@e•••.test',
  providerMessageId: 'fake-email-1',
  failureCode: null,
  notBefore: null,
  createdAt: AT,
  updatedAt: AT,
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
    // I7 slice 8 (COM-09): appended at the end (R1).
    404: ['NOT_FOUND', 'FEATURE_DISABLED'],
    409: ['VERSION_CONFLICT'],
    422: ['FINANCIAL_NOTICE_CHANNEL_REQUIRED', 'CHANNEL_NOT_IN_PLAN', 'PROPERTY_ARCHIVED', 'PROPERTY_TIMEZONE_INVALID'],
  },
  getNotificationUsage: { 400: ['VALIDATION_FAILED'], 403: ['FORBIDDEN'], 404: ['NOT_FOUND'] },
  // I7 slice 3 (COM-01, COM-07).
  listMyNotifications: { 400: ['VALIDATION_FAILED'], 404: ['NOT_FOUND'] },
  getMyUnreadNotificationCount: { 404: ['NOT_FOUND'] },
  markMyNotificationRead: { 400: ['VALIDATION_FAILED'], 404: ['NOT_FOUND'] },
  markAllMyNotificationsRead: { 404: ['NOT_FOUND'] },
  listPropertyMessages: { 400: ['VALIDATION_FAILED'], 403: ['FORBIDDEN', 'MODULE_DISABLED'], 404: ['NOT_FOUND'] },
  getPropertyMessage: { 400: ['VALIDATION_FAILED'], 403: ['FORBIDDEN', 'MODULE_DISABLED'], 404: ['NOT_FOUND'] },
  receiveMessagingWebhook: {
    400: ['VALIDATION_FAILED'],
    401: ['MESSAGING_WEBHOOK_SIGNATURE_INVALID'],
    404: ['NOT_FOUND'],
    429: ['RATE_LIMITED'],
  },
  // I7 slice 6 (COM-03).
  getNotificationRule: { 400: ['VALIDATION_FAILED'], 403: ['FORBIDDEN', 'MODULE_DISABLED'], 404: ['NOT_FOUND'] },
  updateNotificationRule: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['VERSION_CONFLICT', 'NOTIFICATION_RULE_OVERRIDDEN'],
    422: ['PROPERTY_ARCHIVED'],
  },
  // I7 slice 6 fix (R42 / OQ-400).
  listNotificationRules: { 400: ['VALIDATION_FAILED'], 403: ['FORBIDDEN', 'MODULE_DISABLED'], 404: ['NOT_FOUND'] },
  resetNotificationRule: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['VERSION_CONFLICT', 'INVALID_STATE'],
    422: ['PROPERTY_ARCHIVED'],
  },
  // I7 slice 7 (COM-04, OQ-326, OQ-336, OQ-338).
  createAnnouncement: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    422: ['PROPERTY_ARCHIVED'],
  },
  listAnnouncements: { 400: ['VALIDATION_FAILED'], 403: ['FORBIDDEN', 'MODULE_DISABLED'], 404: ['NOT_FOUND'] },
  getAnnouncement: { 400: ['VALIDATION_FAILED'], 403: ['FORBIDDEN', 'MODULE_DISABLED'], 404: ['NOT_FOUND'] },
  updateAnnouncement: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['VERSION_CONFLICT', 'INVALID_STATE'],
    // R49 (OQ-437): editing a scheduled announcement re-runs the send checks (appended, R12).
    422: ['PROPERTY_ARCHIVED', 'PLAN_LIMIT_REACHED', 'AUDIENCE_EMPTY', 'PROPERTY_TIMEZONE_INVALID'],
  },
  previewAnnouncementAudience: {
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    422: ['AUDIENCE_EMPTY', 'PROPERTY_TIMEZONE_INVALID'],
  },
  sendAnnouncement: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['VERSION_CONFLICT', 'INVALID_STATE'],
    422: ['PLAN_LIMIT_REACHED', 'AUDIENCE_EMPTY', 'PROPERTY_ARCHIVED', 'PROPERTY_TIMEZONE_INVALID'],
  },
  cancelAnnouncement: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['VERSION_CONFLICT', 'INVALID_STATE'],
    422: ['PROPERTY_ARCHIVED'],
  },
  requestAnnouncementAttachmentUpload: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['INVALID_STATE'],
    422: ['PROPERTY_ARCHIVED'],
  },
  confirmAnnouncementAttachment: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['INVALID_STATE'],
    422: ['PROPERTY_ARCHIVED'],
  },
  listMyAnnouncements: { 400: ['VALIDATION_FAILED'], 403: ['MODULE_DISABLED'] },
  getMyAnnouncement: { 400: ['VALIDATION_FAILED'], 403: ['MODULE_DISABLED'], 404: ['NOT_FOUND'] },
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
  // I7 slice 8 (COM-09): present while the flag com.quiet_hours is on for the tenant.
  quietHours: { enabled: true, start: '22:00', end: '07:00' },
};

/** COM-03: the stored BRD schedule (migration 0135). */
const DEFAULT_RULE = {
  id: '01936f00-0135-7000-8001-000000000001',
  kind: 'dues_reminder',
  scope: 'platform',
  propertyId: null,
  offsetsDays: [-3, 0, 3, 7, 15],
  sendTime: '10:00',
  channels: ['in_app', 'email', 'whatsapp'],
  enabled: true,
  version: 1,
  updatedAt: AT,
};

const TENANT_EXAMPLE = '0196f3e4-0000-7aaa-8bbb-000000000010';
const ANNOUNCEMENT_REQUEST = {
  title: 'Water supply interruption',
  body: 'Water supply will be interrupted on Sunday from 10:00 to 14:00 for tank cleaning.',
  audience: { kind: 'structure_nodes', structureNodeIds: ['0196f3e4-5555-7aaa-8bbb-000000000011'] },
  channels: ['in_app', 'email'],
};
const ANNOUNCEMENT_FILE = {
  id: '0196f3e4-5555-7aaa-8bbb-000000000012',
  fileName: 'water-schedule.pdf',
  contentType: 'application/pdf',
  sizeBytes: 182044,
  downloadUrl: null,
};
const ANNOUNCEMENT = {
  id: '0196f3e4-5555-7aaa-8bbb-000000000013',
  propertyId: PROPERTY,
  ...ANNOUNCEMENT_REQUEST,
  status: 'draft',
  scheduledAt: null,
  sendStartedAt: null,
  sentAt: null,
  cancelledAt: null,
  recipientCount: null,
  cancelReason: null,
  attachments: [] as (typeof ANNOUNCEMENT_FILE)[],
  createdAt: AT,
  updatedAt: AT,
  version: 1,
};
const MY_ANNOUNCEMENT = {
  id: ANNOUNCEMENT.id,
  propertyId: PROPERTY,
  title: ANNOUNCEMENT_REQUEST.title,
  body: ANNOUNCEMENT_REQUEST.body,
  publishedAt: AT,
  attachments: [] as (typeof ANNOUNCEMENT_FILE)[],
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
    request: {
      version: 0,
      enabledChannels: ['in_app', 'email', 'whatsapp'],
      quietHours: { enabled: true, start: '22:00', end: '07:00' },
    },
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
  // I7 slice 3 (COM-01, COM-07): synthetic ids, a masked destination only.
  listMyNotifications: { response: { items: [IN_APP_ITEM], pageInfo: { nextCursor: null, hasNextPage: false } } },
  getMyUnreadNotificationCount: { response: { count: 1 } },
  markMyNotificationRead: { response: { ...IN_APP_ITEM, readAt: AT } },
  markAllMyNotificationsRead: { response: { updated: 3 } },
  listPropertyMessages: { response: { items: [MESSAGE], pageInfo: { nextCursor: null, hasNextPage: false } } },
  getPropertyMessage: {
    response: {
      ...MESSAGE,
      events: [
        { fromStatus: null, toStatus: 'queued', code: null, at: AT },
        { fromStatus: 'queued', toStatus: 'sent', code: null, at: AT },
      ],
    },
  },
  receiveMessagingWebhook: {
    request: { id: 'tb-evt-0001', messageId: 'tb-msg-0001', status: 'delivered', timestamp: AT },
    response: { received: 1 },
  },
  getNotificationRule: { response: DEFAULT_RULE },
  updateNotificationRule: {
    request: { version: 1, offsetsDays: [-5, 0, 10], sendTime: '09:30', channels: ['in_app', 'email'], enabled: true },
    response: {
      ...DEFAULT_RULE,
      id: '0196f3e2-3333-7aaa-8bbb-000000000135',
      scope: 'property',
      propertyId: PROPERTY,
      offsetsDays: [-5, 0, 10],
      sendTime: '09:30',
      channels: ['in_app', 'email'],
    },
  },
  listNotificationRules: {
    response: {
      items: [DEFAULT_RULE],
      defaultId: DEFAULT_RULE.id,
      pageInfo: { nextCursor: null, hasNextPage: false },
    },
  },
  resetNotificationRule: { request: { version: 1 }, response: DEFAULT_RULE },
  // I7 slice 7 (COM-04, OQ-326): synthetic ids and text; the key is built from UUIDs only.
  createAnnouncement: { request: ANNOUNCEMENT_REQUEST, response: ANNOUNCEMENT },
  listAnnouncements: { response: { items: [ANNOUNCEMENT], pageInfo: { nextCursor: null, hasNextPage: false } } },
  getAnnouncement: {
    response: {
      ...ANNOUNCEMENT,
      attachments: [{ ...ANNOUNCEMENT_FILE, downloadUrl: 'https://files.example.test/signed' }],
    },
  },
  updateAnnouncement: {
    request: { version: 1, title: 'Lift maintenance on Sunday' },
    response: { ...ANNOUNCEMENT, title: 'Lift maintenance on Sunday', version: 2 },
  },
  previewAnnouncementAudience: { response: { recipients: 240, channels: { in_app: 240, email: 212, whatsapp: 0 } } },
  sendAnnouncement: {
    request: { version: 1, scheduledAt: '2026-12-20T04:30:00.000Z' },
    response: { ...ANNOUNCEMENT, status: 'scheduled', scheduledAt: '2026-12-20T04:30:00.000Z', version: 2 },
  },
  cancelAnnouncement: {
    request: { version: 2 },
    response: { ...ANNOUNCEMENT, status: 'cancelled', cancelledAt: AT, version: 3 },
  },
  requestAnnouncementAttachmentUpload: {
    request: { fileName: 'water-schedule.pdf', contentType: 'application/pdf', sizeBytes: 182044 },
    response: {
      attachmentId: ANNOUNCEMENT_FILE.id,
      key: `announcements-pending/${TENANT_EXAMPLE}/${PROPERTY}/${ANNOUNCEMENT.id}/${ANNOUNCEMENT_FILE.id}`,
      url: 'https://files.example.test/upload',
      fields: {
        key: `announcements-pending/${TENANT_EXAMPLE}/${PROPERTY}/${ANNOUNCEMENT.id}/${ANNOUNCEMENT_FILE.id}`,
      },
      expiresAt: AT,
      maxBytes: 182044,
    },
  },
  confirmAnnouncementAttachment: { response: ANNOUNCEMENT_FILE },
  listMyAnnouncements: { response: { items: [MY_ANNOUNCEMENT], pageInfo: { nextCursor: null, hasNextPage: false } } },
  getMyAnnouncement: {
    response: {
      ...MY_ANNOUNCEMENT,
      attachments: [{ ...ANNOUNCEMENT_FILE, downloadUrl: 'https://files.example.test/signed' }],
    },
  },
} as const;
