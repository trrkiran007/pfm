'use client';

import Link from 'next/link';
import { useCallback, useState, type FormEvent } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { BillingGate, ErrorNotice, Money, type BillingCtx } from '../../../../components/billing-ui';
import { EnumBadge, PageStates, usePagedList } from '../../../../components/payments-ui';
import { Button, Card, Field, Select } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import { useAccounts } from '../../../../lib/payments/accounts';
import { canReadReceipts } from '../../../../lib/payments/access';
import { receiptListQuery } from '../../../../lib/payments/query';
import { t } from '../../../../lib/i18n';

type Receipt = ResponseOf<'/api/v1/properties/{propertyId}/receipts', 'get'>['items'][number];

/**
 * RCT-01 / RCT-02 / ADR-0008 A1 and C / OQ-170: the receipts of the property, newest first. The number is an exact search of
 * this staff list only, with or without its series prefix (never a path); the server limits number searches per user.
 */
export default function ReceiptsPage() {
  return <BillingGate allowed={canReadReceipts}>{(ctx) => <Receipts ctx={ctx} />}</BillingGate>;
}

function Receipts({ ctx }: { ctx: BillingCtx }) {
  const { propertyId } = ctx;
  const { labelOf } = useAccounts(propertyId);
  const [draft, setDraft] = useState({ number: '', state: '' });
  const [applied, setApplied] = useState(draft);
  const fetchPage = useCallback(
    (cursor: string | undefined) =>
      api.GET('/api/v1/properties/{propertyId}/receipts', {
        params: { path: { propertyId }, query: receiptListQuery(applied, { limit: 50, cursor }) },
      }),
    [propertyId, applied],
  );
  const list = usePagedList<Receipt>(fetchPage);

  function apply(e: FormEvent) {
    e.preventDefault();
    setApplied({ ...draft });
  }

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('payments.receipts.title')}</h1>
      <Card title={t('payments.receipts.search')}>
        <form onSubmit={apply} className="grid gap-3 sm:grid-cols-3">
          <Field
            label={t('payments.receipts.number')}
            value={draft.number}
            onChange={(e) => setDraft({ ...draft, number: e.target.value })}
            aria-describedby="receipt-number-help"
          />
          <Select
            label={t('payments.field.state')}
            value={draft.state}
            onChange={(e) => setDraft({ ...draft, state: e.target.value })}
          >
            <option value="">{t('billing.all')}</option>
            {(['provisional', 'issued', 'cancelled'] as const).map((s) => (
              <option key={s} value={s}>
                {t(`payments.receiptState.${s}`)}
              </option>
            ))}
          </Select>
          <div className="flex items-end">
            <Button type="submit" disabled={list.busy}>
              {t('billing.invoice.apply')}
            </Button>
          </div>
          <p id="receipt-number-help" className="text-sm sm:col-span-3">
            {t('payments.receipts.numberHelp')}
          </p>
        </form>
      </Card>
      <Card title={t('payments.receipts.results')}>
        <PageStates state={list.state} error={list.error} onReload={list.reload} empty={t('payments.receipts.empty')} />
        {list.items && list.items.length > 0 && (
          <ul className="flex flex-col gap-3">
            {list.items.map((r) => (
              <li key={r.id} className="rounded-lg border border-slate-200 p-3 text-sm dark:border-slate-800">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Link href={`/app/payments/receipts/${r.id}`} className="font-medium underline">
                    {r.number}
                  </Link>
                  <EnumBadge prefix="payments.receiptState" value={r.state} />
                </div>
                <p className="mt-1">
                  {labelOf(r.accountId)} · {r.issueDate} · <Money minor={r.amountMinor} currency={r.currency} />
                </p>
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
