'use client';

import Link from 'next/link';
import { useRef, useState, type FormEvent } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { BillingGate, ErrorNotice, Money, keyed, type BillingCtx } from '../../../../components/billing-ui';
import { EnumBadge, PageStates, ScrollRegion, SignedUpload } from '../../../../components/payments-ui';
import { Button, Card, Field, Notice, Select } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import { todayIn } from '../../../../lib/format';
import { createAttempt } from '../../../../lib/idempotency';
import { useAccounts } from '../../../../lib/payments/accounts';
import { canReadPayments, canRecordPayments, recordsCashOnly } from '../../../../lib/payments/access';
import {
  allocationTiming,
  offlineBody,
  previewQuery,
  type OfflineDraft,
  type OfflineMode,
} from '../../../../lib/payments/forms';
import { itemState, listState } from '../../../../lib/payments/view-state';
import { t } from '../../../../lib/i18n';

type Preview = ResponseOf<'/api/v1/properties/{propertyId}/payments/offline/allocation-preview', 'get'>;
type Recorded = ResponseOf<'/api/v1/properties/{propertyId}/payments/offline', 'post'>;

const MODES: OfflineMode[] = ['cash', 'cheque', 'bank_transfer', 'upi', 'demand_draft'];
const INSTRUMENT_TYPES = ['image/png', 'image/jpeg', 'application/pdf'] as const;

/**
 * PAY-04 / PAY-05 / PAY-06 / BR-PAY-06 / BR-PAY-07: record an offline payment of one account. The allocation shown is the
 * server's preview (oldest due first, the rest as advance); the record answer is the one that counts (API-04).
 */
export default function RecordPaymentPage() {
  return <BillingGate allowed={canRecordPayments}>{(ctx) => <Record ctx={ctx} />}</BillingGate>;
}

function Record({ ctx }: { ctx: BillingCtx }) {
  const { propertyId } = ctx;
  const cashOnly = recordsCashOnly(ctx.roles);
  const { accounts, error: accountsError, ofAccount } = useAccounts(propertyId);
  const blank = (): OfflineDraft => ({
    accountId: '',
    mode: 'cash',
    amount: '',
    paymentDate: todayIn(ctx.timezone),
    reference: '',
    bankName: '',
    chequeNumber: '',
    chequeDate: '',
    instrumentKey: null,
  });
  const [draft, setDraft] = useState<OfflineDraft>(blank);
  const [formErrors, setFormErrors] = useState<string[]>([]);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [previewError, setPreviewError] = useState<unknown>(null);
  const [error, setError] = useState<unknown>(null);
  const [recorded, setRecorded] = useState<Recorded | null>(null);
  const [busy, setBusy] = useState(false);
  const attempt = useRef(createAttempt());
  const uploadAttempt = useRef(createAttempt());

  const set = <K extends keyof OfflineDraft>(key: K, value: OfflineDraft[K]) => {
    setDraft((d) => ({ ...d, [key]: value }));
    setPreview(null);
  };

  async function showPreview() {
    setPreviewError(null);
    setPreview(null);
    const checked = offlineBody(draft);
    if (!checked.ok) return setFormErrors(checked.errors);
    setFormErrors([]);
    const { data, error: err } = await api.GET('/api/v1/properties/{propertyId}/payments/offline/allocation-preview', {
      params: {
        path: { propertyId },
        // Architect m5: the mode and date let the server say whether the payment would wait for approval.
        query: previewQuery(checked.body),
      },
    });
    if (data) setPreview(data);
    else setPreviewError(err ?? { error: { code: 'NETWORK' } });
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setRecorded(null);
    const checked = offlineBody(draft);
    if (!checked.ok) return setFormErrors(checked.errors);
    setFormErrors([]);
    setBusy(true);
    const res = await keyed(
      attempt.current,
      (key) =>
        api.POST('/api/v1/properties/{propertyId}/payments/offline', {
          params: { path: { propertyId }, header: { 'idempotency-key': key } },
          body: checked.body,
        }),
      checked.body,
      propertyId,
    );
    setBusy(false);
    if (res === null) return setError({ error: { code: 'NETWORK' } });
    if (res.data) {
      setRecorded(res.data);
      setDraft(blank());
      setPreview(null);
    } else setError(res.error);
  }

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('payments.record.title')}</h1>
      <p className="text-sm">{cashOnly ? t('payments.record.cashOnly') : t('payments.record.help')}</p>
      {recorded && <RecordedNotice payment={recorded} canOpen={canReadPayments(ctx.roles)} />}
      {error !== null && <ErrorNotice error={error} />}
      <Card title={t('payments.record.form')}>
        <PageStates state={itemState(accounts, accountsError)} error={accountsError} />
        {accounts && (
          <form onSubmit={submit} className="grid gap-4 sm:grid-cols-2" noValidate>
            <Select
              label={t('payments.field.account')}
              value={draft.accountId}
              onChange={(e) => set('accountId', e.target.value)}
            >
              <option value="">{t('payments.record.chooseAccount')}</option>
              {accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {ofAccount(a)}
                </option>
              ))}
            </Select>
            <Select
              label={t('payments.field.mode')}
              value={draft.mode}
              onChange={(e) => set('mode', e.target.value as OfflineMode)}
            >
              {(cashOnly ? (['cash'] as OfflineMode[]) : MODES).map((m) => (
                <option key={m} value={m}>
                  {t(`payments.mode.${m}`)}
                </option>
              ))}
            </Select>
            <Field
              label={t('payments.field.amountRupees')}
              inputMode="decimal"
              value={draft.amount}
              onChange={(e) => set('amount', e.target.value)}
            />
            <Field
              label={t('payments.field.paymentDate')}
              type="date"
              value={draft.paymentDate}
              onChange={(e) => set('paymentDate', e.target.value)}
            />
            {draft.mode !== 'cash' && (
              <>
                <Field
                  label={t('payments.field.reference')}
                  value={draft.reference}
                  maxLength={100}
                  onChange={(e) => set('reference', e.target.value)}
                />
                <Field
                  label={t('payments.field.bankName')}
                  value={draft.bankName}
                  maxLength={100}
                  onChange={(e) => set('bankName', e.target.value)}
                />
              </>
            )}
            {draft.mode === 'cheque' && (
              <>
                <Field
                  label={t('payments.field.chequeNumber')}
                  value={draft.chequeNumber}
                  maxLength={20}
                  onChange={(e) => set('chequeNumber', e.target.value)}
                />
                <Field
                  label={t('payments.field.chequeDate')}
                  type="date"
                  value={draft.chequeDate}
                  onChange={(e) => set('chequeDate', e.target.value)}
                />
              </>
            )}
            {draft.mode !== 'cash' && (
              <div className="sm:col-span-2">
                <SignedUpload
                  label={t('payments.field.instrument')}
                  accept={INSTRUMENT_TYPES}
                  onStored={(key) => set('instrumentKey', key)}
                  request={async (contentType) => {
                    const res = await keyed(
                      uploadAttempt.current,
                      (key) =>
                        api.POST('/api/v1/properties/{propertyId}/payments/instrument-uploads', {
                          params: { path: { propertyId }, header: { 'idempotency-key': key } },
                          body: { contentType: contentType as (typeof INSTRUMENT_TYPES)[number] },
                        }),
                      { contentType },
                      propertyId,
                    );
                    if (!res?.data) return { ok: false, error: res?.error ?? { error: { code: 'NETWORK' } } };
                    return { ok: true, url: res.data.url, fields: res.data.fields, ref: res.data.key };
                  }}
                />
              </div>
            )}
            {formErrors.length > 0 && (
              <div className="sm:col-span-2">
                <Notice kind="error">{formErrors.map((k) => t(k)).join(' ')}</Notice>
              </div>
            )}
            <div className="flex flex-wrap gap-3 sm:col-span-2">
              <Button type="button" variant="secondary" onClick={() => void showPreview()}>
                {t('payments.record.preview')}
              </Button>
              <Button type="submit" disabled={busy}>
                {t('payments.record.submit')}
              </Button>
            </div>
          </form>
        )}
      </Card>
      {previewError !== null && <ErrorNotice error={previewError} />}
      {preview && <PreviewCard preview={preview} />}
    </div>
  );
}

function PreviewCard({ preview }: { preview: Preview }) {
  const timing = allocationTiming(preview.approvalsRequired);
  return (
    <Card title={t('payments.record.previewTitle')}>
      <p className="mb-2 text-sm">{t('payments.record.previewHelp')}</p>
      {timing === 'on_confirmation' && (
        <Notice kind="info">
          <span className="flex flex-wrap items-center gap-2">
            {t('payments.record.onConfirmation')}
            {(preview.approvalsRequired ?? []).map((k) => (
              <EnumBadge key={k} prefix="payments.approvalKind" value={k} />
            ))}
          </span>
        </Notice>
      )}
      {timing === 'now' && <p className="mb-2 text-sm">{t('payments.record.atOnce')}</p>}
      <PageStates state={listState(preview.invoices, null)} error={null} empty={t('payments.record.noOpenInvoices')} />
      {preview.invoices.length > 0 && (
        <ScrollRegion label={t('payments.record.previewTitle')}>
          <table className="w-full text-left text-sm">
            <caption className="sr-only">{t('payments.record.previewTitle')}</caption>
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800">
                <th scope="col" className="py-1">
                  {t('billing.invoice.number')}
                </th>
                <th scope="col" className="py-1">
                  {t('billing.invoice.due')}
                </th>
                <th scope="col" className="py-1 text-right">
                  {t('payments.record.open')}
                </th>
                <th scope="col" className="py-1 text-right">
                  {t('payments.record.share')}
                </th>
              </tr>
            </thead>
            <tbody>
              {preview.invoices.map((i) => (
                <tr key={i.invoiceId} className="border-b border-slate-100 dark:border-slate-900">
                  <td className="py-1">{i.number ?? t('billing.invoice.draft')}</td>
                  <td className="py-1">{i.dueDate}</td>
                  <td className="py-1 text-right">
                    <Money minor={i.openMinor} currency={preview.currency} />
                  </td>
                  <td className="py-1 text-right">
                    <Money minor={i.amountMinor} currency={preview.currency} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </ScrollRegion>
      )}
      <dl className="mt-3 grid gap-1 text-sm sm:grid-cols-2">
        <dt>{t('payments.field.allocated')}</dt>
        <dd>
          <Money minor={preview.allocatedMinor} currency={preview.currency} />
        </dd>
        <dt>{t('payments.field.advance')}</dt>
        <dd>
          <Money minor={preview.advanceMinor} currency={preview.currency} />
        </dd>
      </dl>
    </Card>
  );
}

function RecordedNotice({ payment, canOpen }: { payment: Recorded; canOpen: boolean }) {
  return (
    <Notice kind="info">
      <span className="flex flex-wrap items-center gap-2">
        {t('payments.record.recorded')} <EnumBadge prefix="payments.state" value={payment.state} />
        {payment.receipt && (
          <Link className="underline" href={`/app/payments/receipts/${payment.receipt.id}`}>
            {t('payments.receipt.number')}: {payment.receipt.number}
          </Link>
        )}
        {payment.state === 'pending_confirmation' && <span>{t('payments.record.pending')}</span>}
        {payment.duplicateReference && <span>{t('payments.record.duplicateReference')}</span>}
        {payment.duplicateCheque && <span>{t('payments.record.duplicateCheque')}</span>}
        {canOpen && (
          <Link className="underline" href={`/app/payments/${payment.id}`}>
            {t('payments.open')}
          </Link>
        )}
      </span>
    </Notice>
  );
}
