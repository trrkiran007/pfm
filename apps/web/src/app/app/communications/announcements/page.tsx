'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useId, useState, type FormEvent } from 'react';
import { AudienceBuilder } from '../../../../components/announcement-audience';
import {
  CommsGate,
  ReadStates,
  StatusBadge,
  useLatestRead,
  type CommsCtx,
} from '../../../../components/communications-ui';
import { Button, Card, Field, Notice } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import type { AUDIENCE_KINDS } from '../../../../lib/communications';
import {
  ANNOUNCEMENT_STATUSES,
  CHANNELS,
  audienceOf,
  canCreateAnnouncements,
  canReadComms,
} from '../../../../lib/communications';
import { formatInstant } from '../../../../lib/format';
import { t } from '../../../../lib/i18n';
import { apiMessage } from '../../../../lib/messages';
import { EnumText } from '../../../../components/communications-ui';

/**
 * COM-04 (I7 slice 7, OQ-326, OQ-338): the property's announcements (filter by status) and a new draft: title, message, audience
 * and channels. Counts, plan limits and sending happen on the draft's page, all computed by the server.
 */
export default function AnnouncementsPage() {
  return <CommsGate allowed={canReadComms}>{(ctx) => <Announcements ctx={ctx} />}</CommsGate>;
}

type Channel = (typeof CHANNELS)[number];

function Announcements({ ctx }: { ctx: CommsCtx }) {
  const { propertyId } = ctx;
  const router = useRouter();
  const [status, setStatus] = useState<(typeof ANNOUNCEMENT_STATUSES)[number] | ''>('');
  const read = useLatestRead(
    () =>
      api.GET('/api/v1/properties/{propertyId}/announcements', {
        params: { path: { propertyId }, query: { limit: 50, ...(status ? { status } : {}) } },
      }),
    [propertyId, status],
  );
  const items = read.data?.items ?? [];
  const bodyId = useId();
  const [form, setForm] = useState({
    title: '',
    body: '',
    kind: 'property' as (typeof AUDIENCE_KINDS)[number],
    picked: [] as string[],
    channels: ['in_app', 'email'] as Channel[],
  });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function create(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    const { data, error: err } = await api.POST('/api/v1/properties/{propertyId}/announcements', {
      params: { path: { propertyId } },
      body: {
        title: form.title,
        body: form.body,
        audience: audienceOf(form.kind, form.picked),
        channels: form.channels,
      },
    });
    setBusy(false);
    if (!data) return setError(apiMessage(err));
    router.push(`/app/communications/announcements/${data.id}`);
  }

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('comms.announcements.title')}</h1>
      <Card title={t('comms.announcements.list')}>
        <div className="mb-3 max-w-xs">
          <label className="flex flex-col gap-1 text-sm">
            <span className="font-medium">{t('comms.announcements.statusFilter')}</span>
            <select
              className="rounded-md border border-slate-300 px-3 py-2 dark:border-slate-700 dark:bg-slate-900"
              value={status}
              onChange={(e) => setStatus(e.target.value as typeof status)}
            >
              <option value="">{t('comms.all')}</option>
              {ANNOUNCEMENT_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {t(`comms.announcementStatus.${s}`)}
                </option>
              ))}
            </select>
          </label>
        </div>
        <ReadStates state={read.state} error={read.error} empty={items.length === 0} onReload={read.reload}>
          <ul className="divide-y divide-slate-200 dark:divide-slate-800">
            {items.map((a) => (
              <li key={a.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <Link
                  className="min-w-0 break-words font-medium underline"
                  href={`/app/communications/announcements/${a.id}`}
                >
                  {a.title}
                </Link>
                <span className="flex items-center gap-2 text-xs">
                  <StatusBadge prefix="comms.announcementStatus" value={a.status} />
                  {formatInstant(a.updatedAt, ctx.timezone)}
                </span>
              </li>
            ))}
          </ul>
        </ReadStates>
      </Card>
      {canCreateAnnouncements(ctx.roles) && (
        <section id="compose">
          <Card title={t('comms.announcements.compose')}>
            {error && <Notice kind="error">{error}</Notice>}
            <form onSubmit={create} className="flex flex-col gap-3">
              <Field
                label={t('comms.announcements.titleField')}
                required
                value={form.title}
                onChange={(e) => setForm({ ...form, title: e.target.value })}
              />
              {/* A label outside the field: a wrapping label would add the text typed to the field's accessible name. */}
              <div className="flex flex-col gap-1 text-sm">
                <label htmlFor={bodyId} className="font-medium">
                  {t('comms.announcements.bodyField')}
                </label>
                <textarea
                  id={bodyId}
                  required
                  className="min-h-[8rem] rounded-md border border-slate-300 px-3 py-2 dark:border-slate-700 dark:bg-slate-900"
                  value={form.body}
                  onChange={(e) => setForm({ ...form, body: e.target.value })}
                />
              </div>
              <AudienceBuilder
                propertyId={propertyId}
                kind={form.kind}
                picked={form.picked}
                onChange={(kind, picked) => setForm({ ...form, kind, picked })}
              />
              <fieldset className="flex flex-wrap gap-4 text-sm">
                <legend className="mb-1 font-medium">{t('comms.announcements.channels')}</legend>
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
              <div>
                <Button type="submit" disabled={busy}>
                  {t('comms.announcements.saveDraft')}
                </Button>
              </div>
            </form>
          </Card>
        </section>
      )}
    </div>
  );
}
