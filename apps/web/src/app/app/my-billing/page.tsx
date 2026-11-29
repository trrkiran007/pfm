'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { BillingGate, ErrorNotice, LoadMore, Money, type BillingCtx } from '../../../components/billing-ui';
import { Card } from '../../../components/ui';
import { api } from '../../../lib/api';
import { canUseConsumerBilling } from '../../../lib/billing/access';
import { unitCodesOf } from '../../../lib/billing/consumer';
import { t } from '../../../lib/i18n';

type Account = ResponseOf<'/api/v1/me/accounts', 'get'>['items'][number];

/** BR-ACC-02: the consumer's own accounts in this property, with the balance and the advance the server returns. */
export default function MyDuesPage() {
  return <BillingGate allowed={canUseConsumerBilling}>{(ctx) => <MyDues ctx={ctx} />}</BillingGate>;
}

function MyDues({ ctx }: { ctx: BillingCtx }) {
  const { propertyId } = ctx;
  const [items, setItems] = useState<Account[] | null>(null);
  const [unitCodes, setUnitCodes] = useState<Record<string, string>>({});
  const [next, setNext] = useState<{ cursor: string | null; more: boolean }>({ cursor: null, more: false });
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(
    async (cursor?: string) => {
      setBusy(true);
      const { data, error: err } = await api.GET('/api/v1/me/accounts', {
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
    void api.GET('/api/v1/me/units', {}).then(({ data }) => data && setUnitCodes(unitCodesOf(data.items)));
  }, [load]);

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('billing.consumer.title')}</h1>
      <p className="text-sm">{t('billing.consumer.help')}</p>
      <p className="text-sm">
        <Link className="underline" href="/app/my-billing/invoices">
          {t('billing.consumer.invoicesLink')}
        </Link>
      </p>
      <p className="flex flex-wrap gap-4 text-sm">
        <Link className="underline" href="/app/my-billing/payments">
          {t('payments.mine.link')}
        </Link>
        <Link className="underline" href="/app/my-billing/receipts">
          {t('payments.mine.receiptsLink')}
        </Link>
      </p>
      {error !== null && <ErrorNotice error={error} onReload={() => void load()} />}
      <Card title={t('billing.consumer.title')}>
        {!items ? (
          <p aria-busy="true" className="text-sm">
            {t('common.loading')}
          </p>
        ) : items.length === 0 ? (
          <p className="text-sm">{t('billing.consumer.empty')}</p>
        ) : (
          <ul className="flex flex-col gap-3">
            {items.map((a) => (
              <li key={a.id} className="rounded-lg border border-slate-200 p-3 text-sm dark:border-slate-800">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium">
                    {a.unitId
                      ? `${t('billing.account.unit')} ${unitCodes[a.unitId] ?? ''}`.trim()
                      : t('billing.account.member')}
                  </span>
                  <Link className="underline" href={`/app/my-billing/accounts/${a.id}`}>
                    {t('billing.consumer.statementLink')}
                  </Link>
                </div>
                <p className="mt-2 flex flex-wrap gap-x-6 gap-y-1">
                  <span>
                    {t('billing.account.balance')}: <Money minor={a.balanceMinor} currency={a.currency} />
                  </span>
                  <span>
                    {t('billing.account.advance')}: <Money minor={a.advanceBalanceMinor} currency={a.currency} />
                  </span>
                </p>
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
