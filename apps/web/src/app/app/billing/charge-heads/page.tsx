'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { BillingGate, ErrorNotice, type BillingCtx } from '../../../../components/billing-ui';
import { Button, Card, Field, Notice } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import { canManageCatalogue, canReadBilling } from '../../../../lib/billing/access';
import { basisPointsToPercentInput, hsnSacOrNull, percentToBasisPoints } from '../../../../lib/billing/forms';
import { t } from '../../../../lib/i18n';

type Head = ResponseOf<'/api/v1/properties/{propertyId}/charge-heads', 'get'>['items'][number];

interface HeadForm {
  name: string;
  taxPercent: string;
  hsnSac: string;
  ledgerCode: string;
  allocationPriority: string;
}

const BLANK: HeadForm = { name: '', taxPercent: '0', hsnSac: '', ledgerCode: '', allocationPriority: '100' };

/** BIL-01: charge heads (name, tax rate, HSN or SAC, ledger code, allocation priority). Tax is typed as a percentage. */
export default function ChargeHeadsPage() {
  return <BillingGate allowed={canReadBilling}>{(ctx) => <Heads ctx={ctx} />}</BillingGate>;
}

function Heads({ ctx }: { ctx: BillingCtx }) {
  const { propertyId } = ctx;
  const canEdit = canManageCatalogue(ctx.roles);
  const [items, setItems] = useState<Head[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [editing, setEditing] = useState<Head | 'new' | null>(null);
  const [form, setForm] = useState<HeadForm>(BLANK);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const { data, error: err } = await api.GET('/api/v1/properties/{propertyId}/charge-heads', {
      params: { path: { propertyId }, query: { limit: 200 } },
    });
    if (data) {
      setItems(data.items);
      setError(null);
    } else setError(err);
  }, [propertyId]);
  useEffect(() => void load(), [load]);

  function start(next: Head | 'new') {
    setNotice(null);
    setError(null);
    setEditing(next);
    setForm(
      next === 'new'
        ? BLANK
        : {
            name: next.name,
            taxPercent: basisPointsToPercentInput(next.taxRateBp),
            hsnSac: next.hsnSac ?? '',
            ledgerCode: next.ledgerCode ?? '',
            allocationPriority: String(next.allocationPriority),
          },
    );
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    const taxRateBp = percentToBasisPoints(form.taxPercent);
    if (taxRateBp === null) return setFormError(t('billing.form.invalidTax'));
    setFormError(null);
    if (!editing) return;
    setBusy(true);
    setError(null);
    const fields = {
      name: form.name.trim(),
      taxRateBp,
      hsnSac: hsnSacOrNull(form.hsnSac),
      ledgerCode: form.ledgerCode.trim() || null,
      allocationPriority: Number(form.allocationPriority),
    };
    if (editing === 'new') {
      const { data, error: err } = await api.POST('/api/v1/properties/{propertyId}/charge-heads', {
        params: { path: { propertyId } },
        body: fields,
      });
      setBusy(false);
      if (data) return done(t('billing.head.saved'));
      setError(err);
      return;
    }
    const { data, error: err } = await api.PATCH('/api/v1/properties/{propertyId}/charge-heads/{chargeHeadId}', {
      params: { path: { propertyId, chargeHeadId: editing.id } },
      body: { version: editing.version, ...fields },
    });
    setBusy(false);
    if (data) return done(t('billing.head.saved'));
    setError(err);
  }

  function done(message: string) {
    setNotice(message);
    setEditing(null);
    void load();
  }

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('billing.head.title')}</h1>
      <p className="text-sm text-slate-600 dark:text-slate-400">{t('billing.head.help')}</p>
      {notice && <Notice kind="info">{notice}</Notice>}
      {formError && <Notice kind="error">{formError}</Notice>}
      {error !== null && <ErrorNotice error={error} onReload={() => void load()} />}
      <Card
        title={t('billing.head.listTitle')}
        actions={
          canEdit && editing === null ? (
            <Button type="button" onClick={() => start('new')}>
              {t('billing.head.new')}
            </Button>
          ) : null
        }
      >
        {!items ? (
          <p aria-busy="true" className="text-sm">
            {t('common.loading')}
          </p>
        ) : items.length === 0 ? (
          <p className="text-sm">{t('billing.head.empty')}</p>
        ) : (
          <ul className="flex flex-col gap-3">
            {items.map((h) => (
              <li
                key={h.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 p-3 dark:border-slate-800"
              >
                <div className="text-sm">
                  <p className="font-medium">{h.name}</p>
                  <p>
                    {t('billing.head.tax')}: {basisPointsToPercentInput(h.taxRateBp)}% · {t('billing.head.hsnSac')}:{' '}
                    {h.hsnSac ?? t('billing.none')} · {t('billing.head.priority')}: {h.allocationPriority}
                  </p>
                </div>
                {canEdit && (
                  <Button type="button" variant="secondary" onClick={() => start(h)}>
                    {t('common.edit')}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>
      {canEdit && editing !== null && (
        <Card title={editing === 'new' ? t('billing.head.new') : t('billing.head.edit')}>
          <form onSubmit={save} className="grid gap-3 sm:grid-cols-2">
            <Field
              label={t('billing.head.name')}
              required
              maxLength={100}
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
            />
            <Field
              label={t('billing.head.taxPercent')}
              required
              inputMode="decimal"
              value={form.taxPercent}
              onChange={(e) => setForm({ ...form, taxPercent: e.target.value })}
            />
            <Field
              label={t('billing.head.hsnSac')}
              inputMode="numeric"
              maxLength={20}
              value={form.hsnSac}
              onChange={(e) => setForm({ ...form, hsnSac: e.target.value })}
            />
            <Field
              label={t('billing.head.ledgerCode')}
              maxLength={32}
              value={form.ledgerCode}
              onChange={(e) => setForm({ ...form, ledgerCode: e.target.value })}
            />
            <Field
              label={t('billing.head.priority')}
              required
              type="number"
              min={1}
              max={1000}
              value={form.allocationPriority}
              onChange={(e) => setForm({ ...form, allocationPriority: e.target.value })}
            />
            <div className="flex flex-wrap gap-2 sm:col-span-2">
              <Button type="submit" disabled={busy}>
                {t('common.save')}
              </Button>
              <Button type="button" variant="secondary" onClick={() => setEditing(null)}>
                {t('common.cancel')}
              </Button>
            </div>
          </form>
        </Card>
      )}
    </div>
  );
}
