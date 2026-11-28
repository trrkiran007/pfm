'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { ErrorNotice, Money } from './billing-ui';
import { EnumBadge, PageStates, PdfButton } from './payments-ui';
import { Button, Card, Field, Notice, Select } from './ui';
import { api } from '../lib/api';
import { t } from '../lib/i18n';
import { afterSettingsAnswer } from '../lib/payments/forms';
import { createAttempt, outcomeOfAnswer } from '../lib/idempotency';
import { errorCodeOf } from '../lib/errors';
import { FEE_METHODS, feeDraftOf, feeRulesPatch, isFeatureOff, type FeeDraft } from '../lib/payments/p1';
import { itemState, listState } from '../lib/payments/view-state';

/**
 * I5 slice 9 (Q-12): the P1 pieces of the payment screens. Each renders nothing while the server answers its route 404
 * FEATURE_DISABLED (its flag is off), so the screen is exactly as before. Every figure is the server's (API-04).
 */

type FeeRules = ResponseOf<'/api/v1/properties/{propertyId}/payment-settings/convenience-fees', 'get'>;
type Copies = ResponseOf<'/api/v1/properties/{propertyId}/receipts/{receiptId}/reprints', 'get'>;
type DayFees = ResponseOf<'/api/v1/properties/{propertyId}/collections/daily/convenience-fees', 'get'>;

const NETWORK = { error: { code: 'NETWORK' } };

/** PAY-09 / OQ-08 / OQ-110: the convenience fee of each online method (absorbed by default); the version is shared. */
export function ConvenienceFeesCard({ propertyId, canEdit }: { propertyId: string; canEdit: boolean }) {
  const [current, setCurrent] = useState<FeeRules | null>(null);
  const [draft, setDraft] = useState<FeeDraft | null>(null);
  const [off, setOff] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [formErrors, setFormErrors] = useState<string[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const res = await api
      .GET('/api/v1/properties/{propertyId}/payment-settings/convenience-fees', { params: { path: { propertyId } } })
      .catch(() => null);
    if (res?.data) {
      setCurrent(res.data);
      setDraft(feeDraftOf(res.data.rules));
      setError(null);
    } else if (isFeatureOff(res?.error)) setOff(true);
    else setError(res?.error ?? NETWORK);
  }, [propertyId]);
  useEffect(() => void load(), [load]);

  if (off) return null;

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!current || !draft) return;
    setNotice(null);
    setError(null);
    const checked = feeRulesPatch(current, draft);
    if (!checked.ok) return setFormErrors(checked.errors);
    setFormErrors([]);
    setBusy(true);
    const res = await api
      .PATCH('/api/v1/properties/{propertyId}/payment-settings/convenience-fees', {
        params: { path: { propertyId } },
        body: checked.body,
      })
      .catch(() => null);
    setBusy(false);
    if (res?.data) {
      setCurrent(res.data);
      setDraft(feeDraftOf(res.data.rules));
      setNotice(t('payments.fees.saved'));
      return;
    }
    const err = res?.error ?? NETWORK;
    // OQ-110: the version is shared with the payment and billing settings: reload this form, keep the message.
    if (afterSettingsAnswer(err) === 'refetch-both') {
      await load();
      setNotice(t('payments.settings.reloaded'));
    }
    setError(err);
  }

  const set = (method: (typeof FEE_METHODS)[number], key: 'bearer' | 'fixed' | 'percent', value: string) =>
    setDraft((d) => (d ? { ...d, [method]: { ...d[method], [key]: value } } : d));

  return (
    <Card title={t('payments.fees.title')}>
      <p className="mb-3 text-sm">{t('payments.fees.help')}</p>
      {notice && <Notice kind="info">{notice}</Notice>}
      {error !== null && draft && <ErrorNotice error={error} onReload={() => void load()} />}
      <PageStates state={itemState(draft, error)} error={error} onReload={() => void load()} />
      {draft && (
        <form onSubmit={save} className="flex flex-col gap-4">
          {FEE_METHODS.map((m) => (
            <fieldset key={m} className="grid gap-3 text-sm sm:grid-cols-3">
              <legend className="font-medium">{t(`payments.fees.method.${m}`)}</legend>
              <Select
                label={t('payments.fees.bearer')}
                disabled={!canEdit}
                value={draft[m].bearer}
                onChange={(e) => set(m, 'bearer', e.target.value)}
              >
                <option value="property">{t('payments.fees.bearer.property')}</option>
                <option value="payer">{t('payments.fees.bearer.payer')}</option>
              </Select>
              <Field
                label={t('payments.fees.fixed')}
                inputMode="decimal"
                disabled={!canEdit}
                value={draft[m].fixed}
                onChange={(e) => set(m, 'fixed', e.target.value)}
              />
              <Field
                label={t('payments.fees.percent')}
                inputMode="decimal"
                disabled={!canEdit}
                value={draft[m].percent}
                onChange={(e) => set(m, 'percent', e.target.value)}
              />
            </fieldset>
          ))}
          {formErrors.length > 0 && <Notice kind="error">{formErrors.map((k) => t(k)).join(' ')}</Notice>}
          {canEdit && (
            <div>
              <Button type="submit" disabled={busy}>
                {t('payments.fees.save')}
              </Button>
            </div>
          )}
        </form>
      )}
    </Card>
  );
}

/** PAY-09 / PAY-10 / OQ-08: the day's convenience fees as their own line beside the summary (never inside collected). */
export function DayFeeLine({ propertyId, date }: { propertyId: string; date: string | undefined }) {
  const [day, setDay] = useState<DayFees | null>(null);
  const [off, setOff] = useState(false);
  useEffect(() => {
    let live = true;
    void api
      .GET('/api/v1/properties/{propertyId}/collections/daily/convenience-fees', {
        params: { path: { propertyId }, query: date ? { date } : {} },
      })
      .catch(() => null)
      .then((res) => {
        if (!live) return;
        if (res?.data) setDay(res.data);
        else setOff(true);
      });
    return () => {
      live = false;
    };
  }, [propertyId, date]);
  if (off || !day) return null;
  return (
    <p className="text-sm">
      {t('payments.fees.dayLine', { count: day.convenienceFees.count })}{' '}
      <Money minor={day.convenienceFees.amountMinor} currency={day.currency} />
    </p>
  );
}

/**
 * RCT-07 / OQ-161: re-print or re-send a receipt; every copy is marked "Duplicate" by the server and keeps its number. I5 slice 9
 * fix: the buttons show only for the roles that may ask a copy (R3: not the auditor, who still sees the copies), and each request
 * sends an Idempotency-Key kept across a retry of the same click (C7).
 */
export function ReceiptCopies({
  propertyId,
  receiptId,
  canCopy,
}: {
  propertyId: string;
  receiptId: string;
  canCopy: boolean;
}) {
  const attempts = useRef({ print: createAttempt(), resend: createAttempt() });
  const [copies, setCopies] = useState<Copies['items'] | null>(null);
  const [off, setOff] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const res = await api
      .GET('/api/v1/properties/{propertyId}/receipts/{receiptId}/reprints', {
        params: { path: { propertyId, receiptId } },
      })
      .catch(() => null);
    if (res?.data) {
      setCopies(res.data.items);
      setError(null);
    } else if (isFeatureOff(res?.error)) setOff(true);
    else setError(res?.error ?? NETWORK);
  }, [propertyId, receiptId]);
  useEffect(() => void load(), [load]);

  if (off) return null;

  async function ask(kind: 'print' | 'resend') {
    setBusy(true);
    setNotice(null);
    setError(null);
    const attempt = attempts.current[kind];
    const params = {
      params: { path: { propertyId, receiptId }, header: { 'idempotency-key': attempt.key(receiptId) } },
    };
    const res = await (
      kind === 'print'
        ? api.POST('/api/v1/properties/{propertyId}/receipts/{receiptId}/reprints', params)
        : api.POST('/api/v1/properties/{propertyId}/receipts/{receiptId}/resend', params)
    ).catch(() => null);
    attempt.settle(res ? outcomeOfAnswer(res.response.status, errorCodeOf(res.error)) : 'retryable');
    setBusy(false);
    if (res?.data) {
      setNotice(t(kind === 'print' ? 'payments.copies.printRequested' : 'payments.copies.resendRequested'));
      await load();
    } else setError(res?.error ?? NETWORK);
  }

  return (
    <Card title={t('payments.copies.title')}>
      <div className="flex flex-col gap-3 text-sm">
        <p>{t('payments.copies.help')}</p>
        <div className="flex flex-wrap gap-2">
          {canCopy && (
            <>
              <Button type="button" variant="secondary" disabled={busy} onClick={() => void ask('print')}>
                {t('payments.copies.print')}
              </Button>
              <Button type="button" variant="secondary" disabled={busy} onClick={() => void ask('resend')}>
                {t('payments.copies.resend')}
              </Button>
            </>
          )}
          <Button type="button" variant="secondary" disabled={busy} onClick={() => void load()}>
            {t('payments.copies.refresh')}
          </Button>
        </div>
        {notice && <Notice kind="info">{notice}</Notice>}
        {error !== null && <ErrorNotice error={error} onReload={() => void load()} />}
        <PageStates state={listState(copies, error)} error={error} empty={t('payments.copies.none')} />
        {copies && copies.length > 0 && (
          <ul className="flex flex-col gap-2">
            {copies.map((c) => (
              <li key={c.id} className="flex flex-wrap items-center gap-2">
                <EnumBadge prefix="payments.copies.kind" value={c.kind} />
                <EnumBadge prefix="payments.copies.state" value={c.state} />
                {c.deliveryOutcome && <EnumBadge prefix="payments.copies.delivery" value={c.deliveryOutcome} />}
                <span>{new Date(c.requestedAt).toLocaleString('en-IN')}</span>
                {c.state === 'rendered' && (
                  <PdfButton
                    label={t('payments.copies.pdf')}
                    fetchLink={() =>
                      api.GET('/api/v1/properties/{propertyId}/receipts/{receiptId}/reprints/{reprintId}/pdf', {
                        params: { path: { propertyId, receiptId, reprintId: c.id } },
                      })
                    }
                  />
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </Card>
  );
}
