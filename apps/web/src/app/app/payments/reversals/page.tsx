'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { BillingGate, Money, type BillingCtx } from '../../../../components/billing-ui';
import { EnumBadge, PageStates } from '../../../../components/payments-ui';
import { Card } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import { readAllPages } from '../../../../lib/paging';
import { useAccounts } from '../../../../lib/payments/accounts';
import { canReadPayments } from '../../../../lib/payments/access';
import { listState } from '../../../../lib/payments/view-state';
import { t } from '../../../../lib/i18n';

type Payment = ResponseOf<'/api/v1/properties/{propertyId}/payments', 'get'>['items'][number];

/**
 * PAY-07 / OQ-07: the reversal requests waiting for a decision. A request exists only on a successful payment or a cleared
 * cheque, so those two lists are read whole and the waiting requests shown; each is decided on the payment's own screen.
 */
export default function ReversalsPage() {
  return <BillingGate allowed={canReadPayments}>{(ctx) => <Reversals ctx={ctx} />}</BillingGate>;
}

function Reversals({ ctx }: { ctx: BillingCtx }) {
  const { propertyId } = ctx;
  const { labelOf } = useAccounts(propertyId);
  const [items, setItems] = useState<Payment[] | null>(null);
  const [error, setError] = useState<unknown>(null);

  const load = useCallback(async () => {
    setItems(null);
    setError(null);
    const read = (state: 'success' | 'cleared') =>
      readAllPages<Payment>((cursor) =>
        api.GET('/api/v1/properties/{propertyId}/payments', {
          params: { path: { propertyId }, query: { state, limit: 200, ...(cursor ? { cursor } : {}) } },
        }),
      );
    const [ok, cleared] = await Promise.all([read('success'), read('cleared')]);
    if (!ok.ok) return setError(ok.error);
    if (!cleared.ok) return setError(cleared.error);
    setItems([...ok.items, ...cleared.items].filter((p) => p.reversalRequests.some((r) => r.state === 'pending')));
  }, [propertyId]);
  useEffect(() => void load(), [load]);

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('payments.reversals.title')}</h1>
      <p className="text-sm">{t('payments.reversals.help')}</p>
      <Card title={t('payments.reversals.waiting')}>
        <PageStates
          state={listState(items, error)}
          error={error}
          onReload={() => void load()}
          empty={t('payments.reversals.empty')}
        />
        {items && items.length > 0 && (
          <ul className="flex flex-col gap-3 text-sm">
            {items.map((p) => {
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
      </Card>
    </div>
  );
}
