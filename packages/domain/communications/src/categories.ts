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
 * (every `payment_received` notice: receipts and the paid-meanwhile notice) and the OTP (a template key with no type).
 * Everything else is held. The quiet-hours step itself is slice 8.
 */
export interface QuietHoursBypass {
  readonly notificationTypes: readonly NotificationType[];
  readonly templateKeys: readonly string[];
}

export const DEFAULT_QUIET_HOURS_BYPASS: QuietHoursBypass = {
  notificationTypes: ['payment_received'],
  templateKeys: ['identity.otp'],
};

export function bypassesQuietHours(
  bypass: QuietHoursBypass,
  type: NotificationType | null,
  templateKey: string,
): boolean {
  return (type !== null && bypass.notificationTypes.includes(type)) || bypass.templateKeys.includes(templateKey);
}
