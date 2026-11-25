'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { BillingGate, ErrorNotice, StatusText, keyed, type BillingCtx } from '../../../../components/billing-ui';
import { Button, Card, Field } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import { canOperateRuns, canReadInvoices } from '../../../../lib/billing/access';
import { createAttempt, type Attempt } from '../../../../lib/idempotency';
import { t } from '../../../../lib/i18n';
import { runItemStateKey } from '../../../../lib/billing/reasons';

type Run = ResponseOf<'/api/v1/properties/{propertyId}/invoice-runs', 'get'>['items'][number];

/** BIL-05: invoice runs. A preview posts nothing; the run screen holds the items, the post and the progress. */
export default function RunsPage() {
  return <BillingGate allowed={canReadInvoices}>{(ctx) => <Runs ctx={ctx} />}</BillingGate>;
}

function Runs({ ctx }: { ctx: BillingCtx }) {
  const { propertyId } = ctx;
  const router = useRouter();
  const canRun = canOperateRuns(ctx.roles);
  const [items, setItems] = useState<Run[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [period, setPeriod] = useState('');
  const [attempt] = useState<Attempt>(() => createAttempt());
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const { data, error: err } = await api.GET('/api/v1/properties/{propertyId}/invoice-runs', {
      params: { path: { propertyId }, query: { limit: 50, kind: 'recurring' } },
    });
    if (data) {
      setItems(data.items);
      setError(null);
    } else setError(err);
  }, [propertyId]);
  useEffect(() => void load(), [load]);

  async function preview(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const sent = await keyed(
      attempt,
      (key) =>
        api.POST('/api/v1/properties/{propertyId}/invoice-runs', {
          params: { path: { propertyId }, header: { 'idempotency-key': key } },
          body: period ? { kind: 'recurring', period } : { kind: 'recurring' },
        }),
      period ? { kind: 'recurring', period } : { kind: 'recurring' },
      propertyId,
    );
    setBusy(false);
    if (sent?.data) return router.push(`/app/billing/runs/${sent.data.id}`);
    setError(sent?.error ?? { error: { code: 'NETWORK' } });
  }

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('billing.runs.title')}</h1>
      <p className="text-sm text-slate-600 dark:text-slate-400">{t('billing.runs.help')}</p>
      {error !== null && <ErrorNotice error={error} onReload={() => void load()} />}
      {canRun && (
        <Card title={t('billing.runs.previewTitle')}>
          <form onSubmit={preview} className="grid gap-3 sm:grid-cols-[1fr_auto] sm:items-end">
            <Field
              label={t('billing.runs.period')}
              type="date"
              value={period}
              onChange={(e) => setPeriod(e.target.value)}
            />
            <p className="text-sm sm:col-span-1">{t('billing.runs.periodHelp')}</p>
            <div>
              <Button type="submit" disabled={busy}>
                {t('billing.runs.preview')}
              </Button>
            </div>
          </form>
        </Card>
      )}
      <Card title={t('billing.runs.listTitle')}>
        {!items ? (
          <p aria-busy="true" className="text-sm">
            {t('common.loading')}
          </p>
        ) : items.length === 0 ? (
          <p className="text-sm">{t('billing.runs.empty')}</p>
        ) : (
          <ul className="flex flex-col gap-3">
            {items.map((r) => (
              <li key={r.id} className="rounded-lg border border-slate-200 p-3 text-sm dark:border-slate-800">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Link href={`/app/billing/runs/${r.id}`} className="font-medium underline">
                    {r.periodStart && r.periodEnd ? `${r.periodStart} – ${r.periodEnd}` : t('billing.runs.noPeriod')}
                  </Link>
                  <StatusText label={t(runItemStateKey(r.state))} />
                </div>
                <p className="mt-1">
                  {t('billing.runs.counts', {
                    ready: r.counts.ready,
                    posted: r.counts.posted,
                    exception: r.counts.exception,
                    skipped: r.counts.skipped,
                  })}
                </p>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
