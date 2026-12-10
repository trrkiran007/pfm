import type { IdempotentResponse } from '@propsquare/application-kernel';
import type { BookingDto } from './dto';
import type { BookingsDeps, R } from './ports';
import { ok } from '@propsquare/shared-kernel';
import { withDepositMode, withPaymentDecision } from './read-decision';

/**
 * I6 slice 6 (BKG-06, API-08): the Receivables ids of the paid bookings among `dtos` (its published read, batched, may be stale);
 * free bookings and a read without the query are answered as they are. Called after the bookings transaction (another context's
 * read never runs inside it). I6 slice 8 fix F11 (OQ-297): the reads and every write answer use it, so they answer alike.
 */
export async function withPaymentRefs(
  d: Pick<BookingsDeps, 'checkout'>,
  tenantId: string,
  propertyId: string,
  dtos: readonly BookingDto[],
): Promise<BookingDto[]> {
  const paid = dtos.filter((b) => b.paymentOption != null).map((b) => b.id);
  const refsOf = d.checkout?.paymentRefs?.bind(d.checkout);
  if (paid.length === 0 || !refsOf) return [...dtos];
  const refs = await refsOf({ tenantId, propertyId, bookingIds: paid });
  return dtos.map((b) =>
    b.paymentOption != null
      ? { ...b, paymentRefs: refs.get(b.id) ?? { offlinePaymentId: null, receiptId: null, invoiceId: null } }
      : b,
  );
}

/** OQ-297 (fix F11): one booking answer with its Receivables ids (a stored answer that already has them is kept as it is). */
export async function withPaymentRefsOne(
  d: Pick<BookingsDeps, 'checkout'>,
  tenantId: string,
  propertyId: string,
  dto: BookingDto,
): Promise<BookingDto> {
  if (dto.paymentRefs !== undefined) return dto;
  return (await withPaymentRefs(d, tenantId, propertyId, [dto]))[0]!;
}

/** OQ-297 (fix F11): a successful write's answer (first or replayed) with the booking's Receivables ids, as GET shows them. */
export async function answerWithPaymentRefs<T extends BookingDto>(
  d: Pick<BookingsDeps, 'checkout'>,
  tenantId: string,
  propertyId: string,
  r: Awaited<R<IdempotentResponse<T>>>,
): R<IdempotentResponse<BookingDto>> {
  if (!r.ok) return r;
  return ok({ ...r.value, body: await withPaymentRefsOne(d, tenantId, propertyId, r.value.body) });
}

/** Who a write answer goes to: staff see the deposit's release mode; a member (as on `/me`) never does. */
export interface AnswerReader {
  readonly tenantId: string;
  readonly propertyId: string;
  readonly userId: string;
  readonly staff: boolean;
}

/**
 * I6 slice 10 fix (OQ-297 with R37 / OQ-308 and R38 / OQ-309): one booking write answer as the next GET shows it: the Receivables
 * ids, a paid booking's payment decision (its own booking_payment rows, read after the write's transaction; Bookings never reads
 * Receivables tables) and, to staff only, the deposit's release mode from `bkg.deposit_release` now. A free booking without a
 * deposit is answered as before.
 */
export async function oneAsRead(
  d: Pick<BookingsDeps, 'checkout' | 'flags' | 'uow'>,
  who: AnswerReader,
  dto: BookingDto,
): Promise<BookingDto> {
  let body = await withPaymentRefsOne(d, who.tenantId, who.propertyId, dto);
  if (body.paymentOption != null) {
    const rows = await d.uow.run({ tenantId: who.tenantId, propertyId: who.propertyId, userId: who.userId }, (tx) =>
      tx.payments.ofBooking(body.id),
    );
    body = withPaymentDecision(body, rows);
  }
  // R40 / OQ-313: a stored answer that already carries the mode keeps it (ADR-0007); only one without it reads the flag now.
  if (who.staff && body.deposit && body.deposit.mode === undefined)
    body = withDepositMode(body, await d.flags.isEnabled(who.tenantId, 'bkg.deposit_release'));
  return body;
}

/** OQ-297: a successful idempotent write's answer (first or replayed) as the next GET shows it; a refusal as it is. */
export async function answerAsRead<T extends BookingDto>(
  d: Pick<BookingsDeps, 'checkout' | 'flags' | 'uow'>,
  who: AnswerReader,
  r: Awaited<R<IdempotentResponse<T>>>,
): R<IdempotentResponse<BookingDto>> {
  if (!r.ok) return r;
  return ok({ ...r.value, body: await oneAsRead(d, who, r.value.body) });
}
