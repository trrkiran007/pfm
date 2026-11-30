import { FixedClock, type IdGenerator, type Uuid } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import type { PoolClient } from '../db/pool';
import { appendOutboxEvent } from './outbox';

/**
 * I6 slice 0 fix (OQ-128, F5): producers strict. The outbox append path parses the payload of each of the five new paid-booking
 * event types with its strict producer schema before anything is written; a payload that does not match is refused and the
 * insert never runs. Every other type (the released I3 and I5 producers) is appended exactly as before. A recording fake
 * client stands in for the transaction (the insert itself is proved in test/outbox.int.test.ts).
 */
const TENANT = '0195f3a0-0000-7000-8000-0000000000a1';
const ID = '0195f3a0-0000-7000-8000-000000000001';
const OTHER = '0195f3a0-0000-7000-8000-000000000002';
let n = 0;
const deps = {
  ids: { next: () => `0195f3a0-0000-7000-8000-${String(++n).padStart(12, '0')}` as Uuid } as IdGenerator,
  clock: new FixedClock(new Date('2026-12-01T10:00:00Z')),
};
function fakeClient() {
  const calls: unknown[][] = [];
  const client = {
    query: async (...args: unknown[]) => {
      calls.push(args);
      return { rows: [], rowCount: 1 };
    },
  } as unknown as PoolClient;
  return { client, calls };
}
const refundDue = {
  bookingId: ID,
  amenityId: OTHER,
  memberId: OTHER,
  unitId: null,
  accountId: OTHER,
  status: 'cancelled',
  initiator: 'consumer',
  feeMinor: '75000',
  taxMinor: '13500',
  depositMinor: '500000',
  refundMinor: '588500',
};
const event = (type: string, payload: Record<string, unknown>) => ({
  type,
  tenantId: TENANT,
  propertyId: null,
  aggregateId: ID,
  payload,
});

describe('OQ-128 / F5 the outbox append path parses the new paid-booking events strictly', () => {
  it('OQ-128 / F5: a refund-due payload that matches its producer contract is appended', async () => {
    const { client, calls } = fakeClient();
    const envelope = await appendOutboxEvent(
      client,
      'bookings',
      event('bookings.booking.refund-due.v1', refundDue),
      deps,
    );
    expect(envelope.type).toBe('bookings.booking.refund-due.v1');
    expect(calls).toHaveLength(1);
  });

  it('OQ-128 / F5: bigint money is read as its digit string, as the insert writes it', async () => {
    const { client, calls } = fakeClient();
    await appendOutboxEvent(
      client,
      'bookings',
      event('bookings.booking.refund-due.v1', { ...refundDue, refundMinor: BigInt(588500) }),
      deps,
    );
    expect(calls).toHaveLength(1);
  });

  it.each([
    ['an unknown key', { ...refundDue, memberName: 'Synthetic Person' }],
    ['a broken total', { ...refundDue, refundMinor: '1' }],
    ['a non-canonical paise string', { ...refundDue, feeMinor: '075000', refundMinor: '588500' }],
  ])('OQ-128 / F5: a refund-due payload with %s is refused and nothing is written', async (_label, payload) => {
    const { client, calls } = fakeClient();
    await expect(
      appendOutboxEvent(client, 'bookings', event('bookings.booking.refund-due.v1', payload), deps),
    ).rejects.toThrow(/bookings\.booking\.refund-due\.v1 does not match its producer contract/);
    expect(calls).toHaveLength(0);
  });

  it('OQ-128 / F5: each of the five new types is checked; the error names fields, never values', async () => {
    for (const type of [
      'bookings.booking.payment-unplaced.v1',
      'bookings.booking.refund-due.v1',
      'bookings.deposit.released.v1',
      'receivables.booking-refund.credited.v1',
      'receivables.booking-credit.reserved.v1',
    ]) {
      const { client, calls } = fakeClient();
      const failure = await appendOutboxEvent(
        client,
        'bookings',
        event(type, { secret: 'SYNTHETIC-SECRET' }),
        deps,
      ).then(
        () => null,
        (e: Error) => e.message,
      );
      expect(failure, type).toContain(type);
      expect(failure, type).not.toContain('SYNTHETIC-SECRET');
      expect(calls, type).toHaveLength(0);
    }
  });

  it('OQ-128 / F5: released producers are unchanged: an I3 cancelled payload and an arbitrary fixture type append as before', async () => {
    for (const [type, payload] of [
      ['bookings.booking.cancelled.v1', { bookingId: ID, laterField: 'kept as given' }],
      ['fixture.widget.created.v1', { amountMinor: BigInt(118000), note: 'synthetic' }],
    ] as const) {
      const { client, calls } = fakeClient();
      await appendOutboxEvent(client, 'bookings', event(type, payload), deps);
      expect(calls, type).toHaveLength(1);
    }
  });
});
