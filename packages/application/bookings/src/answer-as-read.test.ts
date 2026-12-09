import { describe, expect, it } from 'vitest';
import { err, ok } from '@propsquare/shared-kernel';
import type { BookingDto } from './dto';
import { answerAsRead, oneAsRead } from './payment-refs';

/**
 * I6 slice 10 fix (OQ-297 with R37 / OQ-308 and R38 / OQ-309): every write answer of a booking (first or replayed) carries what
 * the next GET shows: the Receivables ids, the payment decision of a paid booking (from its own booking_payment rows, read after
 * the write's transaction) and, to staff only, the deposit's release mode from `bkg.deposit_release` (live, so a replay answers
 * the mode now, as GET does). Synthetic values.
 */
const ID = '0195f3a0-0000-7000-8000-000000000b01';
const paid = {
  id: ID,
  paymentOption: 'online',
  deposit: { state: 'held', heldMinor: '500000', releasedMinor: null, deductedMinor: null, reason: null },
} as unknown as BookingDto;
const free = { id: ID, paymentOption: null, deposit: null } as unknown as BookingDto;
const REFS = { offlinePaymentId: null, receiptId: null, invoiceId: '0195f3a0-0000-7000-8000-000000000c01' };

function deps(flagOn: boolean, outcomes: string[]) {
  const reads: string[] = [];
  return {
    reads,
    d: {
      checkout: { paymentRefs: async () => new Map([[ID, REFS]]) },
      flags: { isEnabled: async (_t: string, key: string) => key === 'bkg.deposit_release' && flagOn },
      uow: {
        run: async <T>(
          _s: unknown,
          fn: (tx: { payments: { ofBooking(id: string): Promise<unknown[]> } }) => Promise<T>,
        ) =>
          fn({
            payments: {
              ofBooking: async (id: string) => {
                reads.push(id);
                return outcomes.map((outcome) => ({ outcome }));
              },
            },
          }),
      },
    } as never,
  };
}
const staff = { tenantId: 't', propertyId: 'p', userId: 'u', staff: true };
const own = { ...staff, staff: false };

describe('OQ-297 / R37 / R38 a booking write answer is the next GET', () => {
  it('OQ-297 / R38: a staff answer of a paid booking with a deposit carries the ids, the payment decision and the mode', async () => {
    const { d } = deps(true, ['confirmed']);
    const r = await answerAsRead(d, staff, ok({ status: 200, body: paid, replayed: false }));
    expect(r.ok && r.value.body).toMatchObject({
      paymentRefs: REFS,
      paymentDecision: 'placed',
      deposit: { state: 'held', mode: 'manual' },
    });
  });

  it('OQ-297 / R38: a replayed staff answer (stored without them) answers the decision and the mode now, as GET does', async () => {
    const { d } = deps(false, ['unplaced']);
    const r = await answerAsRead(d, staff, ok({ status: 200, body: paid, replayed: true }));
    expect(r.ok && r.value).toMatchObject({
      replayed: true,
      body: { paymentDecision: 'unplaced', deposit: { mode: 'automatic' } },
    });
  });

  it('R38: a member answer carries the payment decision but never the mode (as /me does)', async () => {
    const { d } = deps(true, []);
    const body = await oneAsRead(d, own, paid);
    expect(body.paymentDecision).toBe('pending');
    expect('mode' in (body.deposit as object)).toBe(false);
  });

  it('R37: a free booking without a deposit answers as before and reads no payment rows', async () => {
    const { d, reads } = deps(true, []);
    expect(await oneAsRead(d, staff, free)).toEqual(free);
    expect(reads).toEqual([]);
  });

  it('OQ-297: a refused write is answered as it is', async () => {
    const { d } = deps(true, []);
    const refused = err({ code: 'VERSION_CONFLICT' } as never);
    expect(await answerAsRead(d, staff, refused as never)).toBe(refused);
  });
});
