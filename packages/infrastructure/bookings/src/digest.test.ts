import {
  bookingChargeSnapshot,
  chargeQuote,
  DEFAULT_CANCELLATION_TIERS,
  quoteBooking,
  slotGrid,
  type PriceTable,
} from '@propsquare/domain-bookings';
import { parseLocalDate } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { Sha256TermsDigest } from './digest';

/**
 * I6 slice 2 (BKG-02): fixed terms-hash vectors through the production digest. Terms v1 of a free and of a paid selection
 * are the hashes I3 gave them (computed by the I3 code before slice 2 and pinned); terms v2 of the paid selection with an
 * 18 per cent charge is pinned here (F3: it covers the line description and the round-off setting). Any change to the canonical text or the digest changes these and fails.
 */
const digest = new Sha256TermsDigest();
const KOLKATA = 'Asia/Kolkata';
const SLOTS = slotGrid(
  [parseLocalDate('2026-11-23')],
  [{ weekday: 1, openMinute: 9 * 60, closeMinute: 13 * 60 }],
  60,
  0,
  KOLKATA,
).slice(0, 2);
const AMENITY = {
  id: '0193a1c2-7b4e-7c1d-9f00-0000000000a2',
  mode: 'exclusive' as const,
  capacity: 1,
  slotMinutes: 60,
  rulesText: 'Non-marking shoes only',
};
const PAID: PriceTable = {
  basis: 'per_slot',
  standardMinor: 50_000n,
  peak: null,
  weekendMinor: null,
  depositMinor: 100_000n,
  currency: 'INR',
};
const FREE: PriceTable = { ...PAID, basis: 'free', standardMinor: 0n, depositMinor: 0n };

const quoteOf = (prices: PriceTable) => {
  const r = quoteBooking({
    amenity: AMENITY,
    prices,
    policy: DEFAULT_CANCELLATION_TIERS,
    slots: SLOTS,
    headCount: 1,
    zone: KOLKATA,
  });
  if (!r.ok) throw new Error('fixture');
  return r.value;
};

describe('BKG-02 terms hash vectors (v1 from I3, v2 from I6 slice 2)', () => {
  it('BKG-02: terms v1 of the free and paid fixtures hash to the I3 values', () => {
    expect(digest.sha256Hex(quoteOf(FREE).canonicalTerms)).toBe(
      '54049c272b1a344f820d2b15564139b8022424b2ed881d388548cd5272ad0bba',
    );
    expect(digest.sha256Hex(quoteOf(PAID).canonicalTerms)).toBe(
      '08481cfeb86591e6516179c64c7b6d2445d12634380789b2c09a764d61094f82',
    );
  });

  it('BKG-02 / F3: terms v2 of the paid fixture at 18 per cent (line description and round-off setting included) hashes to the pinned value; the free fixture keeps its v1 hash', () => {
    const snapshot = bookingChargeSnapshot({
      feeMinor: 100_000n,
      depositMinor: 100_000n,
      chargeHeadId: '0193a1c2-7b4e-7c1d-9f00-0000000000c1',
      charge: {
        chargeHeadId: '0193a1c2-7b4e-7c1d-9f00-0000000000c1',
        taxRateBp: 1800,
        collectingEntityId: '0193a1c2-7b4e-7c1d-9f00-0000000000e1',
        fee: { amountMinor: 100_000n, taxMinor: 18_000n, hsnSac: '999652', description: 'Amenity booking' },
        depositMinor: 100_000n,
        taxMinor: 18_000n,
        roundOffEnabled: true,
        roundOffMinor: 0n,
        totalMinor: 218_000n,
        currency: 'INR',
      },
    });
    if (!snapshot.ok) throw new Error('fixture');
    const paid = chargeQuote(quoteOf(PAID), snapshot.value);
    expect(paid.ok && digest.sha256Hex(paid.value.canonicalTerms)).toBe(
      '60706e4c5ec86c4a3bffc7a5d6cd7e63b7925f06364b0c1a4a5f03a5d5f43b77',
    );
    const free = chargeQuote(quoteOf(FREE), null);
    expect(free.ok && digest.sha256Hex(free.value.canonicalTerms)).toBe(
      '54049c272b1a344f820d2b15564139b8022424b2ed881d388548cd5272ad0bba',
    );
  });
});
