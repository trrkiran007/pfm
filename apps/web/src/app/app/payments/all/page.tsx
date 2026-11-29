'use client';

import Link from 'next/link';
import { useCallback, useState, type FormEvent } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { BillingGate, Money, type BillingCtx } from '../../../../components/billing-ui';
import { EnumBadge, PageStates, usePagedList } from '../../../../components/payments-ui';
import { Button, Card, Select } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import { useAccounts } from '../../../../lib/payments/accounts';
import { canReadPayments } from '../../../../lib/payments/access';
import { paymentListQuery } from '../../../../lib/payments/query';
import { t } from '../../../../lib/i18n';

type Payment = ResponseOf<'/api/v1/properties/{propertyId}/payments', 'get'>['items'][number];

const MODES = ['cash', 'cheque', 'bank_transfer', 'upi', 'demand_draft', 'online'] as const;
const STATES = [
  'success',
  'pending_confirmation',
  'initiated',
  'failed',
  'rejected',
  'reversed',
  'received',
  'deposited',
  'cleared',
  'bounced',
] as const;

/** PAY-04 / API-08: the payments of the property, newest first, by state and mode. */
export default function PaymentsListPage() {
  return <BillingGate allowed={canReadPayments}>{(ctx) => <Payments ctx={ctx} />}</BillingGate>;
}

function Payments({ ctx }: { ctx: BillingCtx }) {
  const { propertyId } = ctx;
  const { labelOf } = useAccounts(propertyId);
  const [draft, setDraft] = useState({ state: '', mode: '' });
  const [applied, setApplied] = useState(draft);
  const fetchPage = useCallback(
    (cursor: string | undefined) =>
      api.GET('/api/v1/properties/{propertyId}/payments', {
        params: { path: { propertyId }, query: paymentListQuery(applied, { limit: 50, cursor }) },
      }),
    [propertyId, applied],
  );
  const list = usePagedList<Payment>(fetchPage);

  function apply(e: FormEvent) {
    e.preventDefault();
    setApplied(draft);
  }

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('payments.list.title')}</h1>
      <Card title={t('payments.list.filters')}>
        <form onSubmit={apply} className="grid gap-3 sm:grid-cols-3">
          <Select
            label={t('payments.field.state')}
            value={draft.state}
            onChange={(e) => setDraft({ ...draft, state: e.target.value })}
          >
            <option value="">{t('billing.all')}</option>
            {STATES.map((s) => (
              <option key={s} value={s}>
                {t(`payments.state.${s}`)}
              </option>
            ))}
          </Select>
          <Select
            label={t('payments.field.mode')}
            value={draft.mode}
            onChange={(e) => setDraft({ ...draft, mode: e.target.value })}
          >
            <option value="">{t('billing.all')}</option>
            {MODES.map((m) => (
              <option key={m} value={m}>
                {t(`payments.mode.${m}`)}
              </option>
            ))}
          </Select>
          <div className="flex items-end">
            <Button type="submit" disabled={list.busy}>
              {t('billing.invoice.apply')}
            </Button>
          </div>
        </form>
      </Card>
      <Card title={t('payments.list.results')}>
        <PageStates state={list.state} error={list.error} onReload={list.reload} empty={t('payments.list.empty')} />
        {list.items && list.items.length > 0 && (
          <ul className="flex flex-col gap-3">
            {list.items.map((p) => (
              <li key={p.id} className="rounded-lg border border-slate-200 p-3 text-sm dark:border-slate-800">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Link href={`/app/payments/${p.id}`} className="font-medium underline">
                    {labelOf(p.accountId)} · {p.paymentDate}
                  </Link>
                  <span className="flex flex-wrap gap-2">
                    <EnumBadge prefix="payments.mode" value={p.mode} />
                    <EnumBadge prefix="payments.state" value={p.state} />
                  </span>
                </div>
                <p className="mt-1">
                  <Money minor={p.amountMinor} currency={p.currency} />
                  {p.receipt && (
                    <>
                      {' · '}
                      {t('payments.receipt.number')}: {p.receipt.number}
                    </>
                  )}
                </p>
              </li>
            ))}
          </ul>
        )}
        {list.items && list.error !== null && <PageStates state="error" error={list.error} />}
        <div className="mt-3">{list.more}</div>
      </Card>
    </div>
  );
}
