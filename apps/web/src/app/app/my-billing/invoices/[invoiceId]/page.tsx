'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { BillingGate, ErrorNotice, Money, StatusText, type BillingCtx } from '../../../../../components/billing-ui';
import { Button, Card, Notice } from '../../../../../components/ui';
import { api } from '../../../../../lib/api';
import { canUseConsumerBilling } from '../../../../../lib/billing/access';
import { errorCodeOf } from '../../../../../lib/errors';
import { t } from '../../../../../lib/i18n';

type Invoice = ResponseOf<'/api/v1/me/invoices/{invoiceId}', 'get'>;

/**
 * BIL-07 / BR-ACC-02: one invoice. Every figure is the server's. The PDF comes through a short-lived signed link; until the
 * PDF is rendered the server answers INVALID_STATE and the screen says so.
 */
export default function MyInvoicePage() {
  return <BillingGate allowed={canUseConsumerBilling}>{(ctx) => <MyInvoice ctx={ctx} />}</BillingGate>;
}

function MyInvoice({ ctx }: { ctx: BillingCtx }) {
  const { propertyId } = ctx;
  const { invoiceId } = useParams<{ invoiceId: string }>();
  const [invoice, setInvoice] = useState<Invoice | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [pdfNotice, setPdfNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const { data, error: err } = await api.GET('/api/v1/me/invoices/{invoiceId}', {
      params: { path: { invoiceId }, query: { include: 'lines', propertyId } },
    });
    if (data) {
      setInvoice(data);
      setError(null);
    } else setError(err);
  }, [invoiceId, propertyId]);
  useEffect(() => void load(), [load]);

  async function openPdf() {
    setBusy(true);
    setPdfNotice(null);
    const { data, error: err } = await api.GET('/api/v1/me/invoices/{invoiceId}/pdf', {
      params: { path: { invoiceId }, query: { propertyId } },
    });
    setBusy(false);
    if (data) window.open(data.url, '_blank', 'noopener,noreferrer');
    else if (errorCodeOf(err) === 'INVALID_STATE') setPdfNotice(t('billing.consumer.pdfNotReady'));
    else setError(err);
  }

  if (!invoice) {
    return error !== null ? (
      <ErrorNotice error={error} onReload={() => void load()} />
    ) : (
      <p aria-busy="true">{t('common.loading')}</p>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{invoice.number}</h1>
      <p className="text-sm">
        <Link className="underline" href="/app/my-billing/invoices">
          {t('billing.consumer.backInvoices')}
        </Link>
      </p>
      {pdfNotice && <Notice kind="info">{pdfNotice}</Notice>}
      {error !== null && <ErrorNotice error={error} onReload={() => void load()} />}
      <Card title={t('billing.invoice.summary')}>
        <div className="flex flex-col gap-3 text-sm">
          <div className="flex flex-wrap gap-2">
            <StatusText label={t(`billing.invoiceStatus.${invoice.status}`)} />
            {invoice.unitLabel && <StatusText label={invoice.unitLabel} />}
          </div>
          <p>
            {t('billing.invoice.issued')}: {invoice.issueDate} · {t('billing.invoice.due')}: {invoice.dueDate}
          </p>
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
                  <tr key={line.position} className="border-b border-slate-100 dark:border-slate-900">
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
          <dl className="grid gap-1 sm:grid-cols-2">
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
            <dt>{t('billing.invoice.amountPaid')}</dt>
            <dd>
              <Money minor={invoice.amountPaidMinor} currency={invoice.currency} />
            </dd>
            <dt>{t('billing.invoice.previousBalance')}</dt>
            <dd>
              <Money minor={invoice.previousBalanceMinor} currency={invoice.currency} />
            </dd>
          </dl>
          <div>
            <Button type="button" variant="secondary" disabled={busy} onClick={() => void openPdf()}>
              {t('billing.consumer.pdf')}
            </Button>
          </div>
        </div>
      </Card>
    </div>
  );
}
