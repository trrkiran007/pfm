import {
  abortable,
  appError,
  AppErrorCodes,
  auditBy,
  idempotentWrite,
  must,
  systemRequest,
  type AuditEntry,
  type AuditRecorder,
  type EventOutbox,
  type IdempotentResponse,
  type RequestMeta,
} from '@propsquare/application-kernel';
import {
  decideDepositRelease,
  heldDepositOf,
  releaseDepositInFull,
  type Booking,
  type DepositDecision,
} from '@propsquare/domain-bookings';
import {
  authorize,
  domainError,
  err,
  ok,
  type Actor,
  type DomainError,
  type IdGenerator,
} from '@propsquare/shared-kernel';
import { auditDenialAfter, enterBooking, versionConflict, type BookingEntered, type Deny } from './access';
import { toBookingDto, type BookingDepositDto, type BookingDto } from './dto';
import { BookingEvents } from './events';
import { placedAccountOf } from './refunds';
import { answerAsRead } from './payment-refs';
import { withDepositMode } from './read-decision';
import type {
  BookingDepositRepository,
  BookingDepositRow,
  BookingJobTx,
  DepositSweepCursor,
  BookingPaymentRow,
  BookingsDeps,
  BookingsMonitor,
  BookingsTx,
  R,
} from './ports';

/** NFR-13 (ids only): a deposit decision with no payment decision naming the account its credit goes back to. */
export const BOOKING_DEPOSIT_RELEASE_WITHOUT_ACCOUNT_ALERT = 'booking_deposit_release_without_account';
/**
 * OQ-300 (owner ruling R35, fix F2, NFR-13): with `bkg.deposit_release` on, deposits undecided longer than the property's N days
 * after their end. One alert per property per sweep tick with the count of newly overdue deposits (each deposit alerted once), and
 * a metric of the same name counted once per deposit; ids and counts only.
 */
export const BOOKING_DEPOSIT_UNDECIDED_ALERT = 'bookings_deposit_undecided';

/** OQ-299 (owner ruling R34): deducting from or forfeiting a deposit (tenant admin and property manager only). */
export const DEPOSIT_DEDUCTION_PERMISSION = 'booking.deposit_deduction:update' as const;

/** BKG-12: staff's deposit decision as the route parses it. */
export interface DepositReleaseInput {
  /** The booking's version (a release does not change the booking, so its version stays). */
  readonly version: number;
  /** Integer paise; 0 forfeits the deposit. */
  readonly releasedMinor: bigint;
  /** Required for any deduction (1 to 300 trimmed characters); ignored for a release in full. */
  readonly reason: string | null;
  readonly idempotency: { readonly key: string; readonly requestHash: string };
}

const STATUS_VIEW: Readonly<Record<Booking['status'], BookingDepositDto['state']>> = {
  held: 'not_taken',
  expired: 'not_taken',
  pending_approval: 'held',
  confirmed: 'held',
  checked_in: 'held',
  completed: 'held',
  no_show: 'held',
  cancelled: 'refunded',
  rejected: 'refunded',
};

/**
 * BKG-12: the deposit of `b` as the API shows it, from its decision when there is one (else from the booking's status); null for
 * a booking that took no deposit. The deduction reason is on staff answers only (never a consumer's read or `/me`).
 */
export function depositView(
  b: Booking,
  row: BookingDepositRow | null,
  view: { readonly staff: boolean },
): BookingDepositDto | null {
  const held = heldDepositOf(b);
  if (held <= 0n) return null;
  if (!row)
    return {
      state: STATUS_VIEW[b.status],
      heldMinor: held.toString(),
      releasedMinor: null,
      deductedMinor: null,
      decidedBy: null,
      decidedAt: null,
      ...(view.staff ? { reason: null } : {}),
    };
  return {
    state: row.state,
    heldMinor: row.heldMinor.toString(),
    releasedMinor: row.releasedMinor.toString(),
    deductedMinor: row.deductedMinor.toString(),
    decidedBy: row.decidedBy,
    decidedAt: row.decidedAt.toISOString(),
    ...(view.staff ? { reason: row.reason } : {}),
  };
}

/** BKG-12: the deposit views of `bookings` (one batched read, API-08); none where the transaction has no deposit repository. */
export async function depositsOf(
  deposits: BookingDepositRepository | undefined,
  bookings: readonly Booking[],
): Promise<Map<string, BookingDepositRow>> {
  const ids = bookings.filter((b) => heldDepositOf(b) > 0n).map((b) => b.id);
  if (!deposits || ids.length === 0) return new Map();
  return new Map((await deposits.ofBookings(ids)).map((r) => [r.bookingId, r] as const));
}

/** BKG-12: the booking answer with its deposit view (when it took one). */
export function withDeposit(dto: BookingDto, b: Booking, row: BookingDepositRow | null, staff: boolean): BookingDto {
  const deposit = depositView(b, row, { staff });
  return deposit ? { ...dto, deposit } : dto;
}

const noAccount = (): DomainError =>
  domainError(AppErrorCodes.INVALID_STATE, 'The deposit of this booking cannot be released now', [
    { entity: 'Booking', reason: 'no_account' },
  ]);

interface DecisionTx {
  readonly deposits: BookingDepositRepository;
  readonly audit: AuditRecorder;
  readonly outbox: EventOutbox;
}

/**
 * BKG-12 / OQ-220 / ADR-0006 / ADR-0014: the decision row, its audit row (amounts, state, who decided and the reason's length,
 * never its words) and `bookings.deposit.released.v1` (no reason), in the caller's transaction.
 */
async function recordDecision(
  tx: DecisionTx,
  b: Booking,
  d: DepositDecision,
  accountId: string,
  id: string,
  who: Pick<AuditEntry, 'actorUserId' | 'actorKind' | 'meta'>,
): Promise<BookingDepositRow> {
  const row: BookingDepositRow = {
    id,
    tenantId: b.tenantId,
    propertyId: b.propertyId,
    bookingId: b.id,
    accountId,
    state: d.state,
    heldMinor: d.heldMinor,
    releasedMinor: d.releasedMinor,
    deductedMinor: d.deductedMinor,
    reason: d.reason,
    decidedBy: d.decidedBy,
    decidedAt: d.decidedAt,
    decidedByUserId: d.decidedBy === 'staff' ? who.actorUserId : null,
  };
  await tx.deposits.insert(row);
  await tx.audit.record({
    ...who,
    action: 'bookings.deposit.released',
    entityType: 'booking_deposit',
    entityId: row.id,
    tenantId: b.tenantId,
    propertyId: b.propertyId,
    after: {
      bookingId: b.id,
      state: row.state,
      heldMinor: row.heldMinor.toString(),
      releasedMinor: row.releasedMinor.toString(),
      deductedMinor: row.deductedMinor.toString(),
      decidedBy: row.decidedBy,
      // ADR-0014: the reason's length only, never its words.
      reasonLength: row.reason === null ? 0 : [...row.reason].length,
    },
  });
  await tx.outbox.append({
    type: BookingEvents.depositReleased,
    tenantId: b.tenantId,
    propertyId: b.propertyId,
    aggregateId: b.id,
    payload: {
      bookingId: b.id,
      depositId: row.id,
      amenityId: b.amenityId,
      memberId: b.memberId,
      accountId,
      state: row.state,
      heldMinor: row.heldMinor.toString(),
      releasedMinor: row.releasedMinor.toString(),
      deductedMinor: row.deductedMinor.toString(),
      decidedBy: row.decidedBy,
      // A decision is made once: its version is always 1.
      version: 1,
    },
  });
  return row;
}

const need = <T>(v: T | undefined, what: string): T => {
  if (v === undefined) throw new Error(`the bookings unit of work has no ${what}`);
  return v;
};

/**
 * I6 slice 8 (BKG-12, OQ-220, OQ-221, BR-BKG-09; Q-12 P1 behind `bkg.deposit_release`): staff (booking:update: tenant admin,
 * property manager, front desk) decide the deposit of an ended paid booking once: in full, in part with a reason, or forfeited
 * (0 with a reason). A deduction or forfeiture also needs `booking.deposit_deduction:update` (OQ-299: tenant admin and property
 * manager; front desk releases in full only). One transaction: the booking row FOR UPDATE (so a staff decision and the sweep run one after the other), its
 * version, the decision read after the lock, the pure decision, then the row, audit and event. Idempotent (ADR-0007). With the flag
 * off the route is the P1 404 FEATURE_DISABLED (the system sweep releases in full instead).
 */
export class BookingDepositService {
  constructor(private readonly d: BookingsDeps) {}

  async release(
    actor: Actor,
    propertyId: string,
    bookingId: string,
    input: DepositReleaseInput,
    meta: RequestMeta,
  ): R<IdempotentResponse<BookingDto>> {
    const e = await enterBooking(this.d, actor, propertyId, 'booking:update', meta, { type: 'booking', id: bookingId });
    if (!e.ok) return e;
    const scope = e.value;
    if (scope.own)
      return err(
        domainError('FORBIDDEN', 'You do not have permission for this action', [{ permission: 'booking:update' }]),
      );
    // ADR-0007 (ct m3): the stored answer of a key is read before the flag, so a decision replayed after the flag was turned off
    // still answers its first result.
    const stored = await this.d.uow.storedIdempotency(
      { tenantId: scope.tenantId, propertyId },
      actor.userId,
      input.idempotency.key,
    );
    if (stored && stored.statusCode !== null) {
      if (stored.requestHash !== input.idempotency.requestHash)
        return err(
          appError(
            AppErrorCodes.IDEMPOTENCY_KEY_REUSED,
            'This Idempotency-Key was already used for a different request',
          ),
        );
      // OQ-297 (F11): with the booking's Receivables ids, as GET shows them.
      return answerAsRead(
        this.d,
        { tenantId: scope.tenantId, propertyId, userId: actor.userId, staff: !scope.own },
        ok({ status: stored.statusCode, body: stored.response as BookingDto, replayed: true }),
      );
    }
    if (!(await this.d.flags.isEnabled(scope.tenantId, 'bkg.deposit_release')))
      return err(
        domainError(AppErrorCodes.FEATURE_DISABLED, 'Deposit release is not enabled for this tenant', [
          { flag: 'bkg.deposit_release' },
        ]),
      );
    const decided = await auditDenialAfter(this.d, actor, 'booking:update', scope, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run({ tenantId: scope.tenantId, propertyId, userId: actor.userId }, async (tx) =>
          ok(
            await idempotentWrite(
              tx.idempotency,
              {
                key: input.idempotency.key,
                tenantId: scope.tenantId,
                actorId: actor.userId,
                requestHash: input.idempotency.requestHash,
                now: this.d.clock.now(),
              },
              async () => {
                // R40 / OQ-313: the release mode is stored with the first answer (the flag was checked on above), so a replay
                // answers it unchanged (ADR-0007).
                const body = withDepositMode(
                  must(await this.releaseIn(tx, actor, bookingId, scope, deny, input, meta)),
                  true,
                );
                return { status: 200, body };
              },
            ),
          ),
        ),
      ),
    );
    // OQ-297 (F11): the answer carries the Receivables ids as GET does (read after the transaction).
    // I6 slice 10 fix (R37, R38, owner rulings R39 and R40): and the payment decision; the release mode is the stored one
    // (read now only for a stored answer that has none).
    return answerAsRead(
      this.d,
      { tenantId: scope.tenantId, propertyId, userId: actor.userId, staff: !scope.own },
      decided,
    );
  }

  private async releaseIn(
    tx: BookingsTx,
    actor: Actor,
    bookingId: string,
    _scope: BookingEntered,
    deny: Deny,
    input: DepositReleaseInput,
    meta: RequestMeta,
  ): R<BookingDto> {
    const deposits = need(tx.deposits, 'deposit repository');
    const b = await tx.bookings.get(bookingId, { forUpdate: true });
    if (!b) return deny({ type: 'booking', id: bookingId });
    if (b.version !== input.version) return err(versionConflict());
    // Read after the lock: a decision committed by the sweep (or another request) meanwhile is seen.
    const decided = (await deposits.ofBookings([b.id])).length > 0;
    const decision = decideDepositRelease(b, {
      releasedMinor: input.releasedMinor,
      reason: input.reason,
      now: this.d.clock.now(),
      decidedBy: 'staff',
      decided,
    });
    if (!decision.ok) return err(decision.error);
    // OQ-299 (owner ruling R34): a deduction or a forfeiture (released below held) is the tenant admin's or the property manager's
    // only; front desk releases in full. Checked here, before anything is written (403, no denial row: the booking is in scope).
    if (
      decision.value.deductedMinor > 0n &&
      !authorize(actor, DEPOSIT_DEDUCTION_PERMISSION, { tenantId: b.tenantId, propertyId: b.propertyId }).ok
    )
      return err(
        domainError('FORBIDDEN', 'You do not have permission for this action', [
          { permission: DEPOSIT_DEDUCTION_PERMISSION },
        ]),
      );
    const accountId = placedAccountOf(await tx.payments.ofBooking(b.id));
    if (accountId === null) {
      this.d.monitor?.alert(BOOKING_DEPOSIT_RELEASE_WITHOUT_ACCOUNT_ALERT, {
        tenantId: b.tenantId,
        propertyId: b.propertyId,
        bookingId: b.id,
      });
      return err(noAccount());
    }
    const row = await recordDecision(
      { deposits, audit: tx.audit, outbox: tx.outbox },
      b,
      decision.value,
      accountId,
      this.d.ids.next(),
      auditBy(actor, meta),
    );
    return ok(withDeposit(toBookingDto(b, { staff: true }), b, row, true));
  }
}

/**
 * OQ-220 (I6 slice 8): one batch of the flag-off deposit sweep in the caller's tenant transaction. Each claimed booking (locked
 * FOR UPDATE SKIP LOCKED) is checked again for a decision after the lock (a staff release, or another tick, may have committed
 * since the claim's snapshot), then its whole deposit is released by the system at the injected clock: the row, an audit row
 * (actor system) and `bookings.deposit.released.v1`. Idempotent: a decided deposit is never claimed or released again.
 */
export async function releaseEndedDepositsIn(
  tx: BookingJobTx,
  ids: IdGenerator,
  now: Date,
  limit: number,
  monitor?: BookingsMonitor,
  after?: DepositSweepCursor,
): Promise<{
  readonly outcome: { readonly released: number };
  readonly more: boolean;
  /** F8: the (end, id) of the last claimed booking; the next batch claims past it. */
  readonly next: DepositSweepCursor | null;
}> {
  const sweep = tx.depositSweep;
  const deposits = tx.deposits;
  const payments = tx.payments;
  if (!sweep || !deposits || !payments) throw new Error('the bookings job transaction has no deposit sweep');
  const due = await sweep.claimEnded(now, limit, after);
  const already = new Set((await deposits.ofBookings(due.map((b) => b.id))).map((r) => r.bookingId));
  let released = 0;
  for (const b of due) {
    if (already.has(b.id)) continue;
    const decision = releaseDepositInFull(b, now, false);
    if (!decision.ok) continue;
    const accountId = placedAccountOf((await payments.ofBooking(b.id)) as BookingPaymentRow[]);
    if (accountId === null) {
      monitor?.alert(BOOKING_DEPOSIT_RELEASE_WITHOUT_ACCOUNT_ALERT, {
        tenantId: b.tenantId,
        propertyId: b.propertyId,
        bookingId: b.id,
      });
      continue;
    }
    const id = ids.next();
    await recordDecision({ deposits, audit: tx.audit, outbox: tx.outbox }, b, decision.value, accountId, id, {
      actorUserId: null,
      actorKind: 'system',
      meta: systemRequest(ids.next()),
    });
    released += 1;
  }
  // F8 (arch m3, AB12): a full batch may have more behind it even when every row was skipped (no account); the cursor moves
  // past the skipped rows, so they never starve the deposits behind them.
  const last = due[due.length - 1];
  return {
    outcome: { released },
    more: due.length === limit,
    next: last ? { endsAt: last.endsAt, id: last.id } : null,
  };
}
