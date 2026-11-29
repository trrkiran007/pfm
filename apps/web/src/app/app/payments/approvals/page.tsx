'use client';

import Link from 'next/link';
import { useCallback, useState } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { BillingGate, ErrorNotice, Money, keyed, type BillingCtx } from '../../../../components/billing-ui';
import { EnumBadge, PageStates, TextArea, usePagedList } from '../../../../components/payments-ui';
import { Button, Card, Notice } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import { errorCodeOf } from '../../../../lib/errors';
import { attemptsById } from '../../../../lib/idempotency';
import { useAccounts } from '../../../../lib/payments/accounts';
import { canDecidePayments, canReadPayments } from '../../../../lib/payments/access';
import { reasonOf } from '../../../../lib/payments/forms';
import { t } from '../../../../lib/i18n';

type Payment = ResponseOf<'/api/v1/properties/{propertyId}/payments', 'get'>['items'][number];

/**
 * BR-PAY-06 / BR-PAY-07 / OQ-07 / OQ-105 / OQ-106: payments waiting for confirmation (cash above the front-desk limit, a
 * back-dated payment). Each waiting approval is confirmed or rejected with a reason; the server decides who may give which.
 */
export default function ApprovalsPage() {
  return <BillingGate allowed={canReadPayments}>{(ctx) => <Approvals ctx={ctx} />}</BillingGate>;
}

function Approvals({ ctx }: { ctx: BillingCtx }) {
  const { propertyId } = ctx;
  const { labelOf } = useAccounts(propertyId);
  const fetchPage = useCallback(
    (cursor: string | undefined) =>
      api.GET('/api/v1/properties/{propertyId}/payments', {
        params: {
          path: { propertyId },
          query: { state: 'pending_confirmation', limit: 50, ...(cursor ? { cursor } : {}) },
        },
      }),
    [propertyId],
  );
  const list = usePagedList<Payment>(fetchPage);
  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('payments.approvals.title')}</h1>
      <p className="text-sm">{t('payments.approvals.help')}</p>
      <PageStates state={list.state} error={list.error} onReload={list.reload} empty={t('payments.approvals.empty')} />
      {(list.items ?? []).map((p) => (
        <Waiting
          key={`${p.id}:${p.version}`}
          payment={p}
          label={labelOf(p.accountId)}
          canDecide={canDecidePayments(ctx.roles)}
          propertyId={propertyId}
          onDone={list.reload}
        />
      ))}
      {list.items && list.error !== null && <ErrorNotice error={list.error} />}
      <div>{list.more}</div>
    </div>
  );
}

const attempts = attemptsById();

function Waiting({
  payment,
  label,
  canDecide,
  propertyId,
  onDone,
}: {
  payment: Payment;
  label: string;
  canDecide: boolean;
  propertyId: string;
  onDone: () => void;
}) {
  const [reason, setReason] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const waiting = payment.approvals.filter((a) => a.decision === null && a.kind !== 'reversal');
  const path = { propertyId, paymentId: payment.id };

  async function confirm(kind: 'cash_limit' | 'backdate') {
    setBusy(true);
    setError(null);
    const body = { version: payment.version, kind };
    const res = await keyed(
      attempts(`${payment.id}:confirm:${kind}`),
      (key) =>
        api.POST('/api/v1/properties/{propertyId}/payments/{paymentId}/confirm', {
          params: { path, header: { 'idempotency-key': key } },
          body,
        }),
      body,
      payment.id,
    );
    setBusy(false);
    if (res?.data) {
      setNotice(t('payments.approvals.confirmed'));
      onDone();
    } else setError(res?.error ?? { error: { code: 'NETWORK' } });
  }

  async function reject(kind: 'cash_limit' | 'backdate') {
    const text = reasonOf(reason);
    if (!text) return setError({ error: { code: 'VALIDATION_FAILED', message: t('payments.form.reasonRequired') } });
    setBusy(true);
    setError(null);
    const res = await api
      .POST('/api/v1/properties/{propertyId}/payments/{paymentId}/reject', {
        params: { path },
        body: { version: payment.version, kind, reason: text },
      })
      .catch(() => null);
    setBusy(false);
    if (res?.data) {
      setNotice(t('payments.approvals.rejected'));
      onDone();
    } else setError(res?.error ?? { error: { code: 'NETWORK' } });
  }

  return (
    <Card title={`${label} · ${payment.paymentDate}`}>
      <div className="flex flex-col gap-3 text-sm">
        <p className="flex flex-wrap items-center gap-2">
          <Money minor={payment.amountMinor} currency={payment.currency} />
          <EnumBadge prefix="payments.mode" value={payment.mode} />
          <Link className="underline" href={`/app/payments/${payment.id}`}>
            {t('payments.open')}
          </Link>
        </p>
        {notice && <Notice kind="info">{notice}</Notice>}
        {error !== null && <ErrorNotice error={error} onReload={onDone} />}
        {errorCodeOf(error) === 'ALLOCATION_STALE' && <Notice kind="info">{t('payments.approvals.stale')}</Notice>}
        <ul className="flex flex-col gap-2">
          {waiting.map((a) => (
            <li
              key={a.kind}
              className="flex flex-col gap-2 rounded-md border border-slate-200 p-2 dark:border-slate-800"
            >
              <EnumBadge prefix="payments.approvalKind" value={a.kind} />
              {canDecide && (a.kind === 'cash_limit' || a.kind === 'backdate') && (
                <div className="flex flex-col gap-2">
                  <TextArea label={t('payments.field.reason')} value={reason} onChange={setReason} />
                  <div className="flex flex-wrap gap-2">
                    <Button type="button" disabled={busy} onClick={() => void confirm(a.kind as 'cash_limit')}>
                      {t('payments.approvals.confirm')}
                    </Button>
                    <Button
                      type="button"
                      variant="danger"
                      disabled={busy}
                      onClick={() => void reject(a.kind as 'cash_limit')}
                    >
                      {t('payments.approvals.reject')}
                    </Button>
                  </div>
                </div>
              )}
            </li>
          ))}
        </ul>
      </div>
    </Card>
  );
}
