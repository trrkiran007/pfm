/**
 * I5 slice 8 (PAY-02, PAY-04, PAY-07, PAY-08, BR-PAY-06, BR-PAY-07, OQ-150, API-04): the payment forms. Pure: they shape what the
 * user typed (rupees to integer paise, trimmed text) and catch only what cannot be sent; every money, allocation and approval
 * rule is the server's, and its answer is shown as it comes.
 */
import type { paths } from '@propsquare/contracts/client';
import { errorCodeOf } from '../errors';
import { isIsoDay } from '../billing/query';
import { parseRupeesToPaise } from '../money';

type RecordBody = NonNullable<
  paths['/api/v1/properties/{propertyId}/payments/offline']['post']['requestBody']
>['content']['application/json'];
type SettingsPatchBody = NonNullable<
  paths['/api/v1/properties/{propertyId}/payment-settings']['patch']['requestBody']
>['content']['application/json'];
type CredentialBody = NonNullable<
  paths['/api/v1/properties/{propertyId}/collecting-entities/{entityId}/gateway-credential']['put']['requestBody']
>['content']['application/json'];

export type OfflineMode = 'cash' | 'cheque' | 'bank_transfer' | 'upi' | 'demand_draft';

export interface OfflineDraft {
  accountId: string;
  mode: OfflineMode;
  amount: string;
  paymentDate: string;
  reference: string;
  bankName: string;
  chequeNumber: string;
  chequeDate: string;
  instrumentKey: string | null;
}

export type Checked<B> = { readonly ok: true; readonly body: B } | { readonly ok: false; readonly errors: string[] };

/** A positive amount typed in rupees as integer paise, or null (BR-MNY-01: digits only, at most ten). */
function positivePaise(text: string): number | null {
  const paise = parseRupeesToPaise(text);
  if (paise === null || !/[1-9]/.test(paise)) return null;
  return Number(paise);
}

/** PAY-04: the body of an offline payment; a cheque carries its number, date and bank (PAY-05). */
export function offlineBody(d: OfflineDraft): Checked<RecordBody> {
  const errors: string[] = [];
  if (!d.accountId) errors.push('payments.form.accountRequired');
  const amountMinor = positivePaise(d.amount);
  if (amountMinor === null) errors.push('payments.form.invalidAmount');
  if (!isIsoDay(d.paymentDate)) errors.push('payments.form.invalidDate');
  const cheque = d.mode === 'cheque';
  if (cheque) {
    if (!d.chequeNumber.trim()) errors.push('payments.form.chequeNumberRequired');
    if (!isIsoDay(d.chequeDate)) errors.push('payments.form.chequeDateRequired');
    if (!d.bankName.trim()) errors.push('payments.form.bankRequired');
  }
  if (errors.length > 0 || amountMinor === null) return { ok: false, errors };
  const body: RecordBody = { accountId: d.accountId, mode: d.mode, amountMinor, paymentDate: d.paymentDate };
  if (d.reference.trim()) body.reference = d.reference.trim();
  if (d.bankName.trim()) body.bankName = d.bankName.trim();
  if (cheque) {
    body.chequeNumber = d.chequeNumber.trim();
    body.chequeDate = d.chequeDate;
  }
  if (d.instrumentKey) body.instrumentUploadKey = d.instrumentKey;
  return { ok: true, body };
}

/**
 * PAY-06 / BR-PAY-06 / BR-PAY-07 (I5 slice 8 fix, architect m5): the preview query of a checked record body: the account and
 * amount, and the mode and date so the server can say whether the payment would wait for approval.
 */
export function previewQuery(body: RecordBody): {
  accountId: string;
  amountMinor: number;
  mode: RecordBody['mode'];
  paymentDate: string;
} {
  return { accountId: body.accountId, amountMinor: body.amountMinor, mode: body.mode, paymentDate: body.paymentDate };
}

/** Architect m5: the allocation takes effect on confirmation when the server names an approval; at once when it names none. */
export function allocationTiming(
  approvalsRequired: readonly string[] | null | undefined,
): 'on_confirmation' | 'now' | 'unknown' {
  if (!approvalsRequired) return 'unknown';
  return approvalsRequired.length > 0 ? 'on_confirmation' : 'now';
}

/** PAY-02 / BR-PAY-01: the consumer's amount; blank pays the open total (the server decides it and every bound). */
export function payAmountOf(text: string): { ok: true; amountMinor: number | undefined } | { ok: false } {
  if (!text.trim()) return { ok: true, amountMinor: undefined };
  const amountMinor = positivePaise(text);
  return amountMinor === null ? { ok: false } : { ok: true, amountMinor };
}

/** OQ-07 / PAY-05 / PAY-07: a reason, trimmed, 1 to 500 characters (as the server checks it). */
export function reasonOf(text: string): string | null {
  const reason = text.trim();
  return reason.length >= 1 && reason.length <= 500 ? reason : null;
}

export interface PaymentSettings {
  partialPaymentsEnabled: boolean;
  partialMinimumMinor: number | null;
  creditOnReceipt: boolean;
  frontDeskCashLimitMinor: number;
  backdateLimitDays: number;
  bounceChargeHeadId: string | null;
  bounceChargeMinor: number | null;
  onlineOrderValidityMinutes: number;
  version: number;
}

export interface SettingsDraft {
  partialPaymentsEnabled: boolean;
  partialMinimum: string;
  creditOnReceipt: boolean;
  frontDeskCashLimit: string;
  backdateLimitDays: string;
  bounceChargeHeadId: string;
  bounceCharge: string;
  onlineOrderValidityMinutes: string;
}

/** Integer paise as plain rupees for an input (`2000000` -> `20000.00`); digits only. */
export function paiseAsRupees(minor: number | null): string {
  if (minor === null) return '';
  const v = BigInt(minor);
  return `${v / 100n}.${(v % 100n).toString().padStart(2, '0')}`;
}

export function settingsDraftOf(s: PaymentSettings): SettingsDraft {
  return {
    partialPaymentsEnabled: s.partialPaymentsEnabled,
    partialMinimum: paiseAsRupees(s.partialMinimumMinor),
    creditOnReceipt: s.creditOnReceipt,
    frontDeskCashLimit: paiseAsRupees(s.frontDeskCashLimitMinor),
    backdateLimitDays: String(s.backdateLimitDays),
    bounceChargeHeadId: s.bounceChargeHeadId ?? '',
    bounceCharge: paiseAsRupees(s.bounceChargeMinor),
    onlineOrderValidityMinutes: String(s.onlineOrderValidityMinutes),
  };
}

const WHOLE = /^\d{1,6}$/;

/** The PATCH body at the version as last read; the server checks every range (OQ-08, OQ-105, OQ-106, OQ-150). */
export function settingsPatch(current: PaymentSettings, d: SettingsDraft): Checked<SettingsPatchBody> {
  const errors: string[] = [];
  const minimum = d.partialMinimum.trim() ? positivePaise(d.partialMinimum) : null;
  if (d.partialMinimum.trim() && minimum === null) errors.push('payments.settings.invalidMinimum');
  const cashText = parseRupeesToPaise(d.frontDeskCashLimit);
  if (cashText === null) errors.push('payments.settings.invalidCashLimit');
  if (!WHOLE.test(d.backdateLimitDays.trim()) || !WHOLE.test(d.onlineOrderValidityMinutes.trim()))
    errors.push('payments.settings.invalidWholeNumber');
  const bounce = d.bounceCharge.trim() ? positivePaise(d.bounceCharge) : null;
  if (d.bounceCharge.trim() && bounce === null) errors.push('payments.settings.invalidBounceCharge');
  if (errors.length > 0 || cashText === null) return { ok: false, errors };
  return {
    ok: true,
    body: {
      version: current.version,
      partialPaymentsEnabled: d.partialPaymentsEnabled,
      partialMinimumMinor: minimum,
      creditOnReceipt: d.creditOnReceipt,
      frontDeskCashLimitMinor: Number(cashText),
      backdateLimitDays: Number(d.backdateLimitDays.trim()),
      bounceChargeHeadId: d.bounceChargeHeadId || null,
      bounceChargeMinor: bounce,
      onlineOrderValidityMinutes: Number(d.onlineOrderValidityMinutes.trim()),
    },
  };
}

/**
 * Slice 1 record: payment and billing settings share one version. A 409 refetches both forms (each holds the version); a save
 * refetches the other one, whose version has moved.
 */
export function afterSettingsAnswer(error: unknown): 'refetch-both' | 'refetch-other' | 'show-error' {
  if (error === null || error === undefined) return 'refetch-other';
  return errorCodeOf(error) === 'VERSION_CONFLICT' ? 'refetch-both' : 'show-error';
}

/** PAY-08: the write-only credential form; the values are sent once and never shown again (BR-PAY-09). */
export function credentialBody(d: {
  keyId: string;
  keySecret: string;
  webhookSecret: string;
}): Checked<CredentialBody> {
  const errors: string[] = [];
  if (!d.keyId.trim()) errors.push('payments.credential.keyIdRequired');
  if (!d.keySecret) errors.push('payments.credential.keySecretRequired');
  if (!d.webhookSecret) errors.push('payments.credential.webhookSecretRequired');
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, body: { keyId: d.keyId.trim(), keySecret: d.keySecret, webhookSecret: d.webhookSecret } };
}
