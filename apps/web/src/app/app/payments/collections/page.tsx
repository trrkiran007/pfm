'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { BillingGate, type BillingCtx } from '../../../../components/billing-ui';
import { EnumBadge, PageStates, ScrollRegion, SignedMoney } from '../../../../components/payments-ui';
import { DayFeeLine } from '../../../../components/payments-p1-ui';
import { Button, Card, Field, Notice } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import { isIsoDay } from '../../../../lib/billing/query';
import { todayIn } from '../../../../lib/format';
import { canReadCollections, recordsCashOnly } from '../../../../lib/payments/access';
import { collectorLabel, enumLabel } from '../../../../lib/payments/labels';
import { itemState, listState } from '../../../../lib/payments/view-state';
import { t } from '../../../../lib/i18n';

type Daily = ResponseOf<'/api/v1/properties/{propertyId}/collections/daily', 'get'>;
type Figures = Daily['totals'];

/**
 * PAY-10 / OQ-99 / OQ-167 to OQ-171: the daily collection summary for cash handover, as the server computed it (every figure is
 * the server's). Cheques received on the day are shown apart as subject to realisation (inside collected); reversals and
 * bounces are negative lines of the day they posted; payments waiting for confirmation at the day's end are listed, never
 * counted. Front desk sees its own collections only (OQ-168).
 */
export default function CollectionsPage() {
  return <BillingGate allowed={canReadCollections}>{(ctx) => <Collections ctx={ctx} />}</BillingGate>;
}

function Collections({ ctx }: { ctx: BillingCtx }) {
  const { propertyId } = ctx;
  const [date, setDate] = useState(todayIn(ctx.timezone));
  const [applied, setApplied] = useState(date);
  const [daily, setDaily] = useState<Daily | null>(null);
  const [error, setError] = useState<unknown>(null);

  const load = useCallback(async () => {
    setDaily(null);
    setError(null);
    const res = await api
      .GET('/api/v1/properties/{propertyId}/collections/daily', {
        params: { path: { propertyId }, query: { date: applied } },
      })
      .catch(() => null);
    if (res?.data) setDaily(res.data);
    else setError(res?.error ?? { error: { code: 'NETWORK' } });
  }, [propertyId, applied]);
  useEffect(() => void load(), [load]);

  function apply(e: FormEvent) {
    e.preventDefault();
    if (isIsoDay(date)) setApplied(date);
  }

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('payments.collections.title')}</h1>
      {recordsCashOnly(ctx.roles) && <Notice kind="info">{t('payments.collections.ownOnly')}</Notice>}
      <Card title={t('payments.collections.day')}>
        <form onSubmit={apply} className="flex flex-wrap items-end gap-3">
          <Field
            label={t('payments.collections.date')}
            type="date"
            value={date}
            onChange={(e) => setDate(e.target.value)}
          />
          <Button type="submit">{t('payments.collections.show')}</Button>
        </form>
      </Card>
      <PageStates state={itemState(daily, error)} error={error} onReload={() => void load()} />
      {daily && <Summary daily={daily} propertyId={ctx.propertyId} />}
    </div>
  );
}

const FIGURES = ['collected', 'subjectToRealisation', 'reversed', 'pending'] as const;

function FigureCells({ f, currency }: { f: Figures; currency: string }) {
  return (
    <>
      {FIGURES.map((k) => (
        <td key={k} className="py-1 text-right">
          <SignedMoney minor={f[k].amountMinor} currency={currency} /> ({f[k].count})
        </td>
      ))}
      <td className="py-1 text-right font-medium">
        <SignedMoney minor={f.netMinor} currency={currency} />
      </td>
    </>
  );
}

function FigureHead({ first }: { first: string }) {
  return (
    <thead>
      <tr className="border-b border-slate-200 dark:border-slate-800">
        <th scope="col" className="py-1">
          {first}
        </th>
        {FIGURES.map((k) => (
          <th key={k} scope="col" className="py-1 text-right">
            {t(`payments.collections.figure.${k}`)}
          </th>
        ))}
        <th scope="col" className="py-1 text-right">
          {t('payments.collections.figure.net')}
        </th>
      </tr>
    </thead>
  );
}

function Summary({ daily, propertyId }: { daily: Daily; propertyId: string }) {
  const c = daily.currency;
  return (
    <>
      <Card title={`${t('payments.collections.totals')} · ${daily.date}`}>
        <p className="mb-2 text-sm">{t('payments.collections.help')}</p>
        <dl className="grid gap-1 text-sm sm:grid-cols-2">
          <dt>{t('payments.collections.figure.collected')}</dt>
          <dd>
            <SignedMoney minor={daily.totals.collected.amountMinor} currency={c} /> ({daily.totals.collected.count})
          </dd>
          <dt>{t('payments.collections.figure.subjectToRealisation')}</dt>
          <dd>
            <SignedMoney minor={daily.totals.subjectToRealisation.amountMinor} currency={c} /> (
            {daily.totals.subjectToRealisation.count})
          </dd>
          <dt>{t('payments.collections.figure.reversed')}</dt>
          <dd>
            <SignedMoney minor={daily.totals.reversed.amountMinor} currency={c} /> ({daily.totals.reversed.count})
          </dd>
          <dt className="font-medium">{t('payments.collections.figure.net')}</dt>
          <dd className="font-medium">
            <SignedMoney minor={daily.totals.netMinor} currency={c} />
          </dd>
          <dt>{t('payments.collections.figure.pending')}</dt>
          <dd>
            <SignedMoney minor={daily.totals.pending.amountMinor} currency={c} /> ({daily.totals.pending.count})
          </dd>
        </dl>
        {/* I5 slice 9 (PAY-09, OQ-08, flag pay.convenience_fee): the day's fees, their own line outside collected. */}
        <DayFeeLine propertyId={propertyId} date={daily.date} />
      </Card>
      <Card title={t('payments.collections.byMode')}>
        <ScrollRegion label={t('payments.collections.byMode')}>
          <table className="w-full text-left text-sm">
            <caption className="sr-only">{t('payments.collections.byMode')}</caption>
            <FigureHead first={t('payments.field.mode')} />
            <tbody>
              {daily.byMode.map((m) => (
                <tr key={m.mode} className="border-b border-slate-100 dark:border-slate-900">
                  <th scope="row" className="py-1 font-normal">
                    {enumLabel('payments.mode', m.mode)}
                  </th>
                  <FigureCells f={m} currency={c} />
                </tr>
              ))}
            </tbody>
          </table>
        </ScrollRegion>
      </Card>
      <Card title={t('payments.collections.byCollector')}>
        <PageStates state={listState(daily.byCollector, null)} error={null} empty={t('payments.collections.none')} />
        {daily.byCollector.length > 0 && (
          <ScrollRegion label={t('payments.collections.byCollector')}>
            <table className="w-full text-left text-sm">
              <caption className="sr-only">{t('payments.collections.byCollector')}</caption>
              <FigureHead first={t('payments.collections.collectorHead')} />
              <tbody>
                {daily.byCollector.map((r, i) => (
                  <tr key={i} className="border-b border-slate-100 dark:border-slate-900">
                    <th scope="row" className="py-1 font-normal">
                      {collectorLabel(r.collector)}
                    </th>
                    <FigureCells f={r} currency={c} />
                  </tr>
                ))}
              </tbody>
            </table>
          </ScrollRegion>
        )}
      </Card>
      <Card title={t('payments.collections.cells')}>
        <PageStates state={listState(daily.cells, null)} error={null} empty={t('payments.collections.none')} />
        {daily.cells.length > 0 && (
          <ScrollRegion label={t('payments.collections.cells')}>
            <table className="w-full text-left text-sm">
              <caption className="sr-only">{t('payments.collections.cells')}</caption>
              <FigureHead first={t('payments.collections.cellHead')} />
              <tbody>
                {daily.cells.map((r, i) => (
                  <tr key={i} className="border-b border-slate-100 dark:border-slate-900">
                    <th scope="row" className="py-1 font-normal">
                      {enumLabel('payments.mode', r.mode)} · {collectorLabel(r.collector)}
                    </th>
                    <FigureCells f={r} currency={c} />
                  </tr>
                ))}
              </tbody>
            </table>
          </ScrollRegion>
        )}
      </Card>
      <Card title={t('payments.collections.reversals')}>
        <PageStates
          state={listState(daily.reversals, null)}
          error={null}
          empty={t('payments.collections.noReversals')}
        />
        <ul className="flex flex-col gap-1 text-sm">
          {daily.reversals.map((r) => (
            <li key={`${r.paymentId}:${r.cause}`} className="flex flex-wrap items-center gap-2">
              <EnumBadge prefix="payments.collections.cause" value={r.cause} />
              <span>{enumLabel('payments.mode', r.mode)}</span>
              <span>{collectorLabel(r.collector)}</span>
              <SignedMoney minor={r.amountMinor} currency={c} />
            </li>
          ))}
        </ul>
      </Card>
      <Card title={t('payments.collections.pending')}>
        <p className="mb-2 text-sm">{t('payments.collections.pendingHelp')}</p>
        <PageStates state={listState(daily.pending, null)} error={null} empty={t('payments.collections.noPending')} />
        <ul className="flex flex-col gap-1 text-sm">
          {daily.pending.map((r) => (
            <li key={r.paymentId} className="flex flex-wrap items-center gap-2">
              <span>{enumLabel('payments.mode', r.mode)}</span>
              <span>{collectorLabel(r.collector)}</span>
              <SignedMoney minor={r.amountMinor} currency={c} />
            </li>
          ))}
        </ul>
      </Card>
    </>
  );
}
