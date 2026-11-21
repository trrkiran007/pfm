'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Button, Card, Field, Notice, Select } from '../../../components/ui';
import type { ResponseOf } from '@propsquare/contracts/client';
import { api, errorText } from '../../../lib/api';
import { t } from '../../../lib/i18n';

type Tenants = ResponseOf<'/api/v1/platform/tenants', 'get'>['items'];
type Plans = ResponseOf<'/api/v1/platform/plans', 'get'>['items'];

/** ADM-05 / ORG-01: platform console — tenants and provisioning. */
export default function PlatformPage() {
  const [tenants, setTenants] = useState<Tenants>([]);
  const [plans, setPlans] = useState<Plans>([]);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [form, setForm] = useState({
    legalName: '',
    planCode: 'STARTER',
    adminEmail: '',
    billingName: '',
    billingEmail: '',
  });

  const load = useCallback(async () => {
    const [tn, pl] = await Promise.all([api.GET('/api/v1/platform/tenants'), api.GET('/api/v1/platform/plans')]);
    if (tn.data) setTenants(tn.data.items);
    else setError(errorText(tn.error, t('common.error')));
    if (pl.data) setPlans(pl.data.items);
  }, []);
  useEffect(() => void load(), [load]);

  async function provision(e: FormEvent) {
    e.preventDefault();
    setError(null);
    const { data, error: err } = await api.POST('/api/v1/platform/tenants', {
      body: {
        legalName: form.legalName,
        planCode: form.planCode,
        country: 'IN',
        defaultCurrency: 'INR',
        defaultTimezone: 'Asia/Kolkata',
        billingContact: { name: form.billingName, email: form.billingEmail },
        firstAdmin: { email: form.adminEmail },
      },
    });
    if (!data) return setError(errorText(err, t('common.error')));
    setInfo(t('common.saved'));
    await load();
  }

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('platform.title')}</h1>
      {error && <Notice kind="error">{error}</Notice>}
      {info && <Notice kind="info">{info}</Notice>}
      <ul className="divide-y divide-slate-200 rounded-lg border border-slate-200 dark:divide-slate-800 dark:border-slate-800">
        {tenants.map((x) => (
          <li key={x.id} className="flex justify-between px-4 py-2">
            <span>{x.legalName}</span>
            <span className="text-sm text-slate-600">
              {plans.find((p) => p.id === x.planId)?.name} · {x.status}
            </span>
          </li>
        ))}
      </ul>
      <Card title={t('platform.provision')}>
        <form onSubmit={provision} className="grid gap-3 sm:grid-cols-2">
          <Field
            label={t('platform.legalName')}
            required
            value={form.legalName}
            onChange={(e) => setForm({ ...form, legalName: e.target.value })}
          />
          <Select
            label={t('platform.plan')}
            value={form.planCode}
            onChange={(e) => setForm({ ...form, planCode: e.target.value })}
          >
            {plans.map((p) => (
              <option key={p.code} value={p.code}>
                {p.name}
              </option>
            ))}
          </Select>
          <Field
            label={t('platform.adminEmail')}
            type="email"
            required
            value={form.adminEmail}
            onChange={(e) => setForm({ ...form, adminEmail: e.target.value })}
          />
          <Field
            label={t('platform.billingName')}
            required
            value={form.billingName}
            onChange={(e) => setForm({ ...form, billingName: e.target.value })}
          />
          <Field
            label={t('platform.billingEmail')}
            type="email"
            required
            value={form.billingEmail}
            onChange={(e) => setForm({ ...form, billingEmail: e.target.value })}
          />
          <div className="sm:col-span-2">
            <Button type="submit">{t('platform.provision')}</Button>
          </div>
        </form>
      </Card>
    </div>
  );
}
