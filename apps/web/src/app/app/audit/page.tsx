'use client';

import { useEffect, useState } from 'react';
import { Button, Notice } from '../../../components/ui';
import type { ResponseOf } from '@propsquare/contracts/client';
import { api, errorText } from '../../../lib/api';
import { t } from '../../../lib/i18n';

type Records = ResponseOf<'/api/v1/audit-logs', 'get'>['items'];

/** ADM-02: search and export the audit log. */
export default function AuditPage() {
  const [items, setItems] = useState<Records | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    void api
      .GET('/api/v1/audit-logs', { params: { query: { limit: 100 } } })
      .then(({ data, error: err }) => (data ? setItems(data.items) : setError(errorText(err, t('common.error')))));
  }, []);

  async function exportCsv() {
    // Through the generated client (API-03), received as a file.
    const { data, error: err } = await api.GET('/api/v1/audit-logs/export', { parseAs: 'blob' });
    if (!data) return setError(errorText(err, t('common.error')));
    const url = URL.createObjectURL(data as Blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'audit-log.csv';
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-2xl font-semibold">{t('audit.title')}</h1>
        <Button variant="secondary" onClick={() => void exportCsv()}>
          {t('audit.export')}
        </Button>
      </div>
      {error && <Notice kind="error">{error}</Notice>}
      {!items ? (
        <p aria-busy="true">{t('common.loading')}</p>
      ) : items.length === 0 ? (
        <p>{t('common.empty')}</p>
      ) : (
        <div
          role="region"
          aria-label={t('audit.table')}
          tabIndex={0}
          className="overflow-x-auto rounded-md focus:outline focus:outline-2 focus:outline-teal-600 focus:ring-2 focus:ring-teal-600"
        >
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800">
                <th className="py-2 pr-4">{t('audit.when')}</th>
                <th className="py-2 pr-4">{t('audit.action')}</th>
                <th className="py-2">{t('audit.entity')}</th>
              </tr>
            </thead>
            <tbody>
              {items.map((r) => (
                <tr key={r.id} className="border-b border-slate-100 dark:border-slate-900">
                  <td className="py-2 pr-4 whitespace-nowrap">{new Date(r.occurredAt).toLocaleString('en-IN')}</td>
                  <td className="py-2 pr-4 font-mono text-xs">{r.action}</td>
                  <td className="py-2 font-mono text-xs">
                    {r.entityType} {r.entityId?.slice(0, 8)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
