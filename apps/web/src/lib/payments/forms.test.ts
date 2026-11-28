import { describe, expect, it } from 'vitest';
import {
  afterSettingsAnswer,
  allocationTiming,
  credentialBody,
  offlineBody,
  payAmountOf,
  previewQuery,
  reasonOf,
  settingsDraftOf,
  settingsPatch,
  type OfflineDraft,
} from './forms';

const ACCOUNT = '0196f4e0-7777-7fff-8aaa-000000000020';
const blank: OfflineDraft = {
  accountId: ACCOUNT,
  mode: 'cash',
  amount: '1,180.00',
  paymentDate: '2026-11-26',
  reference: '',
  bankName: '',
  chequeNumber: '',
  chequeDate: '',
  instrumentKey: null,
};

/** API-04: the forms only shape what the user typed; amounts, allocations and every rule are the server's. */
describe('PAY-04 the record offline payment form', () => {
  it('BR-MNY-01: the amount typed in rupees is sent as integer paise; cash sends no cheque or bank field', () => {
    expect(offlineBody(blank)).toEqual({
      ok: true,
      body: { accountId: ACCOUNT, mode: 'cash', amountMinor: 118000, paymentDate: '2026-11-26' },
    });
  });

  it('PAY-04: a reference and a bank are sent when given; the instrument key when one was uploaded', () => {
    const r = offlineBody({
      ...blank,
      mode: 'upi',
      reference: ' UTR-1 ',
      bankName: 'Synthetic Bank',
      instrumentKey: 'k',
    });
    expect(r).toEqual({
      ok: true,
      body: {
        accountId: ACCOUNT,
        mode: 'upi',
        amountMinor: 118000,
        paymentDate: '2026-11-26',
        reference: 'UTR-1',
        bankName: 'Synthetic Bank',
        instrumentUploadKey: 'k',
      },
    });
  });

  it('PAY-04: a cheque needs its number, its date and its bank; other modes never send cheque fields', () => {
    expect(offlineBody({ ...blank, mode: 'cheque' })).toEqual({
      ok: false,
      errors: ['payments.form.chequeNumberRequired', 'payments.form.chequeDateRequired', 'payments.form.bankRequired'],
    });
    expect(
      offlineBody({ ...blank, mode: 'cheque', chequeNumber: '000123', chequeDate: '2026-11-25', bankName: 'Bank' }),
    ).toMatchObject({ ok: true, body: { chequeNumber: '000123', chequeDate: '2026-11-25', bankName: 'Bank' } });
    expect(offlineBody({ ...blank, chequeNumber: '000123', chequeDate: '2026-11-25' })).toMatchObject({ ok: true });
    const cash = offlineBody({ ...blank, chequeNumber: '000123', chequeDate: '2026-11-25' });
    expect(cash.ok && 'chequeNumber' in cash.body).toBe(false);
  });

  it('PAY-04: an account, a valid amount and a date are needed before anything is sent', () => {
    expect(offlineBody({ ...blank, accountId: '', amount: 'abc', paymentDate: '2026-02-30' })).toEqual({
      ok: false,
      errors: ['payments.form.accountRequired', 'payments.form.invalidAmount', 'payments.form.invalidDate'],
    });
    expect(offlineBody({ ...blank, amount: '0' })).toMatchObject({
      ok: false,
      errors: ['payments.form.invalidAmount'],
    });
  });
});

describe('PAY-02 / BR-PAY-01 the consumer amount', () => {
  it('BR-PAY-01: blank pays the open total (the server decides it); a typed amount is paise; the server bounds it', () => {
    expect(payAmountOf('')).toEqual({ ok: true, amountMinor: undefined });
    expect(payAmountOf(' 472.00 ')).toEqual({ ok: true, amountMinor: 47200 });
    expect(payAmountOf('1.234')).toEqual({ ok: false });
    expect(payAmountOf('0')).toEqual({ ok: false });
  });
});

describe('OQ-07 / PAY-05 / PAY-07 reasons', () => {
  it('a reason is trimmed and 1 to 500 characters', () => {
    expect(reasonOf('  Funds insufficient ')).toBe('Funds insufficient');
    expect(reasonOf('   ')).toBeNull();
    expect(reasonOf('x'.repeat(501))).toBeNull();
    expect(reasonOf('x'.repeat(500))).toHaveLength(500);
  });
});

describe('PAY-02 / BR-PAY-06 / BR-PAY-07 / OQ-150 payment settings', () => {
  const current = {
    partialPaymentsEnabled: false,
    partialMinimumMinor: null,
    creditOnReceipt: false,
    frontDeskCashLimitMinor: 2000000,
    backdateLimitDays: 30,
    bounceChargeHeadId: null,
    bounceChargeMinor: null,
    onlineOrderValidityMinutes: 1440,
    version: 7,
  };

  it('the draft shows rupees for the paise settings; the patch sends paise and the version as last read', () => {
    const draft = settingsDraftOf(current);
    expect(draft).toMatchObject({ frontDeskCashLimit: '20000.00', partialMinimum: '', bounceCharge: '' });
    expect(settingsPatch(current, { ...draft, partialPaymentsEnabled: true, partialMinimum: '100' })).toEqual({
      ok: true,
      body: {
        version: 7,
        partialPaymentsEnabled: true,
        partialMinimumMinor: 10000,
        creditOnReceipt: false,
        frontDeskCashLimitMinor: 2000000,
        backdateLimitDays: 30,
        bounceChargeHeadId: null,
        bounceChargeMinor: null,
        onlineOrderValidityMinutes: 1440,
      },
    });
    expect(settingsPatch(current, { ...draft, backdateLimitDays: 'x', frontDeskCashLimit: '-1' })).toEqual({
      ok: false,
      errors: ['payments.settings.invalidCashLimit', 'payments.settings.invalidWholeNumber'],
    });
  });

  it('slice 1 record: payment and billing settings share one version, so a 409 refetches both forms; a saved answer refetches the billing form', () => {
    expect(afterSettingsAnswer({ error: { code: 'VERSION_CONFLICT' } })).toBe('refetch-both');
    expect(afterSettingsAnswer(null)).toBe('refetch-other');
    expect(afterSettingsAnswer({ error: { code: 'VALIDATION_FAILED' } })).toBe('show-error');
  });
});

describe('PAY-08 / BR-PAY-09 the write-only credential form', () => {
  it('PAY-08: the three values are sent as typed; any blank one stops the form (the server checks the rest)', () => {
    expect(credentialBody({ keyId: ' rzp_test_X ', keySecret: 's1', webhookSecret: 's2' })).toEqual({
      ok: true,
      body: { keyId: 'rzp_test_X', keySecret: 's1', webhookSecret: 's2' },
    });
    expect(credentialBody({ keyId: '', keySecret: '', webhookSecret: 's' })).toEqual({
      ok: false,
      errors: ['payments.credential.keyIdRequired', 'payments.credential.keySecretRequired'],
    });
  });
});

describe('PAY-06 / BR-PAY-06 / BR-PAY-07 the record screen preview (architect m5)', () => {
  it('PAY-06: the preview names the account, the amount, the mode and the date, so the server can say whether approval is needed', () => {
    const checked = offlineBody(blank);
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    expect(previewQuery(checked.body)).toEqual({
      accountId: ACCOUNT,
      amountMinor: 118000,
      mode: 'cash',
      paymentDate: '2026-11-26',
    });
  });

  it('BR-PAY-07 / OQ-07: the allocation is labelled "on confirmation" when the server names an approval; at once when it names none', () => {
    expect(allocationTiming(['cash_limit'])).toBe('on_confirmation');
    expect(allocationTiming(['backdate'])).toBe('on_confirmation');
    expect(allocationTiming([])).toBe('now');
    expect(allocationTiming(null)).toBe('unknown');
    expect(allocationTiming(undefined)).toBe('unknown');
  });
});
