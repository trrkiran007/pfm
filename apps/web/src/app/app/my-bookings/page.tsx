'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { Placeholder, StatusBadge } from '../../../components/booking-ui';
import { MemberDeposit } from '../../../components/paid-booking-ui';
import { Button, Card, Notice } from '../../../components/ui';
import { api } from '../../../lib/api';
import { attemptsById, settleAnswer } from '../../../lib/idempotency';
import { formatInstant } from '../../../lib/format';
import { t } from '../../../lib/i18n';
import { apiMessage } from '../../../lib/messages';
import { formatMinor } from '../../../lib/money';
import { useActiveProperty } from '../../../lib/use-property';

type Booking = ResponseOf<'/api/v1/me/bookings', 'get'>['items'][number];
type Amenity = ResponseOf<'/api/v1/properties/{propertyId}/amenities', 'get'>['items'][number];
const CANCELLABLE = ['held', 'pending_approval', 'confirmed'];

/**
 * BKG-03 / BKG-06: the resident's own bookings. Cancelling shows the refund the server calculated. I6 slice 10 (BKG-04, BKG-08,
 * BKG-12): a paid booking shows its total, how it is paid, any refund given as account credit and its deposit's state (never a
 * reason); it is paid and cancelled on its own page, where the refund preview is shown first.
 */
export default function MyBookingsPage() {
  const prop = useActiveProperty();
  const propertyId = prop.propertyId;
  const tz = prop.timezone;
  const [when, setWhen] = useState<'upcoming' | 'past'>('upcoming');
  const [items, setItems] = useState<Booking[] | null>(null);
  const [amenities, setAmenities] = useState<Amenity[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [refunds, setRefunds] = useState<Record<string, { refund: string; currency: string }>>({});
  // m-b: one attempt per booking, so a retry of one row never reuses another row's key.
  const [attemptOf] = useState(() => attemptsById());

  const load = useCallback(async () => {
    setItems(null);
    const { data, error: err } = await api.GET('/api/v1/me/bookings', { params: { query: { when, limit: 50 } } });
    if (data) {
      setItems(data.items);
      setError(null);
    } else setError(apiMessage(err));
  }, [when]);
  useEffect(() => void load(), [load]);

  useEffect(() => {
    if (!propertyId) return;
    void api
      .GET('/api/v1/properties/{propertyId}/amenities', { params: { path: { propertyId }, query: { limit: 200 } } })
      .then(({ data }) => data && setAmenities(data.items));
  }, [propertyId]);

  async function cancel(b: Booking) {
    setError(null);
    try {
      const attempt = attemptOf(b.id);
      const res = await api.POST('/api/v1/properties/{propertyId}/bookings/{bookingId}/cancel', {
        params: {
          path: { propertyId: b.propertyId, bookingId: b.id },
          header: { 'idempotency-key': attempt.key(JSON.stringify({ version: b.version })) },
        },
        body: { version: b.version },
      });
      settleAnswer(attempt, res);
      if (res.data) {
        setRefunds({ ...refunds, [b.id]: { refund: res.data.refund, currency: res.data.currency } });
        setConfirming(null);
        await load();
      } else setError(apiMessage(res.error));
    } catch {
      attemptOf(b.id).settle('retryable');
      setError(t('common.error'));
    }
  }

  const amenityName = (id: string) => amenities.find((a) => a.id === id)?.name ?? t('bookings.unknownAmenity');

  if (prop.status === 'loading' || prop.status === 'idle') return <Placeholder kind="loading" />;
  if (!propertyId || !prop.enabled('booking')) return <Notice kind="error">{t('booking.moduleOff')}</Notice>;

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('myBookings.title')}</h1>
      {error && <Notice kind="error">{error}</Notice>}
      <div role="group" aria-label={t('myBookings.when')} className="flex gap-2">
        {(['upcoming', 'past'] as const).map((w) => (
          <Button
            key={w}
            type="button"
            variant={when === w ? 'primary' : 'secondary'}
            aria-pressed={when === w}
            onClick={() => setWhen(w)}
          >
            {t(`myBookings.${w}`)}
          </Button>
        ))}
      </div>
      <Card title={t(`myBookings.${when}`)}>
        {!items ? (
          <Placeholder kind="loading" />
        ) : items.length === 0 ? (
          <Placeholder kind="empty">{t(`myBookings.empty.${when}`)}</Placeholder>
        ) : (
          <ul className="flex flex-col gap-3">
            {items.map((b) => (
              <li
                key={b.id}
                className="flex flex-col gap-2 rounded-lg border border-slate-200 p-4 dark:border-slate-800"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium">{amenityName(b.amenityId)}</span>
                  <StatusBadge kind="booking" status={b.status} />
                </div>
                <p className="text-sm text-slate-600 dark:text-slate-400">
                  {formatInstant(b.startsAt, tz)} · {t('bookings.headCount', { count: b.headCount })} ·{' '}
                  {formatMinor(b.paymentOption ? b.total : b.fee, b.currency)}
                  {b.paymentOption && <> · {t(`paid.option.${b.paymentOption}`)}</>}
                </p>
                {b.paymentOption && b.refund !== '0' && (
                  <p className="text-sm">{t('paid.refundCreditIs', { amount: formatMinor(b.refund, b.currency) })}</p>
                )}
                {b.paymentOption && <MemberDeposit deposit={b.depositRelease ?? null} currency={b.currency} />}
                {b.status === 'held' && b.paymentOption && <p className="text-sm">{t('paid.heldNeedsPayment')}</p>}
                <Link href={`/app/my-bookings/${b.id}`} className="text-sm underline">
                  {t('paid.openNamed', { name: amenityName(b.amenityId) })}
                </Link>
                {refunds[b.id] && (
                  <p className="text-sm" role="status">
                    {t('myBookings.refundIs', {
                      amount: formatMinor(refunds[b.id]?.refund ?? '0', refunds[b.id]?.currency ?? 'INR'),
                    })}
                  </p>
                )}
                {when === 'upcoming' && CANCELLABLE.includes(b.status) && !b.paymentOption && (
                  <div className="flex flex-wrap gap-2">
                    {confirming === b.id ? (
                      <>
                        <span className="text-sm">{t('myBookings.confirmCancel')}</span>
                        <Button type="button" variant="danger" onClick={() => void cancel(b)}>
                          {t('myBookings.cancelNow')}
                        </Button>
                        <Button type="button" variant="secondary" onClick={() => setConfirming(null)}>
                          {t('myBookings.keep')}
                        </Button>
                      </>
                    ) : (
                      <Button type="button" variant="secondary" onClick={() => setConfirming(b.id)}>
                        {t('myBookings.cancel')}
                      </Button>
                    )}
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
