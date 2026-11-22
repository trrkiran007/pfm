'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { Placeholder, StatusBadge } from '../../../../components/booking-ui';
import { Button, Card, Field, Notice, Select } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import { addDays, formatDay, timeOfDay, todayIn } from '../../../../lib/format';
import { groupByLocalDay, weekDays } from '../../../../lib/calendar';
import { t } from '../../../../lib/i18n';
import { apiMessage } from '../../../../lib/messages';
import { useActiveProperty } from '../../../../lib/use-property';

type Amenity = ResponseOf<'/api/v1/properties/{propertyId}/amenities', 'get'>['items'][number];
type Booking = ResponseOf<'/api/v1/properties/{propertyId}/bookings', 'get'>['items'][number];
type Blackout = ResponseOf<'/api/v1/properties/{propertyId}/amenities/{amenityId}/blackouts', 'get'>['items'][number];

const MAX_PAGES = 10;

/**
 * BKG-09 staff calendar of one amenity: seven days from the chosen day, each day's bookings in time order, with the
 * blackout periods and closures of the amenity. The daily list across amenities stays on the bookings page.
 */
export default function BookingCalendarPage() {
  const prop = useActiveProperty();
  const propertyId = prop.propertyId;
  const tz = prop.timezone;
  const [amenities, setAmenities] = useState<Amenity[] | null>(null);
  const [amenityId, setAmenityId] = useState('');
  const [start, setStart] = useState('');
  const [bookings, setBookings] = useState<Booking[] | null>(null);
  const [blackouts, setBlackouts] = useState<Blackout[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const from = start || todayIn(tz);
  const days = weekDays(from);

  useEffect(() => {
    if (!propertyId) return;
    void api
      .GET('/api/v1/properties/{propertyId}/amenities', { params: { path: { propertyId }, query: { limit: 200 } } })
      .then(({ data, error: err }) => {
        if (!data) return setError(apiMessage(err));
        setAmenities(data.items);
        setAmenityId((current) => current || (data.items[0]?.id ?? ''));
      });
  }, [propertyId]);

  useEffect(() => {
    if (!propertyId || !amenityId) return;
    let cancelled = false;
    setBookings(null);
    setBlackouts(null);
    void (async () => {
      // Every page of the week, so a busy week is not cut at the first page.
      const all: Booking[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_PAGES; page++) {
        const { data, error: err } = await api.GET('/api/v1/properties/{propertyId}/bookings', {
          params: {
            path: { propertyId },
            query: { limit: 200, amenityId, from: days[0]!, to: days[6]!, ...(cursor ? { cursor } : {}) },
          },
        });
        if (cancelled) return;
        if (!data) return setError(apiMessage(err));
        all.push(...data.items);
        cursor = data.pageInfo.nextCursor ?? undefined;
        if (!cursor) break;
      }
      if (cancelled) return;
      setError(null);
      setBookings(all);
    })();
    void api
      .GET('/api/v1/properties/{propertyId}/amenities/{amenityId}/blackouts', {
        params: { path: { propertyId, amenityId } },
      })
      .then(({ data, error: err }) => {
        if (cancelled) return;
        if (data) setBlackouts(data.items);
        else setError(apiMessage(err));
      });
    return () => {
      cancelled = true;
    };
  }, [propertyId, amenityId, from]);

  if (prop.status === 'loading' || prop.status === 'idle') return <Placeholder kind="loading" />;
  if (!propertyId || !prop.enabled('booking')) return <Notice kind="error">{t('booking.moduleOff')}</Notice>;

  const byDay = bookings ? groupByLocalDay(bookings, tz) : new Map<string, Booking[]>();
  const blackoutsByDay = groupByLocalDay(blackouts ?? [], tz);
  const amenity = amenities?.find((a) => a.id === amenityId);

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold">{t('calendar.title')}</h1>
        <Link href="/app/bookings" className="text-sm underline">
          {t('bookings.back')}
        </Link>
      </div>
      {error && <Notice kind="error">{error}</Notice>}
      <Card title={t('calendar.pick')}>
        <div className="grid gap-3 sm:grid-cols-3">
          <Select label={t('bookings.amenity')} value={amenityId} onChange={(e) => setAmenityId(e.target.value)}>
            {(amenities ?? []).map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </Select>
          <Field label={t('calendar.from')} type="date" value={from} onChange={(e) => setStart(e.target.value)} />
          <div className="flex flex-wrap items-end gap-2">
            <Button type="button" variant="secondary" onClick={() => setStart(addDays(from, -7))}>
              {t('calendar.prev')}
            </Button>
            <Button type="button" variant="secondary" onClick={() => setStart(addDays(from, 7))}>
              {t('calendar.next')}
            </Button>
          </div>
        </div>
      </Card>
      {!amenities ? (
        <Placeholder kind="loading" />
      ) : amenities.length === 0 ? (
        <Placeholder kind="empty">{t('amenities.empty')}</Placeholder>
      ) : !bookings || !blackouts ? (
        <Placeholder kind="loading" />
      ) : (
        <>
          <p className="text-sm text-slate-600 dark:text-slate-400">
            {t('calendar.showing', { name: amenity?.name ?? '' })}
          </p>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-7">
            {days.map((day) => {
              const items = byDay.get(day) ?? [];
              const closed = blackoutsByDay.get(day) ?? [];
              return (
                <section
                  key={day}
                  aria-label={formatDay(day)}
                  className="flex min-w-0 flex-col gap-2 rounded-lg border border-slate-200 p-3 dark:border-slate-800"
                >
                  <h2 className="text-sm font-semibold">{formatDay(day)}</h2>
                  {closed.map((b) => (
                    <p key={b.id} className="rounded-md bg-slate-100 px-2 py-1 text-xs dark:bg-slate-800">
                      {t('calendar.closed')}: {timeOfDay(b.startsAt, tz)}–{timeOfDay(b.endsAt, tz)} · {b.reason}
                    </p>
                  ))}
                  {items.length === 0 && closed.length === 0 && (
                    <p className="text-xs text-slate-500">{t('calendar.nothing')}</p>
                  )}
                  {items.map((b) => (
                    <Link
                      key={b.id}
                      href={`/app/bookings/${b.id}`}
                      className="flex flex-col gap-1 rounded-md border border-slate-300 p-2 text-sm hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-900"
                    >
                      <span className="font-medium">
                        {timeOfDay(b.startsAt, tz)}–{timeOfDay(b.endsAt, tz)}
                      </span>
                      <span className="text-xs text-slate-600 dark:text-slate-400">
                        {t('bookings.headCount', { count: b.headCount })}
                      </span>
                      <StatusBadge kind="booking" status={b.status} />
                    </Link>
                  ))}
                </section>
              );
            })}
          </div>
          <p className="text-xs text-slate-500">{t('bookings.tzNote', { tz })}</p>
        </>
      )}
    </div>
  );
}
