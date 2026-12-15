'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { CommsGate, ReadStates, useLatestRead } from '../../../../../components/communications-ui';
import { MessageLog } from '../../../../../components/message-log';
import { Card, Notice } from '../../../../../components/ui';
import { api } from '../../../../../lib/api';
import { canReadComms } from '../../../../../lib/communications';
import { errorCodeOf } from '../../../../../lib/errors';
import { t } from '../../../../../lib/i18n';

/**
 * PRP-07 / COM-07 (I7 slice 9): the communication log of one unit: the delivery log the server filters by the unit. R64 m10: the
 * unit is read first; a unit the server does not show (404, another property's or tenant's) shows no log.
 */
export default function UnitCommunicationsPage() {
  const { unitId } = useParams<{ unitId: string }>();
  return (
    <CommsGate allowed={canReadComms}>
      {(ctx) => <UnitLog propertyId={ctx.propertyId} timezone={ctx.timezone} unitId={unitId} />}
    </CommsGate>
  );
}

function UnitLog({ propertyId, timezone, unitId }: { propertyId: string; timezone: string; unitId: string }) {
  const unit = useLatestRead(
    () => api.GET('/api/v1/properties/{propertyId}/units/{unitId}', { params: { path: { propertyId, unitId } } }),
    [propertyId, unitId],
  );
  const code = (unit.data as { code?: string } | null)?.code;
  return (
    <div className="flex flex-col gap-6">
      <p className="text-sm">
        <Link className="underline" href="/app/communications/messages">
          {t('comms.messages.back')}
        </Link>
      </p>
      {unit.state === 'error' && errorCodeOf(unit.error) === 'NOT_FOUND' ? (
        <Notice kind="error">{t('comms.unitLog.notFound')}</Notice>
      ) : (
        <ReadStates state={unit.state} error={unit.error} onReload={unit.reload}>
          <h1 className="text-2xl font-semibold">{t('comms.unitLog.title', { unit: code ?? '…' })}</h1>
          <Card title={t('comms.messages.list')}>
            <MessageLog propertyId={propertyId} timezone={timezone} unitId={unitId} />
          </Card>
        </ReadStates>
      )}
    </div>
  );
}
