import { domainError, err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';

/**
 * RCT-03 and OQ-104: the amount in words, Indian grouping (thousand, lakh, crore; a crore count may itself exceed 99), in
 * English, "Rupees … and … paise only". Pure. Input is integer paise as bigint from 0 to 2^53-1 (BR-MNY-01, review m2).
 */
const ONES = [
  'Zero',
  'One',
  'Two',
  'Three',
  'Four',
  'Five',
  'Six',
  'Seven',
  'Eight',
  'Nine',
  'Ten',
  'Eleven',
  'Twelve',
  'Thirteen',
  'Fourteen',
  'Fifteen',
  'Sixteen',
  'Seventeen',
  'Eighteen',
  'Nineteen',
];
/** The largest amount accepted anywhere in receivables (BR-MNY-01): 2^53-1 paise. */
const MAX_MINOR = 9_007_199_254_740_991n;

const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];

/** Below one hundred. */
function underHundred(n: number): string {
  if (n < 20) return ONES[n] as string;
  const t = TENS[Math.floor(n / 10)] as string;
  const o = n % 10;
  return o === 0 ? t : `${t} ${ONES[o]}`;
}

/** Below one thousand. */
function underThousand(n: number): string {
  const h = Math.floor(n / 100);
  const rest = n % 100;
  if (h === 0) return underHundred(rest);
  return rest === 0 ? `${ONES[h]} Hundred` : `${ONES[h]} Hundred ${underHundred(rest)}`;
}

/** Any whole rupee count, Indian grouping: the crore part recurses, so any size reads correctly. */
function rupeesWords(n: bigint): string {
  if (n === 0n) return 'Zero';
  const parts: string[] = [];
  let rest = n;
  const crore = rest / 10_000_000n;
  rest %= 10_000_000n;
  if (crore > 0n) parts.push(`${rupeesWords(crore)} Crore`);
  // Below a crore every group is a small whole number, so the words of each group are read from a number.
  const lakh = Number(rest / 100_000n);
  rest %= 100_000n;
  if (lakh > 0) parts.push(`${underHundred(lakh)} Lakh`);
  const thousand = Number(rest / 1_000n);
  rest %= 1_000n;
  if (thousand > 0) parts.push(`${underHundred(thousand)} Thousand`);
  if (rest > 0n) parts.push(underThousand(Number(rest)));
  return parts.join(' ');
}

/** RCT-03 / OQ-104: "Rupees … and … paise only"; "Rupees … only" when there are no paise. */
export function amountInWords(paise: bigint): Result<string, DomainError> {
  if (typeof paise !== 'bigint' || paise < 0n || paise > MAX_MINOR)
    return err(
      domainError('VALIDATION_FAILED', 'Validation failed', [
        { field: 'amount', message: 'must be a whole number of paise' },
      ]),
    );
  const rupees = paise / 100n;
  const remainder = Number(paise % 100n);
  const head = `Rupees ${rupeesWords(rupees)}`;
  return ok(remainder === 0 ? `${head} only` : `${head} and ${underHundred(remainder)} paise only`);
}
