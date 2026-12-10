import { isLocalDate } from '@propsquare/shared-kernel';

/**
 * NFR-15 (I7.md "Templates and rendering"): display formats of merge values. Money is integer paise shown as rupees with Indian
 * digit grouping (BR-MNY-01: never floating point); dates are DD-MM-YYYY; instants are DD-MM-YYYY HH:mm (24 hours) in the
 * property's timezone. Intl is pure computation and allowed in the domain.
 */
export function formatPaiseInr(paise: bigint): string {
  const negative = paise < 0n;
  const abs = negative ? -paise : paise;
  const rupees = (abs / 100n).toString();
  const fraction = (abs % 100n).toString().padStart(2, '0');
  const last3 = rupees.slice(-3);
  const rest = rupees.slice(0, -3);
  const grouped = rest ? `${rest.replace(/\B(?=(\d{2})+(?!\d))/g, ',')},${last3}` : last3;
  return `${negative ? '-' : ''}₹${grouped}.${fraction}`;
}

/** `YYYY-MM-DD` to `DD-MM-YYYY`; the caller has checked the date. */
export function formatLocalDateDmy(date: string): string {
  const [y, m, d] = date.split('-');
  return `${d}-${m}-${y}`;
}

/** An ISO instant shown in `timeZone` as `DD-MM-YYYY HH:mm`. */
export function formatInstantDmyHm(iso: string, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(iso));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return `${get('day')}-${get('month')}-${get('year')} ${get('hour')}:${get('minute')}`;
}

/** Non-negative paise as a digit string (m10: never `-0` or a negative amount; a refund is its own notice, not a sign). */
const MONEY_RE = /^(0|[1-9][0-9]{0,18})$/;
const ISO_INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

export const isMoneyValue = (v: unknown): boolean =>
  (typeof v === 'bigint' && v >= 0n) || (typeof v === 'string' && MONEY_RE.test(v));
export const isDateValue = (v: unknown): boolean => typeof v === 'string' && isLocalDate(v);
export const isInstantValue = (v: unknown): boolean =>
  typeof v === 'string' && ISO_INSTANT_RE.test(v) && !Number.isNaN(Date.parse(v));
export const isCountValue = (v: unknown): boolean =>
  (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) ||
  (typeof v === 'string' && /^(0|[1-9][0-9]{0,14})$/.test(v));
