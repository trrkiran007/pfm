'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import {
  BillingGate,
  ErrorNotice,
  LoadMore,
  Money,
  StatusText,
  keyed,
  type BillingCtx,
} from '../../../../../components/billing-ui';
import { Button, Card, Notice, Select } from '../../../../../components/ui';
import { api } from '../../../../../lib/api';
import { canOperateRuns, canReadInvoices } from '../../../../../lib/billing/access';
import {
  pollAfterFailure,
  pollStep,
  progressCounts,
  runStalled,
  STALL_AFTER_UNCHANGED_POLLS,
  type RunSnapshot,
} from '../../../../../lib/billing/progress';
import {
  RUN_EXCEPTION_CODES,
  RUN_SKIP_CODES,
  RUN_POSTER_CODES,
  runItemReasonKey,
  runItemStateKey,
  runWarningKey,
} from '../../../../../lib/billing/reasons';
import { answerOrNull } from '../../../../../lib/billing/no-answer';
import { errorMessageKey } from '../../../../../lib/errors';
import { createAttempt, type Attempt } from '../../../../../lib/idempotency';
import { t } from '../../../../../lib/i18n';

type Run = ResponseOf<'/api/v1/properties/{propertyId}/invoice-runs/{runId}', 'get'>;
type Item = ResponseOf<'/api/v1/properties/{propertyId}/invoice-runs/{runId}/items', 'get'>['items'][number];

const POLL_MS = 2000;
const ALL_CODES = [...RUN_EXCEPTION_CODES, ...RUN_SKIP_CODES, ...RUN_POSTER_CODES];

function snapshotOf(run: Run): RunSnapshot {
  return { state: run.state, version: run.version, counts: run.counts };
}

/** BIL-05: one run. Items with their reason codes, post, resume and discard, and progress while posting. */
export default function RunDetailPage() {
  return <BillingGate allowed={canReadInvoices}>{(ctx) => <RunDetail ctx={ctx} />}</BillingGate>;
}

function RunDetail({ ctx }: { ctx: BillingCtx }) {
  const { propertyId } = ctx;
  const { runId } = useParams<{ runId: string }>();
  const canRun = canOperateRuns(ctx.roles);
  const [run, setRun] = useState<Run | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [stalled, setStalled] = useState(false);
  const polling = useRef<{ prev: RunSnapshot | null; unchanged: number }>({ prev: null, unchanged: 0 });
  const [items, setItems] = useState<Item[] | null>(null);
  const [itemsNext, setItemsNext] = useState<{ cursor: string | null; more: boolean }>({ cursor: null, more: false });
  const [filter, setFilter] = useState<{ state: string; code: string }>({ state: '', code: '' });
  const [attempt] = useState<Attempt>(() => createAttempt());
  const [busy, setBusy] = useState(false);
  const [pollRound, setPollRound] = useState(0);
  const pollFailures = useRef(0);

  const loadRun = useCallback(async () => {
    const { data, error: err } = await api.GET('/api/v1/properties/{propertyId}/invoice-runs/{runId}', {
      params: { path: { propertyId, runId }, query: { include: 'dangling' } },
    });
    if (data) {
      setRun(data);
      setError(null);
    } else setError(err);
    return data ?? null;
  }, [propertyId, runId]);

  const loadItems = useCallback(
    async (cursor?: string) => {
      const { data, error: err } = await api.GET('/api/v1/properties/{propertyId}/invoice-runs/{runId}/items', {
        params: {
          path: { propertyId, runId },
          query: {
            limit: 50,
            ...(cursor ? { cursor } : {}),
            ...(filter.state ? { state: filter.state as 'ready' | 'posted' | 'skipped' | 'exception' } : {}),
            ...(filter.code ? { code: filter.code } : {}),
          },
        },
      });
      if (data) {
        setItems((prev) => (cursor && prev ? [...prev, ...data.items] : data.items));
        setItemsNext({ cursor: data.pageInfo.nextCursor ?? null, more: data.pageInfo.hasNextPage });
      } else setError(err);
    },
    [propertyId, runId, filter],
  );

  useEffect(() => void loadRun(), [loadRun]);
  useEffect(() => {
    setItems(null);
    void loadItems();
  }, [loadItems]);

  /** BIL-05: while the run is posting, poll until it leaves posting or its counts stop moving. */
  useEffect(() => {
    if (!run || run.state !== 'posting' || stalled) return;
    // m-f: a poll with no answer, or a refused one, is retried within the bound; then the error is shown and polling stops.
    const onFailure = (failure: unknown) => {
      const step = pollAfterFailure(pollFailures.current);
      pollFailures.current = step.failures;
      if (step.poll) setPollRound((n) => n + 1);
      else setError(failure ?? { error: { code: 'NETWORK' } });
    };
    const timer = setTimeout(() => {
      void api
        .GET('/api/v1/properties/{propertyId}/invoice-runs/{runId}', {
          params: { path: { propertyId, runId }, query: { include: 'dangling' } },
        })
        .then(
          ({ data, error: pollError }) => {
            if (!data) return onFailure(pollError);
            pollFailures.current = 0;
            const next = snapshotOf(data);
            const step = pollStep(polling.current.prev, next, polling.current.unchanged, STALL_AFTER_UNCHANGED_POLLS);
            polling.current = { prev: next, unchanged: step.unchanged };
            setRun(data);
            setStalled(runStalled(data.state, step.unchanged));
            if (data.state !== 'posting') void loadItems();
          },
          () => onFailure(null),
        );
    }, POLL_MS);
    return () => clearTimeout(timer);
  }, [run, stalled, propertyId, runId, loadItems, pollRound]);

  /** A run action: the version guards it (VERSION_CONFLICT asks for a reload). */
  async function act(kind: 'post' | 'resume' | 'discard') {
    if (!run) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    setStalled(false);
    polling.current = { prev: null, unchanged: 0 };
    const version = run.version;
    const path = { propertyId, runId };
    let result: { error?: unknown; response: Response } | null;
    if (kind === 'discard') {
      // m-a: a network failure is no answer; the busy flag still clears and the error shows.
      result = await answerOrNull(() =>
        api.POST('/api/v1/properties/{propertyId}/invoice-runs/{runId}/discard', {
          params: { path },
          body: { version },
        }),
      );
    } else {
      result = await keyed(
        attempt,
        (key) =>
          kind === 'post'
            ? api.POST('/api/v1/properties/{propertyId}/invoice-runs/{runId}/post', {
                params: { path, header: { 'idempotency-key': key } },
                body: { version },
              })
            : api.POST('/api/v1/properties/{propertyId}/invoice-runs/{runId}/resume', {
                params: { path, header: { 'idempotency-key': key } },
                body: { version },
              }),
        { kind, version },
        `${propertyId}/${runId}`,
      );
    }
    setBusy(false);
    if (result && 'data' in result && result.data) {
      setNotice(t(`billing.runs.action.${kind}`));
      await loadRun();
      await loadItems();
      return;
    }
    // BIL-08: a network failure or a retryable answer keeps the attempt's key (the retry replays the first answer).
    setError(result && 'error' in result ? result.error : { error: { code: 'NETWORK' } });
  }

  if (!run) {
    return error !== null ? (
      <ErrorNotice error={error} onReload={() => void loadRun()} />
    ) : (
      <p aria-busy="true">{t('common.loading')}</p>
    );
  }

  const counts = progressCounts(run.counts);
  const canPost = canRun && (run.state === 'previewed' || run.state === 'awaiting_approval');
  const canResume = canRun && (run.state === 'failed' || run.state === 'posting');
  const canDiscard = canRun && (run.state === 'previewed' || run.state === 'awaiting_approval');

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('billing.runs.detailTitle')}</h1>
      <p className="text-sm">
        <Link className="underline" href="/app/billing/runs">
          {t('billing.runs.back')}
        </Link>
      </p>
      {notice && <Notice kind="info">{notice}</Notice>}
      {stalled && <Notice kind="info">{t('billing.runs.stalled')}</Notice>}
      {error !== null && <ErrorNotice error={error} onReload={() => void loadRun()} />}
      {run.failureCode && <Notice kind="error">{t(errorMessageKey(run.failureCode))}</Notice>}
      <Card title={t('billing.runs.summary')}>
        <div className="flex flex-col gap-3 text-sm">
          <div className="flex flex-wrap items-center gap-3">
            <StatusText label={t(runItemStateKey(run.state))} />
            <span>
              {run.periodStart && run.periodEnd ? `${run.periodStart} – ${run.periodEnd}` : t('billing.runs.noPeriod')}
            </span>
            <span>
              {t('billing.runs.issueDate')}: {run.issueDate ?? t('billing.none')} · {t('billing.runs.dueDate')}:{' '}
              {run.dueDate ?? t('billing.none')}
            </span>
          </div>
          <p>
            {t('billing.runs.progress', { processed: counts.processed, total: counts.total })} ·{' '}
            {t('billing.runs.remaining', { n: counts.remaining })} · {t('billing.runs.posted', { n: counts.posted })} ·{' '}
            {t('billing.runs.exceptions', { n: counts.exception })} · {t('billing.runs.skipped', { n: counts.skipped })}
          </p>
          <p>
            {t('billing.runs.total')}: <Money minor={run.totalMinor} currency={run.currency} /> ·{' '}
            {t('billing.runs.postedTotal')}: <Money minor={run.postedTotalMinor} currency={run.currency} />
          </p>
          {run.dangling && run.dangling.length > 0 && (
            <Notice kind="info">{t('billing.runs.dangling', { n: run.dangling.length })}</Notice>
          )}
          {(canPost || canResume || canDiscard) && (
            <div className="flex flex-wrap gap-2">
              {canPost && (
                <Button type="button" disabled={busy} onClick={() => void act('post')}>
                  {t('billing.runs.post')}
                </Button>
              )}
              {canResume && (
                <Button type="button" variant="secondary" disabled={busy} onClick={() => void act('resume')}>
                  {t('billing.runs.resume')}
                </Button>
              )}
              {canDiscard && (
                <Button type="button" variant="danger" disabled={busy} onClick={() => void act('discard')}>
                  {t('billing.runs.discard')}
                </Button>
              )}
            </div>
          )}
        </div>
      </Card>
      <Card
        title={t('billing.runs.items')}
        actions={
          <div className="flex flex-wrap gap-2">
            <Select
              label={t('billing.runs.filterState')}
              value={filter.state}
              onChange={(e) => setFilter({ ...filter, state: e.target.value })}
            >
              <option value="">{t('billing.all')}</option>
              <option value="ready">{t('billing.runs.itemState.ready')}</option>
              <option value="posted">{t('billing.runs.itemState.posted')}</option>
              <option value="skipped">{t('billing.runs.itemState.skipped')}</option>
              <option value="exception">{t('billing.runs.itemState.exception')}</option>
            </Select>
            <Select
              label={t('billing.runs.filterCode')}
              value={filter.code}
              onChange={(e) => setFilter({ ...filter, code: e.target.value })}
            >
              <option value="">{t('billing.all')}</option>
              {ALL_CODES.map((c) => (
                <option key={c} value={c}>
                  {t(runItemReasonKey(c))}
                </option>
              ))}
            </Select>
          </div>
        }
      >
        {!items ? (
          <p aria-busy="true" className="text-sm">
            {t('common.loading')}
          </p>
        ) : items.length === 0 ? (
          <p className="text-sm">{t('billing.runs.noItems')}</p>
        ) : (
          <ul className="flex flex-col gap-2 text-sm">
            {items.map((item) => (
              <li key={item.id} className="rounded-md border border-slate-200 p-3 dark:border-slate-800">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span>
                    #{item.position} · {t(`billing.runs.subject.${item.subjectKind}`)} ·{' '}
                    <StatusText label={t(`billing.runs.itemState.${item.state}`)} />
                  </span>
                  <Money minor={item.totalMinor} currency={run.currency} />
                </div>
                {item.code && <p className="mt-1">{t(runItemReasonKey(item.code))}</p>}
                {item.warnings.map((w) => (
                  <p key={w} className="mt-1 text-slate-600 dark:text-slate-400">
                    {t(runWarningKey(w))}
                  </p>
                ))}
                {item.invoiceId && (
                  <p className="mt-1">
                    <Link className="underline" href={`/app/billing/invoices/${item.invoiceId}`}>
                      {t('billing.invoice.open')}
                    </Link>
                  </p>
                )}
              </li>
            ))}
          </ul>
        )}
        <div className="mt-3">
          <LoadMore
            hasNext={itemsNext.more}
            busy={false}
            onMore={() => void loadItems(itemsNext.cursor ?? undefined)}
          />
        </div>
      </Card>
    </div>
  );
}
