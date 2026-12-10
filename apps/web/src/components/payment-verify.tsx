'use client';

import Link from 'next/link';
import { useCallback, useRef, useState } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { Money, keyed } from './billing-ui';
import { EnumBadge } from './payments-ui';
import { Button, Card } from './ui';
import { api } from '../lib/api';
import { createAttempt } from '../lib/idempotency';
import { returnOutcome, verifyRequest } from '../lib/payments/checkout';
import { dismissalView, myPaymentRequest, type DismissalView, type MyPayment } from '../lib/payments/dismissal';
import { t } from '../lib/i18n';

export type OnlinePayment = ResponseOf<'/api/v1/me/payments/{paymentId}/verify', 'post'>;

/** What the outcome card shows of a payment: the verify answer or the consumer's own read (I6 slice 0, OQ-183). */
export type OutcomePayment = Pick<OnlinePayment, 'amountMinor' | 'currency'> & {
  readonly state: OnlinePayment['state'] | MyPayment['state'];
  readonly receipt: { readonly number: string } | null;
};

/**
 * I6 slice 0 (OQ-183, PAY-03): after a dismissed checkout the page asks the server for the payment by its id
 * (`GET /me/payments/{paymentId}`) and shows what it answers; a 404 means there is no such payment. Never a client decision.
 */
export function useMyPayment(paymentId: string, propertyId: string) {
  const [view, setView] = useState<DismissalView | null>(null);
  const [busy, setBusy] = useState(false);

  const read = useCallback(async (): Promise<DismissalView> => {
    setBusy(true);
    let next: DismissalView;
    try {
      next = dismissalView(await api.GET('/api/v1/me/payments/{paymentId}', myPaymentRequest(paymentId, propertyId)));
    } catch {
      next = dismissalView(null);
    }
    setBusy(false);
    setView(next);
    return next;
  }, [paymentId, propertyId]);

  return { view, busy, read };
}

/**
 * PAY-03 / BR-PAY-01 (I5 slice 8 fix, owner ruling Q1): the one verify step of both checkout paths. The fake step's return page
 * hands it the ids from its fragment; the Razorpay checkout page hands it the ids its success handler received. The server
 * checks them with the gateway and answers the payment's state; the client never marks anything paid.
 */
export function usePaymentVerify(paymentId: string, propertyId: string) {
  const [payment, setPayment] = useState<OnlinePayment | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const attempt = useRef(createAttempt());

  const verify = useCallback(
    async (ids: { gatewayPaymentId: string | null; signature?: string | null }): Promise<OnlinePayment | null> => {
      const body = verifyRequest(ids);
      if (!body) return null;
      setBusy(true);
      setError(null);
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
      if (res?.data) {
        setPayment(res.data);
        return res.data;
      }
      setError(res?.error ?? { error: { code: 'NETWORK' } });
      return null;
    },
    [paymentId, propertyId],
  );

  return { payment, error, busy, verify };
}

/** What the server answered for the payment: its amount, state and receipt; "check again" while the gateway has not settled. */
export function PaymentOutcome({
  payment,
  busy,
  failedAttempt,
  onCheckAgain,
  helpKey,
}: {
  payment: OutcomePayment;
  busy: boolean;
  failedAttempt: boolean;
  onCheckAgain: () => void;
  /** I6 slice 0 (OQ-183): the help under a waiting outcome after a dismissal ("not paid yet"); else the usual help. */
  helpKey?: string | null;
}) {
  const outcome = returnOutcome(payment.state);
  return (
    <Card title={t(`payments.return.outcome.${outcome}`)}>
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
            <p>{failedAttempt ? t('payments.return.failedAttempt') : t(helpKey ?? 'payments.return.waitingHelp')}</p>
            <div>
              <Button type="button" variant="secondary" disabled={busy} onClick={onCheckAgain}>
                {t('payments.return.checkAgain')}
              </Button>
            </div>
          </div>
        )}
      </div>
    </Card>
  );
}

/** The links under a payment's outcome. */
export function PaymentLinks() {
  return (
    <p className="flex flex-wrap gap-4 text-sm">
      <Link className="underline" href="/app/my-billing/invoices">
        {t('billing.consumer.backInvoices')}
      </Link>
      <Link className="underline" href="/app/my-billing/receipts">
        {t('payments.mine.receiptsLink')}
      </Link>
    </p>
  );
}
