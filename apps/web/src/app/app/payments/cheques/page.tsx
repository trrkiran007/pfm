'use client';

import Link from 'next/link';
import { useCallback, useState } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { BillingGate, ErrorNotice, Money, keyed, type BillingCtx } from '../../../../components/billing-ui';
import { ChequeHistory, EnumBadge, PageStates, TextArea, usePagedList } from '../../../../components/payments-ui';
import { Button, Card, Field, Notice } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import { todayIn } from '../../../../lib/format';
import { attemptsById } from '../../../../lib/idempotency';
import { useAccounts } from '../../../../lib/payments/accounts';
import { canDecidePayments, canReadPayments } from '../../../../lib/payments/access';
import { reasonOf } from '../../../../lib/payments/forms';
import { t } from '../../../../lib/i18n';

type Payment = ResponseOf<'/api/v1/properties/{propertyId}/payments', 'get'>['items'][number];
type Step = 'deposited' | 'cleared' | 'bounced';

/** The steps a cheque may take next (ADR-0011): the server refuses any other with 409 INVALID_STATE. */
const NEXT: Record<string, Step[]> = { received: ['deposited'], deposited: ['cleared', 'bounced'] };

/**
 * PAY-05 / BR-PAY-05 / RCT-06 / OQ-05 / OQ-131: the cheque register. A cheque moves received -> deposited -> cleared or bounced
 * on a property-local day; a bounce names its reason and may waive the configured bounce charge. The history shows each step,
 * a reversal of a cleared cheque included.
 */
export default function ChequesPage() {
  return <BillingGate allowed={canReadPayments}>{(ctx) => <Cheques ctx={ctx} />}</BillingGate>;
}

function Cheques({ ctx }: { ctx: BillingCtx }) {
  const { propertyId } = ctx;
  const { labelOf } = useAccounts(propertyId);
  const fetchPage = useCallback(
    (cursor: string | undefined) =>
      api.GET('/api/v1/properties/{propertyId}/payments', {
        params: { path: { propertyId }, query: { mode: 'cheque', limit: 50, ...(cursor ? { cursor } : {}) } },
      }),
    [propertyId],
  );
  const list = usePagedList<Payment>(fetchPage);
  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('payments.cheques.title')}</h1>
      <p className="text-sm">{t('payments.cheques.help')}</p>
      <PageStates state={list.state} error={list.error} onReload={list.reload} empty={t('payments.cheques.empty')} />
      {(list.items ?? []).map((p) => (
        <Cheque
          key={`${p.id}:${p.version}`}
          payment={p}
          label={labelOf(p.accountId)}
          canDecide={canDecidePayments(ctx.roles)}
          propertyId={propertyId}
          today={todayIn(ctx.timezone)}
          onDone={list.reload}
        />
      ))}
      {list.items && list.error !== null && <ErrorNotice error={list.error} />}
      <div>{list.more}</div>
    </div>
  );
}

const attempts = attemptsById();

function Cheque({
  payment,
  label,
  canDecide,
  propertyId,
  today,
  onDone,
}: {
  payment: Payment;
  label: string;
  canDecide: boolean;
  propertyId: string;
  today: string;
  onDone: () => void;
}) {
  const [date, setDate] = useState(today);
  const [reason, setReason] = useState('');
  const [waive, setWaive] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const cheque = payment.cheque;
  const steps = NEXT[payment.state] ?? [];

  async function move(status: Step) {
    setError(null);
    const why = status === 'bounced' ? reasonOf(reason) : null;
    if (status === 'bounced' && !why)
      return setError({ error: { code: 'VALIDATION_FAILED', message: t('payments.form.reasonRequired') } });
    const body = {
      version: payment.version,
      status,
      date,
      ...(status === 'bounced' ? { reason: why as string, waiveCharge: waive } : {}),
    };
    setBusy(true);
    const res = await keyed(
      attempts(`${payment.id}:${status}`),
      (key) =>
        api.POST('/api/v1/properties/{propertyId}/payments/{paymentId}/cheque-status', {
          params: { path: { propertyId, paymentId: payment.id }, header: { 'idempotency-key': key } },
          body,
        }),
      body,
      payment.id,
    );
    setBusy(false);
    if (res?.data) onDone();
    else setError(res?.error ?? { error: { code: 'NETWORK' } });
  }

  return (
    <Card title={`${label} · ${t('payments.field.chequeNumber')} ${cheque?.number ?? ''}`}>
      <div className="flex flex-col gap-3 text-sm">
        <p className="flex flex-wrap items-center gap-2">
          <Money minor={payment.amountMinor} currency={payment.currency} />
          <EnumBadge prefix="payments.state" value={payment.state} />
          {payment.bankName && <span>{payment.bankName}</span>}
          {cheque?.date && (
            <span>
              {t('payments.field.chequeDate')}: {cheque.date}
            </span>
          )}
          <Link className="underline" href={`/app/payments/${payment.id}`}>
            {t('payments.open')}
          </Link>
        </p>
        <ChequeHistory history={cheque?.history ?? []} />
        {error !== null && <ErrorNotice error={error} onReload={onDone} />}
        {canDecide && steps.length > 0 && (
          <div className="flex flex-col gap-2 rounded-md border border-slate-200 p-2 dark:border-slate-800">
            <Field
              label={t('payments.cheques.date')}
              type="date"
              value={date}
              onChange={(e) => setDate(e.target.value)}
            />
            {steps.includes('bounced') && (
              <>
                <TextArea label={t('payments.cheques.bounceReason')} value={reason} onChange={setReason} />
                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={waive} onChange={(e) => setWaive(e.target.checked)} />
                  {t('payments.cheques.waiveCharge')}
                </label>
              </>
            )}
            <div className="flex flex-wrap gap-2">
              {steps.map((s) => (
                <Button
                  key={s}
                  type="button"
                  variant={s === 'bounced' ? 'danger' : 'primary'}
                  disabled={busy}
                  onClick={() => void move(s)}
                >
                  {t(`payments.cheques.to.${s}`)}
                </Button>
              ))}
            </div>
          </div>
        )}
        {payment.state === 'bounced' && <Notice kind="info">{t('payments.cheques.bouncedHelp')}</Notice>}
      </div>
    </Card>
  );
}
