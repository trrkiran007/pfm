import { NotificationTypes, type NotificationType } from './notice-catalogue';

/**
 * BR-COM-05, COM-06 (I7.md "Policy"): every notification type carries a category as data. `financial` (invoice posted, payment
 * received) carries the COM-06 floor; `announcement` is the general notice of COM-04; `staff` notices go to staff only.
 */
export const NotificationCategories = ['transactional', 'financial', 'announcement', 'staff'] as const;
export type NotificationCategory = (typeof NotificationCategories)[number];

export const NOTIFICATION_TYPE_CATEGORY: Readonly<Record<NotificationType, NotificationCategory>> = {
  invitation: 'transactional',
  invoice_posted: 'financial',
  payment_received: 'financial',
  payment_failed: 'transactional',
  dues_reminder: 'transactional',
  booking_confirmed: 'transactional',
  booking_reminder: 'transactional',
  booking_cancelled: 'transactional',
  booking_money: 'transactional',
  approval_needed: 'staff',
  staff_operational: 'staff',
  announcement: 'announcement',
};

export const categoryOf = (type: NotificationType): NotificationCategory => NOTIFICATION_TYPE_CATEGORY[type];

export const isFinancialType = (type: NotificationType): boolean => categoryOf(type) === 'financial';

/** COM-06 / OQ-324: the types whose in-app channel cannot be turned off. */
export const FINANCIAL_TYPES: readonly NotificationType[] = NotificationTypes.filter(isFinancialType);

export const isNotificationType = (value: unknown): value is NotificationType =>
  typeof value === 'string' && (NotificationTypes as readonly string[]).includes(value);

/**
 * OQ-325 (BR-COM-05, COM-09): which notices are sent during quiet hours, stored as data rather than code: payment confirmations
 * (every `payment_received` notice: receipts and the paid-meanwhile notice), the OTP and (R53, OQ-448) the staff-initiated
 * invitation, both template keys with no type. Everything else is held.
 */
export interface QuietHoursBypass {
  readonly notificationTypes: readonly NotificationType[];
  readonly templateKeys: readonly string[];
}

/** The stored platform rows (migrations 0143 and 0145) in the order the reader returns them; the parity test keeps them equal. */
export const DEFAULT_QUIET_HOURS_BYPASS: QuietHoursBypass = {
  notificationTypes: ['payment_received'],
  templateKeys: ['identity.invitation', 'identity.otp'],
};

/**
 * R56 (BR-COM-05, section 7 of the BRD): the exemptions the rule itself names, payment confirmations and the OTP, are a fixed
 * floor: a stored list that lost its rows (or was never read) can only add to it, never take it away.
 */
export const QUIET_HOURS_BYPASS_FLOOR: QuietHoursBypass = {
  notificationTypes: ['payment_received'],
  templateKeys: ['identity.otp'],
};

const listed = (bypass: QuietHoursBypass, type: NotificationType | null, templateKey: string): boolean =>
  (type !== null && bypass.notificationTypes.includes(type)) || bypass.templateKeys.includes(templateKey);

export function bypassesQuietHours(
  bypass: QuietHoursBypass,
  type: NotificationType | null,
  templateKey: string,
): boolean {
  return listed(QUIET_HOURS_BYPASS_FLOOR, type, templateKey) || listed(bypass, type, templateKey);
}
