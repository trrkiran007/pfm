'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { StatusBadge, Placeholder } from '../../../components/booking-ui';
import { Button, Card, Field, Notice, Select } from '../../../components/ui';
import { api } from '../../../lib/api';
import { t } from '../../../lib/i18n';
import { apiMessage } from '../../../lib/messages';
import { useActiveProperty } from '../../../lib/use-property';
import { useSession } from '../../../lib/session';

type Amenity = ResponseOf<'/api/v1/properties/{propertyId}/amenities', 'get'>['items'][number];

/** AMN-01 staff catalogue: list every amenity of the property and create one. Managers (amenity:update) can create. */
export default function AmenitiesPage() {
  const router = useRouter();
  const { me } = useSession();
  const prop = useActiveProperty();
  const [items, setItems] = useState<Amenity[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState({
    name: '',
    category: '',
    mode: 'exclusive' as 'exclusive' | 'shared',
    capacity: '10',
    slotMinutes: '60',
    bufferMinutes: '0',
    approvalMode: 'auto_confirm' as 'auto_confirm' | 'staff_approval',
  });
  const canManage = me?.grants.some((g) => g.role === 'TENANT_ADMIN' || g.role === 'PROPERTY_MANAGER') ?? false;
  const propertyId = prop.propertyId;

  const load = useCallback(async () => {
    if (!propertyId) return;
    const { data, error: err } = await api.GET('/api/v1/properties/{propertyId}/amenities', {
      params: { path: { propertyId }, query: { limit: 200 } },
    });
    if (data) {
      setItems(data.items);
      setError(null);
    } else setError(apiMessage(err));
  }, [propertyId]);
  useEffect(() => void load(), [load]);

  async function create(e: FormEvent) {
    e.preventDefault();
    if (!propertyId) return;
    setError(null);
    setSaving(true);
    const { data, error: err } = await api.POST('/api/v1/properties/{propertyId}/amenities', {
      params: { path: { propertyId } },
      body: {
        name: form.name,
        category: form.category,
        mode: form.mode,
        ...(form.mode === 'shared' ? { capacity: Number(form.capacity) } : {}),
        slotMinutes: Number(form.slotMinutes),
        bufferMinutes: Number(form.bufferMinutes),
        approvalMode: form.approvalMode,
      },
    });
    setSaving(false);
    if (data) return router.push(`/app/amenities/${data.id}`);
    setError(apiMessage(err));
  }

  if (prop.status === 'loading' || prop.status === 'idle') return <Placeholder kind="loading" />;
  if (!propertyId || prop.status === 'error' || !prop.enabled('amenities')) {
    return <Notice kind="error">{t('amenities.moduleOff')}</Notice>;
  }

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('amenities.title')}</h1>
      {error && <Notice kind="error">{error}</Notice>}
      <Card title={t('amenities.listTitle')}>
        {!items ? (
          <Placeholder kind="loading" />
        ) : items.length === 0 ? (
          <Placeholder kind="empty">{t('amenities.empty')}</Placeholder>
        ) : (
          <ul className="grid gap-3 sm:grid-cols-2">
            {items.map((a) => (
              <li key={a.id} className="rounded-lg border border-slate-200 p-4 dark:border-slate-800">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Link href={`/app/amenities/${a.id}`} className="font-medium underline-offset-2 hover:underline">
                    {a.name}
                  </Link>
                  <StatusBadge kind="amenity" status={a.status} />
                </div>
                <p className="text-sm text-slate-600 dark:text-slate-400">
                  {a.category} · {t(`amenities.mode.${a.mode}`)}
                  {a.mode === 'shared' ? ` · ${t('amenities.capacityValue', { count: a.capacity })}` : ''}
                </p>
              </li>
            ))}
          </ul>
        )}
      </Card>
      {canManage && (
        <Card title={t('amenities.new')}>
          <form onSubmit={create} className="grid gap-3 sm:grid-cols-2">
            <Field
              label={t('amenities.name')}
              required
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
            />
            <Field
              label={t('amenities.category')}
              required
              value={form.category}
              onChange={(e) => setForm({ ...form, category: e.target.value })}
            />
            <Select
              label={t('amenities.mode')}
              value={form.mode}
              onChange={(e) => setForm({ ...form, mode: e.target.value as typeof form.mode })}
            >
              <option value="exclusive">{t('amenities.mode.exclusive')}</option>
              <option value="shared">{t('amenities.mode.shared')}</option>
            </Select>
            {form.mode === 'shared' && (
              <Field
                label={t('amenities.capacity')}
                required
                type="number"
                min={1}
                max={500}
                value={form.capacity}
                onChange={(e) => setForm({ ...form, capacity: e.target.value })}
              />
            )}
            <Field
              label={t('amenities.slotMinutes')}
              required
              type="number"
              min={15}
              max={1440}
              step={15}
              value={form.slotMinutes}
              onChange={(e) => setForm({ ...form, slotMinutes: e.target.value })}
            />
            <Field
              label={t('amenities.bufferMinutes')}
              type="number"
              min={0}
              max={240}
              value={form.bufferMinutes}
              onChange={(e) => setForm({ ...form, bufferMinutes: e.target.value })}
            />
            <Select
              label={t('amenities.approval')}
              value={form.approvalMode}
              onChange={(e) => setForm({ ...form, approvalMode: e.target.value as typeof form.approvalMode })}
            >
              <option value="auto_confirm">{t('amenities.approval.auto_confirm')}</option>
              <option value="staff_approval">{t('amenities.approval.staff_approval')}</option>
            </Select>
            <div className="sm:col-span-2">
              <Button type="submit" disabled={saving}>
                {t('amenities.create')}
              </Button>
            </div>
          </form>
        </Card>
      )}
    </div>
  );
}
