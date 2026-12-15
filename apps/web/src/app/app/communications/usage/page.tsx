'use client';

import { useState } from 'react';
import { ReadStates, useLatestRead } from '../../../../components/communications-ui';
import { Card, Field, Notice } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import { canSeeUsage, type Role } from '../../../../lib/communications';
import { t } from '../../../../lib/i18n';
import { useSession } from '../../../../lib/session';

/** BR-COM-06 (OQ-336): the tenant's accepted external messages of a month against its plan, as the server counts them. */
export default function UsagePage() {
  const { me } = useSession();
  const roles = (me?.grants ?? []).map((g) => g.role as Role);
  const [month, setMonth] = useState('');
  const read = useLatestRead(
    canSeeUsage(roles)
      ? () =>
          api.GET('/api/v1/tenant/notification-usage', {
            params: { query: month ? { usageMonth: month } : {} },
          })
      : null,
    [month, roles.join(',')],
  );
  if (!canSeeUsage(roles)) return <Notice kind="error">{t('errors.FORBIDDEN')}</Notice>;
  const u = read.data;
  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('comms.usage.title')}</h1>
      <div className="max-w-xs">
        <Field label={t('comms.usage.month')} type="month" value={month} onChange={(e) => setMonth(e.target.value)} />
      </div>
      <ReadStates state={read.state} error={read.error} onReload={read.reload}>
        {u && (
          <Card title={t('comms.usage.summary', { month: u.usageMonth })}>
            <dl className="grid gap-2 text-sm sm:grid-cols-2">
              <dt className="font-medium">{t('comms.usage.total')}</dt>
              <dd>{u.total}</dd>
              <dt className="font-medium">{t('comms.usage.limit')}</dt>
              <dd>{u.limit ?? t('comms.usage.unlimited')}</dd>
              <dt className="font-medium">{t('comms.usage.percent')}</dt>
              <dd>{u.percent === null ? '—' : `${u.percent}%`}</dd>
              {u.byChannel.map((c) => (
                <div key={c.channel} className="contents">
                  <dt className="font-medium">
                    {t('comms.usage.channel', { channel: t(`comms.channel.${c.channel}`) })}
                  </dt>
                  <dd>{c.count}</dd>
                </div>
              ))}
            </dl>
            {u.quotaExhausted && (
              <div className="mt-3">
                <Notice kind="error">{t('comms.usage.exhausted')}</Notice>
              </div>
            )}
          </Card>
        )}
      </ReadStates>
    </div>
  );
}
