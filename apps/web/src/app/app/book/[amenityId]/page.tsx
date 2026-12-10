'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useEffect, useState, type FormEvent } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { Placeholder } from '../../../../components/booking-ui';
import { QuoteSummary } from '../../../../components/quote-summary';
import { Button, Card, Field, Notice, Select } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import {
  bookingOrderBody,
  consumerPayChoices,
  defaulterNotice,
  defaulterRefusal,
  heldBookingPath,
  payMethodChoices,
  submissionKey,
  type PayChoice,
} from '../../../../lib/bookings/paid';
import { createAttempt, settleAnswer } from '../../../../lib/idempotency';
import { applyLatest } from '../../../../lib/latest-answer';
import { addDays, dayKey, formatDay, timeOfDay, todayIn } from '../../../../lib/format';
import { formatMinor } from '../../../../lib/money';
import { t } from '../../../../lib/i18n';
import { apiMessage } from '../../../../lib/messages';
import { toggleConsecutive, type SelectableSlot } from '../../../../lib/slot-selection';
import { useActiveProperty } from '../../../../lib/use-property';

type Detail = ResponseOf<'/api/v1/properties/{propertyId}/amenities/{amenityId}', 'get'>;
type Availability = ResponseOf<'/api/v1/properties/{propertyId}/amenities/{amenityId}/availability', 'get'>;
type Slot = Availability['slots'][number];
type Quote = ResponseOf<'/api/v1/properties/{propertyId}/bookings/quote', 'post'>;
type Booking = ResponseOf<'/api/v1/properties/{propertyId}/bookings', 'post'>;
type Unit = ResponseOf<'/api/v1/me/units', 'get'>['items'][number];

/**
 * BKG-01..03 consumer booking: availability for a day or a week, consecutive slots of one day, a server quote for the
 * chosen slots, terms acceptance, then the booking. The quote's terms hash is sent back so the server refuses changed
 * terms (BKG-02, TERMS_CHANGED). I6 slice 10 (BKG-04, OQ-213, BR-BKG-06): a paid quote (fee, tax, deposit and total from the
 * server) is booked with a payment option, online or from account credit when the server says the credit covers it; the hold is
 * then paid on the booking's own page within the hold. While the account is blocked as a defaulter the quote says so (days
 * only) and booking is refused by the server.
 */
export default function BookAmenityPage() {
  const { amenityId } = useParams<{ amenityId: string }>();
  const prop = useActiveProperty();
  const propertyId = prop.propertyId;
  const tz = prop.timezone;
  const [detail, setDetail] = useState<Detail | null>(null);
  const [units, setUnits] = useState<Unit[] | null>(null);
  const [unitId, setUnitId] = useState<string>('');
  const [day, setDay] = useState<string>('');
  const [availability, setAvailability] = useState<Availability | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [selectedDay, setSelectedDay] = useState<string | null>(null);
  const [view, setView] = useState<'day' | 'week'>('day');
  const [headCount, setHeadCount] = useState(1);
  const [quote, setQuote] = useState<Quote | null>(null);
  const [accepted, setAccepted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [booked, setBooked] = useState<Booking | null>(null);
  const [bookedCount, setBookedCount] = useState(0);
  const [attempt] = useState(() => createAttempt());
  const [busy, setBusy] = useState(false);
  const [payWith, setPayWith] = useState<PayChoice>('online');
  /** PAY-09 / OQ-306 (fix F3): the online method chosen while the quote requires one. */
  const [method, setMethod] = useState<string | null>(null);
  const router = useRouter();
  const currentDay = day || todayIn(tz);

  useEffect(() => {
    if (!propertyId) return;
    void api
      .GET('/api/v1/properties/{propertyId}/amenities/{amenityId}', { params: { path: { propertyId, amenityId } } })
      .then(({ data, error: err }) => (data ? setDetail(data) : setError(apiMessage(err))));
    void api.GET('/api/v1/me/units', {}).then(({ data }) => {
      const mine = (data?.items ?? []).filter((u) => u.propertyId === propertyId);
      setUnits(mine);
      setUnitId(mine[0]?.unitId ?? '');
    });
  }, [propertyId, amenityId]);

  useEffect(() => {
    if (!propertyId) return;
    setAvailability(null);
    const to = view === 'week' ? addDays(currentDay, 6) : currentDay;
    // OQ-356: only the answer for the day and view now on screen is applied (an earlier read may land later).
    return applyLatest(
      () =>
        api.GET('/api/v1/properties/{propertyId}/amenities/{amenityId}/availability', {
          params: { path: { propertyId, amenityId }, query: { from: currentDay, to } },
        }),
      setAvailability,
      (err) => setError(apiMessage(err)),
    );
  }, [propertyId, amenityId, currentDay, view, bookedCount]);

  /** Any change to what is being booked is a new request: the old quote and attempt no longer apply. */
  function changed() {
    setQuote(null);
    setAccepted(false);
    setBooked(null);
    attempt.settle('final');
  }

  const maxHeads = detail?.amenity.mode === 'shared' ? detail.amenity.capacity : 1;

  /** The slots of each day in the loaded range, in time order (the server lists them in time order). */
  const slotsByDay = new Map<string, Slot[]>();
  for (const s of availability?.slots ?? []) {
    const key = dayKey(s.startsAt, tz);
    slotsByDay.set(key, [...(slotsByDay.get(key) ?? []), s]);
  }
  const weekDays = Array.from({ length: 7 }, (_, i) => addDays(currentDay, i));
  const days = view === 'week' ? weekDays : [currentDay];

  /** BKG-01: a booking is one day's consecutive slots. A click on another day starts a new selection. */
  function pick(day: string, slot: Slot) {
    const daySlots: SelectableSlot[] = (slotsByDay.get(day) ?? []).map((x) => ({
      startsAt: x.startsAt,
      free: x.state === 'free',
    }));
    const base = selectedDay === day ? selected : [];
    const next = toggleConsecutive(daySlots, base, slot.startsAt);
    setSelected(next);
    setSelectedDay(next.length > 0 ? day : null);
    changed();
  }

  async function getQuote() {
    if (!propertyId || selected.length === 0) return;
    setError(null);
    setBusy(true);
    const { data, error: err } = await api.POST('/api/v1/properties/{propertyId}/bookings/quote', {
      params: { path: { propertyId } },
      body: { amenityId, startsAt: [...selected].sort(), headCount, ...(unitId ? { unitId } : {}) },
    });
    setBusy(false);
    if (data) {
      setQuote(data);
      setPayWith('online');
      setMethod(null);
    } else setError(apiMessage(err));
  }

  async function book(e: FormEvent) {
    e.preventDefault();
    if (!propertyId || !quote) return;
    setError(null);
    // PAY-09 / OQ-306 (fix F3): online payment names the method and exactly the quoted fee while the quote requires one.
    const order = payWith === 'online' ? bookingOrderBody(quote, method) : ({ ok: true, body: {} } as const);
    if (!order.ok) {
      setError(t(order.errors[0]!));
      return;
    }
    setBusy(true);
    try {
      const body = {
        amenityId,
        startsAt: [...selected].sort(),
        headCount,
        ...(unitId ? { unitId } : {}),
        acceptedTermsHash: quote.termsHash,
        ...(quote.requiresPayment ? { paymentOption: payWith } : {}),
      };
      // OQ-56 (fix F9): a changed pay option (or any other change to the body) is a new attempt with a new key.
      const res = await api.POST('/api/v1/properties/{propertyId}/bookings', {
        params: { path: { propertyId }, header: { 'idempotency-key': submissionKey(attempt, body) } },
        body,
      });
      settleAnswer(attempt, res);
      if (res.data && res.data.status === 'held') {
        // BKG-04: a paid hold is paid on the booking's own page, within the hold (carrying the chosen method and fee).
        router.push(heldBookingPath(res.data.id, order.body));
        return;
      }
      if (res.data) {
        setBooked(res.data);
        setBookedCount((n) => n + 1);
        window.scrollTo({ top: 0 });
        setQuote(null);
        setSelected([]);
        setAccepted(false);
      } else {
        if (res.error && (res.error as { error?: { code?: string } }).error?.code === 'TERMS_CHANGED') {
          setQuote(null);
          setAccepted(false);
        }
        // BR-BKG-06 (fix F8): a standing that could not be read is "could not check", never "overdue".
        const refusal = defaulterRefusal(res.error);
        setError(
          refusal?.kind === 'overdue'
            ? t('quote.defaulterBlocked', { days: refusal.days })
            : refusal?.kind === 'unavailable'
              ? t('quote.defaulterUnavailable')
              : apiMessage(res.error),
        );
      }
    } catch {
      attempt.settle('retryable');
      setError(t('common.error'));
    } finally {
      setBusy(false);
    }
  }

  if (prop.status === 'loading' || prop.status === 'idle') return <Placeholder kind="loading" />;
  if (!propertyId || !prop.enabled('amenities')) return <Notice kind="error">{t('amenities.moduleOff')}</Notice>;
  if (!detail) return error ? <Notice kind="error">{error}</Notice> : <Placeholder kind="loading" />;

  const { amenity } = detail;
  const choices = quote ? consumerPayChoices(quote) : [];
  const methods = quote && payWith === 'online' ? payMethodChoices(quote) : [];
  const blocked = quote ? defaulterNotice(quote) !== null : false;
  const bookable = amenity.status === 'active' && prop.enabled('booking');

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center gap-3">
        <Link href="/app/book" className="text-sm underline">
          {t('book.back')}
        </Link>
        <h1 className="text-2xl font-semibold">{amenity.name}</h1>
      </div>
      {error && <Notice kind="error">{error}</Notice>}
      {booked && (
        <Notice kind="info">
          {t('book.booked', { status: t(`booking.status.${booked.status}`) })}{' '}
          <Link href="/app/my-bookings" className="underline">
            {t('book.viewMine')}
          </Link>
        </Notice>
      )}
      {!bookable && <Notice kind="info">{t('book.notBookable')}</Notice>}

      <Card title={t('book.pickSlots')}>
        <div className="mb-3 grid gap-3 sm:grid-cols-3">
          <Field
            label={t('book.day')}
            type="date"
            value={currentDay}
            onChange={(e) => {
              setDay(e.target.value);
              changed();
              setSelected([]);
              setSelectedDay(null);
            }}
          />
          {amenity.mode === 'shared' && (
            <Field
              label={t('book.headCount')}
              type="number"
              min={1}
              max={maxHeads}
              value={headCount}
              onChange={(e) => {
                setHeadCount(Math.min(maxHeads, Math.max(1, Number(e.target.value) || 1)));
                changed();
              }}
            />
          )}
          {units && units.length > 1 && (
            <Select
              label={t('book.unit')}
              value={unitId}
              onChange={(e) => {
                setUnitId(e.target.value);
                changed();
              }}
            >
              {units.map((u) => (
                <option key={u.unitId} value={u.unitId}>
                  {u.unitCode ?? u.unitId}
                </option>
              ))}
            </Select>
          )}
        </div>
        <div role="group" aria-label={t('book.view')} className="mb-3 flex gap-2">
          {(['day', 'week'] as const).map((v) => (
            <Button
              key={v}
              type="button"
              variant={view === v ? 'primary' : 'secondary'}
              aria-pressed={view === v}
              onClick={() => {
                setView(v);
                changed();
                setSelected([]);
                setSelectedDay(null);
              }}
            >
              {t(`book.view.${v}`)}
            </Button>
          ))}
        </div>
        {!availability ? (
          <Placeholder kind="loading" />
        ) : availability.slots.length === 0 ? (
          <Placeholder kind="empty">{t('book.noSlots')}</Placeholder>
        ) : (
          <div className={view === 'week' ? 'grid gap-4 sm:grid-cols-2 lg:grid-cols-7' : 'flex flex-col gap-2'}>
            {days.map((day) => {
              const list = slotsByDay.get(day) ?? [];
              return (
                <fieldset key={day} className="flex min-w-0 flex-col gap-2">
                  <legend className="mb-1 text-sm font-medium">{formatDay(day)}</legend>
                  {list.length === 0 ? (
                    <p className="text-sm text-slate-500">{t('book.noSlots')}</p>
                  ) : (
                    list.map((s) => {
                      const isFree = s.state === 'free';
                      return (
                        <label
                          key={s.startsAt}
                          className={`flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-sm ${isFree ? 'border-slate-300 dark:border-slate-700' : 'border-slate-200 text-slate-500 dark:border-slate-800'}`}
                        >
                          <span className="flex items-center gap-2">
                            <input
                              type="checkbox"
                              disabled={!isFree || !bookable}
                              checked={selectedDay === day && selected.includes(s.startsAt)}
                              onChange={() => pick(day, s)}
                            />
                            {timeOfDay(s.startsAt, tz)}–{timeOfDay(s.endsAt, tz)}
                          </span>
                          <span>
                            {isFree
                              ? amenity.mode === 'shared' && s.remainingCapacity !== null
                                ? t('book.remaining', { count: s.remainingCapacity })
                                : t('book.free')
                              : t(`availability.${s.reason ?? 'taken'}`)}
                          </span>
                        </label>
                      );
                    })
                  )}
                </fieldset>
              );
            })}
          </div>
        )}
        {selected.length > 0 && <p className="mt-3 text-sm">{t('book.selectedCount', { count: selected.length })}</p>}
        <div className="mt-4">
          <Button type="button" disabled={busy || selected.length === 0 || !bookable} onClick={() => void getQuote()}>
            {t('book.getQuote')}
          </Button>
        </div>
      </Card>

      {quote && (
        <Card title={t('book.quote')}>
          <QuoteSummary quote={quote} />
          <form onSubmit={book} className="mt-4 flex flex-col gap-3">
            {choices.length > 1 && (
              <fieldset className="flex flex-col gap-2 text-sm">
                <legend className="font-medium">{t('paid.payWith')}</legend>
                {choices.map((c) => (
                  <label key={c} className="flex items-center gap-2">
                    <input
                      type="radio"
                      name="pay-with"
                      value={c}
                      checked={payWith === c}
                      onChange={() => setPayWith(c)}
                    />
                    {t(`paid.option.${c}`)}
                  </label>
                ))}
              </fieldset>
            )}
            {methods.length > 0 && (
              <fieldset className="flex flex-col gap-2 text-sm">
                <legend className="font-medium">{t('paid.payMethod')}</legend>
                {methods.map((m) => (
                  <label key={m.method} className="flex items-center gap-2">
                    <input
                      type="radio"
                      name="pay-method"
                      value={m.method}
                      checked={method === m.method}
                      onChange={() => setMethod(m.method)}
                    />
                    {t('paid.payMethodOption', {
                      method: t(`quote.method.${m.method}`),
                      payable: formatMinor(m.amountPayable, quote.currency),
                      fee: formatMinor(m.convenienceFee, quote.currency),
                    })}
                  </label>
                ))}
              </fieldset>
            )}
            <label className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-1"
                checked={accepted}
                onChange={(e) => setAccepted(e.target.checked)}
              />
              <span>{t('book.acceptTerms')}</span>
            </label>
            <div>
              <Button type="submit" disabled={busy || !accepted || blocked}>
                {quote.requiresPayment ? t('paid.bookAndPay') : t('book.submit')}
              </Button>
            </div>
          </form>
        </Card>
      )}
    </div>
  );
}
