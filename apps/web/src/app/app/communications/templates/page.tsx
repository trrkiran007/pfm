'use client';

import { useEffect, useState } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import {
  CommsGate,
  EnumText,
  ReadStates,
  StatusBadge,
  useLatestRead,
  type CommsCtx,
} from '../../../../components/communications-ui';
import { Button, Card, Notice, Select } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import { canEditComms, canReadComms } from '../../../../lib/communications';
import { t } from '../../../../lib/i18n';
import { newIdempotencyKey } from '../../../../lib/idempotency';
import { apiMessage } from '../../../../lib/messages';

type Template = ResponseOf<'/api/v1/properties/{propertyId}/notification-templates', 'get'>['items'][number];
type Rendered = ResponseOf<
  '/api/v1/properties/{propertyId}/notification-templates/{templateId}/preview',
  'post'
>['rendered'];

/**
 * COM-05 / COM-15 (OQ-334, OQ-338): the effective template per notice and channel. Tenant admin and property manager edit,
 * preview, test-send and reset; WhatsApp shows its approval status and offers only the approved mappings the server lists. Merge
 * fields and rendering are the server's (an unknown field is its 400).
 */
export default function TemplatesPage() {
  return <CommsGate allowed={canReadComms}>{(ctx) => <Templates ctx={ctx} />}</CommsGate>;
}

function Templates({ ctx }: { ctx: CommsCtx }) {
  const { propertyId } = ctx;
  const canEdit = canEditComms(ctx.roles);
  const read = useLatestRead(
    () =>
      api.GET('/api/v1/properties/{propertyId}/notification-templates', {
        params: { path: { propertyId }, query: { limit: 200 } },
      }),
    [propertyId],
  );
  const items = read.data?.items ?? [];
  const [selected, setSelected] = useState<string | null>(null);
  const current = items.find((i) => i.id === selected) ?? null;

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('comms.templates.title')}</h1>
      <Card title={t('comms.templates.list')}>
        <ReadStates state={read.state} error={read.error} empty={items.length === 0} onReload={read.reload}>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <caption className="sr-only">{t('comms.templates.list')}</caption>
              <thead>
                <tr>
                  <th scope="col" className="py-1 pr-2">
                    {t('comms.templates.key')}
                  </th>
                  <th scope="col" className="px-2 py-1">
                    {t('comms.templates.channel')}
                  </th>
                  <th scope="col" className="px-2 py-1">
                    {t('comms.templates.source')}
                  </th>
                  <th scope="col" className="px-2 py-1">
                    {t('comms.templates.approval')}
                  </th>
                  <th scope="col" className="px-2 py-1">
                    <span className="sr-only">{t('comms.templates.open')}</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {items.map((i) => (
                  <tr key={i.id} className="border-t border-slate-200 dark:border-slate-800">
                    <td className="break-all py-2 pr-2">{i.templateKey}</td>
                    <td className="px-2 py-2">
                      <EnumText prefix="comms.channel" value={i.channel} />
                    </td>
                    <td className="px-2 py-2">
                      <EnumText prefix="comms.templates.sourceOf" value={i.source} />
                    </td>
                    <td className="px-2 py-2">
                      {i.whatsapp ? <StatusBadge prefix="comms.approval" value={i.whatsapp.approvalStatus} /> : '—'}
                    </td>
                    <td className="px-2 py-2">
                      <Button variant="secondary" onClick={() => setSelected(i.id)}>
                        {t('comms.templates.open')}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </ReadStates>
      </Card>
      {current && (
        <Editor
          key={`${current.id}:${current.version}`}
          propertyId={propertyId}
          template={current}
          canEdit={canEdit}
          onSaved={(id) => {
            setSelected(id);
            read.reload();
          }}
        />
      )}
    </div>
  );
}

function Editor({
  propertyId,
  template,
  canEdit,
  onSaved,
}: {
  propertyId: string;
  template: Template;
  canEdit: boolean;
  onSaved: (id: string) => void;
}) {
  const [subject, setSubject] = useState(template.subject ?? '');
  const [body, setBody] = useState(template.body ?? '');
  const [mapping, setMapping] = useState(template.whatsapp?.mappingId ?? '');
  const [rendered, setRendered] = useState<Rendered | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [testKey, setTestKey] = useState(newIdempotencyKey);
  useEffect(() => setRendered(null), [subject, body, mapping]);
  const whatsapp = template.channel === 'whatsapp';
  const path = { propertyId, templateId: template.id };
  const draft = whatsapp
    ? mapping && mapping !== template.whatsapp?.mappingId
      ? { whatsappTemplateId: mapping }
      : {}
    : {
        ...(subject !== (template.subject ?? '') ? { subject } : {}),
        ...(body !== (template.body ?? '') ? { body } : {}),
      };

  async function run<T>(call: () => Promise<{ data?: T; error?: unknown }>, done: (d: T) => void) {
    setError(null);
    setInfo(null);
    setBusy(true);
    const { data, error: err } = await call();
    setBusy(false);
    if (data) done(data);
    else setError(apiMessage(err));
  }

  return (
    <Card title={t('comms.templates.editor', { key: template.templateKey })}>
      <div className="flex flex-col gap-3 text-sm">
        {error && <Notice kind="error">{error}</Notice>}
        {info && <Notice kind="info">{info}</Notice>}
        <p>
          {t('comms.templates.fields')}: <span className="break-all font-mono">{template.mergeFields.join(', ')}</span>
        </p>
        {whatsapp ? (
          <>
            <p>
              {t('comms.templates.approval')}:{' '}
              <StatusBadge prefix="comms.approval" value={template.whatsapp?.approvalStatus ?? null} />
            </p>
            {template.whatsapp?.bodyPreview && <p className="break-words">{template.whatsapp.bodyPreview}</p>}
            <Select
              label={t('comms.templates.mapping')}
              disabled={!canEdit}
              value={mapping}
              onChange={(e) => setMapping(e.target.value)}
            >
              <option value="">—</option>
              {(template.whatsapp?.choices ?? []).map((c) => (
                <option key={c.id} value={c.id}>
                  {c.providerTemplateName} ({c.language})
                </option>
              ))}
            </Select>
          </>
        ) : (
          <>
            <label className="flex flex-col gap-1">
              <span className="font-medium">{t('comms.templates.subject')}</span>
              <input
                className="rounded-md border border-slate-300 px-3 py-2 dark:border-slate-700 dark:bg-slate-900"
                value={subject}
                disabled={!canEdit}
                onChange={(e) => setSubject(e.target.value)}
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="font-medium">{t('comms.templates.body')}</span>
              <textarea
                className="min-h-[8rem] rounded-md border border-slate-300 px-3 py-2 dark:border-slate-700 dark:bg-slate-900"
                value={body}
                disabled={!canEdit}
                onChange={(e) => setBody(e.target.value)}
              />
            </label>
          </>
        )}
        {canEdit && (
          <div className="flex flex-wrap gap-2">
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() =>
                void run(
                  () =>
                    api.POST('/api/v1/properties/{propertyId}/notification-templates/{templateId}/preview', {
                      params: { path },
                      body: draft,
                    }),
                  (d) => setRendered(d.rendered),
                )
              }
            >
              {t('comms.templates.preview')}
            </Button>
            <Button
              disabled={busy || Object.keys(draft).length === 0}
              onClick={() =>
                void run(
                  () =>
                    api.PUT('/api/v1/properties/{propertyId}/notification-templates/{templateId}', {
                      params: { path },
                      body: { version: template.version, ...draft },
                    }),
                  (d) => {
                    setInfo(t('common.saved'));
                    onSaved(d.id);
                  },
                )
              }
            >
              {t('common.save')}
            </Button>
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() =>
                void run(
                  () =>
                    api.POST('/api/v1/properties/{propertyId}/notification-templates/{templateId}/test-send', {
                      params: { path, header: { 'idempotency-key': testKey } },
                    }),
                  () => {
                    setInfo(t('comms.templates.testSent'));
                    setTestKey(newIdempotencyKey());
                  },
                )
              }
            >
              {t('comms.templates.testSend')}
            </Button>
            {template.source === 'property' && (
              <Button
                variant="danger"
                disabled={busy}
                onClick={() =>
                  void run(
                    () =>
                      api.POST('/api/v1/properties/{propertyId}/notification-templates/{templateId}/reset', {
                        params: { path },
                        body: { version: template.version },
                      }),
                    (d) => {
                      setInfo(t('comms.templates.resetDone'));
                      onSaved(d.id);
                    },
                  )
                }
              >
                {t('comms.templates.reset')}
              </Button>
            )}
          </div>
        )}
        {rendered && (
          <section
            aria-label={t('comms.templates.previewTitle')}
            className="rounded-md bg-slate-50 p-3 dark:bg-slate-900"
          >
            <h3 className="mb-1 font-semibold">{t('comms.templates.previewTitle')}</h3>
            {rendered.channel === 'email' && (
              <>
                <p className="font-medium">{rendered.subject}</p>
                <p className="whitespace-pre-line break-words">{rendered.text}</p>
              </>
            )}
            {rendered.channel === 'in_app' && (
              <>
                <p className="font-medium">{rendered.title}</p>
                <p className="whitespace-pre-line break-words">{rendered.body}</p>
              </>
            )}
            {rendered.channel === 'whatsapp' && <p className="break-words">{rendered.preview}</p>}
          </section>
        )}
      </div>
    </Card>
  );
}
