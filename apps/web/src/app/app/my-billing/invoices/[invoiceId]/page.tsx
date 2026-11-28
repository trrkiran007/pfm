'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import {
  BillingGate,
  ErrorNotice,
  Money,
  StatusText,
  keyed,
  type BillingCtx,
} from '../../../../../components/billing-ui';
import { Button, Card, Field, Notice, Select } from '../../../../../components/ui';
import { api } from '../../../../../lib/api';
import { canUseConsumerBilling } from '../../../../../lib/billing/access';
import { FAKE_CHECKOUT_URL, RAZORPAY_CHECKOUT_ENABLED } from '../../../../../lib/client-info';
import { errorCodeOf } from '../../../../../lib/errors';
import { createAttempt } from '../../../../../lib/idempotency';
import { checkoutMode, startPayment } from '../../../../../lib/payments/checkout';
import { payAmountOf } from '../../../../../lib/payments/forms';
import { FEE_METHODS, quoteKeyOf, quoteLineFor, type FeeMethod } from '../../../../../lib/payments/p1';
import { useSession } from '../../../../../lib/session';
import { t } from '../../../../../lib/i18n';

type Invoice = ResponseOf<'/api/v1/me/invoices/{invoiceId}', 'get'>;
type Quote = ResponseOf<'/api/v1/me/invoices/{invoiceId}/pay-quote', 'get'>;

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
      {(invoice.status === 'posted' || invoice.status === 'partially_paid') && (
        <PayCard invoiceId={invoice.id} propertyId={propertyId} />
      )}
    </div>
  );
}

/**
 * PAY-01 / PAY-02 / BR-PAY-01 / OQ-102 (I5 slice 8): pay this invoice through hosted checkout (one order for its account). A
 * blank amount pays what is open; a part only when the property allows it, within the server's bounds (its error is shown as
 * it comes). The client never marks the invoice paid: the server's verify step does. I5 slice 8 fix (owner ruling Q1): whether
 * a checkout can be launched is decided before any order is created (the fake step of local and test builds, or Razorpay
 * Standard Checkout where the build enables it); with none the card says so and offers no payment, and without a tenant in the
 * session nothing is created.
 */
const CHECKOUT_MODE = checkoutMode({ fakeCheckoutBase: FAKE_CHECKOUT_URL, razorpayEnabled: RAZORPAY_CHECKOUT_ENABLED });

function PayCard({ invoiceId, propertyId }: { invoiceId: string; propertyId: string }) {
  const { me } = useSession();
  const [amount, setAmount] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const attempt = useRef(createAttempt());
  // I5 slice 9 (PAY-09, API-04, flag pay.convenience_fee): the server's fee per method for this amount; none while the flag is
  // off (the card is then exactly as before). Fix pass (C10): the line shows only for the amount and method it was quoted for, so it
  // clears on any change until the server answers again (a late answer for an earlier request is dropped).
  const [quoted, setQuoted] = useState<{ quote: Quote | null; key: string } | null>(null);
  const [method, setMethod] = useState<FeeMethod | ''>('');
  const latest = useRef('');
  const loadQuote = useCallback(
    async (text: string, chosen: FeeMethod | '') => {
      const key = quoteKeyOf(text, chosen);
      latest.current = key;
      const parsed = payAmountOf(text);
      if (!parsed.ok) return;
      const res = await api
        .GET('/api/v1/me/invoices/{invoiceId}/pay-quote', {
          params: {
            path: { invoiceId },
            query: { propertyId, ...(parsed.amountMinor === undefined ? {} : { amountMinor: parsed.amountMinor }) },
          },
        })
        .catch(() => null);
      if (latest.current === key) setQuoted({ quote: res?.data ?? null, key });
    },
    [invoiceId, propertyId],
  );
  useEffect(() => void loadQuote('', ''), [loadQuote]);
  const quote = quoted?.quote ?? null;
  const line = quoteLineFor(quoted, amount, method);

  async function pay(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    const parsed = payAmountOf(amount);
    if (!parsed.ok) return setNotice(t('payments.form.invalidAmount'));
    if (quote?.methodRequired && !method) return setNotice(t('payments.pay.methodRequired'));
    const body = {
      ...(parsed.amountMinor === undefined ? {} : { amountMinor: parsed.amountMinor }),
      ...(quote && method ? { method } : {}),
    };
    setBusy(true);
    const outcome = await startPayment({
      mode: CHECKOUT_MODE,
      tenantId: me?.context.tenantId,
      fakeCheckoutBase: FAKE_CHECKOUT_URL,
      webOrigin: window.location.origin,
      post: () =>
        keyed(
          attempt.current,
          (key) =>
            api.POST('/api/v1/me/invoices/{invoiceId}/pay', {
              params: { path: { invoiceId }, query: { propertyId }, header: { 'idempotency-key': key } },
              body,
            }),
          body,
          invoiceId,
        ),
    });
    if (outcome.kind === 'go') return window.location.assign(outcome.url);
    setBusy(false);
    if (outcome.kind === 'error') setError(outcome.error);
    else setNotice(t('payments.pay.unavailable'));
  }

  if (CHECKOUT_MODE === null)
    return (
      <Card title={t('payments.pay.title')}>
        <Notice kind="info">{t('payments.pay.unavailable')}</Notice>
      </Card>
    );

  return (
    <Card title={t('payments.pay.title')}>
      <form onSubmit={pay} className="flex flex-col gap-3 text-sm">
        <p>{t('payments.pay.help')}</p>
        <Field
          label={t('payments.pay.amount')}
          inputMode="decimal"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          onBlur={() => void loadQuote(amount, method)}
        />
        {quote && (
          <>
            <Select
              label={t('payments.pay.method')}
              value={method}
              onChange={(e) => {
                const chosen = e.target.value as FeeMethod | '';
                setMethod(chosen);
                void loadQuote(amount, chosen);
              }}
            >
              <option value="">{t('payments.pay.chooseMethod')}</option>
              {FEE_METHODS.map((m) => (
                <option key={m} value={m}>
                  {t(`payments.fees.method.${m}`)}
                </option>
              ))}
            </Select>
            {line && (
              <p aria-live="polite">
                {t('payments.pay.fee')} <Money minor={line.convenienceFeeMinor} currency={quote.currency} /> ·{' '}
                {t('payments.pay.total')} <Money minor={line.orderAmountMinor} currency={quote.currency} />
              </p>
            )}
          </>
        )}
        {notice && <Notice kind="info">{notice}</Notice>}
        {error !== null && <ErrorNotice error={error} />}
        <div>
          <Button type="submit" disabled={busy}>
            {t('payments.pay.submit')}
          </Button>
        </div>
      </form>
    </Card>
  );
}
