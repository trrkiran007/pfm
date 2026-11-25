'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { BillingGate, ErrorNotice, StatusText, keyed, type BillingCtx } from '../../../../components/billing-ui';
import { Button, Card, Field, Notice, Select } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import { canManageSeries, canReadBilling } from '../../../../lib/billing/access';
import { createAttempt, type Attempt } from '../../../../lib/idempotency';
import { t } from '../../../../lib/i18n';

type Series = ResponseOf<'/api/v1/properties/{propertyId}/number-series', 'get'>['items'][number];
type Entity = ResponseOf<'/api/v1/properties/{propertyId}/collecting-entities', 'get'>['items'][number];

/** ADM-04: number series. Prefix and next number are editable only before the first use; a new financial year is opened here. */
export default function SeriesPage() {
  return <BillingGate allowed={canReadBilling}>{(ctx) => <SeriesScreen ctx={ctx} />}</BillingGate>;
}

function SeriesScreen({ ctx }: { ctx: BillingCtx }) {
  const { propertyId } = ctx;
  const canEdit = canManageSeries(ctx.roles);
  const [series, setSeries] = useState<Series[] | null>(null);
  const [entities, setEntities] = useState<Entity[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: string; version: number; prefix: string; nextNumber: string } | null>(
    null,
  );
  const [open, setOpen] = useState({
    collectingEntityId: '',
    series: 'invoice' as 'invoice' | 'opening',
    financialYear: '',
  });
  const [attempt, setAttempt] = useState<Attempt>(() => createAttempt());
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const [s, e] = await Promise.all([
      api.GET('/api/v1/properties/{propertyId}/number-series', {
        params: { path: { propertyId }, query: { limit: 200 } },
      }),
      api.GET('/api/v1/properties/{propertyId}/collecting-entities', {
        params: { path: { propertyId }, query: { limit: 200 } },
      }),
    ]);
    if (s.data && e.data) {
      setSeries(s.data.items);
      setEntities(e.data.items);
      setError(null);
    } else setError(s.error ?? e.error);
  }, [propertyId]);
  useEffect(() => void load(), [load]);

  /** The next year proposed for opening is one after the latest year already in the list for that entity and series. */
  function proposedYear(entityId: string, kind: 'invoice' | 'opening'): string {
    const years = (series ?? [])
      .filter((s) => s.collectingEntityId === entityId && s.series === kind)
      .map((s) => s.financialYear);
    return years.length ? String(Math.max(...years) + 1) : '';
  }

  async function saveEdit(e: FormEvent) {
    e.preventDefault();
    if (!editing) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    const nextNumber = Number(editing.nextNumber);
    const { data, error: err } = await api.PATCH('/api/v1/properties/{propertyId}/number-series/{seriesId}', {
      params: { path: { propertyId, seriesId: editing.id } },
      body: { version: editing.version, prefix: editing.prefix.trim(), nextNumber },
    });
    setBusy(false);
    if (data) {
      setEditing(null);
      setNotice(t('billing.series.saved'));
      await load();
    } else setError(err);
  }

  async function openYear(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    const sent = await keyed(
      attempt,
      (key) =>
        api.POST('/api/v1/properties/{propertyId}/number-series', {
          params: { path: { propertyId }, header: { 'idempotency-key': key } },
          body: {
            collectingEntityId: open.collectingEntityId,
            series: open.series,
            financialYear: Number(open.financialYear),
          },
        }),
      { collectingEntityId: open.collectingEntityId, series: open.series, financialYear: Number(open.financialYear) },
      propertyId,
    );
    setBusy(false);
    if (sent?.data) {
      setNotice(t('billing.series.opened', { label: sent.data.financialYearLabel }));
      setAttempt(createAttempt());
      setOpen({ ...open, financialYear: '' });
      await load();
    } else setError(sent?.error ?? { error: { code: 'NETWORK' } });
  }

  const entityName = (id: string) => entities.find((en) => en.id === id)?.legalName ?? t('billing.none');

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('billing.series.title')}</h1>
      <p className="text-sm text-slate-600 dark:text-slate-400">{t('billing.series.help')}</p>
      {notice && <Notice kind="info">{notice}</Notice>}
      {error !== null && <ErrorNotice error={error} onReload={() => void load()} />}
      <Card title={t('billing.series.listTitle')}>
        {!series ? (
          <p aria-busy="true" className="text-sm">
            {t('common.loading')}
          </p>
        ) : series.length === 0 ? (
          <p className="text-sm">{t('billing.series.empty')}</p>
        ) : (
          <ul className="flex flex-col gap-3">
            {series.map((s) => (
              <li key={s.id} className="rounded-lg border border-slate-200 p-4 dark:border-slate-800">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium">
                    {t(`billing.seriesKind.${s.series}`)} · {s.financialYearLabel}
                  </span>
                  <StatusText label={s.used ? t('billing.series.used') : t('billing.series.unused')} />
                </div>
                <p className="mt-1 text-sm">
                  {entityName(s.collectingEntityId)} · {t('billing.series.prefix')}:{' '}
                  <span className="font-mono">{s.prefix}</span> · {t('billing.series.nextNumber')}: {s.nextNumber}
                </p>
                {canEdit && !s.used && (
                  <div className="mt-3">
                    <Button
                      type="button"
                      variant="secondary"
                      onClick={() =>
                        setEditing({ id: s.id, version: s.version, prefix: s.prefix, nextNumber: String(s.nextNumber) })
                      }
                    >
                      {t('common.edit')}
                    </Button>
                  </div>
                )}
                {editing?.id === s.id && (
                  <form onSubmit={saveEdit} className="mt-3 grid gap-3 sm:grid-cols-2">
                    <Field
                      label={t('billing.series.prefix')}
                      required
                      maxLength={16}
                      value={editing.prefix}
                      onChange={(e) => setEditing({ ...editing, prefix: e.target.value })}
                    />
                    <Field
                      label={t('billing.series.nextNumber')}
                      required
                      type="number"
                      min={1}
                      value={editing.nextNumber}
                      onChange={(e) => setEditing({ ...editing, nextNumber: e.target.value })}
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
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>
      {canEdit && (
        <Card title={t('billing.series.openTitle')}>
          <form onSubmit={openYear} className="grid gap-3 sm:grid-cols-2">
            <Select
              label={t('billing.series.entity')}
              required
              value={open.collectingEntityId}
              onChange={(e) =>
                setOpen({
                  ...open,
                  collectingEntityId: e.target.value,
                  financialYear: proposedYear(e.target.value, open.series),
                })
              }
            >
              <option value="">{t('billing.choose')}</option>
              {entities.map((en) => (
                <option key={en.id} value={en.id}>
                  {en.legalName}
                </option>
              ))}
            </Select>
            <Select
              label={t('billing.series.kind')}
              value={open.series}
              onChange={(e) => {
                const kind = e.target.value as 'invoice' | 'opening';
                setOpen({ ...open, series: kind, financialYear: proposedYear(open.collectingEntityId, kind) });
              }}
            >
              <option value="invoice">{t('billing.seriesKind.invoice')}</option>
              <option value="opening">{t('billing.seriesKind.opening')}</option>
            </Select>
            <Field
              label={t('billing.series.financialYear')}
              required
              type="number"
              min={2000}
              max={2999}
              value={open.financialYear}
              onChange={(e) => setOpen({ ...open, financialYear: e.target.value })}
            />
            <p className="self-end text-sm">{t('billing.series.yearHelp')}</p>
            <div className="sm:col-span-2">
              <Button type="submit" disabled={busy || !open.collectingEntityId || !open.financialYear}>
                {t('billing.series.open')}
              </Button>
            </div>
          </form>
        </Card>
      )}
    </div>
  );
}
