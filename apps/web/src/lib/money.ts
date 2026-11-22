/**
 * BR-MNY-01: money crosses the API as integer minor units (paise) in a decimal string. These helpers work on the
 * digits themselves (BigInt and string operations), never on floating-point numbers.
 */
const MINOR_RE = /^\d+$/;

/** Formats integer paise for display: en-IN grouping and two decimals, e.g. `50000` -> `₹500.00`. */
export function formatMinor(minor: string, currency: string): string {
  if (!MINOR_RE.test(minor)) throw new RangeError(`money must be integer minor units, got "${minor}"`);
  const value = BigInt(minor);
  const rupees = new Intl.NumberFormat('en-IN').format(value / 100n);
  const paise = (value % 100n).toString().padStart(2, '0');
  return currency === 'INR' ? `₹${rupees}.${paise}` : `${currency} ${rupees}.${paise}`;
}

/**
 * Parses staff or consumer rupee input into integer paise (decimal string), at most two decimals.
 * Returns null for anything else, including more than ten digits (the API's Paise limit).
 */
export function parseRupeesToPaise(input: string): string | null {
  const cleaned = input.trim().replace(/,/g, '');
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(cleaned);
  if (!match) return null;
  const whole = match[1] ?? '0';
  const fraction = (match[2] ?? '').padEnd(2, '0');
  const paise = `${whole}${fraction}`.replace(/^0+(?=\d)/, '');
  return paise.length > 10 ? null : paise;
}
