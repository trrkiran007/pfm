'use client';

import type { ReactNode } from 'react';
import { t } from '../lib/i18n';

const TONE: Record<string, string> = {
  active: 'bg-emerald-50 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-100',
  confirmed: 'bg-emerald-50 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-100',
  completed: 'bg-slate-100 text-slate-800 dark:bg-slate-800 dark:text-slate-100',
  checked_in: 'bg-teal-50 text-teal-900 dark:bg-teal-950 dark:text-teal-100',
  held: 'bg-amber-50 text-amber-900 dark:bg-amber-950 dark:text-amber-100',
  pending_approval: 'bg-amber-50 text-amber-900 dark:bg-amber-950 dark:text-amber-100',
  under_maintenance: 'bg-amber-50 text-amber-900 dark:bg-amber-950 dark:text-amber-100',
  hidden: 'bg-slate-200 text-slate-800 dark:bg-slate-700 dark:text-slate-100',
  cancelled: 'bg-red-50 text-red-900 dark:bg-red-950 dark:text-red-100',
  rejected: 'bg-red-50 text-red-900 dark:bg-red-950 dark:text-red-100',
  no_show: 'bg-red-50 text-red-900 dark:bg-red-950 dark:text-red-100',
  expired: 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200',
};

/** A status as text plus colour (never colour alone). `kind` picks the translation namespace. */
export function StatusBadge({ kind, status }: { kind: 'amenity' | 'booking'; status: string }) {
  return (
    <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium ${TONE[status] ?? TONE.expired}`}>
      {t(`${kind}.status.${status}`)}
    </span>
  );
}

/** Loading, empty and error placeholders share one look. */
export function Placeholder({ kind, children }: { kind: 'loading' | 'empty'; children?: ReactNode }) {
  if (kind === 'loading')
    return (
      <p aria-busy="true" className="text-sm text-slate-600 dark:text-slate-400">
        {t('common.loading')}
      </p>
    );
  return <p className="text-sm text-slate-600 dark:text-slate-400">{children ?? t('common.empty')}</p>;
}
