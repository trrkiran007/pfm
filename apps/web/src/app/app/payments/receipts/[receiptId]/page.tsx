'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { BillingGate, Money, type BillingCtx } from '../../../../../components/billing-ui';
import { EnumBadge, PageStates, PdfButton } from '../../../../../components/payments-ui';
import { ReceiptCopies } from '../../../../../components/payments-p1-ui';
import { Card, Notice } from '../../../../../components/ui';
import { api } from '../../../../../lib/api';
import { useAccounts } from '../../../../../lib/payments/accounts';
import { canReadPayments, canReadReceipts, canCopyReceipts } from '../../../../../lib/payments/access';
import { itemState } from '../../../../../lib/payments/view-state';
import { t } from '../../../../../lib/i18n';

type Receipt = ResponseOf<'/api/v1/properties/{propertyId}/receipts/{receiptId}', 'get'>;

/**
 * RCT-01 / RCT-06 / BR-PAY-05: one receipt with its state and watermark (a cancelled receipt keeps its number) and its PDF
 * behind a signed link; while the worker renders it the server answers 409 pdf_not_rendered and the screen offers a retry.
 */
export default function ReceiptPage() {
  return <BillingGate allowed={canReadReceipts}>{(ctx) => <ReceiptDetail ctx={ctx} />}</BillingGate>;
}

function ReceiptDetail({ ctx }: { ctx: BillingCtx }) {
  const { propertyId } = ctx;
  const { receiptId } = useParams<{ receiptId: string }>();
  const { labelOf } = useAccounts(propertyId);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [error, setError] = useState<unknown>(null);
  const load = useCallback(async () => {
    const res = await api
      .GET('/api/v1/properties/{propertyId}/receipts/{receiptId}', { params: { path: { propertyId, receiptId } } })
      .catch(() => null);
    if (res?.data) {
      setReceipt(res.data);
      setError(null);
    } else setError(res?.error ?? { error: { code: 'NETWORK' } });
  }, [propertyId, receiptId]);
  useEffect(() => void load(), [load]);

  if (!receipt) return <PageStates state={itemState(receipt, error)} error={error} onReload={() => void load()} />;
  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">
        {t('payments.receipt.title')} {receipt.number}
      </h1>
      <p className="text-sm">
        <Link className="underline" href="/app/payments/receipts">
          {t('payments.receipt.back')}
        </Link>
      </p>
      <Card title={t('payments.detail.summary')}>
        <div className="flex flex-col gap-3 text-sm">
          <p className="flex flex-wrap gap-2">
            <EnumBadge prefix="payments.receiptState" value={receipt.state} />
            {receipt.watermark && <EnumBadge prefix="payments.watermark" value={receipt.watermark} />}
            {receipt.cancelledCause && <EnumBadge prefix="payments.cancelledCause" value={receipt.cancelledCause} />}
          </p>
          {receipt.state === 'cancelled' && <Notice kind="info">{t('payments.receipt.cancelledHelp')}</Notice>}
          <dl className="grid gap-1 sm:grid-cols-2">
            <dt>{t('payments.field.account')}</dt>
            <dd>{labelOf(receipt.accountId)}</dd>
            <dt>{t('payments.field.amount')}</dt>
            <dd>
              <Money minor={receipt.amountMinor} currency={receipt.currency} />
            </dd>
            <dt>{t('payments.receipt.issueDate')}</dt>
            <dd>{receipt.issueDate}</dd>
            <dt>{t('payments.field.paymentDate')}</dt>
            <dd>{receipt.paymentDate}</dd>
          </dl>
          {canReadPayments(ctx.roles) && (
            <p>
              <Link className="underline" href={`/app/payments/${receipt.paymentId}`}>
                {t('payments.receipt.payment')}
              </Link>
            </p>
          )}
          <PdfButton
            label={t('payments.receipt.pdf')}
            fetchLink={() =>
              api.GET('/api/v1/properties/{propertyId}/receipts/{receiptId}/pdf', {
                params: { path: { propertyId, receiptId } },
              })
            }
          />
        </div>
      </Card>
      {/* I5 slice 9 (RCT-07, flag rct.duplicate_reprint): re-print and re-send; hidden while the flag is off. */}
      <ReceiptCopies propertyId={propertyId} receiptId={receiptId} canCopy={canCopyReceipts(ctx.roles)} />
    </div>
  );
}
