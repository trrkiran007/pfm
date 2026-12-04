'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { Placeholder, StatusBadge } from '../../../../components/booking-ui';
import { BookingCharge, HoldCountdown, MemberDeposit } from '../../../../components/paid-booking-ui';
import { Button, Card, Notice } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import {
  bookingCheckoutTarget,
  expiredNoticeKey,
  heldView,
  parseHeldChoice,
  type BookingOrderBody,
} from '../../../../lib/bookings/paid';
import { FAKE_CHECKOUT_URL, RAZORPAY_CHECKOUT_ENABLED } from '../../../../lib/client-info';
import { errorCodeOf } from '../../../../lib/errors';
import { formatInstant, timeOfDay } from '../../../../lib/format';
import { t } from '../../../../lib/i18n';
import { createAttempt, settleAnswer } from '../../../../lib/idempotency';
import { apiMessage } from '../../../../lib/messages';
import { formatMinor } from '../../../../lib/money';
import { checkoutMode } from '../../../../lib/payments/checkout';
import { useActiveProperty } from '../../../../lib/use-property';
import { useServerNow } from '../../../../lib/use-server-clock';

type Booking = ResponseOf<'/api/v1/me/bookings/{bookingId}', 'get'>;
type Preview = ResponseOf<'/api/v1/properties/{propertyId}/bookings/{bookingId}/cancellation-preview', 'get'>;

const CANCELLABLE = ['held', 'pending_approval', 'confirmed'];
/** BKG-04 (fix F1): after the hold lapses the page re-reads now and, if the sweep has not run yet, once more after this. */
const LAPSE_REREAD_MS = 5_000;
const CHECKOUT_MODE = checkoutMode({ fakeCheckoutBase: FAKE_CHECKOUT_URL, razorpayEnabled: RAZORPAY_CHECKOUT_ENABLED });

/**
 * I6 slice 10 (BKG-04, BKG-08, BKG-12, OQ-213, OQ-218, OQ-56, BR-BKG-05): one of the member's bookings. A paid hold shows the
 * time left from the server's hold expiry and pays online (the booking's order through hosted checkout, closed when the hold
 * runs out) or from account credit. Cancelling first shows the server's refund preview (the refund is account credit). The
 * payment, the refund and the deposit are shown as the server holds them; no amount is computed here (API-04).
 */
export default function MyBookingPage() {
  const { bookingId } = useParams<{ bookingId: string }>();
  const prop = useActiveProperty();
  const propertyId = prop.propertyId;
  const tz = prop.timezone;
  const [booking, setBooking] = useState<Booking | null>(null);
  const [amenityName, setAmenityName] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const payAttempt = useRef(createAttempt());
  const creditAttempt = useRef(createAttempt());
  const cancelAttempt = useRef(createAttempt());
  const serverNow = useServerNow();
  /** OQ-306 (fix F3): the method and quoted fee chosen on the booking screen (in this page's query), sent with the order. */
  const [orderBody, setOrderBody] = useState<BookingOrderBody>({});
  const [lapsedFor, setLapsedFor] = useState<string | null>(null);
  useEffect(() => setOrderBody(parseHeldChoice(window.location.search)), []);

  const load = useCallback(async () => {
    if (!propertyId) return;
    const { data, error: err } = await api.GET('/api/v1/me/bookings/{bookingId}', {
      params: { path: { bookingId }, query: { propertyId } },
    });
    if (data) {
      setBooking(data);
      setError(null);
    } else setError(apiMessage(err));
  }, [propertyId, bookingId]);
  useEffect(() => void load(), [load]);

  /** BKG-04 (fix F1, arch M1): one re-read when the hold runs out, and at most one delayed re-read while it is not yet swept. */
  const holdExpiresAt = booking?.holdExpiresAt ?? null;
  const onLapse = useCallback(() => {
    setLapsedFor(holdExpiresAt);
    void load();
  }, [load, holdExpiresAt]);
  useEffect(() => {
    if (!lapsedFor) return;
    const timer = setTimeout(() => void load(), LAPSE_REREAD_MS);
    return () => clearTimeout(timer);
  }, [lapsedFor, load]);

  const amenityId = booking?.amenityId;
  useEffect(() => {
    if (!propertyId || !amenityId) return;
    void api
      .GET('/api/v1/properties/{propertyId}/amenities/{amenityId}', { params: { path: { propertyId, amenityId } } })
      .then(({ data }) => data && setAmenityName(data.amenity.name));
  }, [propertyId, amenityId]);

  /** PAY-01 / OQ-218: the booking's order, then hosted checkout with the hold left as its timeout. */
  async function payOnline() {
    if (!booking || !propertyId) return;
    setError(null);
    setNotice(null);
    if (CHECKOUT_MODE === null) return setNotice(t('payments.pay.unavailable'));
    setBusy(true);
    try {
      const res = await api.POST('/api/v1/properties/{propertyId}/bookings/{bookingId}/payment-order', {
        params: {
          path: { propertyId, bookingId },
          header: { 'idempotency-key': payAttempt.current.key(JSON.stringify(orderBody)) },
        },
        body: orderBody,
      });
      // OQ-218 (fix F4): the time since the server answered, on a monotonic clock (never the device's wall clock).
      const answeredAt = performance.now();
      settleAnswer(payAttempt.current, res);
      if (!res.data) {
        setBusy(false);
        return failed(res.error);
      }
      const target = bookingCheckoutTarget({
        mode: CHECKOUT_MODE,
        fakeCheckoutBase: FAKE_CHECKOUT_URL,
        webOrigin: window.location.origin,
        order: res.data,
        elapsedMs: performance.now() - answeredAt,
      });
      if (target.kind === 'go') return window.location.assign(target.url);
      setBusy(false);
      if (target.kind === 'expired') {
        setNotice(t('paid.holdLapsed'));
        await load();
      } else setNotice(t('payments.pay.unavailable'));
    } catch {
      payAttempt.current.settle('retryable');
      setBusy(false);
      setError(t('common.error'));
    }
  }

  /** OQ-213: pay the whole total from the account's usable credit (the server re-checks it). */
  async function payFromCredit() {
    if (!booking || !propertyId) return;
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const res = await api.POST('/api/v1/properties/{propertyId}/bookings/{bookingId}/pay-from-credit', {
        params: { path: { propertyId, bookingId }, header: { 'idempotency-key': creditAttempt.current.key() } },
        body: {},
      });
      settleAnswer(creditAttempt.current, res);
      if (res.data) {
        setNotice(t('paid.creditPaid', { status: t(`booking.status.${res.data.status}`) }));
        await load();
      } else failed(res.error);
    } catch {
      creditAttempt.current.settle('retryable');
      setError(t('common.error'));
    } finally {
      setBusy(false);
    }
  }

  function failed(err: unknown) {
    const code = errorCodeOf(err);
    if (code === 'HOLD_EXPIRED') {
      setNotice(t('paid.holdLapsed'));
      void load();
    } else if (code === 'COLLECTING_ENTITY_CHANGED' || code === 'CONVENIENCE_FEE_CHANGED') setError(t('paid.requote'));
    else setError(apiMessage(err));
  }

  /** OQ-56: what cancelling now would refund (the server's preview); nothing changes yet. */
  async function showPreview() {
    if (!booking || !propertyId) return;
    setError(null);
    setNotice(null);
    const { data, error: err } = await api.GET(
      '/api/v1/properties/{propertyId}/bookings/{bookingId}/cancellation-preview',
      { params: { path: { propertyId, bookingId }, query: {} } },
    );
    if (data) setPreview(data);
    else setError(apiMessage(err));
  }

  async function cancel() {
    if (!booking || !propertyId) return;
    setError(null);
    setBusy(true);
    try {
      const body = { version: booking.version };
      const res = await api.POST('/api/v1/properties/{propertyId}/bookings/{bookingId}/cancel', {
        params: {
          path: { propertyId, bookingId },
          header: { 'idempotency-key': cancelAttempt.current.key(JSON.stringify(body)) },
        },
        body,
      });
      settleAnswer(cancelAttempt.current, res);
      if (res.data) {
        setPreview(null);
        setNotice(t('myBookings.refundIs', { amount: formatMinor(res.data.refund, res.data.currency) }));
        await load();
      } else setError(apiMessage(res.error));
    } catch {
      cancelAttempt.current.settle('retryable');
      setError(t('common.error'));
    } finally {
      setBusy(false);
    }
  }

  if (prop.status === 'loading' || prop.status === 'idle') return <Placeholder kind="loading" />;
  if (!propertyId || !prop.enabled('booking')) return <Notice kind="error">{t('booking.moduleOff')}</Notice>;
  if (!booking)
    return error ? (
      <div className="flex flex-col gap-3">
        <Notice kind="error">{error}</Notice>
        <Link href="/app/my-bookings" className="text-sm underline">
          {t('paid.backMine')}
        </Link>
      </div>
    ) : (
      <Placeholder kind="loading" />
    );

  // BKG-04 (fix F5, ct m7): a hold past its expiry on the server's clock is lapsed even before the sweep marks it expired.
  const held = heldView(booking, serverNow()) === 'pay' && lapsedFor !== booking.holdExpiresAt;
  const expiredKey = expiredNoticeKey(booking);
  const invoiceId = booking.paymentRefs?.invoiceId ?? null;
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center gap-3">
        <Link href="/app/my-bookings" className="text-sm underline">
          {t('paid.backMine')}
        </Link>
        <h1 className="text-2xl font-semibold">{amenityName ?? t('booking.title')}</h1>
        <StatusBadge kind="booking" status={booking.status} />
      </div>
      {error && <Notice kind="error">{error}</Notice>}
      {notice && (
        <div role="status">
          <Notice kind="info">{notice}</Notice>
        </div>
      )}

      {held && (
        <Card title={t('paid.payTitle')}>
          <div className="flex flex-col gap-3">
            <HoldCountdown holdExpiresAt={booking.holdExpiresAt!} now={serverNow} onLapse={onLapse} />
            <p className="text-sm">{t('paid.payHelp', { amount: formatMinor(booking.total, booking.currency) })}</p>
            {orderBody.method && orderBody.convenienceFee !== undefined && booking.paymentOption === 'online' && (
              <p className="text-sm">
                {t('paid.payMethodLine', {
                  method: t(`quote.method.${orderBody.method}`),
                  fee: formatMinor(orderBody.convenienceFee, booking.currency),
                })}
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              {booking.paymentOption === 'account_credit' ? (
                <Button type="button" disabled={busy} onClick={() => void payFromCredit()}>
                  {t('paid.payFromCredit')}
                </Button>
              ) : (
                <Button type="button" disabled={busy} onClick={() => void payOnline()}>
                  {t('paid.payNow')}
                </Button>
              )}
            </div>
          </div>
        </Card>
      )}
      {booking.status === 'pending_approval' && booking.paymentOption && (
        <Notice kind="info">{t('paid.awaitingApproval')}</Notice>
      )}
      {booking.status === 'held' && !held && booking.paymentOption && (
        <div role="status">
          <Notice kind="info">{t('paid.holdLapsed')}</Notice>
        </div>
      )}
      {expiredKey && <Notice kind="info">{t(expiredKey)}</Notice>}

      <Card title={t('booking.details')}>
        <dl className="mb-3 grid gap-2 text-sm sm:grid-cols-2">
          <dt className="font-medium">{t('booking.starts')}</dt>
          <dd>{formatInstant(booking.startsAt, tz)}</dd>
          <dt className="font-medium">{t('booking.ends')}</dt>
          <dd>{timeOfDay(booking.endsAt, tz)}</dd>
          <dt className="font-medium">{t('bookings.headCountLabel')}</dt>
          <dd>{booking.headCount}</dd>
        </dl>
        <BookingCharge booking={booking} />
        <div className="mt-3 flex flex-col gap-2">
          <MemberDeposit deposit={booking.depositRelease ?? null} currency={booking.currency} />
          {invoiceId && (
            <Link href={`/app/my-billing/invoices/${invoiceId}`} className="text-sm underline">
              {t('paid.invoiceLink')}
            </Link>
          )}
        </div>
      </Card>

      {CANCELLABLE.includes(booking.status) && (
        <Card title={t('paid.cancelTitle')}>
          {!preview ? (
            <Button type="button" variant="secondary" disabled={busy} onClick={() => void showPreview()}>
              {t('myBookings.cancel')}
            </Button>
          ) : (
            <div className="flex flex-col gap-3 text-sm">
              <p>
                {preview.basis === 'unpaid'
                  ? t('paid.preview.unpaid')
                  : t('paid.preview.refund', {
                      amount: formatMinor(preview.total, preview.currency),
                      percent: preview.percent,
                    })}
              </p>
              {preview.basis !== 'unpaid' && (
                <p>
                  {t('paid.refundSplitLine', {
                    fee: formatMinor(preview.fee, preview.currency),
                    tax: formatMinor(preview.tax, preview.currency),
                    deposit: formatMinor(preview.deposit, preview.currency),
                  })}
                </p>
              )}
              <p>{t('myBookings.confirmCancel')}</p>
              <div className="flex flex-wrap gap-2">
                <Button type="button" variant="danger" disabled={busy} onClick={() => void cancel()}>
                  {t('myBookings.cancelNow')}
                </Button>
                <Button type="button" variant="secondary" onClick={() => setPreview(null)}>
                  {t('myBookings.keep')}
                </Button>
              </div>
            </div>
          )}
        </Card>
      )}
    </div>
  );
}
