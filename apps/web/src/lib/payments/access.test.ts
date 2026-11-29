import { describe, expect, it } from 'vitest';
import {
  canDecidePayments,
  canDecideReversal,
  canEditDocumentTemplate,
  canEditGatewayCredential,
  canEditPaymentSettings,
  canPayOnline,
  canReadCollections,
  canReadDocumentTemplate,
  canReadPaymentSettings,
  canReadPayments,
  canReadReceipts,
  canRecordPayments,
  canRequestReversal,
  canUsePayments,
  mayDecideReversal,
  recordsCashOnly,
} from './access';

/** Convenience only (UI hiding is not a control, BR-ACC-01): these mirror the permission matrix; the server decides. */
describe('PAY-04 / OQ-105 who records and reads payments', () => {
  it('PAY-04: the financial roles and front desk record; front desk records cash only (OQ-105)', () => {
    for (const r of ['TENANT_ADMIN', 'PROPERTY_MANAGER', 'ACCOUNTANT', 'FRONT_DESK'])
      expect(canRecordPayments([r])).toBe(true);
    expect(canRecordPayments(['AUDITOR'])).toBe(false);
    expect(canRecordPayments(['CONSUMER'])).toBe(false);
    expect(recordsCashOnly(['FRONT_DESK'])).toBe(true);
    expect(recordsCashOnly(['FRONT_DESK', 'ACCOUNTANT'])).toBe(false);
    expect(recordsCashOnly(['ACCOUNTANT'])).toBe(false);
  });

  it('BR-ACC-01: payments are read by the financial roles and the auditor, never front desk or the consumer', () => {
    for (const r of ['TENANT_ADMIN', 'PROPERTY_MANAGER', 'ACCOUNTANT', 'AUDITOR'])
      expect(canReadPayments([r])).toBe(true);
    expect(canReadPayments(['FRONT_DESK'])).toBe(false);
    expect(canReadPayments(['CONSUMER'])).toBe(false);
  });

  it('BR-PAY-06 / BR-PAY-07 / PAY-05: confirmations, rejections and cheque steps are shown to the deciding roles only', () => {
    for (const r of ['TENANT_ADMIN', 'PROPERTY_MANAGER', 'ACCOUNTANT']) expect(canDecidePayments([r])).toBe(true);
    for (const r of ['FRONT_DESK', 'AUDITOR', 'CONSUMER']) expect(canDecidePayments([r])).toBe(false);
  });

  it('RCT-01 / PAY-10 / OQ-168: every staff role reads receipts and the daily collections; the consumer neither', () => {
    for (const r of ['TENANT_ADMIN', 'PROPERTY_MANAGER', 'ACCOUNTANT', 'FRONT_DESK', 'AUDITOR']) {
      expect(canReadReceipts([r])).toBe(true);
      expect(canReadCollections([r])).toBe(true);
      expect(canUsePayments([r])).toBe(true);
    }
    expect(canReadReceipts(['CONSUMER'])).toBe(false);
    expect(canReadCollections(['CONSUMER'])).toBe(false);
    expect(canUsePayments(['CONSUMER'])).toBe(false);
  });
});

describe('PAY-07 / OQ-07 reversals', () => {
  const request = { state: 'pending' as const, requestedBy: 'u-requester' };

  it('PAY-07: the accountant and the tenant admin request; the property manager and the tenant admin approve', () => {
    expect(canRequestReversal(['ACCOUNTANT'])).toBe(true);
    expect(canRequestReversal(['TENANT_ADMIN'])).toBe(true);
    expect(canRequestReversal(['PROPERTY_MANAGER'])).toBe(false);
    expect(canDecideReversal(['PROPERTY_MANAGER'])).toBe(true);
    expect(canDecideReversal(['ACCOUNTANT'])).toBe(false);
  });

  it('OQ-07: the requester never sees approve or reject on their own request, nor anyone on a decided one', () => {
    expect(mayDecideReversal(['TENANT_ADMIN'], 'u-requester', request)).toBe(false);
    expect(mayDecideReversal(['TENANT_ADMIN'], 'u-other', request)).toBe(true);
    expect(mayDecideReversal(['PROPERTY_MANAGER'], 'u-other', { ...request, state: 'approved' })).toBe(false);
    expect(mayDecideReversal(['ACCOUNTANT'], 'u-other', request)).toBe(false);
  });
});

describe('PAY-08 / OQ-110 / RCT-04 settings, credential and template', () => {
  it('OQ-110: payment settings are changed by the tenant admin and the property manager, read by the accountant and the auditor', () => {
    expect(canEditPaymentSettings(['PROPERTY_MANAGER'])).toBe(true);
    expect(canEditPaymentSettings(['ACCOUNTANT'])).toBe(false);
    expect(canReadPaymentSettings(['ACCOUNTANT'])).toBe(true);
    expect(canReadPaymentSettings(['FRONT_DESK'])).toBe(false);
  });

  it('PAY-08 / OQ-73: only the tenant admin writes a gateway credential', () => {
    expect(canEditGatewayCredential(['TENANT_ADMIN'])).toBe(true);
    expect(canEditGatewayCredential(['ACCOUNTANT', 'PROPERTY_MANAGER'])).toBe(false);
  });

  it('RCT-04: the template is changed by the tenant admin and the accountant, read by the managers and the auditor', () => {
    expect(canEditDocumentTemplate(['ACCOUNTANT'])).toBe(true);
    expect(canEditDocumentTemplate(['PROPERTY_MANAGER'])).toBe(false);
    expect(canReadDocumentTemplate(['AUDITOR'])).toBe(true);
    expect(canReadDocumentTemplate(['FRONT_DESK'])).toBe(false);
  });

  it('PAY-01: a consumer pays online', () => {
    expect(canPayOnline(['CONSUMER'])).toBe(true);
    expect(canPayOnline(['ACCOUNTANT'])).toBe(false);
  });
});
