'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { BillingGate, Money, keyed, type BillingCtx } from '../../../../../../components/billing-ui';
import { EnumBadge, PageStates } from '../../../../../../components/payments-ui';
import { Button, Card, Notice } from '../../../../../../components/ui';
import { api } from '../../../../../../lib/api';
import { canUseConsumerBilling } from '../../../../../../lib/billing/access';
import { createAttempt } from '../../../../../../lib/idempotency';
import { parseReturn, returnOutcome, type CheckoutReturn } from '../../../../../../lib/payments/checkout';
import { itemState } from '../../../../../../lib/payments/view-state';
import { t } from '../../../../../../lib/i18n';

type Online = ResponseOf<'/api/v1/me/payments/{paymentId}/verify', 'post'>;

/**
 * PAY-03 / BR-PAY-01: the return from hosted checkout. The page never marks anything paid: it sends the gateway payment id and
 * the checkout signature to the server, which checks them with the gateway and answers the payment's state (the signed webhook
 * may already have posted it). The fragment is cleared once read.
 */
export default function PaymentReturnPage() {
  return <BillingGate allowed={canUseConsumerBilling}>{(ctx) => <Return ctx={ctx} />}</BillingGate>;
}

function Return({ ctx }: { ctx: BillingCtx }) {
  const { propertyId } = ctx;
  const { paymentId } = useParams<{ paymentId: string }>();
  const [checkout, setCheckout] = useState<CheckoutReturn | null>(null);
  const [payment, setPayment] = useState<Online | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const attempt = useRef(createAttempt());

  useEffect(() => {
    const read = parseReturn(window.location.hash);
    setCheckout(read);
    if (window.location.hash) window.history.replaceState(null, '', window.location.pathname);
  }, []);

  const verify = useCallback(async () => {
    if (!checkout?.gatewayPaymentId) return;
    setBusy(true);
    setError(null);
    const body = {
      gatewayPaymentId: checkout.gatewayPaymentId,
      ...(checkout.signature ? { signature: checkout.signature } : {}),
    };
    const res = await keyed(
      attempt.current,
      (key) =>
        api.POST('/api/v1/me/payments/{paymentId}/verify', {
          params: { path: { paymentId }, query: { propertyId }, header: { 'idempotency-key': key } },
          body,
        }),
      body,
      paymentId,
    );
    setBusy(false);
    if (res?.data) setPayment(res.data);
    else setError(res?.error ?? { error: { code: 'NETWORK' } });
  }, [checkout, paymentId, propertyId]);
  useEffect(() => void verify(), [verify]);

  const outcome = payment ? returnOutcome(payment.state) : null;
  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('payments.return.title')}</h1>
      {checkout && !checkout.gatewayPaymentId && <Notice kind="info">{t('payments.return.noCheckout')}</Notice>}
      {checkout?.gatewayPaymentId && (
        <PageStates state={itemState(payment, error)} error={error} onReload={() => void verify()} />
      )}
      {payment && (
        <Card title={t(`payments.return.outcome.${outcome ?? 'waiting'}`)}>
          <div className="flex flex-col gap-3 text-sm">
            <p className="flex flex-wrap items-center gap-2">
              <Money minor={payment.amountMinor} currency={payment.currency} />
              <EnumBadge prefix="payments.state" value={payment.state} />
            </p>
            {payment.receipt && (
              <p>
                {t('payments.receipt.number')}: {payment.receipt.number}
              </p>
            )}
            {outcome === 'waiting' && (
              <div className="flex flex-col gap-2">
                <p>
                  {checkout?.status === 'failed'
                    ? t('payments.return.failedAttempt')
                    : t('payments.return.waitingHelp')}
                </p>
                <div>
                  <Button type="button" variant="secondary" disabled={busy} onClick={() => void verify()}>
                    {t('payments.return.checkAgain')}
                  </Button>
                </div>
              </div>
            )}
          </div>
        </Card>
      )}
      <p className="flex flex-wrap gap-4 text-sm">
        <Link className="underline" href="/app/my-billing/invoices">
          {t('billing.consumer.backInvoices')}
        </Link>
        <Link className="underline" href="/app/my-billing/receipts">
          {t('payments.mine.receiptsLink')}
        </Link>
      </p>
    </div>
  );
}
