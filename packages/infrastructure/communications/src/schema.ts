import {
  bigint,
  boolean,
  date,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

/**
 * Drizzle mapping of the `communications` schema (ADR-0018). Migration 0113 is authoritative. Slice 0 holds the context's own
 * outbox, inbox and idempotency tables (ADR-0006); templates, preferences, messages, reminders, announcements and usage arrive
 * with their slices.
 */
export const COMMUNICATIONS_SCHEMA = 'communications';
export const communications = pgSchema(COMMUNICATIONS_SCHEMA);

/** The tables of migration 0113, in creation order. */
export const COMMUNICATIONS_FOUNDATION_TABLES = ['outbox_event', 'inbox_event', 'idempotency_key'] as const;

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const outboxEvent = communications.table('outbox_event', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id'),
  type: text('type').notNull(),
  aggregateId: uuid('aggregate_id').notNull(),
  payload: jsonb('payload').notNull(),
  traceparent: text('traceparent'),
  occurredAt: ts('occurred_at').notNull(),
  publishedAt: ts('published_at'),
  attempts: integer('attempts').notNull().default(0),
  lastError: text('last_error'),
});

/** ADR-0006 inbox: a consumer's `(consumer, event id)` is recorded in the same transaction as its effect. */
export const inboxEvent = communications.table(
  'inbox_event',
  {
    consumer: text('consumer').notNull(),
    eventId: uuid('event_id').notNull(),
    tenantId: uuid('tenant_id').notNull(),
    processedAt: ts('processed_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.consumer, t.eventId] })],
);

export const idempotencyKey = communications.table(
  'idempotency_key',
  {
    tenantId: uuid('tenant_id').notNull(),
    key: text('key').notNull(),
    requestHash: text('request_hash').notNull(),
    statusCode: integer('status_code'),
    response: jsonb('response'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.key] })],
);

/** I7 slice 1: the tables of migration 0115, in creation order. */
export const COMMUNICATIONS_TEMPLATE_TABLES = ['whatsapp_template', 'notification_template'] as const;

const common = {
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
  deletedAt: ts('deleted_at'),
  version: integer('version').notNull().default(1),
};

/** COM-15 / OQ-334: a catalogue key mapped to the provider's approved template; platform rows (tenant NULL) in MVP. */
export const whatsappTemplate = communications.table('whatsapp_template', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id'),
  templateKey: text('template_key').notNull(),
  provider: text('provider').notNull().default('touchbaze'),
  providerTemplateName: text('provider_template_name').notNull(),
  language: text('language').notNull().default('en'),
  variables: text('variables').array().notNull().default([]),
  bodyPreview: text('body_preview').notNull(),
  approvalStatus: text('approval_status').notNull().default('pending'),
  statusSyncedAt: ts('status_synced_at'),
  ...common,
});

/** I7 slice 1 fix (R7 / OQ-349): the tables of migration 0116. */
export const COMMUNICATIONS_REVISION_TABLES = ['notification_template_revision'] as const;

/** COM-05: platform defaults (tenant and property NULL) and per-property overrides; DLT columns are R1 shape (OQ-319). */
export const notificationTemplate = communications.table('notification_template', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id'),
  propertyId: uuid('property_id'),
  templateKey: text('template_key').notNull(),
  channel: text('channel').notNull(),
  language: text('language').notNull().default('en'),
  subject: text('subject'),
  body: text('body'),
  whatsappTemplateId: uuid('whatsapp_template_id'),
  dltTemplateId: text('dlt_template_id'),
  dltStatus: text('dlt_status'),
  ...common,
});

/** OQ-349: one append-only revision per template change (0116); ps_app never updates or deletes one. */
export const notificationTemplateRevision = communications.table('notification_template_revision', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id'),
  propertyId: uuid('property_id'),
  templateId: uuid('template_id').notNull(),
  templateVersion: integer('template_version').notNull(),
  templateKey: text('template_key').notNull(),
  channel: text('channel').notNull(),
  language: text('language').notNull(),
  subject: text('subject'),
  body: text('body'),
  whatsappTemplateId: uuid('whatsapp_template_id'),
  change: text('change').notNull(),
  ...common,
});

/** I7 slice 2 (COM-06, COM-08, NFR-10): the tables of migration 0118, in creation order. */
export const COMMUNICATIONS_PREFERENCE_TABLES = [
  'property_channel_setting',
  'notification_preference',
  'channel_consent',
] as const;

/** COM-08: the channels one property enables (within the plan; in-app always). */
export const propertyChannelSetting = communications.table('property_channel_setting', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id').notNull(),
  enabledChannels: text('enabled_channels').array().notNull(),
  /** I7 slice 8 (COM-09, migration 0143): the property's quiet hours, default 22:00 to 07:00 off. */
  quietHoursEnabled: boolean('quiet_hours_enabled').notNull().default(false),
  quietHoursStart: text('quiet_hours_start').notNull().default('22:00'),
  quietHoursEnd: text('quiet_hours_end').notNull().default('07:00'),
  ...common,
});

/** COM-06 / OQ-324 / OQ-329: one row per recipient (member or user), notification type and channel. */
export const notificationPreference = communications.table('notification_preference', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id'),
  recipientKind: text('recipient_kind').notNull(),
  recipientId: uuid('recipient_id').notNull(),
  notificationType: text('notification_type').notNull(),
  channel: text('channel').notNull(),
  enabled: boolean('enabled').notNull(),
  mirroredMemberVersion: integer('mirrored_member_version'),
  directEditedAt: ts('direct_edited_at'),
  ...common,
});

/** NFR-10 / OQ-330: append-only WhatsApp consent (who, when, source); ps_app never updates or deletes one. */
export const channelConsent = communications.table('channel_consent', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id'),
  recipientKind: text('recipient_kind').notNull(),
  recipientId: uuid('recipient_id').notNull(),
  channel: text('channel').notNull(),
  action: text('action').notNull(),
  consentedAt: ts('consented_at').notNull(),
  source: text('source').notNull(),
  ...common,
});

/** I7 slice 2 (BR-COM-06, OQ-336): the tables of migration 0119, in creation order. */
export const COMMUNICATIONS_USAGE_TABLES = ['usage_counter', 'usage_alert'] as const;

/** BR-COM-06: accepted external messages per tenant, Asia/Kolkata month and channel (in-app never counted). */
export const usageCounter = communications.table('usage_counter', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  usageMonth: text('usage_month').notNull(),
  channel: text('channel').notNull(),
  count: bigint('count', { mode: 'number' }).notNull().default(0),
  ...common,
});

/** BR-COM-06: the one alert marker of a tenant and month (append-only). */
export const usageAlert = communications.table('usage_alert', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  usageMonth: text('usage_month').notNull(),
  limitCount: bigint('limit_count', { mode: 'number' }).notNull(),
  totalAtAlert: bigint('total_at_alert', { mode: 'number' }).notNull(),
  alertedAt: ts('alerted_at').notNull(),
  ...common,
});

/** I7 slice 3 (COM-01, COM-07, BR-COM-02, BR-COM-04): the tables of migration 0122, in creation order. */
export const COMMUNICATIONS_MESSAGE_TABLES = ['notification', 'message', 'message_event', 'in_app_item'] as const;

/** One notice to one person, with every channel decision (append-only). */
export const notification = communications.table('notification', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id'),
  sourceEventId: text('source_event_id').notNull(),
  sourceType: text('source_type').notNull(),
  templateKey: text('template_key').notNull(),
  notificationType: text('notification_type'),
  recipientKey: text('recipient_key').notNull(),
  unitId: uuid('unit_id'),
  data: jsonb('data').notNull(),
  decisions: jsonb('decisions').notNull(),
  ...common,
});

/** One external channel of one notification; queued until a dispatcher claims it under its lease (ADR-0018). */
export const message = communications.table('message', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id'),
  notificationId: uuid('notification_id').notNull(),
  sourceEventId: text('source_event_id').notNull(),
  recipientKind: text('recipient_kind').notNull(),
  recipientId: uuid('recipient_id').notNull(),
  channel: text('channel').notNull(),
  templateKey: text('template_key').notNull(),
  notificationType: text('notification_type'),
  unitId: uuid('unit_id'),
  data: jsonb('data').notNull(),
  status: text('status').notNull(),
  attempts: integer('attempts').notNull(),
  notBefore: ts('not_before'),
  claimedUntil: ts('claimed_until'),
  providerMessageId: text('provider_message_id'),
  maskedDestination: text('masked_destination'),
  failureCode: text('failure_code'),
  /** I7 slice 8 (COM-09, migration 0144): `quiet_hours` while not_before is a quiet-hours hold. */
  heldFor: text('held_for'),
  ...common,
});

/** The append-only status history of a message (codes only). */
export const messageEvent = communications.table('message_event', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id'),
  messageId: uuid('message_id').notNull(),
  fromStatus: text('from_status'),
  toStatus: text('to_status').notNull(),
  code: text('code'),
  at: ts('at').notNull(),
  ...common,
});

/** COM-01: an in-app centre item, rendered on read from its template revision. */
export const inAppItem = communications.table('in_app_item', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id'),
  notificationId: uuid('notification_id').notNull(),
  sourceEventId: text('source_event_id').notNull(),
  recipientKind: text('recipient_kind').notNull(),
  recipientId: uuid('recipient_id').notNull(),
  templateKey: text('template_key').notNull(),
  notificationType: text('notification_type'),
  templateRevisionId: uuid('template_revision_id'),
  unitId: uuid('unit_id'),
  data: jsonb('data').notNull(),
  readAt: ts('read_at'),
  ...common,
});

/** I7 slice 6 (COM-03, BR-COM-02): the tables of migration 0135, in creation order. */
export const COMMUNICATIONS_REMINDER_TABLES = ['notification_rule', 'reminder_run', 'reminder_occurrence'] as const;

/** COM-03: the dues reminder schedule; the platform default (tenant and property NULL, the stored BRD schedule) or a property's own. */
export const notificationRule = communications.table('notification_rule', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id'),
  propertyId: uuid('property_id'),
  kind: text('kind').notNull(),
  offsetsDays: integer('offsets_days').array().notNull(),
  sendTimeMinutes: integer('send_time_minutes').notNull(),
  channels: text('channels').array().notNull(),
  enabled: boolean('enabled').notNull().default(true),
  ...common,
});

/** COM-03: one run per property and local date (the guard of every replica and tick). */
export const reminderRun = communications.table('reminder_run', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id').notNull(),
  localDate: date('local_date', { mode: 'string' }).notNull(),
  ruleId: uuid('rule_id').notNull(),
  ruleVersion: integer('rule_version').notNull(),
  openedAt: ts('opened_at').notNull(),
  occurrences: integer('occurrences'),
  /** Migration 0137 (R40 / R43): run, missed, disabled or module_disabled. */
  outcome: text('outcome').notNull().default('run'),
  ...common,
});

/** BR-COM-02: one reminder per invoice and offset (append-only), linked to its notice by the source key. */
export const reminderOccurrence = communications.table('reminder_occurrence', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id').notNull(),
  runId: uuid('run_id').notNull(),
  invoiceId: uuid('invoice_id').notNull(),
  offsetDays: integer('offset_days').notNull(),
  dueDate: date('due_date', { mode: 'string' }).notNull(),
  memberId: uuid('member_id').notNull(),
  sourceKey: text('source_key').notNull(),
  ...common,
});

/** I7 slice 7 (COM-04, BR-COM-02, OQ-326): the tables of migration 0138, in creation order. */
export const COMMUNICATIONS_ANNOUNCEMENT_TABLES = [
  'announcement',
  'announcement_attachment',
  'announcement_recipient',
] as const;

/** COM-04: the property's announcement (OQ-335 machine; never deleted). */
export const announcement = communications.table('announcement', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id').notNull(),
  title: text('title').notNull(),
  body: text('body').notNull(),
  audience: jsonb('audience').notNull(),
  channels: text('channels').array().notNull(),
  status: text('status').notNull().default('draft'),
  scheduledAt: ts('scheduled_at'),
  sendStartedAt: ts('send_started_at'),
  sentAt: ts('sent_at'),
  cancelledAt: ts('cancelled_at'),
  recipientsResolvedAt: ts('recipients_resolved_at'),
  recipientCount: integer('recipient_count'),
  /** R47 (migration 0139): why the system cancelled it at fire time. */
  cancelReason: text('cancel_reason'),
  /** R50 M3 (migration 0139): resumes of a stopped fan-out. */
  resumeCount: integer('resume_count').notNull().default(0),
  ...common,
});

/** OQ-326: one file of an announcement (UUID storage key), counted once confirmed. */
export const announcementAttachment = communications.table('announcement_attachment', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id').notNull(),
  announcementId: uuid('announcement_id').notNull(),
  storageKey: text('storage_key').notNull(),
  fileName: text('file_name').notNull(),
  contentType: text('content_type').notNull(),
  sizeBytes: integer('size_bytes').notNull(),
  confirmedAt: ts('confirmed_at'),
  /** R50 M1 (migration 0139): an upload request never confirmed within 24 hours. */
  expiredAt: ts('expired_at'),
  ...common,
});

/** BR-COM-02: one recipient per (announcement, member); `notified_at` is the fan-out's resume point. */
export const announcementRecipient = communications.table('announcement_recipient', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id').notNull(),
  announcementId: uuid('announcement_id').notNull(),
  memberId: uuid('member_id').notNull(),
  notifiedAt: ts('notified_at'),
  ...common,
});

/** I7 slice 8 (COM-09, OQ-325): the table of migration 0143. */
export const COMMUNICATIONS_QUIET_HOURS_TABLES = ['quiet_hours_bypass'] as const;

/** OQ-325: what sends at once inside quiet hours (platform rows, tenant NULL; one type or one template key per row). */
export const quietHoursBypass = communications.table('quiet_hours_bypass', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id'),
  propertyId: uuid('property_id'),
  notificationType: text('notification_type'),
  templateKey: text('template_key'),
  ...common,
});
