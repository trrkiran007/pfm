import { formatMinor } from '../money';

/** BR-MNY-01 / PAY-10: integer paise with a sign (a reversal line is negative); digits only, never floating point. */
export function formatSignedMinor(minor: number | string, currency: string): string {
  const text = String(minor);
  const negative = text.startsWith('-');
  const digits = negative ? text.slice(1) : text;
  const formatted = formatMinor(digits, currency);
  return negative && /[1-9]/.test(digits) ? `−${formatted}` : formatted;
}
