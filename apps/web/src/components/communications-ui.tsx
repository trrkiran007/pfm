'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { api } from '../lib/api';
import { canReadComms, enumKey, type Role } from '../lib/communications';
import { t } from '../lib/i18n';
import { applyLatest } from '../lib/latest-answer';
import { apiMessage } from '../lib/messages';
import { useSession } from '../lib/session';
import { onUnreadChanged } from '../lib/unread-signal';
import { useActiveProperty } from '../lib/use-property';
import { Button, Notice } from './ui';

export type ReadState = 'loading' | 'ready' | 'error';

/**
 * OQ-356: one read whose answer is applied only while it is still current (a later read, or a changed dependency, makes an
 * earlier answer stale and it is ignored). `reload` starts a fresh read of the same query and keeps the answer shown meanwhile;
 * R64 m5: a changed dependency is another query, so the earlier answer is dropped at once (never shown as the new one's).
 */
export function useLatestRead<T>(
  read: (() => Promise<{ data?: T; error?: unknown }>) | null,
  deps: readonly unknown[],
): { data: T | null; error: unknown; state: ReadState; reload: () => void } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [state, setState] = useState<ReadState>('loading');
  const [tick, setTick] = useState(0);
  const last = useRef<readonly unknown[] | null>(null);
  useEffect(() => {
    if (!read) return;
    const changed = last.current === null || last.current.some((d, i) => !Object.is(d, deps[i]));
    last.current = deps;
    if (changed) setData(null);
    setState('loading');
    return applyLatest(
      () => read().catch(() => ({ error: { error: { code: 'NETWORK' } } })),
      (d) => {
        setData(d);
        setError(null);
        setState('ready');
      },
      (e) => {
        setError(e ?? null);
        setState('error');
      },
    );
  }, [...deps, tick]);
  const reload = useCallback(() => setTick((n) => n + 1), []);
  return { data, error, state, reload };
}

/** Loading, error (with a retry) and empty states of a read (CLAUDE.md section 16). */
export function ReadStates({
  state,
  error,
  empty,
  onReload,
  children,
}: {
  state: ReadState;
  error: unknown;
  empty?: boolean;
  onReload: () => void;
  children: ReactNode;
}) {
  if (state === 'loading')
    return (
      <p aria-busy="true" className="text-sm text-slate-600 dark:text-slate-400">
        {t('common.loading')}
      </p>
    );
  if (state === 'error')
    return (
      <div className="flex flex-col items-start gap-2">
        <Notice kind="error">{apiMessage(error)}</Notice>
        <Button variant="secondary" onClick={onReload}>
          {t('comms.reload')}
        </Button>
      </div>
    );
  if (empty) return <p className="text-sm text-slate-600 dark:text-slate-400">{t('common.empty')}</p>;
  return <>{children}</>;
}

export interface CommsCtx {
  readonly propertyId: string;
  readonly roles: readonly Role[];
  readonly timezone: string;
}

/**
 * The property screens of Communications: a property chosen, the communications module on (ORG-04) and a role the screen is
 * offered to (OQ-338). The server decides every read; this only avoids offering what the role cannot do.
 */
export function CommsGate({
  allowed,
  children,
}: {
  allowed: (roles: readonly Role[]) => boolean;
  children: (ctx: CommsCtx) => ReactNode;
}) {
  const { me } = useSession();
  const prop = useActiveProperty();
  const roles = (me?.grants ?? []).map((g) => g.role as Role);
  if (prop.status === 'loading' || prop.status === 'idle') {
    if (!prop.propertyId && prop.status === 'idle') return <Notice kind="info">{t('comms.chooseProperty')}</Notice>;
    return (
      <p aria-busy="true" className="text-sm text-slate-600 dark:text-slate-400">
        {t('common.loading')}
      </p>
    );
  }
  if (!prop.propertyId || !prop.property || !prop.enabled('communications'))
    return <Notice kind="error">{t('comms.moduleOff')}</Notice>;
  if (!allowed(roles)) return <Notice kind="error">{t('errors.FORBIDDEN')}</Notice>;
  // R64 n2: the screens use the property's own zone (known here), never a default one.
  return <>{children({ propertyId: prop.propertyId, roles, timezone: prop.property.timezone })}</>;
}

/** A translated value of a closed API set (an unknown value shows as it came). */
export function EnumText({ prefix, value }: { prefix: string; value: string | null | undefined }) {
  const key = enumKey(prefix, value);
  const text = t(key);
  return <>{text === key ? (value ?? '—') : text}</>;
}

export function StatusBadge({ prefix, value }: { prefix: string; value: string | null | undefined }) {
  return (
    <span className="inline-block rounded bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-800 dark:bg-slate-800 dark:text-slate-100">
      <EnumText prefix={prefix} value={value} />
    </span>
  );
}

/**
 * COM-01: the bell in the header, with the server's unread count; re-read on every navigation and (R64 m6) whenever this page
 * marks items read (a stale answer is dropped).
 */
export function NotificationBell() {
  const path = usePathname();
  const { data, reload } = useLatestRead(() => api.GET('/api/v1/me/notifications/unread-count'), [path]);
  useEffect(() => onUnreadChanged(reload), [reload]);
  const count = data?.count ?? 0;
  return (
    <Link
      href="/app/notifications"
      className="relative rounded-md px-2 py-1 text-sm hover:bg-slate-100 focus:outline focus:outline-2 focus:outline-teal-600 dark:hover:bg-slate-800"
    >
      {/* axe label-content-name-mismatch: the accessible name is the visible text plus the unread word for screen readers. */}
      <span>{t('comms.bell.label')}</span>
      {count > 0 && (
        <span className="ml-1 inline-block min-w-[1.25rem] rounded-full bg-red-700 px-1 text-center text-xs font-semibold text-white">
          {count > 99 ? '99+' : count}
          <span className="sr-only"> {t('comms.bell.unreadSuffix')}</span>
        </span>
      )}
    </Link>
  );
}

/** The links of the staff communications area (each a real page, R33). */
export function CommsNav({ roles }: { roles: readonly Role[] }) {
  if (!canReadComms(roles)) return null;
  const links: Array<[string, string]> = [
    ['/app/communications', 'comms.hub.title'],
    ['/app/communications/announcements', 'comms.announcements.title'],
    ['/app/communications/messages', 'comms.messages.title'],
    ['/app/communications/templates', 'comms.templates.title'],
    ['/app/communications/reminders', 'comms.reminders.title'],
    ['/app/communications/settings', 'comms.settings.title'],
    ['/app/communications/usage', 'comms.usage.title'],
  ];
  return (
    <nav aria-label={t('comms.hub.title')} className="flex flex-wrap gap-2 text-sm">
      {links.map(([href, key]) => (
        <Link
          key={href}
          href={href}
          className="rounded-md border border-slate-300 px-2 py-1 underline dark:border-slate-700"
        >
          {t(key)}
        </Link>
      ))}
    </nav>
  );
}
