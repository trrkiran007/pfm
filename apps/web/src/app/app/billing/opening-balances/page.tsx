'use client';

import { useEffect, useState, type ChangeEvent } from 'react';
import { BillingGate, ErrorNotice, keyed, type BillingCtx } from '../../../../components/billing-ui';
import { Button, Card, Notice } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import { canOperateRuns } from '../../../../lib/billing/access';
import { createAttempt, type Attempt } from '../../../../lib/idempotency';
import { t } from '../../../../lib/i18n';

interface ImportSummary {
  id: string;
  mode: 'dry_run' | 'commit';
  businessDate: string;
  rowCount: number;
  loadedCount: number;
  rejectedCount: number;
  loadedTotalMinor: number;
}
type RowResult = { row: number; line: number; status: string; kind?: string; field?: string; code?: string };

const OPENING_HEADER = 'kind,unitId,memberId,amountMinor,date';
// m10: a display hint only (the server enforces the file limit and answers OPENING_FILE_TOO_LARGE).
const MAX_ROWS = 1000;

/** BIL-11, BIL-12: opening dues and advances. A dry run checks every row and loads nothing; the commit loads the valid rows. */
export default function OpeningBalancesPage() {
  return <BillingGate allowed={canOperateRuns}>{(ctx) => <Opening ctx={ctx} />}</BillingGate>;
}

function Opening({ ctx }: { ctx: BillingCtx }) {
  const { propertyId } = ctx;
  const [text, setText] = useState(`${OPENING_HEADER}\n`);
  const [dryRun, setDryRun] = useState<{ text: string; summary: ImportSummary } | null>(null);
  const [rows, setRows] = useState<RowResult[] | null>(null);
  const [committed, setCommitted] = useState<ImportSummary | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [attempt, setAttempt] = useState<Attempt>(() => createAttempt());
  const [busy, setBusy] = useState(false);

  const dataRows = text.split(/\r?\n/).filter((l) => l.trim() !== '').length - 1;
  const tooMany = dataRows > MAX_ROWS;
  const dryRunCurrent = dryRun !== null && dryRun.text === text;

  async function readFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (file) setText(await file.text());
  }

  async function send(commit: boolean) {
    setBusy(true);
    setError(null);
    setCommitted(null);
    const body = text;
    const path = { propertyId };
    if (!commit) {
      const { data, error: err } = await api.POST('/api/v1/properties/{propertyId}/opening-balances/import', {
        params: { path: { ...path }, query: { dryRun: 'true' } },
        body,
      });
      setBusy(false);
      if (!data) return setError(err);
      setDryRun({ text: body, summary: data as ImportSummary });
      return loadRows(data.id);
    }
    const sent = await keyed(
      attempt,
      (key) =>
        api.POST('/api/v1/properties/{propertyId}/opening-balances/import', {
          params: { path: { ...path }, query: { dryRun: 'false' }, header: { 'idempotency-key': key } },
          body,
        }),
      body,
      propertyId,
    );
    setBusy(false);
    if (sent?.data) {
      setCommitted(sent.data as ImportSummary);
      setAttempt(createAttempt());
      setDryRun(null);
      return loadRows(sent.data.id);
    }
    setError(sent?.error ?? { error: { code: 'NETWORK' } });
  }

  async function loadRows(importId: string) {
    const { data, error: err } = await api.GET('/api/v1/properties/{propertyId}/opening-balances/imports/{importId}', {
      params: { path: { propertyId, importId }, query: { include: 'rows' } },
    });
    if (data) setRows((data.rows ?? []) as RowResult[]);
    else setError(err);
  }

  useEffect(() => setRows(null), [text]);

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('billing.opening.title')}</h1>
      <p className="text-sm text-slate-600 dark:text-slate-400">{t('billing.opening.help')}</p>
      <p className="text-sm">
        {t('billing.opening.columns')}: <code className="font-mono">{OPENING_HEADER}</code>
      </p>
      {error !== null && <ErrorNotice error={error} />}
      {tooMany && <Notice kind="error">{t('billing.opening.tooMany', { max: MAX_ROWS })}</Notice>}
      {committed && (
        <Notice kind="info">
          {t('billing.opening.committed', { loaded: committed.loadedCount, rejected: committed.rejectedCount })}
        </Notice>
      )}
      <Card title={t('billing.opening.inputTitle')}>
        <div className="flex flex-col gap-3">
          <label className="flex flex-col gap-1 text-sm">
            <span className="font-medium">{t('billing.opening.file')}</span>
            <input type="file" accept=".csv,text/csv" onChange={readFile} className="text-sm" />
          </label>
          <label className="flex flex-col gap-1 text-sm">
            <span className="font-medium">{t('billing.opening.paste')}</span>
            <textarea
              rows={8}
              value={text}
              onChange={(e) => setText(e.target.value)}
              spellCheck={false}
              className="rounded-md border border-slate-300 px-3 py-2 font-mono text-sm focus:outline focus:outline-2 focus:outline-teal-600 focus:ring-2 focus:ring-teal-600 dark:border-slate-700 dark:bg-slate-900"
            />
          </label>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="secondary"
              disabled={busy || tooMany || !text.trim()}
              onClick={() => void send(false)}
            >
              {t('billing.opening.dryRun')}
            </Button>
            <Button
              type="button"
              disabled={busy || tooMany || !dryRunCurrent || (dryRun?.summary.loadedCount ?? 0) === 0}
              onClick={() => void send(true)}
            >
              {t('billing.opening.commit')}
            </Button>
          </div>
          {!dryRunCurrent && <p className="text-sm">{t('billing.opening.dryRunFirst')}</p>}
        </div>
      </Card>
      {dryRun && (
        <Card title={t('billing.opening.dryRunResult')}>
          <SummaryView summary={dryRun.summary} />
        </Card>
      )}
      {rows && rows.length > 0 && (
        <Card title={t('billing.opening.rows')}>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800">
                  <th scope="col" className="py-1">
                    {t('billing.opening.rowNumber')}
                  </th>
                  <th scope="col" className="py-1">
                    {t('billing.opening.line')}
                  </th>
                  <th scope="col" className="py-1">
                    {t('billing.opening.status')}
                  </th>
                  <th scope="col" className="py-1">
                    {t('billing.opening.problem')}
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={`${r.row}-${r.line}`} className="border-b border-slate-100 align-top dark:border-slate-900">
                    <td className="py-1">{r.row}</td>
                    <td className="py-1">{r.line}</td>
                    <td className="py-1">{t(`billing.opening.rowStatus.${r.status}`)}</td>
                    <td className="py-1">
                      {r.code
                        ? `${r.field ? `${r.field}: ` : ''}${t(`billing.opening.code.${r.code}`)}`
                        : t('billing.none')}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
      {committed && (
        <Card title={t('billing.opening.committedTitle')}>
          <SummaryView summary={committed} />
        </Card>
      )}
    </div>
  );
}

function SummaryView({ summary }: { summary: ImportSummary }) {
  return (
    <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 text-sm">
      <dt>{t('billing.opening.rowCount')}</dt>
      <dd>{summary.rowCount}</dd>
      <dt>{t('billing.opening.loadedCount')}</dt>
      <dd>{summary.loadedCount}</dd>
      <dt>{t('billing.opening.rejectedCount')}</dt>
      <dd>{summary.rejectedCount}</dd>
    </dl>
  );
}
