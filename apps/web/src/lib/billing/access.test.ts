import { describe, expect, it } from 'vitest';
import {
  canCancelInvoices,
  canUseConsumerBilling,
  canManageBillingSettings,
  canManageCatalogue,
  canManageSeries,
  canOperateRuns,
  canReadBilling,
  canReadInvoices,
  canSetupEntity,
} from './access';

describe('RWA-01 collecting entity writes', () => {
  it('RWA-01: only the tenant administrator sets up a collecting entity (OQ-73)', () => {
    expect(canSetupEntity(['TENANT_ADMIN'])).toBe(true);
    expect(canSetupEntity(['ACCOUNTANT', 'PROPERTY_MANAGER'])).toBe(false);
  });
});

describe('ADM-04 number series and billing settings', () => {
  it('ADM-04: series are managed by the tenant administrator and the accountant (OQ-73)', () => {
    expect(canManageSeries(['ACCOUNTANT'])).toBe(true);
    expect(canManageSeries(['PROPERTY_MANAGER'])).toBe(false);
    expect(canManageBillingSettings(['TENANT_ADMIN'])).toBe(true);
    expect(canManageBillingSettings(['AUDITOR'])).toBe(false);
  });

  it('ADM-04: the property manager and the auditor may read billing setup', () => {
    expect(canReadBilling(['PROPERTY_MANAGER'])).toBe(true);
    expect(canReadBilling(['AUDITOR'])).toBe(true);
    expect(canReadBilling(['FRONT_DESK'])).toBe(false);
  });
});

describe('BIL-02 and BIL-03 catalogue', () => {
  it('BIL-02: fee plans and charge heads are managed by the three financial roles only', () => {
    expect(canManageCatalogue(['TENANT_ADMIN', 'PROPERTY_MANAGER', 'ACCOUNTANT'])).toBe(true);
    expect(canManageCatalogue(['AUDITOR'])).toBe(false);
    expect(canManageCatalogue(['CONSUMER'])).toBe(false);
  });
});

describe('BIL-05 invoice runs and BIL-08 ad-hoc invoices', () => {
  it('BIL-05: runs and ad-hoc invoices are created by the financial staff roles', () => {
    expect(canOperateRuns(['ACCOUNTANT'])).toBe(true);
    expect(canOperateRuns(['FRONT_DESK'])).toBe(false);
  });

  it('BIL-10: cancelling an invoice is limited to the tenant administrator and the accountant', () => {
    expect(canCancelInvoices(['ACCOUNTANT'])).toBe(true);
    expect(canCancelInvoices(['PROPERTY_MANAGER'])).toBe(false);
  });

  it('BIL-07: invoices are readable by staff, never by a consumer through this console', () => {
    expect(canReadInvoices(['FRONT_DESK'])).toBe(true);
    expect(canReadInvoices(['CONSUMER'])).toBe(false);
  });
});

describe('BR-ACC-02 consumer billing screens', () => {
  it('BR-ACC-02: the consumer role opens the consumer billing screens; staff roles do not (the server decides every read)', () => {
    expect(canUseConsumerBilling(['CONSUMER'])).toBe(true);
    expect(canUseConsumerBilling(['ACCOUNTANT', 'PROPERTY_MANAGER'])).toBe(false);
    expect(canUseConsumerBilling([])).toBe(false);
  });
});
