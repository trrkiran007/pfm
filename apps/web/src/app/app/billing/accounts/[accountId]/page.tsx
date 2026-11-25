'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { BillingGate, ErrorNotice, Money, keyed, type BillingCtx } from '../../../../../components/billing-ui';
import { Button, Card, Field, Notice } from '../../../../../components/ui';
import { api } from '../../../../../lib/api';
import { canOperateRuns, canReadInvoices } from '../../../../../lib/billing/access';
import { defaultStatementRange } from '../../../../../lib/billing/forms';
import { statementQuery } from '../../../../../lib/billing/query';
import { exportPollDue, exportPollRetry, exportPollStep } from '../../../../../lib/billing/progress';
import { useAccountLabels } from '../../../../../lib/billing/labels';
import { createAttempt, type Attempt } from '../../../../../lib/idempotency';
import { t } from '../../../../../lib/i18n';
import { todayIn } from '../../../../../lib/format';

type Account = ResponseOf<'/api/v1/properties/{propertyId}/accounts/{accountId}', 'get'>;
type Statement = ResponseOf<'/api/v1/properties/{propertyId}/accounts/{accountId}/statement', 'get'>;
type Export = ResponseOf<'/api/v1/properties/{propertyId}/accounts/{accountId}/statement-exports', 'post'>;

const EXPORT_INTERVAL_MS = 2000;

/** BIL-13: one account's statement for a range, on screen and as a PDF rendered in the background. */
export default function AccountDetailPage() {
  return <BillingGate allowed={canReadInvoices}>{(ctx) => <AccountDetail ctx={ctx} />}</BillingGate>;
}

function AccountDetail({ ctx }: { ctx: BillingCtx }) {
  const { propertyId } = ctx;
  const { accountId } = useParams<{ accountId: string }>();
  const labels = useAccountLabels(propertyId);
  const canExport = canOperateRuns(ctx.roles);
  const initial = defaultStatementRange(todayIn(ctx.timezone));
  const [account, setAccount] = useState<Account | null>(null);
  const [range, setRange] = useState(initial);
  const [statement, setStatement] = useState<Statement | null>(null);
  const [exported, setExported] = useState<Export | null>(null);
  const [exportAttempts, setExportAttempts] = useState(0);
  const [formError, setFormError] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [attempt, setAttempt] = useState<Attempt>(() => createAttempt());
  const [busy, setBusy] = useState(false);
  const attempts = useRef(0);

  useEffect(() => {
    void api
      .GET('/api/v1/properties/{propertyId}/accounts/{accountId}', { params: { path: { propertyId, accountId } } })
      .then(({ data, error: err }) => (data ? setAccount(data) : setError(err)));
  }, [propertyId, accountId]);

  async function show(e?: FormEvent) {
    e?.preventDefault();
    const query = statementQuery(range.from, range.to);
    if (!query) return setFormError(t('billing.statement.rangeInvalid'));
    setFormError(null);
    setBusy(true);
    const { data, error: err } = await api.GET('/api/v1/properties/{propertyId}/accounts/{accountId}/statement', {
      params: { path: { propertyId, accountId }, query },
    });
    setBusy(false);
    if (data) {
      setStatement(data);
      setError(null);
    } else setError(err);
  }

  /** BIL-13: request the PDF, then poll the export until it is rendered (or the attempt limit). */
  async function requestPdf() {
    const query = statementQuery(range.from, range.to);
    if (!query) return setFormError(t('billing.statement.rangeInvalid'));
    setBusy(true);
    setFormError(null);
    const sent = await keyed(
      attempt,
      (key) =>
        api.POST('/api/v1/properties/{propertyId}/accounts/{accountId}/statement-exports', {
          params: { path: { propertyId, accountId }, header: { 'idempotency-key': key } },
          body: query,
        }),
      query,
      `${propertyId}/${accountId}`,
    );
    setBusy(false);
    if (!sent?.data) return setError(sent?.error ?? { error: { code: 'NETWORK' } });
    setAttempt(createAttempt());
    setExported(sent.data);
    attempts.current = 0;
    setExportAttempts(0);
  }

  const [pollRound, setPollRound] = useState(0);
  const pollFailures = useRef(0);
  useEffect(() => {
    // m-g: past the attempt limit nothing more is scheduled; the screen already says the export is still rendering.
    if (!exported || !exportPollDue(exported.state, attempts.current)) return;
    // m2: a poll with no data or a rejected one is retried within the bound, then the screen shows its error.
    const onFailure = () => {
      const step = exportPollRetry(pollFailures.current);
      pollFailures.current = step.failures;
      if (step.retry) setPollRound((n) => n + 1);
      else setFormError(t('billing.statement.pollFailed'));
    };
    const timer = setTimeout(() => {
      attempts.current += 1;
      setExportAttempts(attempts.current);
      void api
        .GET('/api/v1/properties/{propertyId}/accounts/{accountId}/statement-exports/{exportId}', {
          params: { path: { propertyId, accountId, exportId: exported.id } },
        })
        .then(
          ({ data }) => {
            if (!data) return onFailure();
            pollFailures.current = 0;
            setExported(data);
            const step = exportPollStep(data.state, attempts.current);
            if (!step.poll && data.state !== 'rendered') setFormError(t('billing.statement.stillRendering'));
          },
          () => onFailure(),
        );
    }, EXPORT_INTERVAL_MS);
    return () => clearTimeout(timer);
  }, [exported, exportAttempts, propertyId, accountId, pollRound]);

  if (!account) {
    return error !== null ? <ErrorNotice error={error} /> : <p aria-busy="true">{t('common.loading')}</p>;
  }

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{labels.ofAccount(account)}</h1>
      <p className="text-sm">
        <Link className="underline" href="/app/billing/accounts">
          {t('billing.account.back')}
        </Link>
      </p>
      <p className="text-sm">
        {t('billing.account.balance')}: <Money minor={account.balanceMinor} currency={account.currency} /> ·{' '}
        {t('billing.account.advance')}: <Money minor={account.advanceBalanceMinor} currency={account.currency} />
      </p>
      {formError && <Notice kind="error">{formError}</Notice>}
      {error !== null && <ErrorNotice error={error} onReload={() => void show()} />}
      <Card title={t('billing.statement.range')}>
        <form onSubmit={show} className="grid gap-3 sm:grid-cols-3 sm:items-end">
          <Field
            label={t('billing.statement.from')}
            type="date"
            required
            value={range.from}
            onChange={(e) => setRange({ ...range, from: e.target.value })}
          />
          <Field
            label={t('billing.statement.to')}
            type="date"
            required
            value={range.to}
            onChange={(e) => setRange({ ...range, to: e.target.value })}
          />
          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={busy}>
              {t('billing.statement.show')}
            </Button>
            {canExport && (
              <Button type="button" variant="secondary" disabled={busy} onClick={() => void requestPdf()}>
                {t('billing.statement.exportPdf')}
              </Button>
            )}
          </div>
        </form>
        {exported && (
          <div className="mt-3 text-sm">
            {exported.state === 'rendered' && exported.url ? (
              <p>
                <a className="underline" href={exported.url} target="_blank" rel="noopener noreferrer">
                  {t('billing.statement.download')}
                </a>
                {exported.urlExpiresAt && (
                  <span> · {t('billing.statement.expires', { at: exported.urlExpiresAt })}</span>
                )}
              </p>
            ) : (
              <p aria-live="polite">{t('billing.statement.rendering')}</p>
            )}
          </div>
        )}
      </Card>
      {statement && (
        <Card title={t('billing.statement.title')}>
          <div className="flex flex-col gap-3 text-sm">
            <p>
              {t('billing.statement.opening')}:{' '}
              <Money minor={statement.opening.balanceMinor} currency={statement.currency} /> ·{' '}
              {t('billing.statement.openingAdvance')}:{' '}
              <Money minor={statement.opening.advanceMinor} currency={statement.currency} />
            </p>
            {statement.lines.length === 0 ? (
              <p>{t('billing.statement.noLines')}</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-slate-800">
                      <th scope="col" className="py-1">
                        {t('billing.statement.date')}
                      </th>
                      <th scope="col" className="py-1">
                        {t('billing.statement.entry')}
                      </th>
                      <th scope="col" className="py-1 text-right">
                        {t('billing.statement.delta')}
                      </th>
                      <th scope="col" className="py-1 text-right">
                        {t('billing.statement.running')}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {statement.lines.map((line) => (
                      <tr key={line.seq} className="border-b border-slate-100 dark:border-slate-900">
                        <td className="py-1">{line.businessDate}</td>
                        <td className="py-1">{t(`billing.statement.entryType.${line.entryType}`)}</td>
                        <td className="py-1 text-right">
                          <Money minor={line.balanceDeltaMinor} currency={statement.currency} />
                        </td>
                        <td className="py-1 text-right">
                          <Money minor={line.runningBalanceMinor} currency={statement.currency} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <p>
              {t('billing.statement.closing')}:{' '}
              <Money minor={statement.closing.balanceMinor} currency={statement.currency} /> ·{' '}
              {t('billing.statement.closingAdvance')}:{' '}
              <Money minor={statement.closing.advanceMinor} currency={statement.currency} />
            </p>
          </div>
        </Card>
      )}
    </div>
  );
}
