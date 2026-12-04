'use client';

import { useEffect, useRef, useState } from 'react';
import {
  createLapseGate,
  formatCountdown,
  formatSignedMinor,
  holdAnnouncement,
  holdSecondsLeft,
  memberDepositView,
} from '../lib/bookings/paid';
import { t } from '../lib/i18n';
import { formatMinor } from '../lib/money';

/** The money fields every booking read carries (integer paise strings, BR-MNY-01). */
export interface BookingMoney {
  readonly fee: string;
  readonly tax: string;
  readonly deposit: string;
  readonly roundOff: string;
  readonly total: string;
  readonly refund: string;
  readonly currency: string;
  readonly paymentOption: string | null;
  readonly refundSplit?: {
    readonly fee: string;
    readonly tax: string;
    readonly deposit: string;
    readonly roundOff: string;
  } | null;
}

/** BKG-02 / BR-MNY-02 (I6 slice 10): a booking's charge as the server stored it (fee, tax, deposit, round-off, total). */
export function BookingCharge({ booking }: { booking: BookingMoney }) {
  const c = booking.currency;
  return (
    <dl className="grid gap-2 text-sm sm:grid-cols-2">
      <dt className="font-medium">{t('booking.fee')}</dt>
      <dd>{formatMinor(booking.fee, c)}</dd>
      <dt className="font-medium">{t('booking.tax')}</dt>
      <dd>{formatMinor(booking.tax, c)}</dd>
      <dt className="font-medium">{t('booking.deposit')}</dt>
      <dd>{formatMinor(booking.deposit, c)}</dd>
      {booking.roundOff !== '0' && (
        <>
          <dt className="font-medium">{t('quote.roundOff')}</dt>
          <dd>{formatSignedMinor(booking.roundOff, c)}</dd>
        </>
      )}
      <dt className="font-semibold">{t('quote.total')}</dt>
      <dd className="font-semibold">{formatMinor(booking.total, c)}</dd>
      {booking.paymentOption && (
        <>
          <dt className="font-medium">{t('paid.option')}</dt>
          <dd>{t(`paid.option.${booking.paymentOption}`)}</dd>
        </>
      )}
      {booking.refund !== '0' && (
        <>
          <dt className="font-medium">{t('paid.refundCredit')}</dt>
          <dd>{formatMinor(booking.refund, c)}</dd>
        </>
      )}
      {booking.refundSplit && booking.refund !== '0' && (
        <>
          <dt className="font-medium">{t('paid.refundSplit')}</dt>
          <dd>
            {t('paid.refundSplitLine', {
              fee: formatMinor(booking.refundSplit.fee, c),
              tax: formatMinor(booking.refundSplit.tax, c),
              deposit: formatMinor(booking.refundSplit.deposit, c),
            })}
          </dd>
        </>
      )}
    </dl>
  );
}

/**
 * BKG-04 (I6 slice 10): the time left on a hold, counted down from the server's `holdExpiresAt` on the server's clock (`now`,
 * fix F4). The timer itself is silent; a polite region announces the hold when it starts and when it runs out, never every second
 * (fix F13). `onLapse` lets the page re-read the booking: it fires once per hold expiry, however often this re-renders (fix F1).
 */
export function HoldCountdown({
  holdExpiresAt,
  now,
  onLapse,
}: {
  holdExpiresAt: string;
  now: () => number;
  onLapse?: () => void;
}) {
  const [tick, setTick] = useState(() => now());
  const left = holdSecondsLeft(holdExpiresAt, Math.max(tick, now()));
  const gate = useRef(createLapseGate());
  const start = useRef<{ expiresAt: string; seconds: number } | null>(null);
  if (start.current?.expiresAt !== holdExpiresAt) start.current = { expiresAt: holdExpiresAt, seconds: left };
  useEffect(() => {
    if (left <= 0) {
      if (gate.current.fire(holdExpiresAt, left)) onLapse?.();
      return;
    }
    const timer = setTimeout(() => setTick(now()), 1000);
    return () => clearTimeout(timer);
  }, [left, holdExpiresAt, now, onLapse]);
  const said = holdAnnouncement(start.current.seconds, left);
  return (
    <>
      <p className="text-sm">
        <span role="timer" aria-live="off" className="font-semibold tabular-nums">
          {left > 0 ? t('paid.holdLeft', { time: formatCountdown(left) }) : t('paid.holdLapsed')}
        </span>
      </p>
      <p role="status" aria-live="polite" className="sr-only">
        {'vars' in said ? t(said.key, said.vars) : t(said.key)}
      </p>
    </>
  );
}

/** BKG-12 / OQ-297 (I6 slice 10): the deposit's state and amounts for the member (never a reason). */
export function MemberDeposit({
  deposit,
  currency,
}: {
  deposit: Parameters<typeof memberDepositView>[0];
  currency: string;
}) {
  const view = memberDepositView(deposit);
  if (!view) return null;
  return (
    <p className="text-sm">
      {t(`paid.deposit.${view.state}`, {
        held: formatMinor(view.held, currency),
        released: formatMinor(view.released ?? '0', currency),
        deducted: formatMinor(view.deducted ?? '0', currency),
      })}
    </p>
  );
}
