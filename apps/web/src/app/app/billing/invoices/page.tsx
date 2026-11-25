'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import {
  BillingGate,
  ErrorNotice,
  LoadMore,
  Money,
  StatusText,
  type BillingCtx,
} from '../../../../components/billing-ui';
import { Button, Card, Field, Select } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import { canOperateRuns, canReadInvoices } from '../../../../lib/billing/access';
import { invoiceListQuery, type InvoiceFilterForm } from '../../../../lib/billing/query';
import { t } from '../../../../lib/i18n';

type Invoice = ResponseOf<'/api/v1/properties/{propertyId}/invoices', 'get'>['items'][number];

const BLANK_FILTER: InvoiceFilterForm = {
  number: '',
  status: '',
  isOverdue: '',
  source: '',
  accountId: '',
  issuedFrom: '',
  issuedTo: '',
  dueFrom: '',
  dueTo: '',
  sort: '-issueDate',
};

/** BIL-07, BIL-09: staff invoice list. The number is an exact search on this staff list only (ADR-0008). */
export default function InvoicesPage() {
  return <BillingGate allowed={canReadInvoices}>{(ctx) => <Invoices ctx={ctx} />}</BillingGate>;
}

function Invoices({ ctx }: { ctx: BillingCtx }) {
  const { propertyId } = ctx;
  const canCreate = canOperateRuns(ctx.roles);
  const [draft, setDraft] = useState<InvoiceFilterForm>(BLANK_FILTER);
  const [applied, setApplied] = useState<InvoiceFilterForm>(BLANK_FILTER);
  const [items, setItems] = useState<Invoice[] | null>(null);
  const [next, setNext] = useState<{ cursor: string | null; more: boolean }>({ cursor: null, more: false });
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(
    async (cursor?: string) => {
      setBusy(true);
      const { data, error: err } = await api.GET('/api/v1/properties/{propertyId}/invoices', {
        params: { path: { propertyId }, query: invoiceListQuery(applied, { limit: 50, cursor }) },
      });
      setBusy(false);
      if (data) {
        setItems((prev) => (cursor && prev ? [...prev, ...data.items] : data.items));
        setNext({ cursor: data.pageInfo.nextCursor ?? null, more: data.pageInfo.hasNextPage });
        setError(null);
      } else setError(err);
    },
    [propertyId, applied],
  );

  useEffect(() => {
    setItems(null);
    void load();
  }, [load]);

  function apply(e: FormEvent) {
    e.preventDefault();
    setApplied(draft);
  }

  const field = (key: keyof InvoiceFilterForm, label: string, type = 'text') => (
    <Field
      label={label}
      type={type}
      value={draft[key]}
      onChange={(e) => setDraft({ ...draft, [key]: e.target.value })}
    />
  );

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('billing.invoice.listTitle')}</h1>
      {canCreate && (
        <p className="flex flex-wrap gap-4 text-sm">
          <Link className="underline" href="/app/billing/invoices/new">
            {t('billing.invoice.new')}
          </Link>
          <Link className="underline" href="/app/billing/invoices/bulk">
            {t('billing.bulk.link')}
          </Link>
        </p>
      )}
      <Card title={t('billing.invoice.filters')}>
        <form onSubmit={apply} className="grid gap-3 sm:grid-cols-3">
          {field('number', t('billing.invoice.number'))}
          <Select
            label={t('billing.invoice.status')}
            value={draft.status}
            onChange={(e) => setDraft({ ...draft, status: e.target.value })}
          >
            <option value="">{t('billing.all')}</option>
            <option value="posted">{t('billing.invoiceStatus.posted')}</option>
            <option value="partially_paid">{t('billing.invoiceStatus.partially_paid')}</option>
            <option value="paid">{t('billing.invoiceStatus.paid')}</option>
            <option value="cancelled">{t('billing.invoiceStatus.cancelled')}</option>
          </Select>
          <Select
            label={t('billing.invoice.overdue')}
            value={draft.isOverdue}
            onChange={(e) => setDraft({ ...draft, isOverdue: e.target.value })}
          >
            <option value="">{t('billing.all')}</option>
            <option value="true">{t('billing.invoice.overdueYes')}</option>
            <option value="false">{t('billing.invoice.overdueNo')}</option>
          </Select>
          <Select
            label={t('billing.invoice.source')}
            value={draft.source}
            onChange={(e) => setDraft({ ...draft, source: e.target.value })}
          >
            <option value="">{t('billing.all')}</option>
            <option value="recurring">{t('billing.invoice.source.recurring')}</option>
            <option value="ad_hoc">{t('billing.invoice.source.ad_hoc')}</option>
            <option value="opening">{t('billing.invoice.source.opening')}</option>
          </Select>
          {field('accountId', t('billing.invoice.account'))}
          {field('issuedFrom', t('billing.invoice.issuedFrom'), 'date')}
          {field('issuedTo', t('billing.invoice.issuedTo'), 'date')}
          {field('dueFrom', t('billing.invoice.dueFrom'), 'date')}
          {field('dueTo', t('billing.invoice.dueTo'), 'date')}
          <Select
            label={t('billing.invoice.sort')}
            value={draft.sort}
            onChange={(e) => setDraft({ ...draft, sort: e.target.value })}
          >
            <option value="-issueDate">{t('billing.invoice.sort.newest')}</option>
            <option value="issueDate">{t('billing.invoice.sort.oldest')}</option>
            <option value="dueDate">{t('billing.invoice.sort.dueSoon')}</option>
            <option value="-dueDate">{t('billing.invoice.sort.dueLatest')}</option>
          </Select>
          <div className="sm:col-span-3">
            <Button type="submit" disabled={busy}>
              {t('billing.invoice.apply')}
            </Button>
          </div>
        </form>
      </Card>
      {error !== null && <ErrorNotice error={error} onReload={() => void load()} />}
      <Card title={t('billing.invoice.results')}>
        {!items ? (
          <p aria-busy="true" className="text-sm">
            {t('common.loading')}
          </p>
        ) : items.length === 0 ? (
          <p className="text-sm">{t('billing.invoice.empty')}</p>
        ) : (
          <ul className="flex flex-col gap-3">
            {items.map((inv) => (
              <li key={inv.id} className="rounded-lg border border-slate-200 p-3 text-sm dark:border-slate-800">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Link href={`/app/billing/invoices/${inv.id}`} className="font-medium underline">
                    {inv.number ?? t('billing.invoice.draft')}
                  </Link>
                  <span className="flex flex-wrap gap-2">
                    <StatusText label={t(`billing.invoiceStatus.${inv.status}`)} />
                    {inv.isOverdue && <StatusText label={t('billing.invoice.overdueBadge')} />}
                  </span>
                </div>
                <p className="mt-1">
                  {t('billing.invoice.issued')}: {inv.issueDate} · {t('billing.invoice.due')}: {inv.dueDate} ·{' '}
                  <Money minor={inv.totalMinor} currency={inv.currency} />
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
