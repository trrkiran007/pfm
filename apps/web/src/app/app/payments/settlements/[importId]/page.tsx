'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { BillingGate, Money, type BillingCtx } from '../../../../../components/billing-ui';
import { EnumBadge, PageStates, ScrollRegion, SignedMoney, usePagedList } from '../../../../../components/payments-ui';
import { Card, Notice, Select } from '../../../../../components/ui';
import { api } from '../../../../../lib/api';
import { canReadPayments } from '../../../../../lib/payments/access';
import { isFeatureOff, isFlaggedOutcome } from '../../../../../lib/payments/p1';
import { itemState } from '../../../../../lib/payments/view-state';
import { t } from '../../../../../lib/i18n';

type Import = ResponseOf<'/api/v1/properties/{propertyId}/settlements/imports/{importId}', 'get'>;
type Line = ResponseOf<'/api/v1/properties/{propertyId}/settlements/imports/{importId}/lines', 'get'>['items'][number];
type Outcome = Line['outcome'];

// I5 slice 9 fix (R6, R7): awaiting_settlement (not flagged) and non_payment_entry (flagged) appended.
const OUTCOMES: readonly Outcome[] = [
  'matched',
  'amount_mismatch',
  'unknown',
  'missing',
  'duplicate_line',
  'ignored',
  'awaiting_settlement',
  'non_payment_entry',
];

/**
 * PAY-11 / NFR-13 (I5 slice 9, P1 behind pay.settlement_import): one settlement import with the count of each outcome and its
 * lines in order (the file's lines, then our payments it did not name); the flagged outcomes are marked for review. Nothing here
 * changes a payment.
 */
export default function SettlementImportPage() {
  return <BillingGate allowed={canReadPayments}>{(ctx) => <ImportDetail ctx={ctx} />}</BillingGate>;
}

function ImportDetail({ ctx }: { ctx: BillingCtx }) {
  const { propertyId } = ctx;
  const { importId } = useParams<{ importId: string }>();
  const [item, setItem] = useState<Import | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [outcome, setOutcome] = useState<Outcome | ''>('');
  const load = useCallback(async () => {
    const res = await api
      .GET('/api/v1/properties/{propertyId}/settlements/imports/{importId}', {
        params: { path: { propertyId, importId } },
      })
      .catch(() => null);
    if (res?.data) {
      setItem(res.data);
      setError(null);
    } else setError(res?.error ?? { error: { code: 'NETWORK' } });
  }, [propertyId, importId]);
  useEffect(() => void load(), [load]);
  const fetchPage = useCallback(
    (cursor: string | undefined) =>
      api.GET('/api/v1/properties/{propertyId}/settlements/imports/{importId}/lines', {
        params: {
          path: { propertyId, importId },
          query: { limit: 100, ...(cursor ? { cursor } : {}), ...(outcome ? { outcome } : {}) },
        },
      }),
    [propertyId, importId, outcome],
  );
  const lines = usePagedList<Line>(fetchPage);

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('payments.settlements.detailTitle')}</h1>
      <p className="text-sm">
        <Link className="underline" href="/app/payments/settlements">
          {t('payments.settlements.back')}
        </Link>
      </p>
      {isFeatureOff(error) ? (
        <Notice kind="info">{t('payments.settlements.disabled')}</Notice>
      ) : (
        <>
          <Card title={t('payments.settlements.summary')}>
            <PageStates state={itemState(item, error)} error={error} onReload={() => void load()} />
            {item && (
              <dl className="grid gap-1 text-sm sm:grid-cols-2">
                <dt>{t('payments.settlements.period')}</dt>
                <dd>
                  {item.periodFrom} – {item.periodTo}
                </dd>
                <dt>{t('payments.settlements.lag')}</dt>
                <dd>{t('payments.settlements.lagDays', { days: item.settlementLagDays })}</dd>
                <dt>{t('payments.settlements.lines')}</dt>
                <dd>{item.lineCount}</dd>
                {OUTCOMES.map((o) => (
                  <div key={o} className="contents">
                    <dt>{t(`payments.settlements.outcome.${o}`)}</dt>
                    <dd>{item.counts[o]}</dd>
                  </div>
                ))}
                <dt>{t('payments.settlements.flagged')}</dt>
                <dd>{item.flagged}</dd>
              </dl>
            )}
            {item && item.flagged > 0 && <Notice kind="info">{t('payments.settlements.flaggedHelp')}</Notice>}
          </Card>
          <Card title={t('payments.settlements.linesTitle')}>
            <div className="mb-3 max-w-xs">
              <Select
                label={t('payments.settlements.filter')}
                value={outcome}
                onChange={(e) => setOutcome(e.target.value as Outcome | '')}
              >
                <option value="">{t('billing.all')}</option>
                {OUTCOMES.map((o) => (
                  <option key={o} value={o}>
                    {t(`payments.settlements.outcome.${o}`)}
                  </option>
                ))}
              </Select>
            </div>
            <PageStates
              state={lines.state}
              error={lines.error}
              onReload={lines.reload}
              empty={t('payments.settlements.noLines')}
            />
            {lines.items && lines.items.length > 0 && (
              <ScrollRegion label={t('payments.settlements.linesTable')}>
                <table className="w-full text-left text-sm">
                  <thead>
                    <tr>
                      <th scope="col">{t('payments.settlements.position')}</th>
                      <th scope="col">{t('payments.settlements.outcomeCol')}</th>
                      <th scope="col">{t('payments.settlements.gatewayPayment')}</th>
                      <th scope="col">{t('payments.settlements.reported')}</th>
                      <th scope="col">{t('payments.settlements.expected')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {lines.items.map((l) => (
                      <tr key={l.position}>
                        <td>{l.lineNo ?? '—'}</td>
                        <td>
                          <EnumBadge prefix="payments.settlements.outcome" value={l.outcome} />
                          {isFlaggedOutcome(l.outcome) && <span> {t('payments.settlements.review')}</span>}
                        </td>
                        <td>
                          {l.paymentId ? (
                            <Link className="underline" href={`/app/payments/${l.paymentId}`}>
                              {l.gatewayPaymentId ?? l.paymentId}
                            </Link>
                          ) : (
                            (l.gatewayPaymentId ?? '—')
                          )}
                        </td>
                        <td>
                          {l.reportedMinor === null ? '—' : <SignedMoney minor={l.reportedMinor} currency="INR" />}
                        </td>
                        <td>{l.expectedMinor === null ? '—' : <Money minor={l.expectedMinor} currency="INR" />}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </ScrollRegion>
            )}
            {lines.more}
          </Card>
        </>
      )}
    </div>
  );
}
