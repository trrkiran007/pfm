'use client';

import Link from 'next/link';
import { useCallback } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { BillingGate, ErrorNotice, Money, type BillingCtx } from '../../../../components/billing-ui';
import { EnumBadge, PageStates, PdfButton, usePagedList } from '../../../../components/payments-ui';
import { Card } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import { canUseConsumerBilling } from '../../../../lib/billing/access';
import { t } from '../../../../lib/i18n';

type Receipt = ResponseOf<'/api/v1/me/receipts', 'get'>['items'][number];

/** RCT-05 / BR-ACC-02 / OQ-108: the consumer's receipts, always under /me, each with its PDF behind a signed link. */
export default function MyReceiptsPage() {
  return <BillingGate allowed={canUseConsumerBilling}>{(ctx) => <MyReceipts ctx={ctx} />}</BillingGate>;
}

function MyReceipts({ ctx }: { ctx: BillingCtx }) {
  const { propertyId } = ctx;
  const fetchPage = useCallback(
    (cursor: string | undefined) =>
      api.GET('/api/v1/me/receipts', { params: { query: { propertyId, limit: 50, ...(cursor ? { cursor } : {}) } } }),
    [propertyId],
  );
  const list = usePagedList<Receipt>(fetchPage);
  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('payments.myReceipts.title')}</h1>
      <p className="flex flex-wrap gap-4 text-sm">
        <Link className="underline" href="/app/my-billing">
          {t('billing.consumer.backDues')}
        </Link>
        <Link className="underline" href="/app/my-billing/payments">
          {t('payments.mine.link')}
        </Link>
      </p>
      <Card title={t('payments.myReceipts.title')}>
        <PageStates
          state={list.state}
          error={list.error}
          onReload={list.reload}
          empty={t('payments.myReceipts.empty')}
        />
        {list.items && list.items.length > 0 && (
          <ul className="flex flex-col gap-3">
            {list.items.map((r) => (
              <li
                key={r.id}
                className="flex flex-col gap-2 rounded-lg border border-slate-200 p-3 text-sm dark:border-slate-800"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium">{r.number}</span>
                  <span className="flex flex-wrap gap-2">
                    <EnumBadge prefix="payments.receiptState" value={r.state} />
                    {r.watermark && <EnumBadge prefix="payments.watermark" value={r.watermark} />}
                  </span>
                </div>
                <p>
                  {r.issueDate} · <Money minor={r.amountMinor} currency={r.currency} />
                </p>
                <PdfButton
                  label={t('payments.receipt.pdfOf', { number: r.number })}
                  fetchLink={() =>
                    api.GET('/api/v1/me/receipts/{receiptId}/pdf', {
                      params: { path: { receiptId: r.id }, query: { propertyId } },
                    })
                  }
                />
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
