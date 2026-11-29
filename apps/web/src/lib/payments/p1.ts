/**
 * I5 slice 9 (PAY-09, PAY-11, RCT-07, Q-12, API-04): the helpers of the P1 screens. Pure. A P1 screen shows itself only while the
 * server serves its route (404 FEATURE_DISABLED is the flag-off answer). The fee form shapes what was typed (rupees to integer
 * paise, a percentage to basis points) and sends only the methods changed; the server validates every rule and computes every
 * fee. No money rule lives here.
 */
import type { ResponseOf } from '@propsquare/contracts/client';
import { isIsoDay } from '../billing/query';
import { errorCodeOf } from '../errors';
import { parseRupeesToPaise } from '../money';
import type { Checked } from './forms';

type FeeRules = ResponseOf<'/api/v1/properties/{propertyId}/payment-settings/convenience-fees', 'get'>;
type Quote = ResponseOf<'/api/v1/me/invoices/{invoiceId}/pay-quote', 'get'>;

export type FeeMethod = 'upi' | 'card' | 'netbanking' | 'wallet';
export const FEE_METHODS: readonly FeeMethod[] = ['upi', 'card', 'netbanking', 'wallet'];
type Rule = FeeRules['rules'][FeeMethod];

/** Q-12: the answer of a P1 route while its flag is off. */
export const isFeatureOff = (error: unknown): boolean => errorCodeOf(error) === 'FEATURE_DISABLED';

export interface FeeRuleDraft {
  bearer: 'property' | 'payer';
  fixed: string;
  percent: string;
}
export type FeeDraft = Record<FeeMethod, FeeRuleDraft>;

const twoDecimals = (n: number): string => `${Math.trunc(n / 100)}.${String(n % 100).padStart(2, '0')}`;

export function feeDraftOf(rules: FeeRules['rules']): FeeDraft {
  return Object.fromEntries(
    FEE_METHODS.map((m) => [
      m,
      { bearer: rules[m].bearer, fixed: twoDecimals(rules[m].fixedMinor), percent: twoDecimals(rules[m].percentBp) },
    ]),
  ) as FeeDraft;
}

/** A percentage with at most two decimals, 0 to 100, as basis points (1.5 -> 150), or null. */
export function percentToBp(text: string): number | null {
  const m = /^(\d{1,3})(?:\.(\d{1,2}))?$/.exec(text.trim());
  if (!m) return null;
  const bp = Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0'));
  return bp <= 10_000 ? bp : null;
}

/** PAY-09: the patch of the methods whose rule changed, at the version the form was read at (the server checks it). */
export function feeRulesPatch(
  current: FeeRules,
  draft: FeeDraft,
): Checked<{ version: number; rules: Partial<Record<FeeMethod, Rule>> }> {
  const errors = new Set<string>();
  const rules: Partial<Record<FeeMethod, Rule>> = {};
  for (const m of FEE_METHODS) {
    const d = draft[m];
    const fixed = parseRupeesToPaise(d.fixed);
    const bp = percentToBp(d.percent);
    if (fixed === null) errors.add('payments.fees.invalidFixed');
    if (bp === null) errors.add('payments.fees.invalidPercent');
    if (fixed === null || bp === null) continue;
    const next: Rule = { bearer: d.bearer, fixedMinor: Number(fixed), percentBp: bp };
    const was = current.rules[m];
    if (next.bearer !== was.bearer || next.fixedMinor !== was.fixedMinor || next.percentBp !== was.percentBp)
      rules[m] = next;
  }
  if (errors.size > 0) return { ok: false, errors: [...errors] };
  if (Object.keys(rules).length === 0) return { ok: false, errors: ['payments.fees.nothingChanged'] };
  return { ok: true, body: { version: current.version, rules } };
}

/** API-04: the server's fee and order amount for the method chosen, or null without a quote for it. */
export function quoteOf(
  quote: Quote | null,
  method: FeeMethod,
): { convenienceFeeMinor: number; orderAmountMinor: number } | null {
  const line = quote?.methods.find((x) => x.method === method);
  return line ? { convenienceFeeMinor: line.convenienceFeeMinor, orderAmountMinor: line.orderAmountMinor } : null;
}

export interface SettlementImportDraft {
  uploadKey: string | null;
  collectingEntityId: string;
  periodFrom: string;
  periodTo: string;
}

/** PAY-11: the import body (the server checks the key, the entity, the period and the file). */
export function settlementImportBody(
  d: SettlementImportDraft,
): Checked<{ uploadKey: string; collectingEntityId: string; periodFrom: string; periodTo: string }> {
  const errors: string[] = [];
  if (!d.uploadKey) errors.push('payments.settlements.fileRequired');
  if (!d.collectingEntityId) errors.push('payments.settlements.entityRequired');
  if (!isIsoDay(d.periodFrom) || !isIsoDay(d.periodTo)) errors.push('payments.form.invalidDate');
  if (errors.length > 0 || !d.uploadKey) return { ok: false, errors };
  return {
    ok: true,
    body: {
      uploadKey: d.uploadKey,
      collectingEntityId: d.collectingEntityId,
      periodFrom: d.periodFrom,
      periodTo: d.periodTo,
    },
  };
}

/** API-07: the signed POST of an upload: the signed fields first, the file last (the store reads the fields before it). */
export function uploadFormOf(signed: { readonly fields: Record<string, string> }, file: Blob): FormData {
  const form = new FormData();
  for (const [k, v] of Object.entries(signed.fields)) form.append(k, v);
  form.append('file', file);
  return form;
}

/** PAY-11 / NFR-13: the outcomes flagged for review (R6: a payment awaiting settlement is not; R7: a non-payment entry is). */
export const isFlaggedOutcome = (outcome: string): boolean =>
  outcome !== 'matched' && outcome !== 'ignored' && outcome !== 'awaiting_settlement';

/** C10: the request a quote answers: the amount typed (blank is the open amount) and the method chosen. */
export const quoteKeyOf = (amountText: string, method: FeeMethod | ''): string => `${amountText.trim()}|${method}`;

/**
 * C10 / API-04: the server's fee and total for the amount and method on screen, or null when the quote held was asked for another
 * amount or method (the line clears on any change until the server answers again).
 */
export function quoteLineFor(
  state: { readonly quote: Quote | null; readonly key: string } | null,
  amountText: string,
  method: FeeMethod | '',
): { convenienceFeeMinor: number; orderAmountMinor: number } | null {
  if (!state || !method || state.key !== quoteKeyOf(amountText, method)) return null;
  return quoteOf(state.quote, method);
}
