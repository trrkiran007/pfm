import { boolean, customType, integer, pgSchema, text, timestamp, uuid } from 'drizzle-orm/pg-core';

/** Drizzle mapping of the `identity` schema. Migration 0005 is authoritative. */
export const identity = pgSchema('identity');

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' });

export const user = identity.table('user', {
  id: uuid('id').primaryKey(),
  email: text('email'),
  mobile: text('mobile'),
  emailVerifiedAt: ts('email_verified_at'),
  mobileVerifiedAt: ts('mobile_verified_at'),
  passwordHash: text('password_hash'),
  displayName: text('display_name'),
  status: text('status').notNull(),
  failedLoginCount: integer('failed_login_count').notNull(),
  failedLoginWindowStart: ts('failed_login_window_start'),
  lockedUntil: ts('locked_until'),
  mfaEnabled: boolean('mfa_enabled').notNull(),
  mfaSecretEnc: bytea('mfa_secret_enc'),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  deletedAt: ts('deleted_at'),
  version: integer('version').notNull(),
});

export const platformAdmin = identity.table('platform_admin', {
  userId: uuid('user_id').primaryKey(),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export const otpChallenge = identity.table('otp_challenge', {
  id: uuid('id').primaryKey(),
  identifierHash: text('identifier_hash').notNull(),
  purpose: text('purpose').notNull(),
  codeHash: text('code_hash').notNull(),
  expiresAt: ts('expires_at').notNull(),
  attempts: integer('attempts').notNull(),
  consumedAt: ts('consumed_at'),
  createdAt: ts('created_at').notNull(),
});

export const device = identity.table('device', {
  id: uuid('id').primaryKey(),
  userId: uuid('user_id').notNull(),
  platform: text('platform').notNull(),
  appVersion: text('app_version'),
  name: text('name'),
  pushToken: text('push_token'),
  createdAt: ts('created_at').notNull(),
  lastSeenAt: ts('last_seen_at').notNull(),
  revokedAt: ts('revoked_at'),
});

export const session = identity.table('session', {
  id: uuid('id').primaryKey(),
  userId: uuid('user_id').notNull(),
  deviceId: uuid('device_id').notNull(),
  tenantId: uuid('tenant_id'),
  propertyId: uuid('property_id'),
  scope: text('scope').notNull(),
  status: text('status').notNull(),
  revokedReason: text('revoked_reason'),
  createdAt: ts('created_at').notNull(),
  lastUsedAt: ts('last_used_at').notNull(),
  expiresAt: ts('expires_at').notNull(),
  absoluteExpiresAt: ts('absolute_expires_at').notNull(),
});

export const refreshToken = identity.table('refresh_token', {
  hash: text('hash').primaryKey(),
  sessionId: uuid('session_id').notNull(),
  issuedAt: ts('issued_at').notNull(),
  rotatedAt: ts('rotated_at'),
});

export const invitationToken = identity.table('invitation_token', {
  tokenHash: text('token_hash').primaryKey(),
  invitationId: uuid('invitation_id').notNull(),
  tenantId: uuid('tenant_id').notNull(),
});

/** R68 (migration 0147): one row per invitation issuance (created, shared) or refusal, counted against the hourly limits. */
export const invitationIssuance = identity.table('invitation_issuance', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  invitationId: uuid('invitation_id'),
  issuedBy: uuid('issued_by'),
  kind: text('kind').notNull(),
  issuedAt: ts('issued_at').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
  deletedAt: ts('deleted_at'),
  version: integer('version').notNull().default(1),
});

export const roleAssignment = identity.table('role_assignment', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  userId: uuid('user_id').notNull(),
  role: text('role').notNull(),
  propertyId: uuid('property_id'),
  status: text('status').notNull(),
  grantedBy: uuid('granted_by'),
  createdAt: ts('created_at').notNull().defaultNow(),
  revokedAt: ts('revoked_at'),
  revokedBy: uuid('revoked_by'),
});

export const invitation = identity.table('invitation', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  targetKind: text('target_kind').notNull(),
  targetValue: text('target_value').notNull(),
  role: text('role').notNull(),
  propertyIds: uuid('property_ids').array().notNull(),
  status: text('status').notNull(),
  expiresAt: ts('expires_at').notNull(),
  invitedBy: uuid('invited_by'),
  acceptedBy: uuid('accepted_by'),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  version: integer('version').notNull(),
  /** M6: the residency request event this invitation answers (migration 0021). */
  sourceEventId: uuid('source_event_id'),
  /** M6: set once the invitation has been delivered (migration 0021). */
  sentAt: ts('sent_at'),
  /** R34: `awaiting_in_person` (nothing sent) or `shared_in_person` (a fresh token shared by staff); migration 0128. */
  deliveryStatus: text('delivery_status'),
  /** OQ-398 (R36): the member mobile kept with an email invitation, attached to the accepting user; migration 0133. */
  memberMobile: text('member_mobile'),
});
