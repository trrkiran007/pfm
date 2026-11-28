'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Money } from '../../../../components/billing-ui';
import { Placeholder } from '../../../../components/booking-ui';
import { Button, Field, Notice } from '../../../../components/ui';
import { publicApi } from '../../../../lib/public-api';
import { enumLabel } from '../../../../lib/payments/labels';
import { readFragmentToken, tokenFromHash, verifyOutcomeOf, type VerifyOutcome } from '../../../../lib/payments/verify';
import { t } from '../../../../lib/i18n';

/**
 * RCT-08 / OQ-98 / OQ-159 / OQ-160 / OQ-165 / ADR-0008 A2 and B: the public receipt verification page. No sign-in. The token is
 * read from the URL fragment (it never reaches a server log) or typed from the printed code, and sent in a POST body only. The
 * answer shows exactly the receipt number, date, amount, property name and status, or one "not found" message. No analytics.
 * I5 slice 8 fix (architect m6): the page lives in the (public) route group, outside every session provider, so it refreshes no
 * session and makes no token request; the fragment is cleared with history.replaceState once read.
 */
export default function VerifyReceiptPage() {
  const [outcome, setOutcome] = useState<VerifyOutcome | null>(null);
  const [busy, setBusy] = useState(false);
  const [started, setStarted] = useState(false);
  const [code, setCode] = useState('');

  const check = useCallback(async (token: string) => {
    setBusy(true);
    setOutcome(null);
    let status = 0;
    let body: unknown = null;
    try {
      const res = await publicApi.POST('/api/v1/public/receipts/verifications', { body: { token } });
      status = res.response.status;
      body = res.data ?? res.error ?? null;
    } catch {
      status = 0;
    }
    setOutcome(verifyOutcomeOf(status, body));
    setBusy(false);
  }, []);

  useEffect(() => {
    // Architect m6: the fragment is cleared once read (history.replaceState), so the token stays in no address bar or history.
    const token = readFragmentToken(window);
    setStarted(true);
    if (token) void check(token);
  }, [check]);

  function submit(e: FormEvent) {
    e.preventDefault();
    const token = tokenFromHash(code);
    if (token) void check(token);
    else setOutcome({ kind: 'not_found' });
  }

  return (
    <main className="mx-auto flex w-full max-w-xl flex-col gap-6 px-4 py-8">
      <h1 className="text-2xl font-semibold">{t('payments.verify.title')}</h1>
      <p className="text-sm">{t('payments.verify.help')}</p>
      {(!started || busy) && <Placeholder kind="loading" />}
      {outcome?.kind === 'result' && (
        <section
          aria-label={t('payments.verify.result')}
          className="rounded-lg border border-slate-200 p-4 dark:border-slate-800"
        >
          <p className="mb-3">
            <strong className="text-lg">{enumLabel('payments.verify.status', outcome.status)}</strong>
          </p>
          <dl className="grid gap-1 text-sm sm:grid-cols-2">
            <dt>{t('payments.verify.number')}</dt>
            <dd>{outcome.number}</dd>
            <dt>{t('payments.verify.date')}</dt>
            <dd>{outcome.date}</dd>
            <dt>{t('payments.verify.amount')}</dt>
            <dd>
              <Money minor={outcome.amount.minor} currency={outcome.amount.currency} />
            </dd>
            <dt>{t('payments.verify.property')}</dt>
            <dd>{outcome.propertyName}</dd>
          </dl>
        </section>
      )}
      {outcome?.kind === 'not_found' && <Notice kind="error">{t('payments.verify.notFound')}</Notice>}
      {outcome?.kind === 'rate_limited' && <Notice kind="error">{t('payments.verify.rateLimited')}</Notice>}
      {outcome?.kind === 'update_required' && <Notice kind="error">{t('payments.verify.updateRequired')}</Notice>}
      {outcome?.kind === 'error' && <Notice kind="error">{t('common.error')}</Notice>}
      <form onSubmit={submit} className="flex flex-col gap-3">
        <Field
          label={t('payments.verify.code')}
          value={code}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => setCode(e.target.value)}
        />
        <div>
          <Button type="submit" disabled={busy}>
            {t('payments.verify.check')}
          </Button>
        </div>
      </form>
    </main>
  );
}
