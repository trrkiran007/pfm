'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { Placeholder } from '../../../components/booking-ui';
import { Button, Card, Field, Notice } from '../../../components/ui';
import { api } from '../../../lib/api';
import { t } from '../../../lib/i18n';
import { apiMessage } from '../../../lib/messages';
import { useActiveProperty } from '../../../lib/use-property';
import { useSession } from '../../../lib/session';

type Settings = ResponseOf<'/api/v1/properties/{propertyId}/booking-settings', 'get'>;

/** BKG-10 / BKG-04 settings: reminder offsets, grace minutes and hold length (stored, versioned). */
export default function BookingSettingsPage() {
  const { me } = useSession();
  const prop = useActiveProperty();
  const propertyId = prop.propertyId;
  const [settings, setSettings] = useState<Settings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [form, setForm] = useState({ offsets: '', grace: '', hold: '' });
  const [busy, setBusy] = useState(false);
  const canEdit = me?.grants.some((g) => g.role === 'TENANT_ADMIN' || g.role === 'PROPERTY_MANAGER') ?? false;

  const load = useCallback(async () => {
    if (!propertyId) return;
    const { data, error: err } = await api.GET('/api/v1/properties/{propertyId}/booking-settings', {
      params: { path: { propertyId } },
    });
    if (data) {
      setSettings(data);
      setForm({
        offsets: data.reminderOffsetsHours.join(', '),
        grace: String(data.graceMinutes),
        hold: String(data.holdMinutes),
      });
      setError(null);
    } else setError(apiMessage(err));
  }, [propertyId]);
  useEffect(() => void load(), [load]);

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!propertyId || !settings) return;
    const offsets = form.offsets
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map(Number);
    if (offsets.some((n) => !Number.isInteger(n) || n < 1 || n > 168)) {
      return setError(t('bookingSettings.offsetsInvalid'));
    }
    setError(null);
    setNotice(null);
    setBusy(true);
    const { data, error: err } = await api.PATCH('/api/v1/properties/{propertyId}/booking-settings', {
      params: { path: { propertyId } },
      body: {
        version: settings.version,
        reminderOffsetsHours: offsets,
        graceMinutes: Number(form.grace),
        holdMinutes: Number(form.hold),
      },
    });
    setBusy(false);
    if (data) {
      setSettings(data);
      setNotice(t('common.saved'));
    } else setError(apiMessage(err));
  }

  if (prop.status === 'loading' || prop.status === 'idle') return <Placeholder kind="loading" />;
  if (!propertyId || !prop.enabled('booking')) return <Notice kind="error">{t('booking.moduleOff')}</Notice>;

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('bookingSettings.title')}</h1>
      {error && <Notice kind="error">{error}</Notice>}
      {notice && <Notice kind="info">{notice}</Notice>}
      <Card title={t('bookingSettings.title')}>
        {!settings ? (
          <Placeholder kind="loading" />
        ) : (
          <form onSubmit={save} className="grid gap-3 sm:grid-cols-2">
            <Field
              label={t('bookingSettings.offsets')}
              disabled={!canEdit}
              value={form.offsets}
              onChange={(e) => setForm({ ...form, offsets: e.target.value })}
            />
            <Field
              label={t('bookingSettings.grace')}
              type="number"
              min={0}
              max={1440}
              disabled={!canEdit}
              value={form.grace}
              onChange={(e) => setForm({ ...form, grace: e.target.value })}
            />
            <Field
              label={t('bookingSettings.hold')}
              type="number"
              min={1}
              max={60}
              disabled={!canEdit}
              value={form.hold}
              onChange={(e) => setForm({ ...form, hold: e.target.value })}
            />
            {canEdit && (
              <div className="self-end">
                <Button type="submit" disabled={busy}>
                  {t('common.save')}
                </Button>
              </div>
            )}
          </form>
        )}
      </Card>
    </div>
  );
}
