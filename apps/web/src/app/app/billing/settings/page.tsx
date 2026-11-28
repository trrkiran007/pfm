'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { BillingGate, ErrorNotice, type BillingCtx } from '../../../../components/billing-ui';
import { ParkingBillingCard } from '../../../../components/parking-billing-card';
import { Button, Card, Field, Notice, Select } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import { canManageBillingSettings, canReadBilling } from '../../../../lib/billing/access';
import { afterSettingsAnswer } from '../../../../lib/payments/forms';
import { t } from '../../../../lib/i18n';

type Settings = ResponseOf<'/api/v1/properties/{propertyId}/billing-settings', 'get'>;

interface Draft {
  cycle: Settings['cycle'];
  invoiceDay: string;
  dueOffsetDays: string;
  skipVacantUnits: boolean;
  roundOffEnabled: boolean;
  runMode: Settings['runMode'];
  batchSize: string;
  proRataEnabled: boolean;
  parkingIncluded: boolean;
  financialYearStartMonth: string;
  signedLinkSeconds: string;
}

function draftOf(s: Settings): Draft {
  return {
    cycle: s.cycle,
    invoiceDay: String(s.invoiceDay),
    dueOffsetDays: String(s.dueOffsetDays),
    skipVacantUnits: s.skipVacantUnits,
    roundOffEnabled: s.roundOffEnabled,
    runMode: s.runMode,
    batchSize: String(s.batchSize),
    proRataEnabled: s.proRataEnabled,
    parkingIncluded: s.parkingIncluded,
    financialYearStartMonth: String(s.financialYearStartMonth),
    signedLinkSeconds: String(s.signedLinkSeconds),
  };
}

/** Billing settings (BIL-04, BIL-06, BIL-14 flag, PRK-09 flag, ADM-04 year start, OQ-81 defaults). The server validates every range. */
export default function BillingSettingsPage() {
  return <BillingGate allowed={canReadBilling}>{(ctx) => <Settings ctx={ctx} />}</BillingGate>;
}

function Settings({ ctx }: { ctx: BillingCtx }) {
  const { propertyId } = ctx;
  const canEdit = canManageBillingSettings(ctx.roles);
  const [current, setCurrent] = useState<Settings | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const { data, error: err } = await api.GET('/api/v1/properties/{propertyId}/billing-settings', {
      params: { path: { propertyId } },
    });
    if (data) {
      setCurrent(data);
      setDraft(draftOf(data));
      setError(null);
    } else setError(err);
  }, [propertyId]);
  useEffect(() => void load(), [load]);

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!current || !draft) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    const { data, error: err } = await api.PATCH('/api/v1/properties/{propertyId}/billing-settings', {
      params: { path: { propertyId } },
      body: {
        version: current.version,
        cycle: draft.cycle,
        invoiceDay: Number(draft.invoiceDay),
        dueOffsetDays: Number(draft.dueOffsetDays),
        skipVacantUnits: draft.skipVacantUnits,
        roundOffEnabled: draft.roundOffEnabled,
        runMode: draft.runMode,
        batchSize: Number(draft.batchSize),
        proRataEnabled: draft.proRataEnabled,
        parkingIncluded: draft.parkingIncluded,
        financialYearStartMonth: Number(draft.financialYearStartMonth),
        signedLinkSeconds: Number(draft.signedLinkSeconds),
      },
    });
    setBusy(false);
    if (data) {
      setCurrent(data);
      setDraft(draftOf(data));
      setNotice(t('common.saved'));
      return;
    }
    // I5 slice 8 (slice 1 record): billing and payment settings share one version; a 409 reloads this form too.
    if (afterSettingsAnswer(err) === 'refetch-both') {
      await load();
      setNotice(t('payments.settings.reloaded'));
    }
    setError(err);
  }

  if (!draft)
    return error !== null ? (
      <ErrorNotice error={error} onReload={() => void load()} />
    ) : (
      <p aria-busy="true">{t('common.loading')}</p>
    );
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft({ ...draft, [key]: value });
  const num = (key: keyof Draft) => (e: { target: { value: string } }) => set(key, e.target.value as never);
  const bool = (key: keyof Draft) => (e: { target: { checked: boolean } }) => set(key, e.target.checked as never);

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('billing.settings.title')}</h1>
      <p className="text-sm text-slate-600 dark:text-slate-400">{t('billing.settings.help')}</p>
      {notice && <Notice kind="info">{notice}</Notice>}
      {error !== null && <ErrorNotice error={error} onReload={() => void load()} />}
      <ParkingBillingCard propertyId={propertyId} canEdit={canEdit} />
      <Card title={t('billing.settings.cycleTitle')}>
        <form onSubmit={save} className="grid gap-4 sm:grid-cols-2" aria-describedby="billing-settings-help">
          <p id="billing-settings-help" className="text-sm sm:col-span-2">
            {t('billing.settings.versionHelp')}
          </p>
          <Select label={t('billing.settings.cycle')} disabled={!canEdit} value={draft.cycle} onChange={num('cycle')}>
            <option value="monthly">{t('billing.cycle.monthly')}</option>
            <option value="quarterly">{t('billing.cycle.quarterly')}</option>
            <option value="half_yearly">{t('billing.cycle.half_yearly')}</option>
            <option value="yearly">{t('billing.cycle.yearly')}</option>
          </Select>
          <Field
            label={t('billing.settings.invoiceDay')}
            type="number"
            min={1}
            max={28}
            disabled={!canEdit}
            value={draft.invoiceDay}
            onChange={num('invoiceDay')}
          />
          <Field
            label={t('billing.settings.dueOffsetDays')}
            type="number"
            min={0}
            max={90}
            disabled={!canEdit}
            value={draft.dueOffsetDays}
            onChange={num('dueOffsetDays')}
          />
          <Select
            label={t('billing.settings.runMode')}
            disabled={!canEdit}
            value={draft.runMode}
            onChange={num('runMode')}
          >
            <option value="wait_for_approval">{t('billing.settings.runMode.wait_for_approval')}</option>
            <option value="auto_post">{t('billing.settings.runMode.auto_post')}</option>
          </Select>
          <Field
            label={t('billing.settings.batchSize')}
            type="number"
            min={1}
            max={1000}
            disabled={!canEdit}
            value={draft.batchSize}
            onChange={num('batchSize')}
          />
          <Field
            label={t('billing.settings.financialYearStartMonth')}
            type="number"
            min={1}
            max={12}
            disabled={!canEdit}
            value={draft.financialYearStartMonth}
            onChange={num('financialYearStartMonth')}
          />
          <Field
            label={t('billing.settings.signedLinkSeconds')}
            type="number"
            min={60}
            max={900}
            disabled={!canEdit}
            value={draft.signedLinkSeconds}
            onChange={num('signedLinkSeconds')}
          />
          <fieldset className="flex flex-col gap-2 text-sm sm:col-span-2">
            <legend className="font-medium">{t('billing.settings.flags')}</legend>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                disabled={!canEdit}
                checked={draft.skipVacantUnits}
                onChange={bool('skipVacantUnits')}
              />
              {t('billing.settings.skipVacantUnits')}
            </label>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                disabled={!canEdit}
                checked={draft.roundOffEnabled}
                onChange={bool('roundOffEnabled')}
              />
              {t('billing.settings.roundOffEnabled')}
            </label>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                disabled={!canEdit}
                checked={draft.parkingIncluded}
                onChange={bool('parkingIncluded')}
              />
              {t('billing.settings.parkingIncluded')}
            </label>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                disabled={!canEdit}
                checked={draft.proRataEnabled}
                onChange={bool('proRataEnabled')}
              />
              {t('billing.settings.proRataEnabled')}
            </label>
          </fieldset>
          {canEdit && (
            <div className="sm:col-span-2">
              <Button type="submit" disabled={busy}>
                {t('common.save')}
              </Button>
            </div>
          )}
        </form>
      </Card>
    </div>
  );
}
