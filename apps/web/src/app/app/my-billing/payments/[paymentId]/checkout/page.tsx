'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { BillingGate, type BillingCtx } from '../../../../../../components/billing-ui';
import {
  PaymentLinks,
  PaymentOutcome,
  useMyPayment,
  usePaymentVerify,
} from '../../../../../../components/payment-verify';
import { PageStates } from '../../../../../../components/payments-ui';
import { Button, Notice } from '../../../../../../components/ui';
import { canUseConsumerBilling } from '../../../../../../lib/billing/access';
import { razorpayBookingReturn } from '../../../../../../lib/bookings/paid';
import { parseRazorpayFragment } from '../../../../../../lib/payments/checkout';
import { dismissalHelpKey, dismissalNoticeKey } from '../../../../../../lib/payments/dismissal';
import { loadRazorpay, openRazorpay, settleRazorpay, type BrowserLike } from '../../../../../../lib/payments/razorpay';
import { itemState } from '../../../../../../lib/payments/view-state';
import { t } from '../../../../../../lib/i18n';

type Stage = 'reading' | 'invalid' | 'opening' | 'script_failed' | 'dismissed' | 'verifying';

/**
 * PAY-01 / PAY-03 / BR-PAY-01 / API-04 (I5 slice 8 fix, owner ruling Q1, architect M1): Razorpay Standard Checkout. The pay card
 * created the order and sent the browser here with a full page load (this page's CSP names Razorpay's origins; next.config.mjs).
 * The public key id and order id come from the fragment, which is cleared once read. Razorpay's script is added now, checkout is
 * opened with those two values only (no amount, API-04), and its success handler's ids go to the server's verify route through
 * the same step the fake path uses; the screen shows the server's state. Dismissal and a failed attempt show what the server says:
 * I6 slice 0 (OQ-183) reads the payment after a plain dismissal (`GET /me/payments/{paymentId}`) and shows its state; when the
 * server has no such payment here it says so and points to My payments (never "nothing was charged").
 * OQ-101: the real Razorpay sandbox run with the owner's own test keys is the launch gate; CI uses the fake checkout step.
 */
export default function RazorpayCheckoutPage() {
  return <BillingGate allowed={canUseConsumerBilling}>{(ctx) => <Checkout ctx={ctx} />}</BillingGate>;
}

function Checkout({ ctx }: { ctx: BillingCtx }) {
  const { paymentId } = useParams<{ paymentId: string }>();
  const router = useRouter();
  const [order, setOrder] = useState<{ keyId: string; orderId: string; method?: string; bookingId?: string } | null>(
    null,
  );
  const [stage, setStage] = useState<Stage>('reading');
  const [failedAttempt, setFailedAttempt] = useState(false);
  const [lastIds, setLastIds] = useState<{ gatewayPaymentId: string; signature?: string } | null>(null);
  const { payment, error, busy, verify } = usePaymentVerify(paymentId, ctx.propertyId);
  const mine = useMyPayment(paymentId, ctx.propertyId);

  useEffect(() => {
    const read = parseRazorpayFragment(window.location.hash);
    if (window.location.hash) window.history.replaceState(null, '', window.location.pathname);
    setOrder(read);
    setStage(read ? 'opening' : 'invalid');
  }, []);

  const open = useCallback(async () => {
    if (!order) return;
    setStage('opening');
    const Ctor = await loadRazorpay({
      document: document as unknown as BrowserLike['document'],
      window: window as unknown as BrowserLike['window'],
    });
    if (!Ctor) return setStage('script_failed');
    const settled = await settleRazorpay({
      open: async () => {
        const result = await openRazorpay(Ctor, order);
        setFailedAttempt(result.kind === 'dismissed' && result.failedPaymentId !== null);
        setStage('verifying');
        return result;
      },
      verify: (ids) => {
        setLastIds(ids);
        return verify(ids);
      },
    });
    if (settled.kind === 'dismissed') {
      setStage('dismissed');
      void mine.read();
      return;
    }
    // PAY-03 / BKG-04 (I6 slice 10 fix F2, arch M2): a booking order goes on to its booking's return page once the server
    // has verified, where the booking's outcome is read (by id, ADR-0008).
    const next = razorpayBookingReturn(order, paymentId);
    if (next) router.push(next);
  }, [order, verify, mine.read, paymentId, router]);

  // Opened once on arrival (React's development double effect must not open two windows); "open again" reopens it.
  const started = useRef(false);
  useEffect(() => {
    if (!order || started.current) return;
    started.current = true;
    void open();
  }, [order, open]);

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('payments.checkout.title')}</h1>
      {stage === 'invalid' && <Notice kind="error">{t('payments.checkout.invalid')}</Notice>}
      {stage === 'opening' && <p aria-busy="true">{t('payments.checkout.opening')}</p>}
      {stage === 'script_failed' && <Notice kind="error">{t('payments.checkout.scriptFailed')}</Notice>}
      {stage === 'dismissed' && <Dismissed view={mine.view} busy={mine.busy} onRead={() => void mine.read()} />}
      {(stage === 'script_failed' || stage === 'dismissed') && order && (
        <div>
          <Button type="button" onClick={() => void open()}>
            {t('payments.checkout.payAgain')}
          </Button>
        </div>
      )}
      {stage === 'verifying' && (
        <PageStates
          state={itemState(payment, error)}
          error={error}
          onReload={() => void (lastIds ? verify(lastIds) : open())}
        />
      )}
      {payment && (
        <PaymentOutcome
          payment={payment}
          busy={busy}
          failedAttempt={failedAttempt}
          onCheckAgain={() => void (lastIds ? verify(lastIds) : open())}
        />
      )}
      {order?.bookingId && (
        <p className="text-sm">
          <Link className="underline" href={razorpayBookingReturn(order, paymentId)!}>
            {t('paid.backToBooking')}
          </Link>
        </p>
      )}
      <PaymentLinks />
    </div>
  );
}

/** I6 slice 0 (OQ-183): the server's payment after a plain dismissal; the neutral not-found text when it has none here (404). */
function Dismissed({
  view,
  busy,
  onRead,
}: {
  view: ReturnType<typeof useMyPayment>['view'];
  busy: boolean;
  onRead: () => void;
}) {
  if (view === null) return <p aria-busy="true">{t('payments.checkout.checking')}</p>;
  const notice = dismissalNoticeKey('checkout', view);
  return (
    <>
      {notice && <Notice kind="info">{t(notice)}</Notice>}
      {view.kind === 'error' && <PageStates state="error" error={view.error} onReload={onRead} />}
      {view.kind === 'payment' && (
        <PaymentOutcome
          payment={view.payment}
          busy={busy}
          failedAttempt={false}
          helpKey={dismissalHelpKey(view.payment.state)}
          onCheckAgain={onRead}
        />
      )}
    </>
  );
}
