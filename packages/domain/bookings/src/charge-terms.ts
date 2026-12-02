import { domainError, err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';
import { amountNotPostable, BookingErrorCodes } from './errors';
import { amountTooLarge, MAX_QUOTE_MINOR, type Quote, type QuoteLine } from './quote';

/**
 * I6 slice 2 (BKG-02, AMN-04, OQ-208, OQ-229, BR-BKG-08): the charge of a booking as Receivables priced it through its
 * published BookingChargeQuery. Plain values; money is bigint paise. Bookings never computes tax or round-off: it checks
 * that the price belongs to the quote, keeps it, and states it in the terms the consumer accepts.
 */
export interface BookingChargeFacts {
  readonly chargeHeadId: string | null;
  readonly taxRateBp: number;
  readonly collectingEntityId: string | null;
  readonly fee: {
    readonly amountMinor: bigint;
    readonly taxMinor: bigint;
    readonly hsnSac: string | null;
    readonly description: string;
  } | null;
  readonly depositMinor: bigint;
  readonly taxMinor: bigint;
  readonly roundOffEnabled: boolean;
  readonly roundOffMinor: bigint;
  readonly totalMinor: bigint;
  readonly currency: string;
}

/**
 * OQ-229 / BR-BKG-08: the charge snapshot the hold insert stores on the booking (I6 plan, "Charge snapshot"). The rate,
 * HSN/SAC, description, round-off setting and entity are fixed at hold; the booking invoice posts from them.
 */
export interface BookingChargeSnapshot {
  readonly chargeHeadId: string | null;
  readonly taxRateBp: number;
  readonly hsnSac: string | null;
  readonly lineDescription: string | null;
  readonly roundOffEnabled: boolean;
  readonly collectingEntityId: string;
  readonly feeMinor: bigint;
  readonly taxMinor: bigint;
  readonly depositMinor: bigint;
  /** BR-MNY-02: its own line, positive or negative; 0 when round-off is off. */
  readonly roundOffMinor: bigint;
  readonly totalMinor: bigint;
}

export interface BookingChargeSnapshotInput {
  /** The quote's fee and deposit (the selection priced by the bookings domain). */
  readonly feeMinor: bigint;
  readonly depositMinor: bigint;
  /** The price rule's charge head (null for a rule without a fee). */
  readonly chargeHeadId: string | null;
  readonly charge: BookingChargeFacts;
}

const MAX_RATE_BP = 10_000;
/** BR-MNY-02: round-off is to the whole rupee, so it is never more than half a rupee either way (F7). */
const MAX_ROUND_OFF_MINOR = 50n;
/** OQ-257 (fix F15): half a rupee rounds up, so a round-off is -49..+50 paise, the bound migration 0095 checks. */
const MIN_ROUND_OFF_MINOR = -49n;

/**
 * F6 (architect m1): Receivables answered a price that is not the price of the quote. That is an internal invariant broken,
 * not something the client can fix: BOOKING_CHARGE_INVARIANT (500 on the API, logged with ids and alerted by the caller).
 */
const mismatch = (field: string, message: string): DomainError =>
  domainError(BookingErrorCodes.BOOKING_CHARGE_INVARIANT, 'The booking charge does not match the quote', [
    { field, message },
  ]);

/**
 * OQ-229: the snapshot of a priced charge, or null for a free selection (nothing to post). The price must be the price of
 * this quote: same fee, same deposit, the rule's head, the fee line's tax, the total of its lines, an entity in force.
 * Anything else is INVALID_STATE (a stale or foreign answer is never stored).
 */
export function bookingChargeSnapshot(
  input: BookingChargeSnapshotInput,
): Result<BookingChargeSnapshot | null, DomainError> {
  const c = input.charge;
  const free = input.feeMinor === 0n && input.depositMinor === 0n;
  if (free) {
    if (c.totalMinor !== 0n || c.fee !== null || c.depositMinor !== 0n || c.taxMinor !== 0n || c.roundOffMinor !== 0n)
      return err(mismatch('charge', 'a free selection has no charge'));
    return ok(null);
  }
  if (c.currency !== 'INR') return err(mismatch('currency', 'only INR is supported in this release'));
  if (!Number.isInteger(c.taxRateBp) || c.taxRateBp < 0 || c.taxRateBp > MAX_RATE_BP)
    return err(mismatch('taxRateBp', 'must be a whole number of basis points from 0 to 10000'));
  if (c.collectingEntityId === null) return err(mismatch('collectingEntityId', 'a paid charge has an issuing entity'));
  if (input.feeMinor > 0n) {
    if (c.fee === null || c.fee.amountMinor !== input.feeMinor)
      return err(mismatch('fee', 'the priced fee is not the quoted fee'));
    if (input.chargeHeadId === null || c.chargeHeadId !== input.chargeHeadId)
      return err(mismatch('chargeHeadId', "the priced head is not the price rule's head"));
  } else if (c.fee !== null) return err(mismatch('fee', 'a zero fee has no fee line'));
  if (c.depositMinor !== input.depositMinor)
    return err(mismatch('deposit', 'the priced deposit is not the quoted deposit'));
  const feeTax = c.fee?.taxMinor ?? 0n;
  if (feeTax < 0n || c.taxMinor !== feeTax) return err(mismatch('tax', 'the tax is the tax of the fee line'));
  if (!c.roundOffEnabled && c.roundOffMinor !== 0n) return err(mismatch('roundOff', 'round-off is off'));
  if (c.roundOffMinor > MAX_ROUND_OFF_MINOR || c.roundOffMinor < MIN_ROUND_OFF_MINOR)
    return err(mismatch('roundOff', 'a round-off is to the whole rupee (at most 50 paise either way)'));
  if (c.totalMinor !== input.feeMinor + c.taxMinor + c.depositMinor + c.roundOffMinor)
    return err(mismatch('total', 'the total is the sum of the fee, tax, deposit and round-off'));
  // Fix F5 (owner ruling R16): a paid charge must leave at least one paisa to post after round-off.
  if (c.totalMinor < 1n) return err(amountNotPostable());
  return ok({
    chargeHeadId: c.fee ? c.chargeHeadId : null,
    taxRateBp: c.fee ? c.taxRateBp : 0,
    hsnSac: c.fee?.hsnSac ?? null,
    lineDescription: c.fee?.description ?? null,
    roundOffEnabled: c.roundOffEnabled,
    collectingEntityId: c.collectingEntityId,
    feeMinor: input.feeMinor,
    taxMinor: c.taxMinor,
    depositMinor: c.depositMinor,
    roundOffMinor: c.roundOffMinor,
    totalMinor: c.totalMinor,
  });
}

/** BKG-02: a quote with its charge. Terms v1 for a free selection (the I3 text), v2 for a paid one. */
export interface ChargedQuote extends Quote {
  readonly roundOffMinor: bigint;
  readonly charge: BookingChargeSnapshot | null;
  readonly termsVersion: 1 | 2;
}

const json = (value: unknown): string =>
  JSON.stringify(value, (_key, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));

/**
 * BKG-02 terms v2: the I3 terms v1 (amenity, mode, head count, currency, price basis and rates, deposit, rules text,
 * cancellation tiers, slots with their amounts) without the I3 money totals, plus the charge facts the consumer accepts:
 * fee, tax rate, tax, round-off setting and amount, deposit, total, charge head, HSN/SAC, the line description the
 * invoice will carry (F3) and collecting entity. Built only on v1 text, so a v1
 * terms text is never re-read as anything else; deterministic (fixed key order, bigint paise as decimal strings).
 */
export function canonicalTermsV2(v1: string, s: BookingChargeSnapshot): Result<string, DomainError> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(v1);
  } catch {
    return err(mismatch('terms', 'terms v2 is built on terms v1 text'));
  }
  if (typeof parsed !== 'object' || parsed === null || (parsed as { v?: unknown }).v !== 1)
    return err(mismatch('terms', 'terms v2 is built on terms v1 text'));
  const { v: _v, feeMinor: _fee, taxMinor: _tax, totalMinor: _total, ...terms } = parsed as Record<string, unknown>;
  return ok(
    json({
      v: 2,
      ...terms,
      charge: {
        feeMinor: s.feeMinor,
        taxRateBp: s.taxRateBp,
        taxMinor: s.taxMinor,
        roundOffEnabled: s.roundOffEnabled,
        roundOffMinor: s.roundOffMinor,
        depositMinor: s.depositMinor,
        totalMinor: s.totalMinor,
        chargeHeadId: s.chargeHeadId,
        hsnSac: s.hsnSac,
        lineDescription: s.lineDescription,
        collectingEntityId: s.collectingEntityId,
      },
    }),
  );
}

/**
 * BKG-02: the quote with the charge Receivables priced. A free quote takes no charge and keeps its v1 terms; a paid quote
 * needs the snapshot of its own fee and deposit, and its tax, round-off, total and terms come from it.
 */
export function chargeQuote(quote: Quote, snapshot: BookingChargeSnapshot | null): Result<ChargedQuote, DomainError> {
  if (!quote.requiresPayment) {
    if (snapshot !== null) return err(mismatch('charge', 'a free quote has no charge'));
    return ok({ ...quote, roundOffMinor: 0n, charge: null, termsVersion: 1 });
  }
  if (snapshot === null) return err(mismatch('charge', 'a paid quote needs its priced charge'));
  if (snapshot.feeMinor !== quote.feeMinor || snapshot.depositMinor !== quote.depositMinor)
    return err(mismatch('charge', 'the charge was priced for another fee or deposit'));
  // F9: the priced total (tax and round-off included) must be an amount the quote can state.
  if (snapshot.totalMinor > MAX_QUOTE_MINOR || snapshot.taxMinor > MAX_QUOTE_MINOR) return err(amountTooLarge());
  const terms = canonicalTermsV2(quote.canonicalTerms, snapshot);
  if (!terms.ok) return terms;
  const lines: QuoteLine[] = quote.lines.map((l) => (l.code === 'tax' ? { ...l, amountMinor: snapshot.taxMinor } : l));
  return ok({
    ...quote,
    lines,
    taxMinor: snapshot.taxMinor,
    roundOffMinor: snapshot.roundOffMinor,
    totalMinor: snapshot.totalMinor,
    charge: snapshot,
    termsVersion: 2,
    canonicalTerms: terms.value,
  });
}
