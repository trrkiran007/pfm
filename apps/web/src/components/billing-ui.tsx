'use client';

import type { ReactNode } from 'react';
import { Placeholder } from './booking-ui';
import { Notice } from './ui';
import { errorCodeOf, errorMessageKey } from '../lib/errors';
import { formatMinor } from '../lib/money';
import { t } from '../lib/i18n';
import { apiMessage } from '../lib/messages';
import type { Attempt } from '../lib/idempotency';
import { useActiveProperty } from '../lib/use-property';
import { useSession } from '../lib/session';

export interface BillingCtx {
  readonly propertyId: string;
  readonly timezone: string;
  readonly roles: readonly string[];
}

/**
 * Every billing screen: the property must have the billing module on (ORG-04) and the user must hold one of the roles
 * the screen needs (convenience only; the server authorises each request).
 */
export function BillingGate({
  allowed,
  children,
}: {
  allowed: (roles: readonly string[]) => boolean;
  children: (ctx: BillingCtx) => ReactNode;
}) {
  const { me } = useSession();
  const prop = useActiveProperty();
  const roles = (me?.grants ?? []).map((g) => g.role as string);
  if (prop.status === 'loading' || prop.status === 'idle') return <Placeholder kind="loading" />;
  if (!prop.propertyId || prop.status === 'error' || !prop.enabled('billing')) {
    return <Notice kind="error">{t('billing.moduleOff')}</Notice>;
  }
  if (!allowed(roles)) return <Notice kind="error">{t('billing.noAccess')}</Notice>;
  return <>{children({ propertyId: prop.propertyId, timezone: prop.timezone, roles })}</>;
}

/** Integer paise from the API as a display amount (formatting only). */
export function Money({ minor }: { minor: number | string }) {
  return <span className="tabular-nums">{formatMinor(String(minor), 'INR')}</span>;
}

/** Status as text (never colour alone). */
export function StatusText({ label }: { label: string }) {
  return (
    <span className="inline-block rounded-full bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-800 dark:bg-slate-800 dark:text-slate-100">
      {label}
    </span>
  );
}

/** An error from the server envelope, mapped through errors.ts. A version conflict offers a reload. */
export function ErrorNotice({ error, onReload }: { error: unknown; onReload?: () => void }) {
  const conflict = errorCodeOf(error) === 'VERSION_CONFLICT';
  return (
    <Notice kind="error">
      <span>{apiMessage(error)}</span>
      {conflict && onReload && (
        <>
          {' '}
          <button type="button" className="underline" onClick={onReload}>
            {t('billing.reload')}
          </button>
        </>
      )}
    </Notice>
  );
}

/** Message for a failure that has no envelope (network) or an unknown code. */
export function failureText(error: unknown): string {
  const code = errorCodeOf(error);
  return code ? t(errorMessageKey(code)) : t('common.error');
}

/**
 * Sends one write under the attempt's Idempotency-Key (ADR-0007). A definitive answer ends the attempt; a network
 * failure keeps the key so a retry replays the first answer.
 */
export async function keyed<T extends { response: Response }>(
  attempt: Attempt,
  send: (key: string) => Promise<T>,
): Promise<T | null> {
  try {
    const res = await send(attempt.key());
    attempt.settle(res.response.status < 500 ? 'final' : 'retryable');
    return res;
  } catch {
    attempt.settle('retryable');
    return null;
  }
}

/** Cursor footer ("Load more"). */
export function LoadMore({ hasNext, onMore, busy }: { hasNext: boolean; onMore: () => void; busy: boolean }) {
  if (!hasNext) return null;
  return (
    <button
      type="button"
      onClick={onMore}
      disabled={busy}
      className="self-start rounded-md border border-slate-300 px-4 py-2 text-sm hover:bg-slate-100 focus:outline focus:outline-2 focus:outline-offset-2 focus:outline-teal-600 focus:ring-2 focus:ring-teal-600 disabled:opacity-50 dark:border-slate-700 dark:hover:bg-slate-800"
    >
      {t('billing.loadMore')}
    </button>
  );
}
