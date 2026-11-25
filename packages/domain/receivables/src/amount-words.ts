import { domainError, err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';

/**
 * RCT-03 and OQ-104: the amount in words, Indian grouping (thousand, lakh, crore; a crore count may itself exceed 99), in
 * English, "Rupees … and … paise only". Pure. Input is integer paise from 0 to 2^53-1 (BR-MNY-01).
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
function rupeesWords(n: number): string {
  if (n === 0) return 'Zero';
  const parts: string[] = [];
  let rest = n;
  const crore = Math.floor(rest / 10_000_000);
  rest %= 10_000_000;
  if (crore > 0) parts.push(`${rupeesWords(crore)} Crore`);
  const lakh = Math.floor(rest / 100_000);
  rest %= 100_000;
  if (lakh > 0) parts.push(`${underHundred(lakh)} Lakh`);
  const thousand = Math.floor(rest / 1_000);
  rest %= 1_000;
  if (thousand > 0) parts.push(`${underHundred(thousand)} Thousand`);
  if (rest > 0) parts.push(underThousand(rest));
  return parts.join(' ');
}

/** RCT-03 / OQ-104: "Rupees … and … paise only"; "Rupees … only" when there are no paise. */
export function amountInWords(paise: number): Result<string, DomainError> {
  if (typeof paise !== 'number' || !Number.isSafeInteger(paise) || paise < 0)
    return err(
      domainError('VALIDATION_FAILED', 'Validation failed', [
        { field: 'amount', message: 'must be a whole number of paise' },
      ]),
    );
  const rupees = Math.floor(paise / 100);
  const remainder = paise % 100;
  const head = `Rupees ${rupeesWords(rupees)}`;
  return ok(remainder === 0 ? `${head} only` : `${head} and ${underHundred(remainder)} paise only`);
}
