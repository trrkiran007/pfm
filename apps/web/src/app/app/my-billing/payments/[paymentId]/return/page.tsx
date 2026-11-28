'use client';

import { useParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { BillingGate, type BillingCtx } from '../../../../../../components/billing-ui';
import { PaymentLinks, PaymentOutcome, usePaymentVerify } from '../../../../../../components/payment-verify';
import { PageStates } from '../../../../../../components/payments-ui';
import { Notice } from '../../../../../../components/ui';
import { canUseConsumerBilling } from '../../../../../../lib/billing/access';
import { parseReturn, type CheckoutReturn } from '../../../../../../lib/payments/checkout';
import { itemState } from '../../../../../../lib/payments/view-state';
import { t } from '../../../../../../lib/i18n';

/**
 * PAY-03 / BR-PAY-01: the return from the fake gateway's local checkout step. The page never marks anything paid: it sends the
 * gateway payment id and the checkout signature from the fragment to the server (the shared verify step), which checks them with
 * the gateway and answers the payment's state (the signed webhook may already have posted it). The fragment is cleared once read.
 */
export default function PaymentReturnPage() {
  return <BillingGate allowed={canUseConsumerBilling}>{(ctx) => <Return ctx={ctx} />}</BillingGate>;
}

function Return({ ctx }: { ctx: BillingCtx }) {
  const { paymentId } = useParams<{ paymentId: string }>();
  const [checkout, setCheckout] = useState<CheckoutReturn | null>(null);
  const { payment, error, busy, verify } = usePaymentVerify(paymentId, ctx.propertyId);

  useEffect(() => {
    const read = parseReturn(window.location.hash);
    setCheckout(read);
    if (window.location.hash) window.history.replaceState(null, '', window.location.pathname);
  }, []);

  useEffect(() => {
    if (checkout?.gatewayPaymentId) void verify(checkout);
  }, [checkout, verify]);

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('payments.return.title')}</h1>
      {checkout && !checkout.gatewayPaymentId && <Notice kind="info">{t('payments.return.noCheckout')}</Notice>}
      {checkout?.gatewayPaymentId && (
        <PageStates state={itemState(payment, error)} error={error} onReload={() => void verify(checkout)} />
      )}
      {payment && checkout && (
        <PaymentOutcome
          payment={payment}
          busy={busy}
          failedAttempt={checkout.status === 'failed'}
          onCheckAgain={() => void verify(checkout)}
        />
      )}
      <PaymentLinks />
    </div>
  );
}
