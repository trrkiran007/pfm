'use client';

import Link from 'next/link';
import { useCallback } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { BillingGate, ErrorNotice, Money, type BillingCtx } from '../../../../components/billing-ui';
import { EnumBadge, PageStates, usePagedList } from '../../../../components/payments-ui';
import { Card } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import { canUseConsumerBilling } from '../../../../lib/billing/access';
import { t } from '../../../../lib/i18n';

type Payment = ResponseOf<'/api/v1/me/payments', 'get'>['items'][number];

/** BR-ACC-02 / OQ-118: the consumer's own payments in this property (no recorder, approval or gateway detail). */
export default function MyPaymentsPage() {
  return <BillingGate allowed={canUseConsumerBilling}>{(ctx) => <MyPayments ctx={ctx} />}</BillingGate>;
}

function MyPayments({ ctx }: { ctx: BillingCtx }) {
  const { propertyId } = ctx;
  const fetchPage = useCallback(
    (cursor: string | undefined) =>
      api.GET('/api/v1/me/payments', { params: { query: { propertyId, limit: 50, ...(cursor ? { cursor } : {}) } } }),
    [propertyId],
  );
  const list = usePagedList<Payment>(fetchPage);
  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('payments.mine.title')}</h1>
      <p className="flex flex-wrap gap-4 text-sm">
        <Link className="underline" href="/app/my-billing">
          {t('billing.consumer.backDues')}
        </Link>
        <Link className="underline" href="/app/my-billing/receipts">
          {t('payments.mine.receiptsLink')}
        </Link>
      </p>
      <Card title={t('payments.mine.title')}>
        <PageStates state={list.state} error={list.error} onReload={list.reload} empty={t('payments.mine.empty')} />
        {list.items && list.items.length > 0 && (
          <ul className="flex flex-col gap-3">
            {list.items.map((p) => (
              <li key={p.id} className="rounded-lg border border-slate-200 p-3 text-sm dark:border-slate-800">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium">
                    {p.paymentDate} · <Money minor={p.amountMinor} currency={p.currency} />
                  </span>
                  <span className="flex flex-wrap gap-2">
                    <EnumBadge prefix="payments.mode" value={p.mode} />
                    <EnumBadge prefix="payments.state" value={p.state} />
                  </span>
                </div>
                {p.receipt && (
                  <p className="mt-1">
                    {t('payments.receipt.number')}: {p.receipt.number} ·{' '}
                    <EnumBadge prefix="payments.receiptState" value={p.receipt.state} />
                  </p>
                )}
              </li>
            ))}
          </ul>
        )}
        {list.items && list.error !== null && <ErrorNotice error={list.error} />}
        <div className="mt-3">{list.more}</div>
      </Card>
    </div>
  );
}
