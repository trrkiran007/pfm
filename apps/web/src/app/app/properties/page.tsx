'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Button, Card, Field, Notice, Select } from '../../../components/ui';
import type { ResponseOf } from '@propsquare/contracts/client';
import { api, errorText } from '../../../lib/api';
import { t } from '../../../lib/i18n';
import { useSession } from '../../../lib/session';

type Property = ResponseOf<'/api/v1/properties', 'get'>['items'][number];

/** ORG-03 (create from template), ORG-08 (scoped list). */
export default function PropertiesPage() {
  const { me, reload } = useSession();
  const [items, setItems] = useState<Property[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState({
    templateCode: 'RESIDENTIAL_COMMUNITY' as 'RESIDENTIAL_COMMUNITY' | 'CLUBHOUSE_GYM',
    name: '',
    line1: '',
    city: '',
    state: '',
    postalCode: '',
  });
  const canCreate = me?.grants.some((g) => g.role === 'TENANT_ADMIN');

  const load = useCallback(async () => {
    const { data, error: err } = await api.GET('/api/v1/properties', { params: { query: { include: 'modules' } } });
    if (data) setItems(data.items as Property[]);
    else setError(errorText(err, t('common.error')));
  }, []);
  useEffect(() => void load(), [load]);

  async function create(e: FormEvent) {
    e.preventDefault();
    setError(null);
    const { error: err } = await api.POST('/api/v1/properties', {
      body: {
        templateCode: form.templateCode,
        name: form.name,
        timezone: 'Asia/Kolkata',
        currency: 'INR',
        address: { line1: form.line1, city: form.city, state: form.state, postalCode: form.postalCode, country: 'IN' },
      },
    });
    if (err) return setError(errorText(err, t('common.error')));
    setForm({ ...form, name: '', line1: '' });
    await Promise.all([load(), reload()]);
  }

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('properties.title')}</h1>
      {error && <Notice kind="error">{error}</Notice>}
      {!items ? (
        <p aria-busy="true">{t('common.loading')}</p>
      ) : items.length === 0 ? (
        <p>{t('common.empty')}</p>
      ) : (
        <ul className="grid gap-3 sm:grid-cols-2">
          {items.map((p) => (
            <li key={p.id} className="rounded-lg border border-slate-200 p-4 dark:border-slate-800">
              <p className="font-medium">{p.name}</p>
              <p className="text-sm text-slate-600 dark:text-slate-400">
                {t(`template.${p.type}`)} · {t(`properties.status.${p.status}`)}
              </p>
              <p className="mt-2 text-xs text-slate-500">
                {Object.entries(p.modules ?? {})
                  .filter(([, on]) => on)
                  .map(([m]) => m)
                  .join(' · ')}
              </p>
            </li>
          ))}
        </ul>
      )}
      {canCreate && (
        <Card title={t('properties.new')}>
          <form onSubmit={create} className="grid gap-3 sm:grid-cols-2">
            <Select
              label={t('properties.template')}
              value={form.templateCode}
              onChange={(e) => setForm({ ...form, templateCode: e.target.value as typeof form.templateCode })}
            >
              <option value="RESIDENTIAL_COMMUNITY">{t('template.RESIDENTIAL_COMMUNITY')}</option>
              <option value="CLUBHOUSE_GYM">{t('template.CLUBHOUSE_GYM')}</option>
            </Select>
            <Field
              label={t('properties.name')}
              required
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
            />
            <Field
              label={t('properties.address')}
              required
              value={form.line1}
              onChange={(e) => setForm({ ...form, line1: e.target.value })}
            />
            <Field
              label={t('properties.city')}
              required
              value={form.city}
              onChange={(e) => setForm({ ...form, city: e.target.value })}
            />
            <Field
              label={t('properties.state')}
              required
              value={form.state}
              onChange={(e) => setForm({ ...form, state: e.target.value })}
            />
            <Field
              label={t('properties.postalCode')}
              required
              value={form.postalCode}
              onChange={(e) => setForm({ ...form, postalCode: e.target.value })}
            />
            <div className="sm:col-span-2">
              <Button type="submit">{t('properties.create')}</Button>
            </div>
          </form>
        </Card>
      )}
    </div>
  );
}
