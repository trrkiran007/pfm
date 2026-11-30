import { parseRupeesToPaise } from './money';

/**
 * AMN-04 price rules as the staff form edits them, with the receivables charge head the fee is taxed under (I6, OQ-208).
 * The screen only shapes the request; the server validates every rule again and alone decides tax (API-04).
 */
export type PriceBasis = 'free' | 'per_slot' | 'per_hour' | 'per_head';

export interface PriceForm {
  basis: PriceBasis;
  standard: string;
  deposit: string;
  weekend: string;
  peakOn: boolean;
  peakWeekdays: number[];
  peakFrom: string;
  peakTo: string;
  peakAmount: string;
  /** The chosen charge head id, or '' for none. */
  chargeHeadId: string;
}

export interface PriceRulesRequest {
  version: number;
  basis: PriceBasis;
  standard: string;
  deposit: string;
  weekend: string | null;
  peak: { weekdays: number[]; from: string; to: string; amount: string } | null;
  /** Always sent: the chosen head on a paid rule, null on a free one (an absent field would keep the stored head). */
  chargeHeadId: string | null;
}

export type PriceRulesBody = { ok: true; body: PriceRulesRequest } | { ok: false; field: 'money' | 'chargeHeadId' };

/** The form as the PUT price-rules body, or the first field that is not valid. */
export function toPriceRulesBody(form: PriceForm, version: number): PriceRulesBody {
  const standard = parseRupeesToPaise(form.standard);
  const deposit = form.deposit ? parseRupeesToPaise(form.deposit) : '0';
  const weekend = form.weekend ? parseRupeesToPaise(form.weekend) : null;
  const peakAmount = form.peakOn ? parseRupeesToPaise(form.peakAmount) : null;
  if (
    standard === null ||
    deposit === null ||
    (form.weekend && weekend === null) ||
    (form.peakOn && peakAmount === null)
  )
    return { ok: false, field: 'money' };
  const paid = form.basis !== 'free';
  if (paid && form.chargeHeadId === '') return { ok: false, field: 'chargeHeadId' };
  return {
    ok: true,
    body: {
      version,
      basis: form.basis,
      standard,
      deposit,
      weekend,
      peak: form.peakOn
        ? { weekdays: form.peakWeekdays, from: form.peakFrom, to: form.peakTo, amount: peakAmount as string }
        : null,
      chargeHeadId: paid ? form.chargeHeadId : null,
    },
  };
}

/**
 * The select's options: the property's live heads, plus the stored head when it is not among them (deleted or not
 * readable), so opening and saving the form never drops it silently. A null label means "the stored head".
 */
export function chargeHeadChoices(
  heads: ReadonlyArray<{ id: string; name: string }>,
  stored: string | null,
): Array<{ id: string; label: string | null }> {
  const choices: Array<{ id: string; label: string | null }> = heads.map((h) => ({ id: h.id, label: h.name }));
  if (stored && !heads.some((h) => h.id === stored)) choices.push({ id: stored, label: null });
  return choices;
}
