'use client';

import Link from 'next/link';
import { ReadStates, useLatestRead } from '../../../components/communications-ui';
import { Card } from '../../../components/ui';
import { api } from '../../../lib/api';
import { formatInstant } from '../../../lib/format';
import { t } from '../../../lib/i18n';
import { useActiveProperty } from '../../../lib/use-property';

/** COM-04 (OQ-338, R49): the announcements addressed to the caller in the active property, newest first. */
export default function MyAnnouncementsPage() {
  const prop = useActiveProperty();
  const read = useLatestRead(
    () => api.GET('/api/v1/me/announcements', { params: { query: { limit: 50 } } }),
    [prop.propertyId],
  );
  const items = read.data?.items ?? [];
  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('comms.myAnnouncements.title')}</h1>
      <Card title={t('comms.myAnnouncements.list')}>
        <ReadStates state={read.state} error={read.error} empty={items.length === 0} onReload={read.reload}>
          <ul className="divide-y divide-slate-200 dark:divide-slate-800">
            {items.map((a) => (
              <li key={a.id} className="py-3">
                <Link className="font-medium underline" href={`/app/my-announcements/${a.id}`}>
                  {a.title}
                </Link>
                {a.publishedAt && (
                  <span className="block text-xs text-slate-600 dark:text-slate-400">
                    {formatInstant(a.publishedAt, prop.timezone)}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </ReadStates>
      </Card>
    </div>
  );
}
