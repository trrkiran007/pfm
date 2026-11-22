import { describe, expect, it } from 'vitest';
import { createBooking, type Booking, type NewBookingInput } from './booking';
import { DEFAULT_CANCELLATION_TIERS } from './policy';
import { expireStaleHold, reminderDisposition } from './scheduled';

const HOUR = 3_600_000;
const START = new Date('2026-11-23T04:30:00Z');
const END = new Date('2026-11-23T05:30:00Z');
const ids = {
  id: '0195f3a0-0000-7000-8000-000000000001',
  tenantId: '0195f3a0-0000-7000-8000-0000000000aa',
  propertyId: '0195f3a0-0000-7000-8000-0000000000bb',
  amenityId: '0195f3a0-0000-7000-8000-0000000000cc',
  unitId: '0195f3a0-0000-7000-8000-0000000000dd',
  memberId: '0195f3a0-0000-7000-8000-0000000000ee',
};
const input: NewBookingInput = {
  ...ids,
  startsAt: START,
  endsAt: END,
  blockedUntil: END,
  headCount: 1,
  exclusive: true,
  approvalMode: 'auto_confirm',
  feeMinor: 0n,
  taxMinor: 0n,
  depositMinor: 0n,
  currency: 'INR',
  termsHash: 'a'.repeat(64),
  canonicalTerms: 'terms',
  cancellationTiers: DEFAULT_CANCELLATION_TIERS,
  amenitySnapshot: { mode: 'exclusive', slotMinutes: 60, bufferMinutes: 0, approvalMode: 'auto_confirm' },
  createdByKind: 'consumer',
};
const confirmed = (): Booking => {
  const r = createBooking(input);
  if (!r.ok) throw new Error('fixture');
  return r.value;
};
const HOLD_UNTIL = new Date(START.getTime() - 2 * HOUR);

describe('BKG-10 reminder disposition (pure, simulated clock)', () => {
  const reminder = { dueAt: new Date(START.getTime() - 24 * HOUR), sentAt: null, cancelledAt: null };

  it('BKG-10: Given a confirmed booking and a reminder due 24 h before the start, When the clock is before the due instant, Then the reminder waits', () => {
    const now = new Date(START.getTime() - 24 * HOUR - 1);
    expect(reminderDisposition(reminder, 'confirmed', now)).toBe('wait');
  });

  it('BKG-10: Given the same reminder, When the clock reaches the due instant, Then it is sent', () => {
    expect(reminderDisposition(reminder, 'confirmed', reminder.dueAt)).toBe('send');
  });

  it('BKG-10: Given a reminder already sent, When it is checked again, Then nothing is sent a second time', () => {
    const sent = { ...reminder, sentAt: reminder.dueAt };
    expect(reminderDisposition(sent, 'confirmed', new Date(START.getTime()))).toBe('done');
  });

  it('BKG-10: Given a reminder voided by a cancellation, When it is due, Then it is voided, never sent', () => {
    const voided = { ...reminder, cancelledAt: reminder.dueAt };
    expect(reminderDisposition(voided, 'cancelled', reminder.dueAt)).toBe('done');
  });

  it('BKG-10: Given a due reminder whose booking is no longer confirmed, When the job runs, Then the reminder is voided', () => {
    for (const status of ['cancelled', 'rejected', 'pending_approval', 'expired', 'checked_in'] as const) {
      expect(reminderDisposition(reminder, status, reminder.dueAt), status).toBe('void');
    }
  });
});

describe('BKG-04 stale-hold expiry (pure, simulated clock)', () => {
  it('BKG-04: Given a held booking whose hold window has lapsed, When it is expired, Then it becomes expired with a bumped version', () => {
    const held = { ...confirmed(), status: 'held' as const, holdExpiresAt: HOLD_UNTIL };
    const r = expireStaleHold(held, new Date(HOLD_UNTIL.getTime()), held.version);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.status).toBe('expired');
      expect(r.value.version).toBe(held.version + 1);
    }
  });

  it('BKG-04: Given a held booking whose hold has not lapsed, When it is expired, Then the move is refused', () => {
    const held = { ...confirmed(), status: 'held' as const, holdExpiresAt: HOLD_UNTIL };
    const r = expireStaleHold(held, new Date(HOLD_UNTIL.getTime() - 1), held.version);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('INVALID_STATE');
  });

  it('BKG-04: Given a booking confirmed meanwhile, When the sweep checks it, Then it is refused and stays confirmed', () => {
    const b = { ...confirmed(), status: 'confirmed' as const, holdExpiresAt: HOLD_UNTIL };
    const r = expireStaleHold(b, new Date(HOLD_UNTIL.getTime() + HOUR), b.version);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('INVALID_STATE');
  });

  it('BKG-04: Given a stale version, When a hold is expired, Then the optimistic check refuses it', () => {
    const held = { ...confirmed(), status: 'held' as const, holdExpiresAt: HOLD_UNTIL };
    const r = expireStaleHold(held, HOLD_UNTIL, held.version + 5);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('VERSION_CONFLICT');
  });

  it('BKG-04: Given a booking without a hold, When it is expired, Then the move is refused', () => {
    const b = confirmed();
    const r = expireStaleHold(b, HOLD_UNTIL, b.version);
    expect(r.ok).toBe(false);
  });
});
