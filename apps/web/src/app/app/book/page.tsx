'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { Placeholder, StatusBadge } from '../../../components/booking-ui';
import { Card, Notice } from '../../../components/ui';
import { api } from '../../../lib/api';
import { t } from '../../../lib/i18n';
import { apiMessage } from '../../../lib/messages';
import { useActiveProperty } from '../../../lib/use-property';

type Amenity = ResponseOf<'/api/v1/properties/{propertyId}/amenities', 'get'>['items'][number];

/** AMN-13 / BKG-01 consumer browse: the amenities a resident can see and book in this property. */
export default function BrowseAmenitiesPage() {
  const prop = useActiveProperty();
  const propertyId = prop.propertyId;
  const [items, setItems] = useState<Amenity[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!propertyId) return;
    const { data, error: err } = await api.GET('/api/v1/properties/{propertyId}/amenities', {
      params: { path: { propertyId }, query: { limit: 200 } },
    });
    if (data) setItems(data.items);
    else setError(apiMessage(err));
  }, [propertyId]);
  useEffect(() => void load(), [load]);

  if (prop.status === 'loading' || prop.status === 'idle') return <Placeholder kind="loading" />;
  if (!propertyId || !prop.enabled('amenities')) return <Notice kind="error">{t('amenities.moduleOff')}</Notice>;

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('book.title')}</h1>
      {error && <Notice kind="error">{error}</Notice>}
      <Card title={t('book.listTitle')}>
        {!items ? (
          <Placeholder kind="loading" />
        ) : items.length === 0 ? (
          <Placeholder kind="empty">{t('book.empty')}</Placeholder>
        ) : (
          <ul className="grid gap-3 sm:grid-cols-2">
            {items.map((a) => (
              <li
                key={a.id}
                className="flex flex-col gap-2 rounded-lg border border-slate-200 p-4 dark:border-slate-800"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Link href={`/app/book/${a.id}`} className="font-medium underline-offset-2 hover:underline">
                    {a.name}
                  </Link>
                  <StatusBadge kind="amenity" status={a.status} />
                </div>
                <p className="text-sm text-slate-600 dark:text-slate-400">
                  {a.category}
                  {a.mode === 'shared' ? ` · ${t('amenities.capacityValue', { count: a.capacity })}` : ''}
                </p>
                {a.status === 'under_maintenance' && <p className="text-sm">{t('book.underMaintenance')}</p>}
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
