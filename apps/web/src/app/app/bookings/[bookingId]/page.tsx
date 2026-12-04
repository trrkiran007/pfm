'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { Fragment, useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { Placeholder, StatusBadge } from '../../../../components/booking-ui';
import { BookingCharge } from '../../../../components/paid-booking-ui';
import { Button, Card, Field, Notice } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import {
  canDecideDeposit,
  createLatest,
  depositDecidedBySystem,
  depositReleaseBody,
  depositReleaseControls,
  rolesAt,
  type DepositReleaseDraft,
} from '../../../../lib/bookings/paid';
import { errorCodeOf } from '../../../../lib/errors';
import { createAttempt, settleAnswer } from '../../../../lib/idempotency';
import { formatInstant, timeOfDay } from '../../../../lib/format';
import { t } from '../../../../lib/i18n';
import { apiMessage } from '../../../../lib/messages';
import { formatMinor } from '../../../../lib/money';
import { useSession } from '../../../../lib/session';
import { useActiveProperty } from '../../../../lib/use-property';
import { useServerNow } from '../../../../lib/use-server-clock';

type Booking = ResponseOf<'/api/v1/properties/{propertyId}/bookings/{bookingId}', 'get'>;
type Preview = ResponseOf<'/api/v1/properties/{propertyId}/bookings/{bookingId}/cancellation-preview', 'get'>;
type Action = 'approve' | 'reject' | 'check-in' | 'complete' | 'no-show' | 'cancel';
const DEPOSIT_STATUSES = ['confirmed', 'checked_in', 'completed', 'no_show'];

/**
 * BKG-07 / BKG-11 staff detail: approve, reject, cancel, check in, complete and no-show, as the state allows. I6 slice 10
 * (BKG-06, BKG-07, BKG-08, BKG-12, BR-BKG-05, BR-BKG-06, OQ-54, OQ-56, OQ-299): a paid booking shows its charge, how it was paid
 * and the Receivables ids (invoice, payment, receipt); rejecting a paid booking awaiting approval refunds it in full as account
 * credit; a paid cancellation shows the server's refund preview first (staff may mark it initiated by the property, 100%); once
 * the booking ended, staff decide the deposit (front desk in full only; the property manager and tenant admin may deduct with a
 * reason). Every amount and rule is the server's.
 */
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
  const [preview, setPreview] = useState<Preview | null>(null);
  const [propertyInitiated, setPropertyInitiated] = useState(false);
  const [deposit, setDeposit] = useState<DepositReleaseDraft>({ kind: 'full', amount: '', reason: '' });
  const [depositAttempt] = useState(() => createAttempt());
  const [depositOff, setDepositOff] = useState(false);
  // OQ-299 (fix F10, arch m3): the roles of the active property's grants (and tenant-wide grants) only.
  const roles = rolesAt(me?.grants ?? [], propertyId ?? null);
  const depositControls = depositReleaseControls(roles);
  const canAct = roles.some((r) => ['TENANT_ADMIN', 'PROPERTY_MANAGER', 'FRONT_DESK'].includes(r));
  const serverNow = useServerNow();
  /** OQ-56 (fix F11): only the latest refund preview counts; a toggle clears the shown one. */
  const previews = useRef(createLatest());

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
      case 'cancel': {
        const body = { version, reason, ...(propertyInitiated ? { propertyInitiated: true } : {}) };
        return api.POST('/api/v1/properties/{propertyId}/bookings/{bookingId}/cancel', {
          params: { path, header: { 'idempotency-key': cancelAttempt.key(JSON.stringify(body)) } },
          body,
        });
      }
    }
  }

  async function run(action: Action) {
    if (!booking || !propertyId) return;
    if ((action === 'reject' || action === 'cancel') && reason.trim() === '')
      return setError(t('bookings.reasonRequired'));
    setError(null);
    setNotice(null);
    // OQ-56: a paid cancellation shows the server's refund preview before it is confirmed.
    if (action === 'cancel' && booking.paymentOption && !preview) return void loadPreview();
    try {
      const res = await call(action, booking.version, reason);
      if (action === 'cancel') settleAnswer(cancelAttempt, res);
      if (res.data) {
        setBooking(res.data);
        setNotice(t('bookings.actionDone', { action: t(`bookings.action.${action}`) }));
        setReason('');
        setPreview(null);
      } else setError(apiMessage(res.error));
    } catch {
      if (action === 'cancel') cancelAttempt.settle('retryable');
      setError(t('common.error'));
    }
  }

  async function loadPreview(initiated = propertyInitiated) {
    if (!propertyId) return;
    const n = previews.current.next();
    const { data, error: err } = await api.GET(
      '/api/v1/properties/{propertyId}/bookings/{bookingId}/cancellation-preview',
      { params: { path: { propertyId, bookingId }, query: { propertyInitiated: initiated ? 'true' : 'false' } } },
    );
    if (!previews.current.isLatest(n)) return;
    if (data) setPreview(data);
    else setError(apiMessage(err));
  }

  /** BKG-12 / OQ-220: the deposit decision (Idempotency-Key); 404 FEATURE_DISABLED means the system releases deposits. */
  async function releaseDeposit(e: FormEvent) {
    e.preventDefault();
    if (!booking || !propertyId || !booking.depositRelease) return;
    setError(null);
    setNotice(null);
    const built = depositReleaseBody(deposit, booking.depositRelease.held, booking.version);
    if (!built.ok) return setError(built.errors.map((k) => t(k)).join(' '));
    try {
      const res = await api.POST('/api/v1/properties/{propertyId}/bookings/{bookingId}/deposit-release', {
        params: {
          path: { propertyId, bookingId },
          header: { 'idempotency-key': depositAttempt.key(JSON.stringify(built.body)) },
        },
        body: built.body,
      });
      settleAnswer(depositAttempt, res);
      if (res.data) {
        setBooking(res.data);
        setNotice(t('depositRelease.done'));
      } else if (errorCodeOf(res.error) === 'FEATURE_DISABLED') setDepositOff(true);
      else setError(apiMessage(res.error));
    } catch {
      depositAttempt.settle('retryable');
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
          {!booking.paymentOption && (
            <>
              <dt className="font-medium">{t('booking.fee')}</dt>
              <dd>{formatMinor(booking.fee, booking.currency)}</dd>
              <dt className="font-medium">{t('booking.refund')}</dt>
              <dd>{formatMinor(booking.refund, booking.currency)}</dd>
            </>
          )}
          {booking.defaulterOverrideReason && (
            <>
              <dt className="font-medium">{t('booking.overrideReason')}</dt>
              <dd>{booking.defaulterOverrideReason}</dd>
            </>
          )}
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
      {booking.paymentOption && (
        <Card title={t('paid.chargeTitle')}>
          <BookingCharge booking={booking} />
          {booking.paymentRefs && (
            <p className="mt-3 flex flex-wrap gap-4 text-sm">
              {booking.paymentRefs.invoiceId && (
                <Link className="underline" href={`/app/billing/invoices/${booking.paymentRefs.invoiceId}`}>
                  {t('paid.invoiceLink')}
                </Link>
              )}
              {booking.paymentRefs.offlinePaymentId && (
                <Link className="underline" href={`/app/payments/${booking.paymentRefs.offlinePaymentId}`}>
                  {t('paid.paymentLink')}
                </Link>
              )}
              {booking.paymentRefs.receiptId && (
                <Link className="underline" href={`/app/payments/receipts/${booking.paymentRefs.receiptId}`}>
                  {t('paid.receiptLink')}
                </Link>
              )}
            </p>
          )}
          {booking.depositRelease && (
            <dl className="mt-3 grid gap-2 text-sm sm:grid-cols-2">
              <dt className="font-medium">{t('depositRelease.state')}</dt>
              <dd>
                {t(`paid.deposit.${booking.depositRelease.state}`, {
                  held: formatMinor(booking.depositRelease.held, booking.currency),
                  released: formatMinor(booking.depositRelease.released ?? '0', booking.currency),
                  deducted: formatMinor(booking.depositRelease.deducted ?? '0', booking.currency),
                })}
              </dd>
              {booking.depositRelease.reason && (
                <>
                  <dt className="font-medium">{t('depositRelease.reason')}</dt>
                  <dd>{booking.depositRelease.reason}</dd>
                </>
              )}
            </dl>
          )}
        </Card>
      )}
      {available.length > 0 && (
        <Card title={t('booking.actions')}>
          <div className="flex flex-col gap-3">
            {booking.paymentOption && booking.status === 'pending_approval' && (
              <p className="text-sm">{t('paid.rejectRefundNote')}</p>
            )}
            {booking.paymentOption && available.includes('cancel') && (
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={propertyInitiated}
                  onChange={(e) => {
                    setPropertyInitiated(e.target.checked);
                    // Fix F11: the shown preview no longer applies; confirm waits for the fresh one.
                    const shown = preview !== null;
                    previews.current.clear();
                    setPreview(null);
                    if (shown) void loadPreview(e.target.checked);
                  }}
                />
                {t('paid.propertyInitiated')}
              </label>
            )}
            {preview && (
              <div role="status" className="flex flex-col gap-1 text-sm">
                <p>
                  {preview.basis === 'unpaid'
                    ? t('paid.preview.unpaid')
                    : t('paid.preview.refund', {
                        amount: formatMinor(preview.total, preview.currency),
                        percent: preview.percent,
                      })}
                </p>
                <p>{t('paid.preview.confirm')}</p>
              </div>
            )}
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
                  {a === 'cancel' && preview ? t('paid.confirmCancel') : t(`bookings.action.${a}`)}
                </Button>
              ))}
            </div>
          </div>
        </Card>
      )}
      {canAct &&
        booking.depositRelease?.state === 'held' &&
        DEPOSIT_STATUSES.includes(booking.status) &&
        depositControls.release && (
          <Card title={t('depositRelease.title')}>
            {depositDecidedBySystem(booking.depositRelease, depositOff) ? (
              <Notice kind="info">{t('depositRelease.automatic')}</Notice>
            ) : (
              <form onSubmit={releaseDeposit} className="flex flex-col gap-3 text-sm">
                {!canDecideDeposit(booking, serverNow()) && <p>{t('depositRelease.afterEnd')}</p>}
                <p>
                  {t('depositRelease.held', { amount: formatMinor(booking.depositRelease.held, booking.currency) })}
                </p>
                <fieldset className="flex flex-col gap-2">
                  <legend className="font-medium">{t('depositRelease.how')}</legend>
                  {(depositControls.deduct ? (['full', 'part', 'forfeit'] as const) : (['full'] as const)).map((k) => (
                    <label key={k} className="flex items-center gap-2">
                      <input
                        type="radio"
                        name="deposit-kind"
                        value={k}
                        checked={deposit.kind === k}
                        onChange={() => setDeposit({ ...deposit, kind: k })}
                      />
                      {t(`depositRelease.kind.${k}`)}
                    </label>
                  ))}
                </fieldset>
                {deposit.kind === 'part' && (
                  <Field
                    label={t('depositRelease.amount')}
                    inputMode="decimal"
                    value={deposit.amount}
                    onChange={(e) => setDeposit({ ...deposit, amount: e.target.value })}
                  />
                )}
                {deposit.kind !== 'full' && (
                  <Field
                    label={t('depositRelease.reasonField')}
                    value={deposit.reason}
                    maxLength={300}
                    onChange={(e) => setDeposit({ ...deposit, reason: e.target.value })}
                  />
                )}
                <div>
                  <Button type="submit">{t('depositRelease.submit')}</Button>
                </div>
              </form>
            )}
          </Card>
        )}
    </div>
  );
}
