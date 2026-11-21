'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { Button, Card, Field, Notice } from '../../../components/ui';
import type { ResponseOf } from '@propsquare/contracts/client';
import { api, errorText } from '../../../lib/api';
import { t } from '../../../lib/i18n';

type Tenant = ResponseOf<'/api/v1/tenant', 'get'>;
type Usage = ResponseOf<'/api/v1/tenant/usage', 'get'>;

/** ORG-02 profile, ORG-06 plan limits and usage. */
export default function SettingsPage() {
  const [tenant, setTenant] = useState<Tenant | null>(null);
  const [usage, setUsage] = useState<Usage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    void api
      .GET('/api/v1/tenant')
      .then(({ data, error: err }) => (data ? setTenant(data as Tenant) : setError(errorText(err, t('common.error')))));
    void api.GET('/api/v1/tenant/usage').then(({ data }) => data && setUsage(data));
  }, []);

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!tenant) return;
    setError(null);
    setSaved(false);
    const { data, error: err } = await api.PATCH('/api/v1/tenant', {
      body: {
        version: tenant.version,
        legalName: tenant.legalName,
        brandColour: tenant.brandColour,
        supportEmail: tenant.supportEmail || null,
        supportPhone: tenant.supportPhone || null,
        taxNumber: tenant.taxNumber || null,
      },
    });
    if (data) {
      setTenant(data);
      setSaved(true);
    } else setError(errorText(err, t('common.error')));
  }

  if (!tenant) return error ? <Notice kind="error">{error}</Notice> : <p aria-busy="true">{t('common.loading')}</p>;
  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('settings.title')}</h1>
      {error && <Notice kind="error">{error}</Notice>}
      {saved && <Notice kind="info">{t('common.saved')}</Notice>}
      <Card title={t('settings.title')}>
        <form onSubmit={save} className="grid gap-3 sm:grid-cols-2">
          <Field
            label={t('settings.legalName')}
            required
            value={tenant.legalName}
            onChange={(e) => setTenant({ ...tenant, legalName: e.target.value })}
          />
          <Field
            label={t('settings.brandColour')}
            type="color"
            value={tenant.brandColour ?? '#0f766e'}
            onChange={(e) => setTenant({ ...tenant, brandColour: e.target.value })}
          />
          <Field
            label={t('settings.supportEmail')}
            type="email"
            value={tenant.supportEmail ?? ''}
            onChange={(e) => setTenant({ ...tenant, supportEmail: e.target.value })}
          />
          <Field
            label={t('settings.supportPhone')}
            type="tel"
            value={tenant.supportPhone ?? ''}
            onChange={(e) => setTenant({ ...tenant, supportPhone: e.target.value })}
          />
          <Field
            label={t('settings.gstin')}
            value={tenant.taxNumber ?? ''}
            onChange={(e) => setTenant({ ...tenant, taxNumber: e.target.value.toUpperCase() })}
          />
          <div className="sm:col-span-2">
            <Button type="submit">{t('common.save')}</Button>
          </div>
        </form>
      </Card>
      {usage && (
        <Card title={`${t('settings.usage')} — ${usage.plan.name}`}>
          <dl className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-4">
            {(['properties', 'staffUsers', 'units', 'members'] as const).map((k) => (
              <div key={k}>
                <dt className="text-slate-600 dark:text-slate-400">{k}</dt>
                <dd className="font-medium">
                  {usage.usage[k]} / {usage.limits[k] ?? '∞'}
                </dd>
              </div>
            ))}
          </dl>
        </Card>
      )}
    </div>
  );
}
