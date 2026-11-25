'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import {
  BillingGate,
  ErrorNotice,
  LoadMore,
  Money,
  StatusText,
  type BillingCtx,
} from '../../../../components/billing-ui';
import { Card } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import { canUseConsumerBilling } from '../../../../lib/billing/access';
import { t } from '../../../../lib/i18n';

type Invoice = ResponseOf<'/api/v1/me/invoices', 'get'>['items'][number];

/** BR-ACC-02 / OQ-94: the consumer's own invoices in this property. Drafts are never listed by the server. */
export default function MyInvoicesPage() {
  return <BillingGate allowed={canUseConsumerBilling}>{(ctx) => <MyInvoices ctx={ctx} />}</BillingGate>;
}

function MyInvoices({ ctx }: { ctx: BillingCtx }) {
  const { propertyId } = ctx;
  const [items, setItems] = useState<Invoice[] | null>(null);
  const [next, setNext] = useState<{ cursor: string | null; more: boolean }>({ cursor: null, more: false });
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(
    async (cursor?: string) => {
      setBusy(true);
      const { data, error: err } = await api.GET('/api/v1/me/invoices', {
        params: { query: { limit: 50, propertyId, ...(cursor ? { cursor } : {}) } },
      });
      setBusy(false);
      if (data) {
        setItems((prev) => (cursor && prev ? [...prev, ...data.items] : data.items));
        setNext({ cursor: data.pageInfo.nextCursor ?? null, more: data.pageInfo.hasNextPage });
        setError(null);
      } else setError(err);
    },
    [propertyId],
  );

  useEffect(() => {
    setItems(null);
    void load();
  }, [load]);

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('billing.consumer.invoicesTitle')}</h1>
      <p className="text-sm">
        <Link className="underline" href="/app/my-billing">
          {t('billing.consumer.backDues')}
        </Link>
      </p>
      {error !== null && <ErrorNotice error={error} onReload={() => void load()} />}
      <Card title={t('billing.consumer.invoicesTitle')}>
        {!items ? (
          <p aria-busy="true" className="text-sm">
            {t('common.loading')}
          </p>
        ) : items.length === 0 ? (
          <p className="text-sm">{t('billing.consumer.invoicesEmpty')}</p>
        ) : (
          <ul className="flex flex-col gap-3">
            {items.map((inv) => (
              <li key={inv.id} className="rounded-lg border border-slate-200 p-3 text-sm dark:border-slate-800">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium">{inv.number}</span>
                  <StatusText label={t(`billing.invoiceStatus.${inv.status}`)} />
                </div>
                <p className="mt-1">
                  {t('billing.invoice.issued')}: {inv.issueDate} · {t('billing.invoice.due')}: {inv.dueDate}
                </p>
                <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                  <span>
                    {t('billing.invoice.total')}: <Money minor={inv.totalMinor} currency={inv.currency} />
                  </span>
                  <Link className="underline" href={`/app/my-billing/invoices/${inv.id}`}>
                    {t('billing.consumer.view')}
                  </Link>
                </div>
              </li>
            ))}
          </ul>
        )}
        <div className="mt-3">
          <LoadMore hasNext={next.more} busy={busy} onMore={() => void load(next.cursor ?? undefined)} />
        </div>
      </Card>
    </div>
  );
}
