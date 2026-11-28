'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { BillingGate, ErrorNotice, keyed, type BillingCtx } from '../../../../components/billing-ui';
import { PageStates, SignedUpload, TextArea } from '../../../../components/payments-ui';
import { Button, Card, Notice } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import { errorCodeOf } from '../../../../lib/errors';
import { createAttempt } from '../../../../lib/idempotency';
import { canEditDocumentTemplate, canReadDocumentTemplate } from '../../../../lib/payments/access';
import { itemState } from '../../../../lib/payments/view-state';
import { t } from '../../../../lib/i18n';

type Template = ResponseOf<'/api/v1/properties/{propertyId}/document-template', 'get'>;
const IMAGE_TYPES = ['image/png', 'image/jpeg'] as const;

/**
 * RCT-04 / OQ-100 / ADR-0017: the property's receipt and invoice template: logo and signature images (signed upload, named by
 * their id) and the footer text. Every save is a new version; documents issued afterwards print it. A stale version is 409.
 */
export default function TemplatePage() {
  return <BillingGate allowed={canReadDocumentTemplate}>{(ctx) => <TemplateScreen ctx={ctx} />}</BillingGate>;
}

function TemplateScreen({ ctx }: { ctx: BillingCtx }) {
  const { propertyId } = ctx;
  const canEdit = canEditDocumentTemplate(ctx.roles);
  const [template, setTemplate] = useState<Template | null>(null);
  const [footer, setFooter] = useState('');
  const [logo, setLogo] = useState<string | null>(null);
  const [signature, setSignature] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const logoAttempt = useRef(createAttempt());
  const signatureAttempt = useRef(createAttempt());

  const load = useCallback(async () => {
    const res = await api
      .GET('/api/v1/properties/{propertyId}/document-template', { params: { path: { propertyId } } })
      .catch(() => null);
    if (res?.data) {
      setTemplate(res.data);
      setFooter(res.data.footerText ?? '');
      setLogo(res.data.logoImageId);
      setSignature(res.data.signatureImageId);
      setError(null);
    } else setError(res?.error ?? { error: { code: 'NETWORK' } });
  }, [propertyId]);
  useEffect(() => void load(), [load]);

  const request = (purpose: 'logo' | 'signature') => async (contentType: string) => {
    const res = await keyed(
      purpose === 'logo' ? logoAttempt.current : signatureAttempt.current,
      (key) =>
        api.POST('/api/v1/properties/{propertyId}/document-template/image-uploads', {
          params: { path: { propertyId }, header: { 'idempotency-key': key } },
          body: { purpose, contentType: contentType as (typeof IMAGE_TYPES)[number] },
        }),
      { purpose, contentType },
      propertyId,
    );
    if (!res?.data) return { ok: false as const, error: res?.error ?? { error: { code: 'NETWORK' } } };
    return { ok: true as const, url: res.data.url, fields: res.data.fields, ref: res.data.imageId };
  };

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!template) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    const res = await api
      .PUT('/api/v1/properties/{propertyId}/document-template', {
        params: { path: { propertyId } },
        body: {
          version: template.version,
          footerText: footer.trim() ? footer : null,
          logoImageId: logo,
          signatureImageId: signature,
        },
      })
      .catch(() => null);
    setBusy(false);
    if (res?.data) {
      setTemplate(res.data);
      setNotice(t('payments.template.saved', { version: res.data.version }));
    } else setError(res?.error ?? { error: { code: 'NETWORK' } });
  }

  if (!template) return <PageStates state={itemState(template, error)} error={error} onReload={() => void load()} />;
  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('payments.template.title')}</h1>
      <p className="text-sm">{t('payments.template.help')}</p>
      {notice && <Notice kind="info">{notice}</Notice>}
      {error !== null && <ErrorNotice error={error} onReload={() => void load()} />}
      {errorCodeOf(error) === 'VERSION_CONFLICT' && <Notice kind="info">{t('payments.template.conflict')}</Notice>}
      <Card title={t('payments.template.version', { version: template.version })}>
        <form onSubmit={save} className="flex flex-col gap-4 text-sm">
          <p>
            {t('payments.template.logo')}: {logo ? t('payments.template.imageSet') : t('payments.template.imageNone')} ·{' '}
            {t('payments.template.signature')}:{' '}
            {signature ? t('payments.template.imageSet') : t('payments.template.imageNone')}
          </p>
          {canEdit && (
            <div className="grid gap-4 sm:grid-cols-2">
              <SignedUpload
                label={t('payments.template.uploadLogo')}
                accept={IMAGE_TYPES}
                request={request('logo')}
                onStored={setLogo}
              />
              <SignedUpload
                label={t('payments.template.uploadSignature')}
                accept={IMAGE_TYPES}
                request={request('signature')}
                onStored={setSignature}
              />
            </div>
          )}
          {canEdit ? (
            <TextArea label={t('payments.template.footer')} value={footer} onChange={setFooter} />
          ) : (
            <p>{template.footerText ?? t('payments.template.noFooter')}</p>
          )}
          {canEdit && (
            <div className="flex flex-wrap gap-2">
              <Button type="submit" disabled={busy}>
                {t('common.save')}
              </Button>
              {logo && (
                <Button type="button" variant="secondary" onClick={() => setLogo(null)}>
                  {t('payments.template.removeLogo')}
                </Button>
              )}
              {signature && (
                <Button type="button" variant="secondary" onClick={() => setSignature(null)}>
                  {t('payments.template.removeSignature')}
                </Button>
              )}
            </div>
          )}
        </form>
      </Card>
    </div>
  );
}
