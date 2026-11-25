'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { BillingGate, ErrorNotice, LoadMore, Money, type BillingCtx } from '../../../../components/billing-ui';
import { Card } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import { canReadInvoices } from '../../../../lib/billing/access';
import { t } from '../../../../lib/i18n';
import { useAccountLabels } from '../../../../lib/billing/labels';

type Account = ResponseOf<'/api/v1/properties/{propertyId}/accounts', 'get'>['items'][number];

/** BIL-13: billable accounts (one per unit or member) with their balance and advance. Open one for its statement. */
export default function AccountsPage() {
  return <BillingGate allowed={canReadInvoices}>{(ctx) => <Accounts ctx={ctx} />}</BillingGate>;
}

function Accounts({ ctx }: { ctx: BillingCtx }) {
  const { propertyId } = ctx;
  const labels = useAccountLabels(propertyId);
  const [items, setItems] = useState<Account[] | null>(null);
  const [next, setNext] = useState<{ cursor: string | null; more: boolean }>({ cursor: null, more: false });
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(
    async (cursor?: string) => {
      setBusy(true);
      const { data, error: err } = await api.GET('/api/v1/properties/{propertyId}/accounts', {
        params: { path: { propertyId }, query: { limit: 50, ...(cursor ? { cursor } : {}) } },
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
  useEffect(() => void load(), [load]);

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('billing.account.listTitle')}</h1>
      {error !== null && <ErrorNotice error={error} onReload={() => void load()} />}
      <Card title={t('billing.account.listTitle')}>
        {!items ? (
          <p aria-busy="true" className="text-sm">
            {t('common.loading')}
          </p>
        ) : items.length === 0 ? (
          <p className="text-sm">{t('billing.account.empty')}</p>
        ) : (
          <ul className="flex flex-col gap-3">
            {items.map((a) => (
              <li key={a.id} className="rounded-lg border border-slate-200 p-3 text-sm dark:border-slate-800">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Link href={`/app/billing/accounts/${a.id}`} className="font-medium underline">
                    {labels.ofAccount(a)}
                  </Link>
                  <span>
                    {t('billing.account.balance')}: <Money minor={a.balanceMinor} currency={a.currency} /> ·{' '}
                    {t('billing.account.advance')}: <Money minor={a.advanceBalanceMinor} currency={a.currency} />
                  </span>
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
