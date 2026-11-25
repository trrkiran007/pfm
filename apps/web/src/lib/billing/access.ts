/**
 * Role checks for showing billing controls. Convenience only (UI hiding is not a control): the server authorises every
 * request. Mirrors the permission matrix in shared-kernel (OQ-73 for the setup roles).
 */
export type Role = 'TENANT_ADMIN' | 'PROPERTY_MANAGER' | 'ACCOUNTANT' | 'FRONT_DESK' | 'AUDITOR' | 'CONSUMER';

const has = (roles: readonly string[], ...wanted: Role[]) => wanted.some((r) => roles.includes(r));

/** RWA-01 / OQ-73: the collecting entity is written by the tenant administrator only. */
export const canSetupEntity = (roles: readonly string[]) => has(roles, 'TENANT_ADMIN');

/** ADM-04 / OQ-73: number series and billing settings are written by the tenant administrator and the accountant. */
export const canManageSeries = (roles: readonly string[]) => has(roles, 'TENANT_ADMIN', 'ACCOUNTANT');
export const canManageBillingSettings = canManageSeries;

/** Billing setup is readable by the managers and the auditor. */
export const canReadBilling = (roles: readonly string[]) =>
  has(roles, 'TENANT_ADMIN', 'PROPERTY_MANAGER', 'ACCOUNTANT', 'AUDITOR');

/** BIL-01 to BIL-04: fee plans, charge heads and assignments are written by the financial roles. */
export const canManageCatalogue = (roles: readonly string[]) =>
  has(roles, 'TENANT_ADMIN', 'PROPERTY_MANAGER', 'ACCOUNTANT');

/** BIL-05 and BIL-08: runs, post, resume, discard, ad-hoc invoices and statement exports. */
export const canOperateRuns = (roles: readonly string[]) =>
  has(roles, 'TENANT_ADMIN', 'PROPERTY_MANAGER', 'ACCOUNTANT');

/** BIL-10: cancelling an invoice (the invoice delete permission). */
export const canCancelInvoices = (roles: readonly string[]) => has(roles, 'TENANT_ADMIN', 'ACCOUNTANT');

/** BIL-07, BIL-13: staff read of invoices and accounts. */
export const canReadInvoices = (roles: readonly string[]) =>
  has(roles, 'TENANT_ADMIN', 'PROPERTY_MANAGER', 'ACCOUNTANT', 'FRONT_DESK', 'AUDITOR');

/** Any billing screen at all (the navigation entry). */
export const canUseBilling = (roles: readonly string[]) => canReadBilling(roles) || canReadInvoices(roles);

/** BR-ACC-02 / OQ-94: the consumer's own dues, invoices and statement under /me (the server decides every read). */
export const canUseConsumerBilling = (roles: readonly string[]) => has(roles, 'CONSUMER');
