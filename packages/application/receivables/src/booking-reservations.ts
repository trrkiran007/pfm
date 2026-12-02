import type { BookingChargeRepository, ReceivablesTx, ReservationRelease } from './ports';

const need = <T>(v: T | undefined, what: string): T => {
  if (v === undefined) throw new Error(`the receivables unit of work has no ${what}`);
  return v;
};

/**
 * OQ-212: releases the live reservations of a booking that `filter` keeps, under the posting gate (FOR SHARE) and their accounts'
 * locks (ascending id, ADR-0015); marks the booking's charge `released` while it was awaiting. Answers how many were released.
 */
export async function releaseBooking(
  tx: ReceivablesTx,
  bookingId: string,
  reason: ReservationRelease,
  filter: (r: { paymentId: string | null }) => boolean,
  /** Fix F3 (OQ-262): release only while this reservation is still live (read under the account locks). */
  requireLive?: string,
): Promise<number> {
  const live = need(tx.credit.liveReservationsOf, 'reservation reads');
  const release = need(tx.credit.releaseReservations, 'reservation releases');
  const candidates = (await live.call(tx.credit, bookingId)).filter(filter);
  if (candidates.length === 0) return 0;
  if (reason !== 'settled') await tx.settings.lockGateForShare();
  await tx.accounts.getMany([...new Set(candidates.map((r) => r.accountId))].sort(), { forUpdate: true });
  // Read again under the account locks: a racing settlement or release decides first.
  const locked = (await live.call(tx.credit, bookingId)).filter(filter);
  if (locked.length === 0) return 0;
  if (requireLive !== undefined && !locked.some((r) => r.id === requireLive)) return 0;
  await release.call(
    tx.credit,
    locked.map((r) => r.id),
    reason,
  );
  if (reason !== 'settled') {
    // OQ-212: the charge is released only when nothing of the booking stays reserved (a second capture's release leaves the
    // deciding payment's reservation for its settlement).
    const charges: BookingChargeRepository | undefined = tx.bookingCharges;
    const charge = charges ? await charges.get(bookingId) : null;
    const remaining = (await live.call(tx.credit, bookingId)).length;
    if (charges && charge?.settlement === 'awaiting' && remaining === 0)
      await charges.settle(bookingId, { settlement: 'released', reason, invoiceId: null });
  }
  return locked.length;
}
