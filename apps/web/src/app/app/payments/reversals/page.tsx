'use client';

import Link from 'next/link';
import { useCallback } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { BillingGate, Money, type BillingCtx } from '../../../../components/billing-ui';
import { EnumBadge, PageStates, usePagedList } from '../../../../components/payments-ui';
import { Card } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import { useAccounts } from '../../../../lib/payments/accounts';
import { canReadPayments } from '../../../../lib/payments/access';
import { reversalQueueQuery } from '../../../../lib/payments/query';
import { t } from '../../../../lib/i18n';

type Payment = ResponseOf<'/api/v1/properties/{propertyId}/payments', 'get'>['items'][number];

/**
 * PAY-07 / OQ-07: the reversal requests waiting for a decision. I5 slice 8 fix (coordinator default Q5): the server lists them
 * (reversalRequest=pending) one cursor page at a time; a failed page shows the error state, never an empty queue. Each request
 * is decided on the payment's own screen.
 */
export default function ReversalsPage() {
  return <BillingGate allowed={canReadPayments}>{(ctx) => <Reversals ctx={ctx} />}</BillingGate>;
}

function Reversals({ ctx }: { ctx: BillingCtx }) {
  const { propertyId } = ctx;
  const { labelOf } = useAccounts(propertyId);
  const fetchPage = useCallback(
    (cursor: string | undefined) =>
      api.GET('/api/v1/properties/{propertyId}/payments', {
        params: { path: { propertyId }, query: reversalQueueQuery(cursor) },
      }),
    [propertyId],
  );
  const list = usePagedList<Payment>(fetchPage);

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('payments.reversals.title')}</h1>
      <p className="text-sm">{t('payments.reversals.help')}</p>
      <Card title={t('payments.reversals.waiting')}>
        <PageStates
          state={list.state}
          error={list.error}
          onReload={list.reload}
          empty={t('payments.reversals.empty')}
        />
        {list.items && list.items.length > 0 && (
          <ul className="flex flex-col gap-3 text-sm">
            {list.items.map((p) => {
              const request = p.reversalRequests.find((r) => r.state === 'pending');
              return (
                <li key={p.id} className="rounded-lg border border-slate-200 p-3 dark:border-slate-800">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <Link className="font-medium underline" href={`/app/payments/${p.id}`}>
                      {labelOf(p.accountId)} · {p.paymentDate}
                    </Link>
                    <EnumBadge prefix="payments.mode" value={p.mode} />
                  </div>
                  <p className="mt-1">
                    <Money minor={p.amountMinor} currency={p.currency} /> · {request?.reason}
                  </p>
                </li>
              );
            })}
          </ul>
        )}
        {list.items && list.error !== null && <PageStates state="error" error={list.error} onReload={list.reload} />}
        <div className="mt-3">{list.more}</div>
      </Card>
    </div>
  );
}
