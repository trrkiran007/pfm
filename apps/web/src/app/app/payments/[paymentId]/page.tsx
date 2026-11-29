'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { BillingGate, ErrorNotice, Money, keyed, type BillingCtx } from '../../../../components/billing-ui';
import { ChequeHistory, EnumBadge, PageStates, PdfButton, TextArea } from '../../../../components/payments-ui';
import { Button, Card, Notice } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import { errorCodeOf } from '../../../../lib/errors';
import { createAttempt } from '../../../../lib/idempotency';
import { useAccounts } from '../../../../lib/payments/accounts';
import { canReadPayments, canRequestReversal, mayDecideReversal } from '../../../../lib/payments/access';
import { reasonOf } from '../../../../lib/payments/forms';
import { itemState, listState } from '../../../../lib/payments/view-state';
import { t } from '../../../../lib/i18n';
import { useSession } from '../../../../lib/session';

type Payment = ResponseOf<'/api/v1/properties/{propertyId}/payments/{paymentId}', 'get'>;
type ReversalRequest = Payment['reversalRequests'][number];

/** PAY-07: a reversal is requested only for a successful payment or a cleared cheque (the server enforces it). */
const REVERSIBLE = new Set(['success', 'cleared']);

/**
 * PAY-04 / PAY-05 / PAY-07 / BR-PAY-08: one payment with its allocations, approvals, cheque history, receipt, the gateway ids of
 * an online payment (staff only) and its reversal requests. The requester never sees approve on their own request (OQ-07).
 */
export default function PaymentDetailPage() {
  return <BillingGate allowed={canReadPayments}>{(ctx) => <Detail ctx={ctx} />}</BillingGate>;
}

function Detail({ ctx }: { ctx: BillingCtx }) {
  const { propertyId } = ctx;
  const { paymentId } = useParams<{ paymentId: string }>();
  const { me } = useSession();
  const { labelOf } = useAccounts(propertyId);
  const [payment, setPayment] = useState<Payment | null>(null);
  const [error, setError] = useState<unknown>(null);

  const load = useCallback(async () => {
    const res = await api
      .GET('/api/v1/properties/{propertyId}/payments/{paymentId}', { params: { path: { propertyId, paymentId } } })
      .catch(() => null);
    if (res?.data) {
      setPayment(res.data);
      setError(null);
    } else setError(res?.error ?? { error: { code: 'NETWORK' } });
  }, [propertyId, paymentId]);
  useEffect(() => void load(), [load]);

  const state = itemState(payment, error);
  if (!payment) return <PageStates state={state} error={error} onReload={() => void load()} />;
  const pending = payment.reversalRequests.some((r) => r.state === 'pending');

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">
        {t('payments.detail.title')} · {labelOf(payment.accountId)}
      </h1>
      <p className="text-sm">
        <Link className="underline" href="/app/payments/all">
          {t('payments.detail.back')}
        </Link>
      </p>
      {error !== null && <ErrorNotice error={error} onReload={() => void load()} />}
      <Card title={t('payments.detail.summary')}>
        <div className="flex flex-col gap-3 text-sm">
          <p className="flex flex-wrap gap-2">
            <EnumBadge prefix="payments.mode" value={payment.mode} />
            <EnumBadge prefix="payments.state" value={payment.state} />
          </p>
          <dl className="grid gap-1 sm:grid-cols-2">
            <dt>{t('payments.field.amount')}</dt>
            <dd>
              <Money minor={payment.amountMinor} currency={payment.currency} />
            </dd>
            <dt>{t('payments.field.paymentDate')}</dt>
            <dd>{payment.paymentDate}</dd>
            <dt>{t('payments.field.allocated')}</dt>
            <dd>
              <Money minor={payment.allocatedMinor} currency={payment.currency} />
            </dd>
            <dt>{t('payments.field.advance')}</dt>
            <dd>
              <Money minor={payment.advanceMinor} currency={payment.currency} />
            </dd>
            {payment.reference && (
              <>
                <dt>{t('payments.field.reference')}</dt>
                <dd>{payment.reference}</dd>
              </>
            )}
            {payment.bankName && (
              <>
                <dt>{t('payments.field.bankName')}</dt>
                <dd>{payment.bankName}</dd>
              </>
            )}
            {payment.cheque && (
              <>
                <dt>{t('payments.field.chequeNumber')}</dt>
                <dd>{payment.cheque.number ?? t('billing.none')}</dd>
                <dt>{t('payments.field.chequeDate')}</dt>
                <dd>{payment.cheque.date ?? t('billing.none')}</dd>
              </>
            )}
            <dt>{t('payments.receipt.number')}</dt>
            <dd>
              {payment.receipt ? (
                <Link className="underline" href={`/app/payments/receipts/${payment.receipt.id}`}>
                  {payment.receipt.number}
                </Link>
              ) : (
                t('payments.detail.noReceipt')
              )}
            </dd>
          </dl>
          {payment.receipt && <EnumBadge prefix="payments.receiptState" value={payment.receipt.state} />}
        </div>
      </Card>
      {payment.gateway && (
        <Card title={t('payments.detail.gateway')}>
          <dl className="grid gap-1 text-sm sm:grid-cols-2">
            <dt>{t('payments.detail.gatewayOrder')}</dt>
            <dd className="break-all">{payment.gateway.orderId ?? t('billing.none')}</dd>
            <dt>{t('payments.detail.gatewayPayment')}</dt>
            <dd className="break-all">{payment.gateway.paymentId ?? t('billing.none')}</dd>
            {payment.gateway.captureReview && (
              <>
                <dt>{t('payments.detail.captureReview')}</dt>
                <dd>
                  <EnumBadge prefix="payments.captureReview" value={payment.gateway.captureReview} />
                </dd>
              </>
            )}
          </dl>
        </Card>
      )}
      <Card title={t('payments.detail.allocations')}>
        <PageStates
          state={listState(payment.allocations, null)}
          error={null}
          empty={t('payments.detail.noAllocations')}
        />
        {payment.allocations.length > 0 && (
          <ul className="flex flex-col gap-1 text-sm">
            {payment.allocations.map((a) => (
              <li key={a.invoiceId} className="flex flex-wrap gap-2">
                <Link className="underline" href={`/app/billing/invoices/${a.invoiceId}`}>
                  {t('payments.detail.invoice')}
                </Link>
                <Money minor={a.amountMinor} currency={payment.currency} />
                {a.provisional && <span>{t('payments.detail.provisional')}</span>}
              </li>
            ))}
          </ul>
        )}
      </Card>
      {payment.approvals.length > 0 && (
        <Card title={t('payments.detail.approvals')}>
          <ul className="flex flex-col gap-1 text-sm">
            {payment.approvals.map((a, i) => (
              <li key={i} className="flex flex-wrap items-center gap-2">
                <EnumBadge prefix="payments.approvalKind" value={a.kind} />
                {a.decision ? (
                  <EnumBadge prefix="payments.decision" value={a.decision} />
                ) : (
                  <span>{t('payments.detail.waiting')}</span>
                )}
                {a.reason && <span>{a.reason}</span>}
              </li>
            ))}
          </ul>
        </Card>
      )}
      {payment.cheque && (
        <Card title={t('payments.cheques.history')}>
          <ChequeHistory history={payment.cheque.history} />
        </Card>
      )}
      {payment.instrumentUploadKey && (
        <Card title={t('payments.field.instrument')}>
          <PdfButton
            label={t('payments.detail.instrument')}
            fetchLink={() =>
              api.GET('/api/v1/properties/{propertyId}/payments/{paymentId}/instrument', {
                params: { path: { propertyId, paymentId } },
              })
            }
          />
        </Card>
      )}
      <Card title={t('payments.reversal.title')}>
        <div className="flex flex-col gap-3 text-sm">
          <p>{t('payments.reversal.help')}</p>
          <PageStates
            state={listState(payment.reversalRequests, null)}
            error={null}
            empty={t('payments.reversal.none')}
          />
          {payment.reversalRequests.map((r) => (
            <Request
              key={`${r.id}:${r.version}`}
              request={r}
              canDecide={mayDecideReversal(ctx.roles, me?.user.id ?? '', r)}
              propertyId={propertyId}
              paymentId={payment.id}
              onDone={() => void load()}
            />
          ))}
          {canRequestReversal(ctx.roles) && REVERSIBLE.has(payment.state) && !pending && (
            <RequestForm propertyId={propertyId} paymentId={payment.id} onDone={() => void load()} />
          )}
        </div>
      </Card>
    </div>
  );
}

/** ENTITY_CHANGE_PENDING and entity_changed get their own explanation (OQ-155). */
function ReversalError({ error, onReload }: { error: unknown; onReload: () => void }) {
  const code = errorCodeOf(error);
  const details = (error as { error?: { details?: Array<Record<string, unknown>> } }).error?.details ?? [];
  return (
    <>
      <ErrorNotice error={error} onReload={onReload} />
      {code === 'ENTITY_CHANGE_PENDING' && <Notice kind="info">{t('payments.reversal.entityChangePending')}</Notice>}
      {code === 'INVALID_STATE' && details.some((d) => d.reason === 'entity_changed') && (
        <Notice kind="info">{t('payments.reversal.entityChanged')}</Notice>
      )}
    </>
  );
}

function RequestForm({ propertyId, paymentId, onDone }: { propertyId: string; paymentId: string; onDone: () => void }) {
  const [reason, setReason] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const attempt = useRef(createAttempt());
  async function submit() {
    const text = reasonOf(reason);
    if (!text) return setError({ error: { code: 'VALIDATION_FAILED', message: t('payments.form.reasonRequired') } });
    setBusy(true);
    setError(null);
    const body = { reason: text };
    const res = await keyed(
      attempt.current,
      (key) =>
        api.POST('/api/v1/properties/{propertyId}/payments/{paymentId}/reversal-requests', {
          params: { path: { propertyId, paymentId }, header: { 'idempotency-key': key } },
          body,
        }),
      body,
      paymentId,
    );
    setBusy(false);
    if (res?.data) onDone();
    else setError(res?.error ?? { error: { code: 'NETWORK' } });
  }
  return (
    <div className="flex flex-col gap-2 rounded-md border border-slate-200 p-2 dark:border-slate-800">
      <TextArea label={t('payments.reversal.reason')} value={reason} onChange={setReason} />
      {error !== null && <ReversalError error={error} onReload={onDone} />}
      <div>
        <Button type="button" variant="danger" disabled={busy} onClick={() => void submit()}>
          {t('payments.reversal.request')}
        </Button>
      </div>
    </div>
  );
}

function Request({
  request,
  canDecide,
  propertyId,
  paymentId,
  onDone,
}: {
  request: ReversalRequest;
  canDecide: boolean;
  propertyId: string;
  paymentId: string;
  onDone: () => void;
}) {
  const [reason, setReason] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const attempt = useRef(createAttempt());
  const path = { propertyId, paymentId, requestId: request.id };

  async function approve() {
    setBusy(true);
    setError(null);
    const body = { version: request.version };
    const res = await keyed(
      attempt.current,
      (key) =>
        api.POST('/api/v1/properties/{propertyId}/payments/{paymentId}/reversal-requests/{requestId}/approve', {
          params: { path, header: { 'idempotency-key': key } },
          body,
        }),
      body,
      request.id,
    );
    setBusy(false);
    if (res?.data) onDone();
    else setError(res?.error ?? { error: { code: 'NETWORK' } });
  }

  async function reject() {
    const text = reasonOf(reason);
    if (!text) return setError({ error: { code: 'VALIDATION_FAILED', message: t('payments.form.reasonRequired') } });
    setBusy(true);
    setError(null);
    const res = await api
      .POST('/api/v1/properties/{propertyId}/payments/{paymentId}/reversal-requests/{requestId}/reject', {
        params: { path },
        body: { version: request.version, reason: text },
      })
      .catch(() => null);
    setBusy(false);
    if (res?.data) onDone();
    else setError(res?.error ?? { error: { code: 'NETWORK' } });
  }

  return (
    <div className="flex flex-col gap-2 rounded-md border border-slate-200 p-2 dark:border-slate-800">
      <p className="flex flex-wrap items-center gap-2">
        <EnumBadge prefix="payments.reversalState" value={request.state} />
        <span>{request.reason}</span>
      </p>
      {request.decisionReason && <p>{request.decisionReason}</p>}
      {error !== null && <ReversalError error={error} onReload={onDone} />}
      {canDecide && (
        <>
          <TextArea label={t('payments.reversal.rejectReason')} value={reason} onChange={setReason} />
          <div className="flex flex-wrap gap-2">
            <Button type="button" disabled={busy} onClick={() => void approve()}>
              {t('payments.reversal.approve')}
            </Button>
            <Button type="button" variant="danger" disabled={busy} onClick={() => void reject()}>
              {t('payments.reversal.reject')}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
