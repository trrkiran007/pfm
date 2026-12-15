'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { api } from '../lib/api';
import {
  EXTERNAL_CHANNELS,
  MESSAGE_STATUSES,
  NOTIFICATION_TYPES,
  listReadState,
  localInputToIso,
} from '../lib/communications';
import { formatInstant } from '../lib/format';
import { t } from '../lib/i18n';
import { EnumText, ReadStates, StatusBadge, useLatestRead } from './communications-ui';
import { Button, Field, Notice } from './ui';

type Message = ResponseOf<'/api/v1/properties/{propertyId}/messages', 'get'>['items'][number];

/**
 * COM-07 (I7 slice 3, R24): the delivery log of the property: one row per external message with its status and masked
 * destination (never an address or text), filtered by the server. `unitId` fixes the unit (PRP-07's communication log).
 */
export function MessageLog({
  propertyId,
  timezone,
  unitId,
}: {
  propertyId: string;
  timezone: string;
  unitId?: string;
}) {
  const [filters, setFilters] = useState({ status: '', channel: '', notificationType: '', from: '', to: '' });
  const [applied, setApplied] = useState(filters);
  const [cursor, setCursor] = useState<string | null>(null);
  const [items, setItems] = useState<Message[]>([]);
  const query = {
    limit: 50,
    ...(applied.status ? { status: applied.status as (typeof MESSAGE_STATUSES)[number] } : {}),
    ...(applied.channel ? { channel: applied.channel as (typeof EXTERNAL_CHANNELS)[number] } : {}),
    ...(applied.notificationType ? { notificationType: applied.notificationType } : {}),
    // R64 m1: the filter times are wall times of the property's zone, as the log shows them.
    ...(localInputToIso(applied.from, timezone) ? { from: localInputToIso(applied.from, timezone) as string } : {}),
    ...(localInputToIso(applied.to, timezone) ? { to: localInputToIso(applied.to, timezone) as string } : {}),
    ...(unitId ? { unitId } : {}),
    ...(cursor ? { cursor } : {}),
  };
  const read = useLatestRead(
    () => api.GET('/api/v1/properties/{propertyId}/messages', { params: { path: { propertyId }, query } }),
    [propertyId, unitId, JSON.stringify(applied), cursor],
  );
  // R64 m5: another query (filters, unit, property) starts from its own first page; a later page appends.
  const listKey = `${propertyId}|${unitId ?? ''}|${JSON.stringify(applied)}`;
  useEffect(() => {
    setItems([]);
    setCursor(null);
  }, [listKey]);
  useEffect(() => {
    if (read.data) setItems((prev) => (cursor ? [...prev, ...read.data!.items] : read.data!.items));
  }, [read.data, cursor]);

  const select = (key: keyof typeof filters, label: string, values: readonly string[], prefix: string) => (
    <label className="flex flex-col gap-1 text-sm">
      <span className="font-medium">{label}</span>
      <select
        className="rounded-md border border-slate-300 px-3 py-2 dark:border-slate-700 dark:bg-slate-900"
        value={filters[key]}
        onChange={(e) => setFilters({ ...filters, [key]: e.target.value })}
      >
        <option value="">{t('comms.all')}</option>
        {values.map((v) => (
          <option key={v} value={v}>
            {t(`${prefix}.${v}`)}
          </option>
        ))}
      </select>
    </label>
  );

  return (
    <div className="flex flex-col gap-4">
      <form
        className="grid gap-3 sm:grid-cols-3"
        onSubmit={(e) => {
          e.preventDefault();
          setCursor(null);
          setApplied(filters);
        }}
      >
        {select('status', t('comms.messages.status'), MESSAGE_STATUSES, 'comms.messageStatus')}
        {select('channel', t('comms.messages.channel'), EXTERNAL_CHANNELS, 'comms.channel')}
        {select('notificationType', t('comms.messages.type'), NOTIFICATION_TYPES, 'comms.type')}
        <Field
          label={t('comms.messages.from')}
          type="datetime-local"
          value={filters.from}
          onChange={(e) => setFilters({ ...filters, from: e.target.value })}
        />
        <Field
          label={t('comms.messages.to')}
          type="datetime-local"
          value={filters.to}
          onChange={(e) => setFilters({ ...filters, to: e.target.value })}
        />
        <div className="self-end">
          <Button type="submit">{t('comms.messages.apply')}</Button>
        </div>
      </form>
      <ReadStates
        state={listReadState({ rows: items.length, appending: cursor !== null, state: read.state })}
        error={read.error}
        empty={items.length === 0}
        onReload={read.reload}
      >
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <caption className="sr-only">{t('comms.messages.title')}</caption>
            <thead>
              <tr>
                <th scope="col" className="py-1 pr-2">
                  {t('comms.messages.when')}
                </th>
                <th scope="col" className="px-2 py-1">
                  {t('comms.messages.type')}
                </th>
                <th scope="col" className="px-2 py-1">
                  {t('comms.messages.channel')}
                </th>
                <th scope="col" className="px-2 py-1">
                  {t('comms.messages.to_')}
                </th>
                <th scope="col" className="px-2 py-1">
                  {t('comms.messages.status')}
                </th>
              </tr>
            </thead>
            <tbody>
              {items.map((m) => (
                <tr key={m.id} className="border-t border-slate-200 dark:border-slate-800">
                  <td className="py-2 pr-2">
                    <Link className="underline" href={`/app/communications/messages/${m.id}`}>
                      {formatInstant(m.createdAt, timezone)}
                    </Link>
                  </td>
                  <td className="px-2 py-2">
                    <EnumText prefix="comms.type" value={m.notificationType} />
                    {!unitId && m.unitId && (
                      <Link className="block text-xs underline" href={`/app/units/${m.unitId}/communications`}>
                        {t('comms.messages.unitLog')}
                      </Link>
                    )}
                  </td>
                  <td className="px-2 py-2">
                    <EnumText prefix="comms.channel" value={m.channel} />
                  </td>
                  <td className="break-all px-2 py-2">{m.maskedDestination ?? '—'}</td>
                  <td className="px-2 py-2">
                    <StatusBadge prefix="comms.messageStatus" value={m.status} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {cursor !== null && read.state === 'error' && <Notice kind="error">{t('comms.moreFailed')}</Notice>}
        {read.data?.pageInfo.hasNextPage && (
          <div className="mt-3">
            <Button variant="secondary" onClick={() => setCursor(read.data?.pageInfo.nextCursor ?? null)}>
              {t('comms.more')}
            </Button>
          </div>
        )}
      </ReadStates>
    </div>
  );
}
