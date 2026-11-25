'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { BillingGate, ErrorNotice, StatusText, keyed, type BillingCtx } from '../../../../components/billing-ui';
import { Button, Card, Field, Notice } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import { canReadBilling, canSetupEntity } from '../../../../lib/billing/access';
import { createAttempt, type Attempt } from '../../../../lib/idempotency';
import { t } from '../../../../lib/i18n';

type Entity = ResponseOf<'/api/v1/properties/{propertyId}/collecting-entities', 'get'>['items'][number];

interface EntityForm {
  legalName: string;
  taxRegistration: string;
  effectiveFrom: string;
  invoicePrefix: string;
  openingPrefix: string;
  accountHolderName: string;
  accountNumber: string;
  ifsc: string;
  bankName: string;
}

const BLANK: EntityForm = {
  legalName: '',
  taxRegistration: '',
  effectiveFrom: '',
  invoicePrefix: '',
  openingPrefix: '',
  accountHolderName: '',
  accountNumber: '',
  ifsc: '',
  bankName: '',
};

type Mode = { kind: 'create' } | { kind: 'edit'; entity: Entity } | { kind: 'replace'; entity: Entity };

/** RWA-01: the collecting entity (who bills and where money is collected), listed with masked bank details only. */
export default function EntitiesPage() {
  return <BillingGate allowed={canReadBilling}>{(ctx) => <Entities ctx={ctx} />}</BillingGate>;
}

function Entities({ ctx }: { ctx: BillingCtx }) {
  const { propertyId } = ctx;
  const canSetUp = canSetupEntity(ctx.roles);
  const [items, setItems] = useState<Entity[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode | null>(null);
  const [form, setForm] = useState<EntityForm>(BLANK);
  const [attempt, setAttempt] = useState<Attempt>(() => createAttempt());
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const { data, error: err } = await api.GET('/api/v1/properties/{propertyId}/collecting-entities', {
      params: { path: { propertyId }, query: { limit: 200 } },
    });
    if (data) {
      setItems(data.items);
      setError(null);
    } else setError(err);
  }, [propertyId]);
  useEffect(() => void load(), [load]);

  function open(next: Mode) {
    setNotice(null);
    setError(null);
    setAttempt(createAttempt());
    setMode(next);
    setForm(
      next.kind === 'create'
        ? BLANK
        : {
            ...BLANK,
            legalName: next.entity.legalName,
            taxRegistration: next.entity.taxRegistration ?? '',
            effectiveFrom: next.entity.effectiveFrom,
          },
    );
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!mode) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    const taxRegistration = form.taxRegistration.trim() || null;
    const effectiveFrom = form.effectiveFrom || undefined;
    if (mode.kind === 'edit') {
      const { data, error: err } = await api.PATCH('/api/v1/properties/{propertyId}/collecting-entities/{entityId}', {
        params: { path: { propertyId, entityId: mode.entity.id } },
        body: { version: mode.entity.version, legalName: form.legalName, taxRegistration, effectiveFrom },
      });
      setBusy(false);
      if (data) return finished(t('billing.entity.saved'));
      return setError(err);
    }
    const body = {
      legalName: form.legalName,
      taxRegistration,
      effectiveFrom,
      invoicePrefix: form.invoicePrefix.trim() || undefined,
      openingPrefix: form.openingPrefix.trim() || undefined,
      bank: {
        accountHolderName: form.accountHolderName,
        accountNumber: form.accountNumber.trim(),
        ifsc: form.ifsc.trim(),
        bankName: form.bankName,
      },
      ...(mode.kind === 'replace' ? { replacesEntityId: mode.entity.id, replacesVersion: mode.entity.version } : {}),
    };
    const sent = await keyed(
      attempt,
      (key) =>
        api.POST('/api/v1/properties/{propertyId}/collecting-entities', {
          params: { path: { propertyId }, header: { 'idempotency-key': key } },
          body,
        }),
      body,
      propertyId,
    );
    setBusy(false);
    if (sent?.data) return finished(t('billing.entity.saved'));
    setError(sent?.error ?? { error: { code: 'NETWORK' } });
  }

  function finished(message: string) {
    setNotice(message);
    setMode(null);
    setForm(BLANK);
    void load();
  }

  async function cancelChange(entity: Entity) {
    setError(null);
    setNotice(null);
    const { data, error: err } = await api.POST(
      '/api/v1/properties/{propertyId}/collecting-entities/{entityId}/cancel-change',
      { params: { path: { propertyId, entityId: entity.id } }, body: { version: entity.version } },
    );
    if (data) {
      setNotice(t('billing.entity.changeCancelled'));
      await load();
    } else setError(err);
  }

  const title =
    mode?.kind === 'edit'
      ? t('billing.entity.edit')
      : mode?.kind === 'replace'
        ? t('billing.entity.replace')
        : t('billing.entity.new');
  const set = (key: keyof EntityForm) => (e: { target: { value: string } }) =>
    setForm({ ...form, [key]: e.target.value });

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('billing.entity.title')}</h1>
      <p className="text-sm text-slate-600 dark:text-slate-400">{t('billing.entity.help')}</p>
      <nav aria-label={t('billing.setupNav')} className="flex flex-wrap gap-3 text-sm">
        <Link className="underline" href="/app/billing/series">
          {t('billing.series.title')}
        </Link>
        <Link className="underline" href="/app/billing/settings">
          {t('billing.settings.title')}
        </Link>
      </nav>
      {notice && <Notice kind="info">{notice}</Notice>}
      {error !== null && <ErrorNotice error={error} onReload={() => void load()} />}
      <Card
        title={t('billing.entity.listTitle')}
        actions={
          canSetUp && mode === null ? (
            <Button type="button" onClick={() => open({ kind: 'create' })}>
              {t('billing.entity.new')}
            </Button>
          ) : null
        }
      >
        {!items ? (
          <p aria-busy="true" className="text-sm">
            {t('common.loading')}
          </p>
        ) : items.length === 0 ? (
          <p className="text-sm">{t('billing.entity.empty')}</p>
        ) : (
          <ul className="flex flex-col gap-3">
            {items.map((en) => (
              <li key={en.id} className="rounded-lg border border-slate-200 p-4 dark:border-slate-800">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium">{en.legalName}</span>
                  <StatusText label={t(`billing.entityStatus.${en.status}`)} />
                </div>
                <dl className="mt-2 grid gap-1 text-sm sm:grid-cols-[max-content_1fr] sm:gap-x-4">
                  <dt className="text-slate-600 dark:text-slate-400">{t('billing.entity.taxRegistration')}</dt>
                  <dd>{en.taxRegistration ?? t('billing.none')}</dd>
                  <dt className="text-slate-600 dark:text-slate-400">{t('billing.entity.effective')}</dt>
                  <dd>
                    {en.effectiveFrom}
                    {en.effectiveTo ? ` – ${en.effectiveTo}` : ''}
                  </dd>
                  <dt className="text-slate-600 dark:text-slate-400">{t('billing.entity.bank')}</dt>
                  <dd className="break-words">
                    {en.bank.bankName} · {en.bank.accountHolderName} · {en.bank.accountNumberMasked} · {en.bank.ifsc}
                  </dd>
                </dl>
                {canSetUp && (
                  <div className="mt-3 flex flex-wrap gap-2">
                    {!en.used && en.status === 'in_force' && (
                      <Button type="button" variant="secondary" onClick={() => open({ kind: 'edit', entity: en })}>
                        {t('billing.entity.edit')}
                      </Button>
                    )}
                    {en.status === 'in_force' && (
                      <Button type="button" variant="secondary" onClick={() => open({ kind: 'replace', entity: en })}>
                        {t('billing.entity.replace')}
                      </Button>
                    )}
                    {en.status === 'scheduled' && (
                      <Button type="button" variant="secondary" onClick={() => void cancelChange(en)}>
                        {t('billing.entity.cancelChange')}
                      </Button>
                    )}
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>
      {canSetUp && mode !== null && (
        <Card title={title}>
          <form onSubmit={save} className="grid gap-3 sm:grid-cols-2">
            {mode.kind === 'replace' && <p className="text-sm sm:col-span-2">{t('billing.entity.replaceHelp')}</p>}
            <Field label={t('billing.entity.legalName')} required value={form.legalName} onChange={set('legalName')} />
            <Field
              label={t('billing.entity.taxRegistration')}
              maxLength={16}
              value={form.taxRegistration}
              onChange={set('taxRegistration')}
            />
            <Field
              label={t('billing.entity.effectiveFrom')}
              type="date"
              value={form.effectiveFrom}
              onChange={set('effectiveFrom')}
            />
            {mode.kind !== 'edit' && (
              <>
                <Field
                  label={t('billing.entity.invoicePrefix')}
                  value={form.invoicePrefix}
                  onChange={set('invoicePrefix')}
                />
                <Field
                  label={t('billing.entity.openingPrefix')}
                  value={form.openingPrefix}
                  onChange={set('openingPrefix')}
                />
                <Field
                  label={t('billing.entity.accountHolderName')}
                  required
                  value={form.accountHolderName}
                  onChange={set('accountHolderName')}
                />
                <Field
                  label={t('billing.entity.accountNumber')}
                  required
                  inputMode="numeric"
                  autoComplete="off"
                  value={form.accountNumber}
                  onChange={set('accountNumber')}
                />
                <Field
                  label={t('billing.entity.ifsc')}
                  required
                  autoComplete="off"
                  value={form.ifsc}
                  onChange={set('ifsc')}
                />
                <Field label={t('billing.entity.bankName')} required value={form.bankName} onChange={set('bankName')} />
              </>
            )}
            {mode.kind === 'edit' && <p className="text-sm sm:col-span-2">{t('billing.entity.editHelp')}</p>}
            <div className="flex flex-wrap gap-2 sm:col-span-2">
              <Button type="submit" disabled={busy}>
                {t('common.save')}
              </Button>
              <Button type="button" variant="secondary" onClick={() => setMode(null)}>
                {t('common.cancel')}
              </Button>
            </div>
          </form>
        </Card>
      )}
    </div>
  );
}
