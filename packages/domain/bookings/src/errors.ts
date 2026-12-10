import { domainError, err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';

/** Booking-domain codes that the presentation maps to HTTP statuses (CLAUDE.md section 8). */
export const BookingErrorCodes = {
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  INVALID_STATE: 'INVALID_STATE',
  SLOT_UNAVAILABLE: 'SLOT_UNAVAILABLE',
  /** BR-BKG-01: an exclusive slot is already held, pending or confirmed (409). */
  BOOKING_SLOT_TAKEN: 'BOOKING_SLOT_TAKEN',
  /** BR-BKG-02: the shared slot has fewer seats left than the request (422). */
  CAPACITY_EXCEEDED: 'CAPACITY_EXCEEDED',
  /** BR-BKG-04 / AMN-06: a per-unit, per-member or weekly-hours cap would be exceeded (422). */
  BOOKING_LIMIT_REACHED: 'BOOKING_LIMIT_REACHED',
  /** AMN-05 / BR-BKG-07: the slot is in the past, inside the minimum notice, or beyond the advance window (422). */
  OUTSIDE_BOOKING_WINDOW: 'OUTSIDE_BOOKING_WINDOW',
  /** AMN-05 / MEM-09: the booker is not eligible for this amenity or unit (403). */
  NOT_ELIGIBLE: 'NOT_ELIGIBLE',
  /** AMN-04 / OQ-40: a non-zero quote cannot be booked until I6 (422). */
  PAID_BOOKING_NOT_AVAILABLE: 'PAID_BOOKING_NOT_AVAILABLE',
  /** AMN-04 / OQ-208: a paid price rule without the receivables charge head its fee is taxed under (422). */
  CHARGE_HEAD_REQUIRED: 'CHARGE_HEAD_REQUIRED',
  /** BKG-02: creation without the accepted terms hash (400). */
  TERMS_NOT_ACCEPTED: 'TERMS_NOT_ACCEPTED',
  /** BKG-02: the terms changed since the quote was shown (409). */
  TERMS_CHANGED: 'TERMS_CHANGED',
  /**
   * I6 slice 2 fix F6 (OQ-208): Receivables' price does not match the quote it was asked for. An internal invariant, never a
   * client error: the API answers 500 with this stable code, and the application logs ids and raises an alert.
   */
  BOOKING_CHARGE_INVARIANT: 'BOOKING_CHARGE_INVARIANT',
  /** I6 slice 2 fix F9: a selection whose amounts exceed what a quote states (10-digit paise, 422). */
  BOOKING_AMOUNT_TOO_LARGE: 'BOOKING_AMOUNT_TOO_LARGE',
  /** I6 slice 3 (BKG-04, OQ-218): the payment order of a hold that has lapsed or expired (409); the client re-quotes. */
  HOLD_EXPIRED: 'HOLD_EXPIRED',
  /**
   * I6 slice 3 fix F5 (owner ruling R16): a paid charge the property cannot post (422). Receivables' code and reason shape
   * (`{ field: 'reason', code }`), raised here for a paid total of 0 after round-off (`amount_not_postable`).
   */
  BOOKING_CHARGE_NOT_POSTABLE: 'BOOKING_CHARGE_NOT_POSTABLE',
  /**
   * I6 slice 7 (BR-BKG-06, AMN-05, OQ-219): the booking's account has an invoice overdue by more than the amenity's N days, or its
   * standing could not be read (fail closed); 422. Staff may override with a reason.
   */
  BOOKING_DEFAULTER_BLOCKED: 'BOOKING_DEFAULTER_BLOCKED',
  /**
   * I6 slice 7 fix F12 (OQ-289, owner ruling R31): the defaulter block of an amenity cannot be turned on while billing is switched
   * off for its property (422).
   */
  DEFAULTER_BLOCK_NEEDS_BILLING: 'DEFAULTER_BLOCK_NEEDS_BILLING',
  /** I6 slice 8 (BKG-12, OQ-220): a deposit release of more than the deposit the booking holds (422). */
  DEPOSIT_RELEASE_EXCEEDS_HELD: 'DEPOSIT_RELEASE_EXCEEDS_HELD',
} as const;

/**
 * R16: a paid selection whose total is 0 after round-off (or less) has nothing an invoice can state: 422
 * BOOKING_CHARGE_NOT_POSTABLE with the stable reason `amount_not_postable`, at quote and at hold.
 */
export const amountNotPostable = (): DomainError =>
  domainError(BookingErrorCodes.BOOKING_CHARGE_NOT_POSTABLE, 'The property cannot post this booking charge (OQ-208)', [
    { field: 'reason', code: 'amount_not_postable', message: 'The amount cannot be stated on an invoice' },
  ]);

export interface FieldIssue {
  readonly field: string;
  readonly message: string;
}

/** Collects every field problem of one input so the caller sees them all at once (400 VALIDATION_FAILED). */
export class Issues {
  private readonly list: FieldIssue[] = [];

  add(field: string, message: string): void {
    this.list.push({ field, message });
  }

  get failed(): boolean {
    return this.list.length > 0;
  }

  result<T>(value: T): Result<T, DomainError> {
    return this.failed ? err(validationError(this.list)) : ok(value);
  }
}

export const validationError = (issues: readonly FieldIssue[]): DomainError =>
  domainError(
    BookingErrorCodes.VALIDATION_FAILED,
    'Validation failed',
    issues.map((i) => ({ ...i })),
  );

export const invalidField = (field: string, message: string): Result<never, DomainError> =>
  err(validationError([{ field, message }]));

export const isInt = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
