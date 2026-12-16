'use client';

import { CommsGate } from '../../../../components/communications-ui';
import { MessageLog } from '../../../../components/message-log';
import { Card } from '../../../../components/ui';
import { canReadComms } from '../../../../lib/communications';
import { t } from '../../../../lib/i18n';

/** COM-07 (I7 slice 3, R24): the delivery log with filters; each row opens its status history. */
export default function MessagesPage() {
  return (
    <CommsGate allowed={canReadComms}>
      {(ctx) => (
        <div className="flex flex-col gap-6">
          <h1 className="text-2xl font-semibold">{t('comms.messages.title')}</h1>
          <Card title={t('comms.messages.list')}>
            <MessageLog propertyId={ctx.propertyId} timezone={ctx.timezone} />
          </Card>
        </div>
      )}
    </CommsGate>
  );
}
