'use client';

import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { EnumText, ReadStates, useLatestRead } from '../../../components/communications-ui';
import { Button, Card, Notice } from '../../../components/ui';
import { api } from '../../../lib/api';
import { CHANNELS, cellKey, preferenceChanges, preferenceRows } from '../../../lib/communications';
import { errorCodeOf } from '../../../lib/errors';
import { t } from '../../../lib/i18n';
import { apiMessage } from '../../../lib/messages';
import { useActiveProperty } from '../../../lib/use-property';

/**
 * COM-06 (OQ-324, OQ-329, OQ-330): the caller's own preferences per notification type and channel, and WhatsApp consent. The
 * financial floor (invoice and receipt notices stay on at least one channel) is the server's rule: a save that would break it is
 * answered 422 FINANCIAL_NOTICE_CHANNEL_REQUIRED and shown; the page only states the rule.
 */
export default function NotificationPreferencesPage() {
  const prop = useActiveProperty();
  const read = useLatestRead(() => api.GET('/api/v1/me/notification-preferences'), [prop.propertyId]);
  const [edited, setEdited] = useState<Map<string, boolean>>(new Map());
  const [consent, setConsent] = useState<'grant' | 'revoke' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setEdited(new Map());
    setConsent(null);
  }, [read.data]);
  const rows = useMemo(() => preferenceRows(read.data?.entries ?? []), [read.data]);
  const granted = consent ? consent === 'grant' : (read.data?.whatsappConsent.granted ?? false);

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!read.data) return;
    setError(null);
    setInfo(null);
    const changes = preferenceChanges(read.data.entries, edited);
    if (changes.length === 0 && !consent) return setInfo(t('comms.prefs.nothing'));
    setBusy(true);
    const { data, error: err } = await api.PUT('/api/v1/me/notification-preferences', {
      body: { version: read.data.version, changes, ...(consent ? { whatsappConsent: consent } : {}) },
    });
    setBusy(false);
    if (!data) {
      const code = errorCodeOf(err);
      return setError(
        code === 'FINANCIAL_NOTICE_CHANNEL_REQUIRED'
          ? t('comms.prefs.floor')
          : code === 'WHATSAPP_CONSENT_REQUIRED'
            ? t('comms.prefs.consentNeeded')
            : apiMessage(err),
      );
    }
    setInfo(t('common.saved'));
    read.reload();
  }

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('comms.prefs.title')}</h1>
      <Notice kind="info">{t('comms.prefs.floorRule')}</Notice>
      {error && <Notice kind="error">{error}</Notice>}
      {info && <Notice kind="info">{info}</Notice>}
      <ReadStates state={read.state} error={read.error} onReload={read.reload}>
        <form onSubmit={save} className="flex flex-col gap-6">
          <Card title={t('comms.prefs.whatsapp')}>
            <p className="mb-2 text-sm">{t('comms.prefs.whatsappHelp')}</p>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={granted}
                onChange={(e) => setConsent(e.target.checked ? 'grant' : 'revoke')}
              />
              <span>{t('comms.prefs.consent')}</span>
            </label>
          </Card>
          <Card title={t('comms.prefs.matrix')}>
            {rows.length === 0 ? (
              <p className="text-sm">{t('common.empty')}</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <caption className="sr-only">{t('comms.prefs.matrix')}</caption>
                  <thead>
                    <tr>
                      <th scope="col" className="py-1 pr-2">
                        {t('comms.prefs.type')}
                      </th>
                      {CHANNELS.map((c) => (
                        <th key={c} scope="col" className="px-2 py-1">
                          <EnumText prefix="comms.channel" value={c} />
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((r) => (
                      <tr key={r.type} className="border-t border-slate-200 dark:border-slate-800">
                        <th scope="row" className="py-2 pr-2 font-normal">
                          <EnumText prefix="comms.type" value={r.type} />
                          {r.category === 'financial' && (
                            <span className="block text-xs text-slate-600 dark:text-slate-400">
                              {t('comms.prefs.financial')}
                            </span>
                          )}
                        </th>
                        {CHANNELS.map((c) => {
                          const stored = r.channels[c];
                          if (stored === undefined)
                            return (
                              <td key={c} className="px-2 py-2 text-slate-500">
                                —
                              </td>
                            );
                          const k = cellKey(r.type, c);
                          const on = edited.has(k) ? (edited.get(k) as boolean) : stored;
                          return (
                            <td key={c} className="px-2 py-2">
                              <input
                                type="checkbox"
                                checked={on}
                                aria-label={t('comms.prefs.cell', {
                                  type: t(`comms.type.${r.type}`),
                                  channel: t(`comms.channel.${c}`),
                                })}
                                onChange={(e) => setEdited(new Map(edited).set(k, e.target.checked))}
                              />
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
          <div>
            <Button type="submit" disabled={busy}>
              {t('common.save')}
            </Button>
          </div>
        </form>
      </ReadStates>
    </div>
  );
}
