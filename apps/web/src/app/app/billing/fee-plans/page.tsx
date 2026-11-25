'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { FeePlanLinesEditor, useCatalogueOptions } from '../../../../components/fee-plan-lines';
import { BillingGate, ErrorNotice, StatusText, type BillingCtx } from '../../../../components/billing-ui';
import { Button, Card, Field, Notice, Select } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import { canManageCatalogue, canReadBilling } from '../../../../lib/billing/access';
import { blankLineDraft, buildPlanLines, type LineDraft } from '../../../../lib/billing/fee-plan-rows';
import { t } from '../../../../lib/i18n';

type Plan = ResponseOf<'/api/v1/properties/{propertyId}/fee-plans', 'get'>['items'][number];
type Cycle = 'monthly' | 'quarterly' | 'half_yearly' | 'yearly';

/** BIL-02, BIL-04: fee plans (fixed, per area and per unit type lines). A plan's cycle must match the property cycle to bill. */
export default function FeePlansPage() {
  return <BillingGate allowed={canReadBilling}>{(ctx) => <Plans ctx={ctx} />}</BillingGate>;
}

function Plans({ ctx }: { ctx: BillingCtx }) {
  const { propertyId } = ctx;
  const canEdit = canManageCatalogue(ctx.roles);
  const { heads, unitTypes } = useCatalogueOptions(propertyId);
  const [items, setItems] = useState<Plan[] | null>(null);
  const [cycle, setCycle] = useState<Cycle | ''>('');
  const [error, setError] = useState<unknown>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [newCycle, setNewCycle] = useState<Cycle>('monthly');
  const [drafts, setDrafts] = useState<LineDraft[]>([blankLineDraft()]);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const { data, error: err } = await api.GET('/api/v1/properties/{propertyId}/fee-plans', {
      params: { path: { propertyId }, query: { limit: 200, ...(cycle ? { cycle } : {}) } },
    });
    if (data) {
      setItems(data.items);
      setError(null);
    } else setError(err);
  }, [propertyId, cycle]);
  useEffect(() => void load(), [load]);

  async function create(e: FormEvent) {
    e.preventDefault();
    setFormError(null);
    setNotice(null);
    const built = buildPlanLines(drafts);
    if (!built.ok) return setFormError(t(built.messageKey));
    setBusy(true);
    const { data, error: err } = await api.POST('/api/v1/properties/{propertyId}/fee-plans', {
      params: { path: { propertyId } },
      body: { name: name.trim(), cycle: newCycle, lines: built.lines },
    });
    setBusy(false);
    if (data) {
      setName('');
      setDrafts([blankLineDraft()]);
      setNotice(t('billing.plan.saved'));
      await load();
    } else setError(err);
  }

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('billing.plan.title')}</h1>
      <p className="text-sm text-slate-600 dark:text-slate-400">{t('billing.plan.help')}</p>
      <nav aria-label={t('billing.catalogueNav')} className="flex flex-wrap gap-3 text-sm">
        <Link className="underline" href="/app/billing/charge-heads">
          {t('billing.head.title')}
        </Link>
        <Link className="underline" href="/app/billing/assignments">
          {t('billing.assignment.title')}
        </Link>
      </nav>
      {notice && <Notice kind="info">{notice}</Notice>}
      {formError && <Notice kind="error">{formError}</Notice>}
      {error !== null && <ErrorNotice error={error} onReload={() => void load()} />}
      <Card
        title={t('billing.plan.listTitle')}
        actions={
          <Select
            label={t('billing.plan.filterCycle')}
            value={cycle}
            onChange={(e) => setCycle(e.target.value as Cycle | '')}
          >
            <option value="">{t('billing.all')}</option>
            <option value="monthly">{t('billing.cycle.monthly')}</option>
            <option value="quarterly">{t('billing.cycle.quarterly')}</option>
            <option value="half_yearly">{t('billing.cycle.half_yearly')}</option>
            <option value="yearly">{t('billing.cycle.yearly')}</option>
          </Select>
        }
      >
        {!items ? (
          <p aria-busy="true" className="text-sm">
            {t('common.loading')}
          </p>
        ) : items.length === 0 ? (
          <p className="text-sm">{t('billing.plan.empty')}</p>
        ) : (
          <ul className="flex flex-col gap-3">
            {items.map((p) => (
              <li
                key={p.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 p-3 dark:border-slate-800"
              >
                <div className="text-sm">
                  <Link href={`/app/billing/fee-plans/${p.id}`} className="font-medium underline">
                    {p.name}
                  </Link>
                  <p>
                    {t(`billing.cycle.${p.cycle}`)} · v{p.version}
                  </p>
                </div>
                {!p.cycleMatchesProperty && <StatusText label={t('billing.plan.cycleMismatch')} />}
              </li>
            ))}
          </ul>
        )}
      </Card>
      {canEdit && (
        <Card title={t('billing.plan.new')}>
          <form onSubmit={create} className="flex flex-col gap-4">
            <div className="grid gap-3 sm:grid-cols-2">
              <Field
                label={t('billing.plan.name')}
                required
                maxLength={100}
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
              <Select
                label={t('billing.plan.cycleLabel')}
                value={newCycle}
                onChange={(e) => setNewCycle(e.target.value as Cycle)}
              >
                <option value="monthly">{t('billing.cycle.monthly')}</option>
                <option value="quarterly">{t('billing.cycle.quarterly')}</option>
                <option value="half_yearly">{t('billing.cycle.half_yearly')}</option>
                <option value="yearly">{t('billing.cycle.yearly')}</option>
              </Select>
            </div>
            <FeePlanLinesEditor
              drafts={drafts}
              onChange={setDrafts}
              chargeHeads={heads}
              unitTypes={unitTypes}
              disabled={busy}
            />
            <div>
              <Button type="submit" disabled={busy}>
                {t('billing.plan.create')}
              </Button>
            </div>
          </form>
        </Card>
      )}
    </div>
  );
}
