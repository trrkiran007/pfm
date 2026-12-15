'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect, useId, useState } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { AudienceBuilder } from '../../../../../components/announcement-audience';
import {
  CommsGate,
  EnumText,
  ReadStates,
  StatusBadge,
  useLatestRead,
  type CommsCtx,
} from '../../../../../components/communications-ui';
import { Button, Card, Field, Notice } from '../../../../../components/ui';
import { api } from '../../../../../lib/api';
import type { AUDIENCE_KINDS } from '../../../../../lib/communications';
import {
  CHANNELS,
  audienceOf,
  canCancelAnnouncements,
  canCreateAnnouncements,
  canReadComms,
  cancelFailureKey,
  isoToLocalInput,
  localInputToIso,
  pickedOf,
  sendBlockedKey,
} from '../../../../../lib/communications';
import { errorCodeOf } from '../../../../../lib/errors';
import { formatInstant } from '../../../../../lib/format';
import { t } from '../../../../../lib/i18n';
import { newIdempotencyKey } from '../../../../../lib/idempotency';
import { apiMessage } from '../../../../../lib/messages';

type Announcement = ResponseOf<'/api/v1/properties/{propertyId}/announcements/{announcementId}', 'get'>;
type Counts = ResponseOf<'/api/v1/properties/{propertyId}/announcements/{announcementId}/audience-preview', 'post'>;
type Channel = (typeof CHANNELS)[number];

/**
 * COM-04 (I7 slice 7; OQ-326, OQ-338, OQ-428, R47, R49): one announcement. A draft or scheduled one is edited (version-checked),
 * its audience counted by the server, sent now or scheduled (Idempotency-Key), and cancelled. A cancel that loses to the send
 * (the tick took it first) is the server's 409 and is said so (OQ-428: no recall in MVP). Attachments upload through a signed
 * link and are confirmed by the server. R64 M1: Count, Send now and Schedule act on the saved version, so they are disabled
 * while the form has unsaved changes (with a notice to save first). R64 m1: the schedule time is a property-zone wall time.
 */
export default function AnnouncementPage() {
  return <CommsGate allowed={canReadComms}>{(ctx) => <Detail ctx={ctx} />}</CommsGate>;
}

function Detail({ ctx }: { ctx: CommsCtx }) {
  const { propertyId } = ctx;
  const { announcementId } = useParams<{ announcementId: string }>();
  const read = useLatestRead(
    () =>
      api.GET('/api/v1/properties/{propertyId}/announcements/{announcementId}', {
        params: { path: { propertyId, announcementId } },
      }),
    [propertyId, announcementId],
  );
  const a = read.data;
  return (
    <div className="flex flex-col gap-6">
      <p className="text-sm">
        <Link className="underline" href="/app/communications/announcements">
          {t('comms.announcements.back')}
        </Link>
      </p>
      {/* R64 m5: the answer shown is this announcement's (a changed id drops the earlier one); a failed reload says so. */}
      <ReadStates
        state={read.state === 'error' ? 'error' : a ? 'ready' : read.state}
        error={read.error}
        onReload={read.reload}
      >
        {a && <Body key={a.version} ctx={ctx} a={a} onChanged={read.reload} />}
      </ReadStates>
    </div>
  );
}

function Body({ ctx, a, onChanged }: { ctx: CommsCtx; a: Announcement; onChanged: () => void }) {
  const { propertyId } = ctx;
  const path = { propertyId, announcementId: a.id };
  const editable = (a.status === 'draft' || a.status === 'scheduled') && canCreateAnnouncements(ctx.roles);
  const [saved] = useState(() => ({
    title: a.title,
    body: a.body,
    kind: a.audience.kind as (typeof AUDIENCE_KINDS)[number],
    picked: pickedOf(a.audience as { kind: string } & Record<string, unknown>),
    channels: [...a.channels] as Channel[],
  }));
  const [form, setForm] = useState(saved);
  const bodyId = useId();
  // R64 M1: unsaved edits (order of picks and channels does not matter).
  const norm = (f: typeof saved) =>
    JSON.stringify({ ...f, picked: [...f.picked].sort(), channels: [...f.channels].sort() });
  const dirty = editable && norm(form) !== norm(saved);
  const blocked = sendBlockedKey(dirty);
  const [when, setWhen] = useState(() => isoToLocalInput(a.scheduledAt, ctx.timezone));
  const whenIso = localInputToIso(when, ctx.timezone);
  const [counts, setCounts] = useState<Counts | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [sendKey] = useState(newIdempotencyKey);
  const [file, setFile] = useState<File | null>(null);
  useEffect(() => setCounts(null), [form]);

  async function step<T>(call: () => Promise<{ data?: T; error?: unknown }>, ok: (d: T) => void, failKey?: string) {
    setError(null);
    setInfo(null);
    setBusy(true);
    const { data, error: err } = await call().catch(() => ({ data: undefined, error: undefined }));
    setBusy(false);
    if (data) return ok(data);
    const special = failKey ?? null;
    setError(special ? t(special) : apiMessage(err));
  }

  const save = () =>
    step(
      () =>
        api.PATCH('/api/v1/properties/{propertyId}/announcements/{announcementId}', {
          params: { path },
          body: {
            version: a.version,
            title: form.title,
            body: form.body,
            audience: audienceOf(form.kind, form.picked),
            channels: form.channels,
          },
        }),
      () => onChanged(),
    );

  const preview = () =>
    step(
      () =>
        api.POST('/api/v1/properties/{propertyId}/announcements/{announcementId}/audience-preview', {
          params: { path },
        }),
      (d) => setCounts(d),
    );

  const send = (scheduledAt: string | null) =>
    step(
      () =>
        api.POST('/api/v1/properties/{propertyId}/announcements/{announcementId}/send', {
          params: { path, header: { 'idempotency-key': sendKey } },
          body: { version: a.version, ...(scheduledAt ? { scheduledAt } : {}) },
        }),
      () => onChanged(),
    );

  async function cancel() {
    setError(null);
    setInfo(null);
    setBusy(true);
    const { data, error: err } = await api.POST(
      '/api/v1/properties/{propertyId}/announcements/{announcementId}/cancel',
      { params: { path }, body: { version: a.version } },
    );
    setBusy(false);
    if (data) return onChanged();
    const lost = cancelFailureKey(errorCodeOf(err));
    setError(lost ? t(lost) : apiMessage(err));
  }

  async function upload() {
    if (!file) return;
    setError(null);
    setBusy(true);
    const signed = await api.POST(
      '/api/v1/properties/{propertyId}/announcements/{announcementId}/attachments/upload-url',
      {
        params: { path },
        body: {
          fileName: file.name,
          contentType: file.type as 'application/pdf' | 'image/png' | 'image/jpeg',
          sizeBytes: file.size,
        },
      },
    );
    if (!signed.data) {
      setBusy(false);
      return setError(apiMessage(signed.error));
    }
    const formData = new FormData();
    for (const [k, v] of Object.entries(signed.data.fields)) formData.append(k, v);
    formData.append('file', file);
    const put = await fetch(signed.data.url, { method: 'POST', body: formData }).catch(() => null);
    if (!put || !put.ok) {
      setBusy(false);
      return setError(t('comms.attachments.uploadFailed'));
    }
    const confirmed = await api.POST(
      '/api/v1/properties/{propertyId}/announcements/{announcementId}/attachments/{attachmentId}/confirm',
      { params: { path: { ...path, attachmentId: signed.data.attachmentId } } },
    );
    setBusy(false);
    if (!confirmed.data) return setError(apiMessage(confirmed.error));
    setFile(null);
    onChanged();
  }

  return (
    <>
      <h1 className="break-words text-2xl font-semibold">{a.title}</h1>
      <p className="flex flex-wrap items-center gap-2 text-sm">
        <StatusBadge prefix="comms.announcementStatus" value={a.status} />
        {a.scheduledAt && t('comms.announcements.scheduledFor', { at: formatInstant(a.scheduledAt, ctx.timezone) })}
        {a.sentAt && t('comms.announcements.sentAt', { at: formatInstant(a.sentAt, ctx.timezone) })}
        {a.recipientCount !== null && t('comms.announcements.recipients', { count: a.recipientCount })}
        {a.cancelReason && <StatusBadge prefix="comms.cancelReason" value={a.cancelReason} />}
      </p>
      {error && <Notice kind="error">{error}</Notice>}
      {info && <Notice kind="info">{info}</Notice>}
      <Card title={t('comms.announcements.content')}>
        <div className="flex flex-col gap-3">
          <Field
            label={t('comms.announcements.titleField')}
            disabled={!editable}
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
              disabled={!editable}
              className="min-h-[8rem] rounded-md border border-slate-300 px-3 py-2 dark:border-slate-700 dark:bg-slate-900"
              value={form.body}
              onChange={(e) => setForm({ ...form, body: e.target.value })}
            />
          </div>
          <AudienceBuilder
            propertyId={propertyId}
            kind={form.kind}
            picked={form.picked}
            disabled={!editable}
            onChange={(kind, picked) => setForm({ ...form, kind, picked })}
          />
          <fieldset className="flex flex-wrap gap-4 text-sm" disabled={!editable}>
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
          {editable && (
            <div className="flex flex-wrap gap-2">
              <Button variant="secondary" disabled={busy} onClick={() => void save()}>
                {t('common.save')}
              </Button>
              <Button variant="secondary" disabled={busy || dirty} onClick={() => void preview()}>
                {t('comms.announcements.count')}
              </Button>
            </div>
          )}
          {blocked && <Notice kind="info">{t(blocked)}</Notice>}
          {counts && (
            <p role="status" className="text-sm">
              {t('comms.announcements.counts', {
                recipients: counts.recipients,
                inApp: counts.channels.in_app,
                email: counts.channels.email,
                whatsapp: counts.channels.whatsapp,
              })}
            </p>
          )}
        </div>
      </Card>
      {editable && (
        <Card title={t('comms.announcements.sendTitle')}>
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap gap-2">
              <Button disabled={busy || dirty} onClick={() => void send(null)}>
                {t('comms.announcements.sendNow')}
              </Button>
            </div>
            <div className="flex flex-wrap items-end gap-2">
              <Field
                label={t('comms.announcements.when')}
                type="datetime-local"
                value={when}
                onChange={(e) => setWhen(e.target.value)}
              />
              <Button variant="secondary" disabled={busy || dirty || !whenIso} onClick={() => void send(whenIso)}>
                {t('comms.announcements.schedule')}
              </Button>
            </div>
          </div>
        </Card>
      )}
      {(a.status === 'draft' || a.status === 'scheduled') && canCancelAnnouncements(ctx.roles) && (
        <div>
          <Button variant="danger" disabled={busy} onClick={() => void cancel()}>
            {t('comms.announcements.cancel')}
          </Button>
        </div>
      )}
      <Card title={t('comms.attachments.title')}>
        <div className="flex flex-col gap-2 text-sm">
          {a.attachments.length === 0 ? (
            <p>{t('comms.attachments.none')}</p>
          ) : (
            <ul className="flex flex-col gap-1">
              {a.attachments.map((f) => (
                <li key={f.id}>
                  {f.downloadUrl ? (
                    <a className="underline" href={f.downloadUrl} rel="noopener noreferrer" target="_blank">
                      {f.fileName}
                    </a>
                  ) : (
                    f.fileName
                  )}
                </li>
              ))}
            </ul>
          )}
          {editable && (
            <div className="flex flex-wrap items-end gap-2">
              <label className="flex flex-col gap-1">
                <span className="font-medium">{t('comms.attachments.choose')}</span>
                <input
                  type="file"
                  accept="application/pdf,image/png,image/jpeg"
                  onChange={(e) => setFile(e.target.files?.[0] ?? null)}
                />
              </label>
              <Button variant="secondary" disabled={busy || !file} onClick={() => void upload()}>
                {t('comms.attachments.upload')}
              </Button>
            </div>
          )}
        </div>
      </Card>
    </>
  );
}
