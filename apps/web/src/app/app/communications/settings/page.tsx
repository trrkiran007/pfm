'use client';

import { useEffect, useState, type FormEvent } from 'react';
import {
  CommsGate,
  EnumText,
  ReadStates,
  useLatestRead,
  type CommsCtx,
} from '../../../../components/communications-ui';
import { Button, Card, Field, Notice } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import { CHANNELS, canEditComms } from '../../../../lib/communications';
import { t } from '../../../../lib/i18n';
import { apiMessage } from '../../../../lib/messages';

/**
 * COM-08 / COM-09 (I7 slices 2 and 8): the channels the property sends on, and its quiet hours only when the API returns them
 * (the flag com.quiet_hours on). In-app always stays on, a channel outside the plan and every window check are the server's
 * answers (422 / 400), shown as they come.
 */
export default function CommunicationSettingsPage() {
  return <CommsGate allowed={canEditComms}>{(ctx) => <Settings ctx={ctx} />}</CommsGate>;
}

type Channel = (typeof CHANNELS)[number];

function Settings({ ctx }: { ctx: CommsCtx }) {
  const { propertyId } = ctx;
  const read = useLatestRead(
    () => api.GET('/api/v1/properties/{propertyId}/communication-settings', { params: { path: { propertyId } } }),
    [propertyId],
  );
  const [channels, setChannels] = useState<Channel[]>([]);
  const [quiet, setQuiet] = useState<{ enabled: boolean; start: string; end: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!read.data) return;
    setChannels([...read.data.enabledChannels]);
    setQuiet(read.data.quietHours ? { ...read.data.quietHours } : null);
  }, [read.data]);

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!read.data) return;
    setError(null);
    setInfo(null);
    setBusy(true);
    const { data, error: err } = await api.PUT('/api/v1/properties/{propertyId}/communication-settings', {
      params: { path: { propertyId } },
      body: { version: read.data.version, enabledChannels: channels, ...(quiet ? { quietHours: quiet } : {}) },
    });
    setBusy(false);
    if (!data) return setError(apiMessage(err));
    setInfo(t('common.saved'));
    read.reload();
  }

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('comms.settings.title')}</h1>
      {error && <Notice kind="error">{error}</Notice>}
      {info && <Notice kind="info">{info}</Notice>}
      <ReadStates state={read.state} error={read.error} onReload={read.reload}>
        <form onSubmit={save} className="flex flex-col gap-6">
          <Card title={t('comms.settings.channels')}>
            <fieldset className="flex flex-col gap-2 text-sm">
              <legend className="mb-1">{t('comms.settings.channelsHelp')}</legend>
              {CHANNELS.map((c) => (
                <label key={c} className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={channels.includes(c)}
                    onChange={(e) => setChannels(e.target.checked ? [...channels, c] : channels.filter((x) => x !== c))}
                  />
                  <EnumText prefix="comms.channel" value={c} />
                  {read.data && !read.data.planChannels.includes(c) && (
                    <span className="text-xs text-slate-600 dark:text-slate-400">{t('comms.settings.notInPlan')}</span>
                  )}
                </label>
              ))}
            </fieldset>
          </Card>
          {quiet && (
            <Card title={t('comms.settings.quietHours')}>
              <div className="grid gap-3 sm:grid-cols-3">
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={quiet.enabled}
                    onChange={(e) => setQuiet({ ...quiet, enabled: e.target.checked })}
                  />
                  <span>{t('comms.settings.quietEnabled')}</span>
                </label>
                <Field
                  label={t('comms.settings.quietStart')}
                  type="time"
                  value={quiet.start}
                  onChange={(e) => setQuiet({ ...quiet, start: e.target.value })}
                />
                <Field
                  label={t('comms.settings.quietEnd')}
                  type="time"
                  value={quiet.end}
                  onChange={(e) => setQuiet({ ...quiet, end: e.target.value })}
                />
              </div>
              <p className="mt-2 text-sm">{t('comms.settings.quietHelp')}</p>
            </Card>
          )}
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
