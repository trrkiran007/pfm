import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import messages from '../../messages/en.json';

const SRC = join(__dirname, '..', '..');
const keys = messages as Record<string, string>;

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : path.endsWith('.tsx') ? [path] : [];
  });
}

/** Keys built at run time from a closed set of API values (I6 slice 10): the set is checked here, not inferred. */
const ENUM_KEYS: Record<string, string[]> = {
  'paid.option': ['online', 'account_credit', 'offline', 'add_to_invoice'],
  'paid.deposit': ['held', 'released', 'partially_released', 'forfeited', 'refunded', 'not_taken'],
  'paid.return': ['deciding', 'confirmed', 'pending_approval', 'lapsed', 'credit'],
  'staffBook.mode': ['cash', 'bank_transfer', 'upi', 'demand_draft'],
  'depositRelease.kind': ['full', 'part', 'forfeit'],
  'quote.method': ['upi', 'card', 'netbanking', 'wallet'],
  quote: ['fee', 'tax', 'deposit'],
};

/** The keys the slice 10 helpers return for the screens to translate. */
const HELPER_KEYS = [
  'depositRelease.invalidAmount',
  'depositRelease.reasonRequired',
  'depositRelease.reasonTooLong',
  'staffBook.optionRequired',
  'staffBook.receivedOnRequired',
  'staffBook.overrideRequired',
  'staffBook.overrideTooLong',
];

/** The I6 codes of the booking operations the screens translate (stable codes, CLAUDE.md section 8). */
const I6_CODES = [
  'BOOKING_DEFAULTER_BLOCKED',
  'BOOKING_CHARGE_NOT_POSTABLE',
  'BOOKING_PAYMENT_NEEDS_APPROVAL',
  'INSUFFICIENT_CREDIT',
  'HOLD_EXPIRED',
  'COLLECTING_ENTITY_CHANGED',
  'CONVENIENCE_FEE_CHANGED',
  'DEPOSIT_RELEASE_EXCEEDS_HELD',
  'BOOKING_ACCOUNT_NOT_VISIBLE',
  'BOOKING_AMOUNT_TOO_LARGE',
  'DEFAULTER_BLOCK_NEEDS_BILLING',
];

describe('NFR-15 paid booking strings (I6 slice 10)', () => {
  it('NFR-15: every string literal of the booking screens and every enumerated key is in messages/en.json', () => {
    const files = [
      ...filesUnder(join(SRC, 'app', 'app', 'book')),
      ...filesUnder(join(SRC, 'app', 'app', 'bookings')),
      ...filesUnder(join(SRC, 'app', 'app', 'my-bookings')),
      join(SRC, 'components', 'quote-summary.tsx'),
      join(SRC, 'components', 'paid-booking-ui.tsx'),
    ];
    const missing: string[] = [];
    for (const f of files) {
      for (const m of readFileSync(f, 'utf8').matchAll(/\bt\('([A-Za-z0-9_.-]+)'/g)) {
        if (!(m[1]! in keys)) missing.push(`${f.slice(SRC.length)}: ${m[1]}`);
      }
    }
    for (const [prefix, values] of Object.entries(ENUM_KEYS))
      for (const v of values) if (!(`${prefix}.${v}` in keys)) missing.push(`${prefix}.${v}`);
    for (const v of ENUM_KEYS['paid.return']!)
      if (!(`paid.return.${v}.help` in keys)) missing.push(`paid.return.${v}.help`);
    for (const k of HELPER_KEYS) if (!(k in keys)) missing.push(k);
    for (const c of I6_CODES) if (!(`errors.${c}` in keys)) missing.push(`errors.${c}`);
    expect(missing).toEqual([]);
  });

  it('BKG-04 / AMN-04: no booking or amenity string still says paid bookings are not available or prices are not charged', () => {
    const stale = Object.entries(keys).filter(
      ([k, v]) =>
        /^(book|booking|bookings|amenities|quote|staffBook|myBookings|errors\.PAID)/.test(k) &&
        /not (available|charged) yet|applies once payments launch|stored now/i.test(v),
    );
    expect(stale).toEqual([]);
  });

  it('OQ-297: no member-facing deposit string has a place for a reason', () => {
    const member = Object.entries(keys).filter(([k]) => k.startsWith('paid.deposit.'));
    expect(member.length).toBe(6);
    for (const [, v] of member) expect(v).not.toMatch(/\{reason\}/);
  });
});
