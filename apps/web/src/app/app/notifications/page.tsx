'use client';

import { useEffect, useState } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { ReadStates, useLatestRead } from '../../../components/communications-ui';
import { Button, Card, Notice } from '../../../components/ui';
import { api } from '../../../lib/api';
import { listReadState } from '../../../lib/communications';
import { formatInstant } from '../../../lib/format';
import { t } from '../../../lib/i18n';
import { apiMessage } from '../../../lib/messages';
import { unreadChanged } from '../../../lib/unread-signal';
import { useActiveProperty } from '../../../lib/use-property';

type Item = ResponseOf<'/api/v1/me/notifications', 'get'>['items'][number];

/** COM-01 (OQ-328): the caller's in-app centre, newest first; mark one read or all read (the server keeps the first instant). */
export default function NotificationsPage() {
  const prop = useActiveProperty();
  const [cursor, setCursor] = useState<string | null>(null);
  const [items, setItems] = useState<Item[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const page = useLatestRead(
    () => api.GET('/api/v1/me/notifications', { params: { query: { limit: 50, ...(cursor ? { cursor } : {}) } } }),
    [cursor, prop.propertyId],
  );
  // R64 m5: a first page replaces the rows, a later page of the same list appends; another property starts over.
  useEffect(() => {
    setItems([]);
    setCursor(null);
  }, [prop.propertyId]);
  useEffect(() => {
    if (page.data) setItems((prev) => (cursor ? [...prev, ...page.data!.items] : page.data!.items));
  }, [page.data, cursor]);

  async function markRead(itemId: string) {
    setError(null);
    const { data, error: err } = await api.POST('/api/v1/me/notifications/{itemId}/read', {
      params: { path: { itemId } },
    });
    if (!data) return setError(apiMessage(err));
    setItems((prev) => prev.map((i) => (i.id === itemId ? { ...i, readAt: data.readAt } : i)));
    // R64 m6: the bell reads the server's count again.
    unreadChanged();
  }

  async function markAll() {
    setError(null);
    const { data, error: err } = await api.POST('/api/v1/me/notifications/read-all');
    if (!data) return setError(apiMessage(err));
    setInfo(t('comms.centre.markedAll', { count: data.updated }));
    setCursor(null);
    page.reload();
    unreadChanged();
  }

  const unread = items.some((i) => !i.readAt);
  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('comms.centre.title')}</h1>
      {error && <Notice kind="error">{error}</Notice>}
      {info && <Notice kind="info">{info}</Notice>}
      <Card
        title={t('comms.centre.list')}
        actions={
          unread ? (
            <Button variant="secondary" onClick={() => void markAll()}>
              {t('comms.centre.markAll')}
            </Button>
          ) : undefined
        }
      >
        <ReadStates
          state={listReadState({ rows: items.length, appending: cursor !== null, state: page.state })}
          error={page.error}
          empty={items.length === 0}
          onReload={page.reload}
        >
          <ul className="divide-y divide-slate-200 dark:divide-slate-800">
            {items.map((i) => (
              <li key={i.id} className="flex flex-wrap items-start justify-between gap-2 py-3">
                <div className="min-w-0 flex-1">
                  <p className={i.readAt ? 'font-normal' : 'font-semibold'}>
                    {!i.readAt && <span className="sr-only">{t('comms.centre.unread')} </span>}
                    {i.title ?? t('comms.centre.untitled')}
                  </p>
                  {i.body && <p className="whitespace-pre-line break-words text-sm">{i.body}</p>}
                  <p className="text-xs text-slate-600 dark:text-slate-400">
                    {formatInstant(i.createdAt, prop.timezone)}
                  </p>
                </div>
                {!i.readAt && (
                  <Button variant="secondary" onClick={() => void markRead(i.id)}>
                    {t('comms.centre.markRead')}
                  </Button>
                )}
              </li>
            ))}
          </ul>
          {cursor !== null && page.state === 'error' && <Notice kind="error">{t('comms.moreFailed')}</Notice>}
          {page.data?.pageInfo.hasNextPage && (
            <div className="mt-3">
              <Button variant="secondary" onClick={() => setCursor(page.data?.pageInfo.nextCursor ?? null)}>
                {t('comms.more')}
              </Button>
            </div>
          )}
        </ReadStates>
      </Card>
    </div>
  );
}
