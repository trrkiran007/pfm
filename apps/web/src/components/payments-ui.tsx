'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ErrorNotice, LoadMore, StatusText } from './billing-ui';
import { Placeholder } from './booking-ui';
import { Button, Notice } from './ui';
import { t } from '../lib/i18n';
import { formatSignedMinor } from '../lib/payments/format';
import { enumLabel } from '../lib/payments/labels';
import { listState, pdfOutcome, type ViewState } from '../lib/payments/view-state';

/** I5 slice 8: shared pieces of the payment screens (formatting and states only; every figure is the server's). */

/** Integer paise with a sign (reversal lines are negative), in the currency the response carries. */
export function SignedMoney({ minor, currency }: { minor: number | string; currency: string }) {
  return <span className="tabular-nums">{formatSignedMinor(minor, currency)}</span>;
}

/** An API enum value as text (OQ-121: an unknown value has a neutral label). */
export function EnumBadge({ prefix, value }: { prefix: string; value: string }) {
  return <StatusText label={enumLabel(prefix, value)} />;
}

/** Loading, empty and error states (CLAUDE.md section 16); renders nothing once ready. */
export function PageStates({
  state,
  error,
  onReload,
  empty,
}: {
  state: ViewState;
  error: unknown;
  onReload?: () => void;
  empty?: string;
}) {
  if (state === 'loading') return <Placeholder kind="loading" />;
  if (state === 'error') return <ErrorNotice error={error} {...(onReload ? { onReload } : {})} />;
  if (state === 'empty') return <Placeholder kind="empty">{empty ?? t('common.empty')}</Placeholder>;
  return null;
}

type Page<T> = {
  data?: { items: T[]; pageInfo: { hasNextPage: boolean; nextCursor?: string | null } };
  error?: unknown;
};

/** A cursor-paged list with "Load more" (API-08); a failed later page keeps what is shown. */
export function usePagedList<T>(fetchPage: (cursor: string | undefined) => Promise<Page<T>>) {
  const [items, setItems] = useState<T[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [next, setNext] = useState<{ cursor: string | null; more: boolean }>({ cursor: null, more: false });
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);

  const load = useCallback(
    async (cursor?: string) => {
      const mine = ++generation.current;
      setBusy(true);
      let res: Page<T>;
      try {
        res = await fetchPage(cursor);
      } catch {
        res = { error: { error: { code: 'NETWORK' } } };
      }
      if (mine !== generation.current) return;
      setBusy(false);
      if (res.data) {
        const page = res.data;
        setItems((prev) => (cursor && prev ? [...prev, ...page.items] : page.items));
        setNext({ cursor: page.pageInfo.nextCursor ?? null, more: page.pageInfo.hasNextPage });
        setError(null);
      } else {
        setError(res.error ?? { error: { code: 'NETWORK' } });
      }
    },
    [fetchPage],
  );

  useEffect(() => {
    setItems(null);
    setError(null);
    void load();
  }, [load]);

  const more = <LoadMore hasNext={next.more} busy={busy} onMore={() => void load(next.cursor ?? undefined)} />;
  return { items, error, busy, reload: () => void load(), more, state: listState(items, error) };
}

/** RCT-01 / API-07: a PDF behind a short-lived signed link; 409 pdf_not_rendered says "being prepared" and offers a retry. */
export function PdfButton({
  label,
  fetchLink,
}: {
  label: string;
  fetchLink: () => Promise<{ data?: { url: string }; error?: unknown; response?: { status: number } }>;
}) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<ReactNode>(null);
  async function open() {
    setBusy(true);
    setNotice(null);
    let res: Awaited<ReturnType<typeof fetchLink>> | null;
    try {
      res = await fetchLink();
    } catch {
      res = null;
    }
    setBusy(false);
    const outcome = pdfOutcome(res);
    if (outcome.kind === 'open') window.open(outcome.url, '_blank', 'noopener,noreferrer');
    else if (outcome.kind === 'preparing')
      setNotice(
        <Notice kind="info">
          {t('payments.receipt.pdfPreparing')}{' '}
          <button type="button" className="underline" onClick={() => void open()}>
            {t('payments.retry')}
          </button>
        </Notice>,
      );
    else setNotice(<ErrorNotice error={outcome.error} />);
  }
  return (
    <div className="flex flex-col gap-2">
      <div>
        <Button type="button" variant="secondary" disabled={busy} onClick={() => void open()}>
          {label}
        </Button>
      </div>
      {notice}
    </div>
  );
}

/**
 * API-07 (OQ-119, RCT-04): a file sent straight to the signed object-storage link the server issued; the server then names the
 * stored object by its key or id. `request` asks for the link (keyed); `onStored` receives what the form records.
 */
export function SignedUpload({
  label,
  accept,
  request,
  onStored,
}: {
  label: string;
  accept: readonly string[];
  request: (
    contentType: string,
  ) => Promise<{ ok: true; url: string; fields: Record<string, string>; ref: string } | { ok: false; error: unknown }>;
  onStored: (ref: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState(false);
  async function upload(file: File) {
    setError(null);
    setDone(false);
    if (!accept.includes(file.type)) return setError({ error: { code: 'VALIDATION_FAILED' } });
    setBusy(true);
    try {
      const signed = await request(file.type);
      if (!signed.ok) return setError(signed.error);
      const form = new FormData();
      for (const [k, v] of Object.entries(signed.fields)) form.append(k, v);
      form.append('file', file);
      const stored = await fetch(signed.url, { method: 'POST', body: form });
      if (!stored.ok) return setError({ error: { code: 'NETWORK' } });
      onStored(signed.ref);
      setDone(true);
    } catch {
      setError({ error: { code: 'NETWORK' } });
    } finally {
      setBusy(false);
    }
  }
  return (
    <label className="flex flex-col gap-1 text-sm">
      <span className="font-medium">{label}</span>
      <input
        type="file"
        accept={accept.join(',')}
        disabled={busy}
        className="rounded-md text-sm file:mr-3 file:rounded-md file:border file:border-slate-300 file:px-3 file:py-1 focus:outline focus:outline-2 focus:outline-teal-600 focus:ring-2 focus:ring-teal-600"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (file) void upload(file);
        }}
      />
      {busy && <span aria-live="polite">{t('payments.uploading')}</span>}
      {done && <span aria-live="polite">{t('payments.uploaded')}</span>}
      {error !== null && <ErrorNotice error={error} />}
    </label>
  );
}

/** A labelled multi-line text input (reasons). */
export function TextArea({
  label,
  value,
  onChange,
  maxLength = 500,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  maxLength?: number;
}) {
  return (
    <label className="flex flex-col gap-1 text-sm">
      <span className="font-medium">{label}</span>
      <textarea
        value={value}
        maxLength={maxLength}
        rows={2}
        onChange={(e) => onChange(e.target.value)}
        className="rounded-md border border-slate-300 px-3 py-2 text-base focus:outline focus:outline-2 focus:outline-teal-600 focus:ring-2 focus:ring-teal-600 dark:border-slate-700 dark:bg-slate-900"
      />
    </label>
  );
}

/** PAY-05: each step of a cheque with its day, reason and bounce-charge outcome (a reversal of a cleared cheque included). */
export function ChequeHistory({
  history,
}: {
  history: ReadonlyArray<{
    fromState: string | null;
    toState: string;
    statusDate: string;
    reason: string | null;
    bounceChargeOutcome?: string | null;
  }>;
}) {
  if (history.length === 0) return null;
  return (
    <ol className="flex flex-col gap-1" aria-label={t('payments.cheques.history')}>
      {history.map((h, i) => (
        <li key={i} className="flex flex-wrap items-center gap-2">
          <span>{h.statusDate}</span>
          {h.fromState && <EnumBadge prefix="payments.state" value={h.fromState} />}
          <span aria-hidden="true">→</span>
          <span className="sr-only">{t('payments.cheques.toLabel')}</span>
          <EnumBadge prefix="payments.state" value={h.toState} />
          {h.reason && <span>{h.reason}</span>}
          {h.bounceChargeOutcome && <EnumBadge prefix="payments.bounceOutcome" value={h.bounceChargeOutcome} />}
        </li>
      ))}
    </ol>
  );
}

/** A table that may scroll sideways at 360 px: the scroll region is focusable and named, so it is reachable by keyboard. */
export function ScrollRegion({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div
      role="region"
      aria-label={t('payments.tableOf', { name: label })}
      tabIndex={0}
      className="overflow-x-auto rounded-md focus:outline focus:outline-2 focus:outline-teal-600 focus:ring-2 focus:ring-teal-600"
    >
      {children}
    </div>
  );
}
