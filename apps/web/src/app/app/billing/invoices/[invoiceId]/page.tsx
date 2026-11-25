'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import {
  BillingGate,
  ErrorNotice,
  Money,
  StatusText,
  keyed,
  type BillingCtx,
} from '../../../../../components/billing-ui';
import { Button, Card, Notice } from '../../../../../components/ui';
import { api } from '../../../../../lib/api';
import { canCancelInvoices, canReadInvoices } from '../../../../../lib/billing/access';
import { createAttempt, type Attempt } from '../../../../../lib/idempotency';
import { t } from '../../../../../lib/i18n';

type Invoice = ResponseOf<'/api/v1/properties/{propertyId}/invoices/{invoiceId}', 'get'>;

/**
 * BIL-07, BIL-09, BIL-10: one invoice. Every figure is the server's. The PDF comes through a short-lived signed link
 * (API-07); cancelling needs a reason and the version, and keeps the number (BIL-10).
 */
export default function InvoiceDetailPage() {
  return <BillingGate allowed={canReadInvoices}>{(ctx) => <InvoiceDetail ctx={ctx} />}</BillingGate>;
}

function InvoiceDetail({ ctx }: { ctx: BillingCtx }) {
  const { propertyId } = ctx;
  const { invoiceId } = useParams<{ invoiceId: string }>();
  const canCancel = canCancelInvoices(ctx.roles);
  const [invoice, setInvoice] = useState<Invoice | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [attempt, setAttempt] = useState<Attempt>(() => createAttempt());
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const { data, error: err } = await api.GET('/api/v1/properties/{propertyId}/invoices/{invoiceId}', {
      params: { path: { propertyId, invoiceId }, query: { include: 'lines' } },
    });
    if (data) {
      setInvoice(data);
      setError(null);
    } else setError(err);
  }, [propertyId, invoiceId]);
  useEffect(() => void load(), [load]);

  async function openPdf() {
    setError(null);
    const { data, error: err } = await api.GET('/api/v1/properties/{propertyId}/invoices/{invoiceId}/pdf', {
      params: { path: { propertyId, invoiceId } },
    });
    if (data) window.open(data.url, '_blank', 'noopener,noreferrer');
    else setError(err);
  }

  async function cancel(e: FormEvent) {
    e.preventDefault();
    if (!invoice || !reason.trim()) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    const sent = await keyed(
      attempt,
      (key) =>
        api.POST('/api/v1/properties/{propertyId}/invoices/{invoiceId}/cancel', {
          params: { path: { propertyId, invoiceId }, header: { 'idempotency-key': key } },
          body: { reason: reason.trim(), version: invoice.version },
        }),
      { reason: reason.trim(), version: invoice.version },
      `${propertyId}/${invoiceId}`,
    );
    setBusy(false);
    if (sent?.data) {
      setNotice(t('billing.invoice.cancelled'));
      setReason('');
      setAttempt(createAttempt());
      await load();
    } else setError(sent?.error ?? { error: { code: 'NETWORK' } });
  }

  if (!invoice) {
    return error !== null ? (
      <ErrorNotice error={error} onReload={() => void load()} />
    ) : (
      <p aria-busy="true">{t('common.loading')}</p>
    );
  }

  const cancellable = canCancel && invoice.status !== 'cancelled' && invoice.number !== null;

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{invoice.number ?? t('billing.invoice.draft')}</h1>
      <p className="text-sm">
        <Link className="underline" href="/app/billing/invoices">
          {t('billing.invoice.back')}
        </Link>
      </p>
      {notice && <Notice kind="info">{notice}</Notice>}
      {error !== null && <ErrorNotice error={error} onReload={() => void load()} />}
      <Card title={t('billing.invoice.summary')}>
        <div className="flex flex-col gap-3 text-sm">
          <div className="flex flex-wrap gap-2">
            <StatusText label={t(`billing.invoiceStatus.${invoice.status}`)} />
            {invoice.isOverdue && <StatusText label={t('billing.invoice.overdueBadge')} />}
            <StatusText label={t(`billing.invoice.source.${invoice.source}`)} />
          </div>
          <p>
            {t('billing.invoice.issued')}: {invoice.issueDate} · {t('billing.invoice.due')}: {invoice.dueDate}
          </p>
          {invoice.cancelledAt && (
            <p>
              {t('billing.invoice.cancelledOn')}: {invoice.cancelledAt} · {t('billing.invoice.reason')}:{' '}
              {invoice.cancelReason}
            </p>
          )}
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <caption className="sr-only">{t('billing.invoice.lines')}</caption>
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800">
                  <th scope="col" className="py-1">
                    {t('billing.invoice.description')}
                  </th>
                  <th scope="col" className="py-1">
                    {t('billing.head.hsnSac')}
                  </th>
                  <th scope="col" className="py-1 text-right">
                    {t('billing.invoice.amount')}
                  </th>
                  <th scope="col" className="py-1 text-right">
                    {t('billing.invoice.tax')}
                  </th>
                </tr>
              </thead>
              <tbody>
                {(invoice.lines ?? []).map((line) => (
                  <tr key={line.id} className="border-b border-slate-100 dark:border-slate-900">
                    <td className="py-1">{line.description}</td>
                    <td className="py-1">{line.hsnSac ?? t('billing.none')}</td>
                    <td className="py-1 text-right">
                      <Money minor={line.amountMinor} currency={invoice.currency} />
                    </td>
                    <td className="py-1 text-right">
                      <Money minor={line.taxMinor} currency={invoice.currency} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1">
            <dt>{t('billing.invoice.subtotal')}</dt>
            <dd>
              <Money minor={invoice.subtotalMinor} currency={invoice.currency} />
            </dd>
            <dt>{t('billing.invoice.tax')}</dt>
            <dd>
              <Money minor={invoice.taxMinor} currency={invoice.currency} />
            </dd>
            <dt>{t('billing.invoice.roundOff')}</dt>
            <dd>
              <Money minor={invoice.roundOffMinor} currency={invoice.currency} />
            </dd>
            <dt className="font-medium">{t('billing.invoice.total')}</dt>
            <dd className="font-medium">
              <Money minor={invoice.totalMinor} currency={invoice.currency} />
            </dd>
            <dt>{t('billing.invoice.previousBalance')}</dt>
            <dd>
              <Money minor={invoice.previousBalanceMinor} currency={invoice.currency} />
            </dd>
            <dt>{t('billing.invoice.amountPaid')}</dt>
            <dd>
              <Money minor={invoice.amountPaidMinor} currency={invoice.currency} />
            </dd>
          </dl>
          <div className="flex flex-wrap gap-2">
            {invoice.number !== null && (
              <Button type="button" variant="secondary" onClick={() => void openPdf()}>
                {t('billing.invoice.pdf')}
              </Button>
            )}
            <Link className="self-center underline" href={`/app/billing/accounts/${invoice.accountId}`}>
              {t('billing.invoice.account')}
            </Link>
          </div>
        </div>
      </Card>
      {cancellable && (
        <Card title={t('billing.invoice.cancelTitle')}>
          <form onSubmit={cancel} className="flex flex-col gap-3">
            <label className="flex flex-col gap-1 text-sm">
              <span className="font-medium">{t('billing.invoice.reason')}</span>
              <textarea
                required
                maxLength={500}
                rows={3}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                className="rounded-md border border-slate-300 px-3 py-2 text-base focus:outline focus:outline-2 focus:outline-teal-600 focus:ring-2 focus:ring-teal-600 dark:border-slate-700 dark:bg-slate-900"
              />
            </label>
            <p className="text-sm">{t('billing.invoice.cancelHelp')}</p>
            <div>
              <Button type="submit" variant="danger" disabled={busy || !reason.trim()}>
                {t('billing.invoice.cancel')}
              </Button>
            </div>
          </form>
        </Card>
      )}
    </div>
  );
}
