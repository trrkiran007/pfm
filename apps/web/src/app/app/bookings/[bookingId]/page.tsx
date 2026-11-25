'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { Fragment, useCallback, useEffect, useState } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { Placeholder, StatusBadge } from '../../../../components/booking-ui';
import { Button, Card, Field, Notice } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import { createAttempt, settleAnswer } from '../../../../lib/idempotency';
import { formatInstant, timeOfDay } from '../../../../lib/format';
import { t } from '../../../../lib/i18n';
import { apiMessage } from '../../../../lib/messages';
import { formatMinor } from '../../../../lib/money';
import { useSession } from '../../../../lib/session';
import { useActiveProperty } from '../../../../lib/use-property';

type Booking = ResponseOf<'/api/v1/properties/{propertyId}/bookings/{bookingId}', 'get'>;
type Action = 'approve' | 'reject' | 'check-in' | 'complete' | 'no-show' | 'cancel';

/** BKG-07 / BKG-11 staff detail: approve, reject, cancel, check in, complete and no-show, as the state allows. */
export default function BookingDetailPage() {
  const { bookingId } = useParams<{ bookingId: string }>();
  const { me } = useSession();
  const prop = useActiveProperty();
  const propertyId = prop.propertyId;
  const tz = prop.timezone;
  const [booking, setBooking] = useState<Booking | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [names, setNames] = useState<{ amenity?: string; member?: string; unit?: string }>({});
  const [cancelAttempt] = useState(() => createAttempt());
  const canAct = me?.grants.some((g) => ['TENANT_ADMIN', 'PROPERTY_MANAGER', 'FRONT_DESK'].includes(g.role)) ?? false;

  const load = useCallback(async () => {
    if (!propertyId) return;
    const { data, error: err } = await api.GET('/api/v1/properties/{propertyId}/bookings/{bookingId}', {
      params: { path: { propertyId, bookingId } },
    });
    if (data) {
      setBooking(data);
      setError(null);
    } else setError(apiMessage(err));
  }, [propertyId, bookingId]);
  useEffect(() => void load(), [load]);

  const amenityId = booking?.amenityId;
  const memberId = booking?.memberId;
  const unitId = booking?.unitId;
  /** BKG-09: what is booked and for whom. A role that may not read one of these simply does not see that line. */
  useEffect(() => {
    if (!propertyId || !amenityId || !memberId) return;
    void api
      .GET('/api/v1/properties/{propertyId}/amenities/{amenityId}', { params: { path: { propertyId, amenityId } } })
      .then(({ data }) => data && setNames((n) => ({ ...n, amenity: data.amenity.name })));
    void api
      .GET('/api/v1/properties/{propertyId}/members/{memberId}', { params: { path: { propertyId, memberId } } })
      .then(({ data }) => data && setNames((n) => ({ ...n, member: data.name })));
    if (unitId) {
      void api
        .GET('/api/v1/properties/{propertyId}/units/{unitId}', { params: { path: { propertyId, unitId } } })
        .then(({ data }) => data && setNames((n) => ({ ...n, unit: data.code })));
    }
  }, [propertyId, amenityId, memberId, unitId]);

  /** The state machine decides which actions exist (CLAUDE.md section 12); the server answers any illegal one with 409. */
  const actions = (b: Booking): Action[] => {
    const list: Action[] = [];
    if (b.status === 'pending_approval') list.push('approve', 'reject');
    if (b.status === 'confirmed') list.push('check-in', 'no-show');
    if (b.status === 'checked_in') list.push('complete');
    if (['held', 'pending_approval', 'confirmed'].includes(b.status)) list.push('cancel');
    return list;
  };

  /** One lifecycle call. Cancel carries an Idempotency-Key for its attempt (ADR-0007). */
  async function call(action: Action, version: number, reason: string) {
    const path = { propertyId: propertyId as string, bookingId: bookingId };
    switch (action) {
      case 'approve':
        return api.POST('/api/v1/properties/{propertyId}/bookings/{bookingId}/approve', {
          params: { path },
          body: { version },
        });
      case 'reject':
        return api.POST('/api/v1/properties/{propertyId}/bookings/{bookingId}/reject', {
          params: { path },
          body: { version, reason },
        });
      case 'check-in':
        return api.POST('/api/v1/properties/{propertyId}/bookings/{bookingId}/check-in', {
          params: { path },
          body: { version },
        });
      case 'complete':
        return api.POST('/api/v1/properties/{propertyId}/bookings/{bookingId}/complete', {
          params: { path },
          body: { version },
        });
      case 'no-show':
        return api.POST('/api/v1/properties/{propertyId}/bookings/{bookingId}/no-show', {
          params: { path },
          body: { version },
        });
      case 'cancel':
        return api.POST('/api/v1/properties/{propertyId}/bookings/{bookingId}/cancel', {
          params: { path, header: { 'idempotency-key': cancelAttempt.key(JSON.stringify({ version, reason })) } },
          body: { version, reason },
        });
    }
  }

  async function run(action: Action) {
    if (!booking || !propertyId) return;
    if ((action === 'reject' || action === 'cancel') && reason.trim() === '')
      return setError(t('bookings.reasonRequired'));
    setError(null);
    setNotice(null);
    try {
      const res = await call(action, booking.version, reason);
      if (action === 'cancel') settleAnswer(cancelAttempt, res);
      if (res.data) {
        setBooking(res.data);
        setNotice(t('bookings.actionDone', { action: t(`bookings.action.${action}`) }));
        setReason('');
      } else setError(apiMessage(res.error));
    } catch {
      if (action === 'cancel') cancelAttempt.settle('retryable');
      setError(t('common.error'));
    }
  }

  if (prop.status === 'loading' || prop.status === 'idle') return <Placeholder kind="loading" />;
  if (!propertyId || !prop.enabled('booking')) return <Notice kind="error">{t('booking.moduleOff')}</Notice>;
  if (!booking) return error ? <Notice kind="error">{error}</Notice> : <Placeholder kind="loading" />;

  const available = canAct ? actions(booking) : [];
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center gap-3">
        <Link href="/app/bookings" className="text-sm underline">
          {t('bookings.back')}
        </Link>
        <h1 className="text-2xl font-semibold">{t('booking.title')}</h1>
        <StatusBadge kind="booking" status={booking.status} />
      </div>
      {error && <Notice kind="error">{error}</Notice>}
      {notice && <Notice kind="info">{notice}</Notice>}
      <Card title={t('booking.details')}>
        <dl className="grid gap-2 text-sm sm:grid-cols-2">
          {(['amenity', 'member', 'unit'] as const).map(
            (k) =>
              names[k] && (
                <Fragment key={k}>
                  <dt className="font-medium">{t(`booking.${k}`)}</dt>
                  <dd>{names[k]}</dd>
                </Fragment>
              ),
          )}
          <dt className="font-medium">{t('booking.starts')}</dt>
          <dd>{formatInstant(booking.startsAt, tz)}</dd>
          <dt className="font-medium">{t('booking.ends')}</dt>
          <dd>{timeOfDay(booking.endsAt, tz)}</dd>
          <dt className="font-medium">{t('bookings.headCountLabel')}</dt>
          <dd>{booking.headCount}</dd>
          <dt className="font-medium">{t('booking.fee')}</dt>
          <dd>{formatMinor(booking.fee, booking.currency)}</dd>
          <dt className="font-medium">{t('booking.tax')}</dt>
          <dd>{formatMinor(booking.tax, booking.currency)}</dd>
          <dt className="font-medium">{t('booking.deposit')}</dt>
          <dd>{formatMinor(booking.deposit, booking.currency)}</dd>
          <dt className="font-medium">{t('booking.refund')}</dt>
          <dd>{formatMinor(booking.refund, booking.currency)}</dd>
          {booking.decisionReason && (
            <>
              <dt className="font-medium">{t('booking.decisionReason')}</dt>
              <dd>{booking.decisionReason}</dd>
            </>
          )}
          {booking.cancelReason && (
            <>
              <dt className="font-medium">{t('booking.cancelReason')}</dt>
              <dd>{booking.cancelReason}</dd>
            </>
          )}
        </dl>
      </Card>
      {available.length > 0 && (
        <Card title={t('booking.actions')}>
          <div className="flex flex-col gap-3">
            {(available.includes('reject') || available.includes('cancel')) && (
              <Field label={t('booking.reason')} value={reason} onChange={(e) => setReason(e.target.value)} />
            )}
            <div className="flex flex-wrap gap-2">
              {available.map((a) => (
                <Button
                  key={a}
                  type="button"
                  variant={a === 'reject' || a === 'cancel' || a === 'no-show' ? 'danger' : 'primary'}
                  onClick={() => void run(a)}
                >
                  {t(`bookings.action.${a}`)}
                </Button>
              ))}
            </div>
          </div>
        </Card>
      )}
    </div>
  );
}
