import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import messages from '../messages/en.json';
import { formatSignedMinor as bookingSigned } from '../lib/bookings/paid';
import { formatSignedMinor, signedMinorParts } from '../lib/payments/format';
import { Money } from './billing-ui';
import { SignedMoney } from './payments-ui';

/**
 * I6 slice 10 fix (BR-MNY-01, BR-MNY-02, PAY-10, NFR-15; arch m8, ct m6, mutants 43 and 44): one signed formatter. The booking
 * screens, the billing Money and the payment SignedMoney all show integer paise through lib/payments/format.ts: a minus sign for
 * a negative amount, none for zero and for "-0", and an accessible minus (the word from en.json for screen readers, the sign
 * hidden from them). Never floating point. Synthetic values only.
 */
const minus = (messages as Record<string, string>)['money.minus']!;
const html = (el: ReturnType<typeof createElement>) => renderToStaticMarkup(el);
const text = (markup: string) => markup.replace(/<[^>]+>/g, '');

describe('BR-MNY-01 / BR-MNY-02 one signed formatter', () => {
  it('BR-MNY-02: negative, zero, "-0" and large amounts; the booking helper is the same function', () => {
    expect(bookingSigned).toBe(formatSignedMinor);
    expect(formatSignedMinor('-49', 'INR')).toBe('−₹0.49');
    expect(formatSignedMinor('0', 'INR')).toBe('₹0.00');
    expect(formatSignedMinor('-0', 'INR')).toBe('₹0.00');
    expect(formatSignedMinor('-00', 'INR')).toBe('₹0.00');
    expect(formatSignedMinor('-9999999999', 'INR')).toBe('−₹9,99,99,999.99');
    expect(() => formatSignedMinor('1.5', 'INR')).toThrow();
    expect(() => formatSignedMinor('--5', 'INR')).toThrow();
  });

  it('BR-MNY-02: the parts say whether a minus is shown and the amount without it', () => {
    expect(signedMinorParts('-50000', 'INR')).toEqual({ negative: true, amount: '₹500.00' });
    expect(signedMinorParts('-0', 'INR')).toEqual({ negative: false, amount: '₹0.00' });
    expect(signedMinorParts(118000, 'INR')).toEqual({ negative: false, amount: '₹1,180.00' });
  });
});

describe('NFR-15 / PAY-10 Money and SignedMoney show the accessible minus (mutants 43, 44)', () => {
  it('NFR-15: a negative amount shows the minus sign (hidden from screen readers) and the externalised word for them', () => {
    expect(minus).toBeTruthy();
    for (const C of [Money, SignedMoney]) {
      const markup = html(createElement(C, { minor: '-50000', currency: 'INR' }));
      expect(markup).toContain('<span aria-hidden="true">−</span>');
      expect(markup).toContain(`<span class="sr-only">${minus} </span>`);
      expect(text(markup)).toContain('−₹500.00');
    }
  });

  it('BR-MNY-02: zero, "-0" and a positive amount show no minus at all', () => {
    for (const C of [Money, SignedMoney])
      for (const minor of ['0', '-0', '118000', 118000]) {
        const markup = html(createElement(C, { minor, currency: 'INR' }));
        expect(markup).not.toContain('−');
        expect(markup).not.toContain('sr-only');
      }
  });

  it('BR-MNY-01: a large negative amount is exact (no floating point)', () => {
    expect(text(html(createElement(Money, { minor: '-9007199254740993', currency: 'INR' })))).toBe(
      `${minus} −₹9,00,71,99,25,47,409.93`,
    );
  });
});
