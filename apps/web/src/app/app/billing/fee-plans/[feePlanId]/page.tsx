'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { FeePlanLinesEditor, useCatalogueOptions } from '../../../../../components/fee-plan-lines';
import { BillingGate, ErrorNotice, Money, type BillingCtx } from '../../../../../components/billing-ui';
import { Button, Card, Field, Notice, Select } from '../../../../../components/ui';
import { api } from '../../../../../lib/api';
import { canManageCatalogue, canReadBilling } from '../../../../../lib/billing/access';
import { buildPlanLines, draftsFromLines, type LineDraft } from '../../../../../lib/billing/fee-plan-rows';
import { t } from '../../../../../lib/i18n';

type Plan = ResponseOf<'/api/v1/properties/{propertyId}/fee-plans/{feePlanId}', 'get'>;
type Cycle = 'monthly' | 'quarterly' | 'half_yearly' | 'yearly';

/** BIL-02 / BIL-04: one fee plan. Changing lines replaces the whole set; the version guards against a concurrent edit. */
export default function FeePlanDetailPage() {
  return <BillingGate allowed={canReadBilling}>{(ctx) => <Detail ctx={ctx} />}</BillingGate>;
}

function Detail({ ctx }: { ctx: BillingCtx }) {
  const { propertyId } = ctx;
  const { feePlanId } = useParams<{ feePlanId: string }>();
  const canEdit = canManageCatalogue(ctx.roles);
  const { heads, unitTypes } = useCatalogueOptions(propertyId);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [cycle, setCycle] = useState<Cycle>('monthly');
  const [drafts, setDrafts] = useState<LineDraft[]>([]);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const { data, error: err } = await api.GET('/api/v1/properties/{propertyId}/fee-plans/{feePlanId}', {
      params: { path: { propertyId, feePlanId }, query: { include: 'lines' } },
    });
    if (data) {
      setPlan(data);
      setName(data.name);
      setCycle(data.cycle);
      setDrafts(draftsFromLines(data.lines ?? []));
      setError(null);
    } else setError(err);
  }, [propertyId, feePlanId]);
  useEffect(() => void load(), [load]);

  const headName = (id: string) => heads.find((h) => h.id === id)?.name ?? t('billing.none');

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!plan) return;
    setFormError(null);
    setNotice(null);
    const built = buildPlanLines(drafts);
    if (!built.ok) return setFormError(t(built.messageKey));
    setBusy(true);
    const { data, error: err } = await api.PATCH('/api/v1/properties/{propertyId}/fee-plans/{feePlanId}', {
      params: { path: { propertyId, feePlanId: plan.id } },
      body: { version: plan.version, name: name.trim(), cycle, lines: built.lines },
    });
    setBusy(false);
    if (data) {
      setNotice(t('billing.plan.saved'));
      await load();
    } else setError(err);
  }

  if (!plan) {
    return error !== null ? (
      <ErrorNotice error={error} onReload={() => void load()} />
    ) : (
      <p aria-busy="true">{t('common.loading')}</p>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{plan.name}</h1>
      <p className="text-sm">
        <Link className="underline" href="/app/billing/fee-plans">
          {t('billing.plan.back')}
        </Link>
      </p>
      {!plan.cycleMatchesProperty && <Notice kind="info">{t('billing.plan.cycleMismatchHelp')}</Notice>}
      {notice && <Notice kind="info">{notice}</Notice>}
      {formError && <Notice kind="error">{formError}</Notice>}
      {error !== null && <ErrorNotice error={error} onReload={() => void load()} />}
      <Card title={t('billing.plan.linesTitle')}>
        {(plan.lines ?? []).length === 0 ? (
          <p className="text-sm">{t('billing.plan.noLines')}</p>
        ) : (
          <ul className="flex flex-col gap-2 text-sm">
            {(plan.lines ?? []).map((line) => (
              <li key={line.id}>
                {t(`billing.plan.kind.${line.kind}`)} · {headName(line.chargeHeadId)} ·{' '}
                {line.kind === 'per_area' && line.ratePerUnitMinor !== null ? (
                  <>
                    <Money minor={line.ratePerUnitMinor} currency={line.currency} /> / {line.rateUom}
                  </>
                ) : (
                  line.amountMinor !== null && <Money minor={line.amountMinor} currency={line.currency} />
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>
      {canEdit && (
        <Card title={t('billing.plan.edit')}>
          <form onSubmit={save} className="flex flex-col gap-4">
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
                value={cycle}
                onChange={(e) => setCycle(e.target.value as Cycle)}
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
                {t('common.save')}
              </Button>
            </div>
          </form>
        </Card>
      )}
    </div>
  );
}
