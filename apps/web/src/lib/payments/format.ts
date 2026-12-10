import { formatMinor } from '../money';

/**
 * BR-MNY-01 / PAY-10 / BR-MNY-02 (I6 slice 10 fix F14: the one signed formatter of the web app): integer paise with a sign (a
 * reversal line, a negative round-off or balance change); digits only, never floating point. A zero ("0", "-0") has no sign.
 */
export function signedMinorParts(minor: number | string, currency: string): { negative: boolean; amount: string } {
  const text = String(minor);
  const negative = text.startsWith('-');
  const digits = negative ? text.slice(1) : text;
  const amount = formatMinor(digits, currency);
  return { negative: negative && /[1-9]/.test(digits), amount };
}

export function formatSignedMinor(minor: number | string, currency: string): string {
  const { negative, amount } = signedMinorParts(minor, currency);
  return negative ? `−${amount}` : amount;
}
