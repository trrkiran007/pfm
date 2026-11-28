import { describe, expect, it } from 'vitest';
import {
  FEE_METHODS,
  feeDraftOf,
  feeRulesPatch,
  isFeatureOff,
  isFlaggedOutcome,
  percentToBp,
  quoteOf,
  settlementImportBody,
  uploadFormOf,
} from './p1';

/**
 * I5 slice 9 web helpers (PAY-09, PAY-11, RCT-07, Q-12, API-04): pure. A screen behind a P1 flag hides itself when the server
 * answers 404 FEATURE_DISABLED; the fee form turns rupees and percentages into integer paise and basis points and sends only the
 * methods changed (the server validates and computes every fee); the settlement import body and the signed upload form; the
 * quote's line for the method chosen. No money rule lives here. Synthetic values only.
 */
const ENTITY = '0196f4e0-7777-7fff-8aaa-000000000003';
const KEY =
  'receivables/0196f4e0-7777-7fff-8aaa-000000000001/0196f4e0-7777-7fff-8aaa-000000000002/settlements/0196f4e0-7777-7fff-8aaa-0000000000f1';
const absorbed = { bearer: 'property' as const, fixedMinor: 0, percentBp: 0 };
const current = {
  version: 4,
  rules: {
    upi: absorbed,
    card: { bearer: 'payer' as const, fixedMinor: 1050, percentBp: 150 },
    netbanking: absorbed,
    wallet: absorbed,
  },
};

describe('Q-12 a screen behind a flag', () => {
  it('Q-12: FEATURE_DISABLED is the flag-off answer; other errors are not', () => {
    expect(isFeatureOff({ error: { code: 'FEATURE_DISABLED' } })).toBe(true);
    expect(isFeatureOff({ error: { code: 'NOT_FOUND' } })).toBe(false);
    expect(isFeatureOff(null)).toBe(false);
  });
});

describe('PAY-09 the fee form', () => {
  it('PAY-09: the methods are the four online methods', () => {
    expect(FEE_METHODS).toEqual(['upi', 'card', 'netbanking', 'wallet']);
  });

  it('PAY-09: the draft shows rupees and a percentage with two decimals', () => {
    const d = feeDraftOf(current.rules);
    expect(d.card).toEqual({ bearer: 'payer', fixed: '10.50', percent: '1.50' });
    expect(d.upi).toEqual({ bearer: 'property', fixed: '0.00', percent: '0.00' });
  });

  it.each([
    ['1.5', 150],
    ['0', 0],
    ['2', 200],
    ['0.01', 1],
    ['100', 10000],
    ['100.01', null],
    ['1.234', null],
    ['-1', null],
    ['abc', null],
    ['', null],
  ])('PAY-09: the percentage %s is %s basis points', (text, bp) => {
    expect(percentToBp(text)).toBe(bp);
  });

  it('PAY-09: only the methods changed are sent, with paise and basis points, at the current version', () => {
    const d = feeDraftOf(current.rules);
    const r = feeRulesPatch(current, { ...d, upi: { bearer: 'payer', fixed: '5', percent: '0' } });
    expect(r).toEqual({
      ok: true,
      body: { version: 4, rules: { upi: { bearer: 'payer', fixedMinor: 500, percentBp: 0 } } },
    });
  });

  it('PAY-09: a bad amount or percentage, or nothing changed, is caught before sending', () => {
    const d = feeDraftOf(current.rules);
    expect(feeRulesPatch(current, { ...d, card: { ...d.card, fixed: '1.234' } })).toEqual({
      ok: false,
      errors: ['payments.fees.invalidFixed'],
    });
    expect(feeRulesPatch(current, { ...d, card: { ...d.card, percent: '101' } })).toEqual({
      ok: false,
      errors: ['payments.fees.invalidPercent'],
    });
    expect(feeRulesPatch(current, d)).toEqual({ ok: false, errors: ['payments.fees.nothingChanged'] });
  });

  it('API-04: the quote line of the chosen method is the server’s figures; none without a quote', () => {
    const quote = {
      invoiceId: ENTITY,
      amountMinor: 118000,
      currency: 'INR' as const,
      methodRequired: true,
      methods: [
        { method: 'upi' as const, bearer: 'property' as const, convenienceFeeMinor: 0, orderAmountMinor: 118000 },
        { method: 'card' as const, bearer: 'payer' as const, convenienceFeeMinor: 2360, orderAmountMinor: 120360 },
      ],
    };
    expect(quoteOf(quote, 'card')).toEqual({ convenienceFeeMinor: 2360, orderAmountMinor: 120360 });
    expect(quoteOf(quote, 'wallet')).toBeNull();
    expect(quoteOf(null, 'card')).toBeNull();
  });
});

describe('PAY-11 the settlement import', () => {
  it('PAY-11: the import body names the uploaded key, the entity and the period', () => {
    expect(
      settlementImportBody({
        uploadKey: KEY,
        collectingEntityId: ENTITY,
        periodFrom: '2026-11-27',
        periodTo: '2026-11-28',
      }),
    ).toEqual({
      ok: true,
      body: { uploadKey: KEY, collectingEntityId: ENTITY, periodFrom: '2026-11-27', periodTo: '2026-11-28' },
    });
  });

  it('PAY-11: a missing file, entity or date is caught before sending', () => {
    expect(settlementImportBody({ uploadKey: null, collectingEntityId: '', periodFrom: 'x', periodTo: '' })).toEqual({
      ok: false,
      errors: ['payments.settlements.fileRequired', 'payments.settlements.entityRequired', 'payments.form.invalidDate'],
    });
  });

  it('PAY-11 / API-07: the signed upload form carries the fields first and the file last', () => {
    const file = new Blob(['entity_id,type,amount,fee,tax\n'], { type: 'text/csv' });
    const form = uploadFormOf({ fields: { key: KEY, 'Content-Type': 'text/csv' } }, file);
    expect([...form.keys()]).toEqual(['key', 'Content-Type', 'file']);
  });

  it('PAY-11 / NFR-13: every outcome but matched and ignored is flagged for review', () => {
    expect(
      ['matched', 'amount_mismatch', 'unknown', 'missing', 'duplicate_line', 'ignored'].filter(isFlaggedOutcome),
    ).toEqual(['amount_mismatch', 'unknown', 'missing', 'duplicate_line']);
  });
});
