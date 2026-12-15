'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import {
  CommsGate,
  EnumText,
  ReadStates,
  StatusBadge,
  useLatestRead,
  type CommsCtx,
} from '../../../../../components/communications-ui';
import { Card } from '../../../../../components/ui';
import { api } from '../../../../../lib/api';
import { canReadComms } from '../../../../../lib/communications';
import { formatInstant } from '../../../../../lib/format';
import { t } from '../../../../../lib/i18n';

/** COM-07 (I7 slice 3): one message and its append-only status history (from, to, code, instant), as the server stores it. */
export default function MessagePage() {
  return <CommsGate allowed={canReadComms}>{(ctx) => <Detail ctx={ctx} />}</CommsGate>;
}

function Detail({ ctx }: { ctx: CommsCtx }) {
  const { messageId } = useParams<{ messageId: string }>();
  const read = useLatestRead(
    () =>
      api.GET('/api/v1/properties/{propertyId}/messages/{messageId}', {
        params: { path: { propertyId: ctx.propertyId, messageId } },
      }),
    [ctx.propertyId, messageId],
  );
  const m = read.data;
  return (
    <div className="flex flex-col gap-6">
      <p className="text-sm">
        <Link className="underline" href="/app/communications/messages">
          {t('comms.messages.back')}
        </Link>
      </p>
      <h1 className="text-2xl font-semibold">{t('comms.messages.detail')}</h1>
      <ReadStates state={read.state} error={read.error} onReload={read.reload}>
        {m && (
          <>
            <Card title={t('comms.messages.summary')}>
              <dl className="grid gap-2 text-sm sm:grid-cols-2">
                <dt className="font-medium">{t('comms.messages.type')}</dt>
                <dd>
                  <EnumText prefix="comms.type" value={m.notificationType} />
                </dd>
                <dt className="font-medium">{t('comms.messages.channel')}</dt>
                <dd>
                  <EnumText prefix="comms.channel" value={m.channel} />
                </dd>
                <dt className="font-medium">{t('comms.messages.status')}</dt>
                <dd>
                  <StatusBadge prefix="comms.messageStatus" value={m.status} />
                </dd>
                <dt className="font-medium">{t('comms.messages.to_')}</dt>
                <dd className="break-all">{m.maskedDestination ?? '—'}</dd>
                <dt className="font-medium">{t('comms.messages.attempts')}</dt>
                <dd>{m.attempts}</dd>
                {m.failureCode && (
                  <>
                    <dt className="font-medium">{t('comms.messages.code')}</dt>
                    <dd className="break-all">{m.failureCode}</dd>
                  </>
                )}
              </dl>
            </Card>
            <Card title={t('comms.messages.history')}>
              {(m.events ?? []).length === 0 ? (
                <p className="text-sm">{t('common.empty')}</p>
              ) : (
                <ol className="flex flex-col gap-1 text-sm">
                  {(m.events ?? []).map((e, i) => (
                    <li key={`${e.at}-${i}`} className="flex flex-wrap gap-2">
                      <span>{formatInstant(e.at, ctx.timezone)}</span>
                      <StatusBadge prefix="comms.messageStatus" value={e.toStatus} />
                      {e.code && <span className="break-all text-slate-600 dark:text-slate-400">{e.code}</span>}
                    </li>
                  ))}
                </ol>
              )}
            </Card>
          </>
        )}
      </ReadStates>
    </div>
  );
}
