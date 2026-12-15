'use client';

import { useEffect, useState, type FormEvent } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import {
  CommsGate,
  EnumText,
  ReadStates,
  useLatestRead,
  type CommsCtx,
} from '../../../../components/communications-ui';
import { Button, Card, Field, Notice } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import { CHANNELS, canEditReminders, parseOffsets } from '../../../../lib/communications';
import { t } from '../../../../lib/i18n';
import { apiMessage } from '../../../../lib/messages';

type Rule = ResponseOf<'/api/v1/properties/{propertyId}/notification-rules', 'get'>['items'][number];
type Channel = (typeof CHANNELS)[number];

/**
 * COM-03 (I7 slice 6, R40, R42): the dues reminder schedule of the property: days relative to the due date, the local send time
 * and the channels. Saving the platform default creates the property's own rule; reset returns to the default. The 5-minute grid,
 * the offset range and every other check are the server's (400).
 */
export default function RemindersPage() {
  return <CommsGate allowed={canEditReminders}>{(ctx) => <Reminders ctx={ctx} />}</CommsGate>;
}

function Reminders({ ctx }: { ctx: CommsCtx }) {
  const { propertyId } = ctx;
  const read = useLatestRead(
    () => api.GET('/api/v1/properties/{propertyId}/notification-rules', { params: { path: { propertyId } } }),
    [propertyId],
  );
  const rule: Rule | null = read.data?.items[0] ?? null;
  const [form, setForm] = useState({ offsets: '', sendTime: '', enabled: true, channels: [] as Channel[] });
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!rule) return;
    setForm({
      offsets: rule.offsetsDays.join(', '),
      sendTime: rule.sendTime,
      enabled: rule.enabled,
      channels: [...rule.channels],
    });
  }, [rule]);

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!rule) return;
    setError(null);
    setInfo(null);
    setBusy(true);
    const { data, error: err } = await api.PUT('/api/v1/properties/{propertyId}/notification-rules/{ruleId}', {
      params: { path: { propertyId, ruleId: rule.id } },
      body: {
        version: rule.version,
        offsetsDays: parseOffsets(form.offsets),
        sendTime: form.sendTime,
        channels: form.channels,
        enabled: form.enabled,
      },
    });
    setBusy(false);
    if (!data) return setError(apiMessage(err));
    setInfo(t('common.saved'));
    read.reload();
  }

  async function reset() {
    if (!rule) return;
    setError(null);
    setInfo(null);
    const { data, error: err } = await api.POST('/api/v1/properties/{propertyId}/notification-rules/{ruleId}/reset', {
      params: { path: { propertyId, ruleId: rule.id } },
      body: { version: rule.version },
    });
    if (!data) return setError(apiMessage(err));
    setInfo(t('comms.reminders.resetDone'));
    read.reload();
  }

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('comms.reminders.title')}</h1>
      {error && <Notice kind="error">{error}</Notice>}
      {info && <Notice kind="info">{info}</Notice>}
      <ReadStates state={read.state} error={read.error} empty={!rule} onReload={read.reload}>
        {rule && (
          <Card title={t(rule.scope === 'platform' ? 'comms.reminders.platform' : 'comms.reminders.property')}>
            <form onSubmit={save} className="grid gap-3 sm:grid-cols-2">
              <Field
                label={t('comms.reminders.offsets')}
                value={form.offsets}
                onChange={(e) => setForm({ ...form, offsets: e.target.value })}
              />
              <Field
                label={t('comms.reminders.sendTime')}
                type="time"
                step={300}
                value={form.sendTime}
                onChange={(e) => setForm({ ...form, sendTime: e.target.value })}
              />
              <fieldset className="flex flex-col gap-1 text-sm">
                <legend className="font-medium">{t('comms.reminders.channels')}</legend>
                {CHANNELS.map((c) => (
                  <label key={c} className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={form.channels.includes(c)}
                      onChange={(e) =>
                        setForm({
                          ...form,
                          channels: e.target.checked ? [...form.channels, c] : form.channels.filter((x) => x !== c),
                        })
                      }
                    />
                    <EnumText prefix="comms.channel" value={c} />
                  </label>
                ))}
              </fieldset>
              <label className="flex items-center gap-2 self-start text-sm">
                <input
                  type="checkbox"
                  checked={form.enabled}
                  onChange={(e) => setForm({ ...form, enabled: e.target.checked })}
                />
                <span>{t('comms.reminders.enabled')}</span>
              </label>
              <p className="text-sm sm:col-span-2">{t('comms.reminders.help', { zone: ctx.timezone })}</p>
              <div className="flex flex-wrap gap-2 sm:col-span-2">
                <Button type="submit" disabled={busy}>
                  {t('common.save')}
                </Button>
                {rule.scope === 'property' && (
                  <Button type="button" variant="secondary" onClick={() => void reset()}>
                    {t('comms.reminders.reset')}
                  </Button>
                )}
              </div>
            </form>
          </Card>
        )}
      </ReadStates>
    </div>
  );
}
