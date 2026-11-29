/**
 * I5 slice 8: role checks for showing payment controls. Convenience only (UI hiding is not a control, BR-ACC-01): the server
 * authorises every request. Mirrors the shared-kernel permission matrix (payment, payment.reversal, receipt, collections,
 * payment_settings, billing_setup) and the rulings OQ-07, OQ-73, OQ-105, OQ-110 and OQ-168.
 */
type Role = 'TENANT_ADMIN' | 'PROPERTY_MANAGER' | 'ACCOUNTANT' | 'FRONT_DESK' | 'AUDITOR' | 'CONSUMER';

const has = (roles: readonly string[], ...wanted: Role[]) => wanted.some((r) => roles.includes(r));
const STAFF: Role[] = ['TENANT_ADMIN', 'PROPERTY_MANAGER', 'ACCOUNTANT', 'FRONT_DESK', 'AUDITOR'];

/** PAY-04 / OQ-105: who records an offline payment (front desk records cash only). */
export const canRecordPayments = (roles: readonly string[]) =>
  has(roles, 'TENANT_ADMIN', 'PROPERTY_MANAGER', 'ACCOUNTANT', 'FRONT_DESK');
/** OQ-105: front desk without another recording role records cash only. */
export const recordsCashOnly = (roles: readonly string[]) =>
  has(roles, 'FRONT_DESK') && !has(roles, 'TENANT_ADMIN', 'PROPERTY_MANAGER', 'ACCOUNTANT');
/** BR-ACC-01: payment:read. */
export const canReadPayments = (roles: readonly string[]) =>
  has(roles, 'TENANT_ADMIN', 'PROPERTY_MANAGER', 'ACCOUNTANT', 'AUDITOR');
/** BR-PAY-06 / BR-PAY-07 / PAY-05: payment:update (confirm, reject, cheque steps); the server decides each approval kind. */
export const canDecidePayments = (roles: readonly string[]) =>
  has(roles, 'TENANT_ADMIN', 'PROPERTY_MANAGER', 'ACCOUNTANT');
/** PAY-07 / OQ-07: a reversal is requested by the accountant or the tenant admin. */
export const canRequestReversal = (roles: readonly string[]) => has(roles, 'TENANT_ADMIN', 'ACCOUNTANT');
/** PAY-07 / OQ-07: a reversal is approved or rejected by the property manager or the tenant admin. */
export const canDecideReversal = (roles: readonly string[]) => has(roles, 'TENANT_ADMIN', 'PROPERTY_MANAGER');
/** OQ-07: never by its requester, and only while it waits. */
export const mayDecideReversal = (
  roles: readonly string[],
  userId: string,
  request: { readonly state: string; readonly requestedBy: string },
) => canDecideReversal(roles) && request.state === 'pending' && request.requestedBy !== userId;
/** RCT-01: receipt:read. */
export const canReadReceipts = (roles: readonly string[]) => has(roles, ...STAFF);
/** I5 slice 9 fix (RCT-07, owner ruling R3): receipt.copy:create, the staff roles that act on receipts (not the auditor). */
export const canCopyReceipts = (roles: readonly string[]) =>
  has(roles, 'TENANT_ADMIN', 'PROPERTY_MANAGER', 'ACCOUNTANT', 'FRONT_DESK');
/** PAY-10 / OQ-168: the daily collections (front desk its own bucket, decided by the server). */
export const canReadCollections = (roles: readonly string[]) => has(roles, ...STAFF);
/** OQ-110: payment_settings. */
export const canReadPaymentSettings = (roles: readonly string[]) =>
  has(roles, 'TENANT_ADMIN', 'PROPERTY_MANAGER', 'ACCOUNTANT', 'AUDITOR');
export const canEditPaymentSettings = (roles: readonly string[]) => has(roles, 'TENANT_ADMIN', 'PROPERTY_MANAGER');
/** PAY-08 / OQ-73: the gateway credential is written by the tenant admin only. */
export const canEditGatewayCredential = (roles: readonly string[]) => has(roles, 'TENANT_ADMIN');
/** RCT-04: the document template is billing_setup (read: managers and auditor; write: tenant admin and accountant). */
export const canReadDocumentTemplate = (roles: readonly string[]) =>
  has(roles, 'TENANT_ADMIN', 'PROPERTY_MANAGER', 'ACCOUNTANT', 'AUDITOR');
export const canEditDocumentTemplate = (roles: readonly string[]) => has(roles, 'TENANT_ADMIN', 'ACCOUNTANT');
/** Any payment screen at all (the navigation entry). */
export const canUsePayments = (roles: readonly string[]) =>
  canReadPayments(roles) || canRecordPayments(roles) || canReadReceipts(roles) || canReadCollections(roles);
/** PAY-01: the consumer pays their own invoices online. */
export const canPayOnline = (roles: readonly string[]) => has(roles, 'CONSUMER');
