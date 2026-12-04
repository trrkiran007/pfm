'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { Placeholder, StatusBadge } from '../../../../../../../components/booking-ui';
import {
  PaymentOutcome,
  useMyPayment,
  usePaymentVerify,
  type OutcomePayment,
} from '../../../../../../../components/payment-verify';
import { PageStates } from '../../../../../../../components/payments-ui';
import { Button, Card, Notice } from '../../../../../../../components/ui';
import { api } from '../../../../../../../lib/api';
import { bookingReturnView } from '../../../../../../../lib/bookings/paid';
import { t } from '../../../../../../../lib/i18n';
import { parseReturn, type CheckoutReturn } from '../../../../../../../lib/payments/checkout';
import { dismissalHelpKey, dismissalNoticeKey } from '../../../../../../../lib/payments/dismissal';
import { itemState } from '../../../../../../../lib/payments/view-state';
import { useActiveProperty } from '../../../../../../../lib/use-property';

type Booking = ResponseOf<'/api/v1/me/bookings/{bookingId}', 'get'>;

/**
 * I6 slice 10 (PAY-03, BKG-04, BR-BKG-03, OQ-183, OQ-218): the return from hosted checkout for a booking order. As the I5
 * return page, it never marks anything paid: it sends the gateway payment id and the checkout signature from the fragment to the
 * server's verify step (or, with none, reads the payment by its id) and shows the server's state; the fragment is cleared once
 * read. It then reads the booking: confirmed, awaiting staff approval, still being decided, or, when the hold had lapsed, the
 * server's own answer (confirmed if the slot was still free, otherwise the money stays as account credit, BR-BKG-03).
 */
export default function BookingPaymentReturnPage() {
  const { bookingId, paymentId } = useParams<{ bookingId: string; paymentId: string }>();
  const prop = useActiveProperty();
  const propertyId = prop.propertyId ?? '';
  const [checkout, setCheckout] = useState<CheckoutReturn | null>(null);
  const [booking, setBooking] = useState<Booking | null>(null);
  const [bookingError, setBookingError] = useState<unknown>(null);
  const { payment, error, busy, verify } = usePaymentVerify(paymentId, propertyId);
  const mine = useMyPayment(paymentId, propertyId);

  useEffect(() => {
    const read = parseReturn(window.location.hash);
    setCheckout(read);
    if (window.location.hash) window.history.replaceState(null, '', window.location.pathname);
  }, []);

  const readBooking = useCallback(async () => {
    if (!propertyId) return;
    // Fix F12: a failed booking read is an error state with reload, never an endless "checking".
    try {
      const { data, error: readError } = await api.GET('/api/v1/me/bookings/{bookingId}', {
        params: { path: { bookingId }, query: { propertyId } },
      });
      if (data) {
        setBooking(data);
        setBookingError(null);
      } else setBookingError(readError ?? { error: { code: 'UNKNOWN' } });
    } catch (e) {
      setBookingError(e);
    }
  }, [propertyId, bookingId]);

  const check = useCallback(async () => {
    if (!checkout || !propertyId) return;
    if (checkout.gatewayPaymentId) await verify(checkout);
    else await mine.read();
    await readBooking();
  }, [checkout, propertyId, verify, mine.read, readBooking]);

  useEffect(() => void check(), [check]);

  const shown: OutcomePayment | null = payment ?? (mine.view?.kind === 'payment' ? mine.view.payment : null);
  // R37 / OQ-308 (fix F5): the booking's payment decision makes "unplaced" definite credit.
  const view = bookingReturnView(shown, booking, bookingError);
  const state = view.kind === 'state' ? view.state : null;
  const notice = mine.view ? dismissalNoticeKey('return', mine.view) : null;

  if (prop.status === 'loading' || prop.status === 'idle') return <Placeholder kind="loading" />;

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('paid.returnTitle')}</h1>
      {checkout?.gatewayPaymentId && (
        <PageStates state={itemState(payment, error)} error={error} onReload={() => void check()} />
      )}
      {checkout && !checkout.gatewayPaymentId && mine.view === null && (
        <p aria-busy="true">{t('payments.checkout.checking')}</p>
      )}
      {checkout && !checkout.gatewayPaymentId && notice && <Notice kind="info">{t(notice)}</Notice>}
      {checkout && !checkout.gatewayPaymentId && mine.view?.kind === 'error' && (
        <PageStates state="error" error={mine.view.error} onReload={() => void check()} />
      )}
      {shown && checkout && (
        <PaymentOutcome
          payment={shown}
          busy={busy || mine.busy}
          failedAttempt={checkout.status === 'failed'}
          helpKey={checkout.gatewayPaymentId ? null : dismissalHelpKey(shown.state)}
          onCheckAgain={() => void check()}
        />
      )}
      {view.kind === 'error' && (
        <div className="flex flex-col gap-2">
          <Notice kind="error">{t('paid.bookingReadFailed')}</Notice>
          <PageStates state="error" error={bookingError} onReload={() => void readBooking()} />
        </div>
      )}
      {view.kind === 'loading' && <p aria-busy="true">{t('payments.checkout.checking')}</p>}
      {booking && state && (
        <Card title={t(`paid.return.${state}`)}>
          <div className="flex flex-col gap-3 text-sm">
            <p className="flex flex-wrap items-center gap-2">
              <StatusBadge kind="booking" status={booking.status} />
            </p>
            <p>{t(`paid.return.${state}.help`)}</p>
            {(state === 'deciding' || state === 'lapsed') && (
              <div>
                <Button type="button" variant="secondary" disabled={busy} onClick={() => void check()}>
                  {t('payments.return.checkAgain')}
                </Button>
              </div>
            )}
          </div>
        </Card>
      )}
      <p className="flex flex-wrap gap-4 text-sm">
        <Link className="underline" href={`/app/my-bookings/${bookingId}`}>
          {t('paid.openBooking')}
        </Link>
        <Link className="underline" href="/app/my-bookings">
          {t('paid.backMine')}
        </Link>
      </p>
    </div>
  );
}
