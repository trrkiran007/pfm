'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { Placeholder, StatusBadge } from '../../../components/booking-ui';
import { Button, Card, Field, Notice, Select } from '../../../components/ui';
import { api } from '../../../lib/api';
import { addDays, dayKey, formatDay, timeOfDay, todayIn } from '../../../lib/format';
import { t } from '../../../lib/i18n';
import { apiMessage } from '../../../lib/messages';
import { formatMinor } from '../../../lib/money';
import { useActiveProperty } from '../../../lib/use-property';

type Booking = ResponseOf<'/api/v1/properties/{propertyId}/bookings', 'get'>['items'][number];
type Amenity = ResponseOf<'/api/v1/properties/{propertyId}/amenities', 'get'>['items'][number];
const STATUSES = [
  'held',
  'pending_approval',
  'confirmed',
  'checked_in',
  'completed',
  'no_show',
  'cancelled',
  'rejected',
  'expired',
] as const;

/** BKG-05/06 staff list: bookings of the property by day, with amenity, status and date filters (BKG-09 read). */
export default function BookingsPage() {
  const prop = useActiveProperty();
  const propertyId = prop.propertyId;
  const tz = prop.timezone;
  const [amenities, setAmenities] = useState<Amenity[]>([]);
  const [items, setItems] = useState<Booking[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filters, setFilters] = useState<{ amenityId: string; status: string; from: string; to: string }>({
    amenityId: '',
    status: '',
    from: '',
    to: '',
  });
  const [applied, setApplied] = useState(filters);

  useEffect(() => {
    if (!propertyId) return;
    void api
      .GET('/api/v1/properties/{propertyId}/amenities', { params: { path: { propertyId }, query: { limit: 200 } } })
      .then(({ data }) => data && setAmenities(data.items));
  }, [propertyId]);

  const fetchPage = useCallback(
    async (after: string | null) => {
      if (!propertyId) return;
      const { data, error: err } = await api.GET('/api/v1/properties/{propertyId}/bookings', {
        params: {
          path: { propertyId },
          query: {
            limit: 50,
            ...(after ? { cursor: after } : {}),
            ...(applied.amenityId ? { amenityId: applied.amenityId } : {}),
            ...(applied.status ? { status: applied.status as (typeof STATUSES)[number] } : {}),
            ...(applied.from ? { from: applied.from } : {}),
            ...(applied.to ? { to: applied.to } : {}),
          },
        },
      });
      if (!data) return setError(apiMessage(err));
      setError(null);
      setItems((prev) => (after && prev ? [...prev, ...data.items] : data.items));
      setCursor(data.pageInfo.nextCursor ?? null);
    },
    [propertyId, applied],
  );

  useEffect(() => {
    setItems(null);
    void fetchPage(null);
  }, [fetchPage]);

  /** Bookings grouped by their local start day, so the list reads as a day-by-day agenda. */
  const days = useMemo(() => {
    const map = new Map<string, Booking[]>();
    for (const b of items ?? []) {
      const key = dayKey(b.startsAt, tz);
      map.set(key, [...(map.get(key) ?? []), b]);
    }
    return [...map.entries()];
  }, [items, tz]);
  const amenityName = (id: string) => amenities.find((a) => a.id === id)?.name ?? t('bookings.unknownAmenity');

  function apply(e: FormEvent) {
    e.preventDefault();
    setApplied(filters);
  }

  if (prop.status === 'loading' || prop.status === 'idle') return <Placeholder kind="loading" />;
  if (!propertyId || !prop.enabled('booking')) return <Notice kind="error">{t('booking.moduleOff')}</Notice>;

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold">{t('bookings.title')}</h1>
        <div className="flex flex-wrap gap-2">
          <Link
            href="/app/bookings/new"
            className="rounded-md border border-slate-300 px-4 py-2 text-sm font-medium hover:bg-slate-100 dark:border-slate-700 dark:hover:bg-slate-800"
          >
            {t('staffBook.new')}
          </Link>
          <Link
            href="/app/bookings/calendar"
            className="rounded-md border border-slate-300 px-4 py-2 text-sm font-medium hover:bg-slate-100 dark:border-slate-700 dark:hover:bg-slate-800"
          >
            {t('calendar.title')}
          </Link>
        </div>
      </div>
      {error && <Notice kind="error">{error}</Notice>}
      <Card title={t('bookings.filters')}>
        <form onSubmit={apply} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
          <Select
            label={t('bookings.amenity')}
            value={filters.amenityId}
            onChange={(e) => setFilters({ ...filters, amenityId: e.target.value })}
          >
            <option value="">{t('bookings.allAmenities')}</option>
            {amenities.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </Select>
          <Select
            label={t('bookings.status')}
            value={filters.status}
            onChange={(e) => setFilters({ ...filters, status: e.target.value })}
          >
            <option value="">{t('bookings.allStatuses')}</option>
            {STATUSES.map((s) => (
              <option key={s} value={s}>
                {t(`booking.status.${s}`)}
              </option>
            ))}
          </Select>
          <Field
            label={t('bookings.from')}
            type="date"
            value={filters.from}
            onChange={(e) => setFilters({ ...filters, from: e.target.value })}
          />
          <Field
            label={t('bookings.to')}
            type="date"
            value={filters.to}
            onChange={(e) => setFilters({ ...filters, to: e.target.value })}
          />
          <div className="flex flex-wrap items-end gap-2">
            <Button type="submit">{t('bookings.apply')}</Button>
            <Button
              type="button"
              variant="secondary"
              onClick={() => {
                const today = todayIn(tz);
                const next = { amenityId: '', status: '', from: today, to: addDays(today, 6) };
                setFilters(next);
                setApplied(next);
              }}
            >
              {t('bookings.thisWeek')}
            </Button>
          </div>
        </form>
      </Card>
      {!items ? (
        <Placeholder kind="loading" />
      ) : items.length === 0 ? (
        <Placeholder kind="empty">{t('bookings.empty')}</Placeholder>
      ) : (
        <div className="flex flex-col gap-4">
          {days.map(([day, list]) => (
            <Card key={day} title={formatDay(day)}>
              <ul className="flex flex-col gap-2">
                {list.map((b) => (
                  <li
                    key={b.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-slate-200 p-3 dark:border-slate-800"
                  >
                    <Link href={`/app/bookings/${b.id}`} className="font-medium underline-offset-2 hover:underline">
                      {amenityName(b.amenityId)} · {timeOfDay(b.startsAt, tz)}–{timeOfDay(b.endsAt, tz)}
                    </Link>
                    <span className="text-sm text-slate-600 dark:text-slate-400">
                      {t('bookings.headCount', { count: b.headCount })} · {formatMinor(b.fee, b.currency)}
                    </span>
                    <StatusBadge kind="booking" status={b.status} />
                  </li>
                ))}
              </ul>
            </Card>
          ))}
          {cursor && (
            <Button type="button" variant="secondary" onClick={() => void fetchPage(cursor)}>
              {t('bookings.loadMore')}
            </Button>
          )}
        </div>
      )}
      <p className="text-xs text-slate-500">{t('bookings.tzNote', { tz })}</p>
    </div>
  );
}
