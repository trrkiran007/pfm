'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { Button, Card, Field, Notice, Select } from './ui';
import { ErrorNotice } from './billing-ui';
import { api } from '../lib/api';
import { readAllPages } from '../lib/paging';
import { minorToRupeeInput, rupeesToMinor } from '../lib/billing/forms';
import { settled } from '../lib/billing/no-answer';
import { errorCodeOf } from '../lib/errors';
import { t } from '../lib/i18n';

type Terms = ResponseOf<'/api/v1/properties/{propertyId}/parking-billing', 'get'>;
type Head = { id: string; label: string };

/**
 * PRK-09 / OQ-76: the parking charge of the property (one charge head and rate per allotted space per cycle). Shown on the
 * billing settings screen; the server validates the head and the rate and answers when the flag is off. No money rule here:
 * the screen only converts the rupee text the user types into the paise the API stores.
 */
export function ParkingBillingCard({ propertyId, canEdit }: { propertyId: string; canEdit: boolean }) {
  const [terms, setTerms] = useState<Terms | null>(null);
  const [heads, setHeads] = useState<Head[]>([]);
  const [chargeHeadId, setChargeHeadId] = useState('');
  const [rate, setRate] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [disabled, setDisabled] = useState(false);

  const load = useCallback(async () => {
    // m1: a read with no answer or a refused one is the error the card shows; the screen is never left loading.
    const r = await settled(() =>
      api.GET('/api/v1/properties/{propertyId}/parking-billing', { params: { path: { propertyId } } }),
    );
    const data = r.ok ? r.value.data : undefined;
    if (data) {
      setTerms(data);
      setChargeHeadId(data.chargeHeadId ?? '');
      setRate(data.rateMinor === null ? '' : minorToRupeeInput(data.rateMinor));
      setDisabled(false);
      setError(null);
    } else if (!r.ok && errorCodeOf(r.error) === 'FEATURE_DISABLED') setDisabled(true);
    else setError(r.ok ? { error: { code: 'NETWORK' } } : r.error);
    const list = await readAllPages((cursor) =>
      api.GET('/api/v1/properties/{propertyId}/charge-heads', {
        params: { path: { propertyId }, query: { limit: 200, ...(cursor ? { cursor } : {}) } },
      }),
    );
    if (list.ok) setHeads(list.items.map((h) => ({ id: h.id, label: h.name })));
    else setError(list.error);
  }, [propertyId]);
  useEffect(() => void load(), [load]);

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!terms) return;
    const rateMinor = rate.trim() === '' ? null : rupeesToMinor(rate);
    if (rate.trim() !== '' && rateMinor === null) return setError({ error: { code: 'VALIDATION_FAILED' } });
    setBusy(true);
    setError(null);
    setNotice(null);
    // m1: a save with no answer clears busy and shows the network error (never an unhandled rejection).
    const r = await settled(() =>
      api.PATCH('/api/v1/properties/{propertyId}/parking-billing', {
        params: { path: { propertyId } },
        body: { version: terms.version, chargeHeadId: chargeHeadId || null, rateMinor },
      }),
    );
    setBusy(false);
    const data = r.ok ? r.value.data : undefined;
    if (data) {
      setTerms(data);
      setNotice(t('common.saved'));
    } else setError(r.ok ? { error: { code: 'NETWORK' } } : r.error);
  }

  if (disabled) return <Notice kind="info">{t('billing.parking.disabled')}</Notice>;
  if (!terms) return error !== null ? <ErrorNotice error={error} onReload={() => void load()} /> : null;

  return (
    <Card title={t('billing.parking.title')}>
      <form onSubmit={save} className="grid gap-4 sm:grid-cols-2">
        <p className="text-sm sm:col-span-2">{t('billing.parking.help')}</p>
        {notice && <Notice kind="info">{notice}</Notice>}
        {error !== null && <ErrorNotice error={error} onReload={() => void load()} />}
        <Select
          label={t('billing.parking.head')}
          disabled={!canEdit}
          value={chargeHeadId}
          onChange={(e) => setChargeHeadId(e.target.value)}
        >
          <option value="">{t('billing.parking.none')}</option>
          {heads.map((h) => (
            <option key={h.id} value={h.id}>
              {h.label}
            </option>
          ))}
        </Select>
        <Field
          label={t('billing.parking.rate')}
          inputMode="decimal"
          disabled={!canEdit}
          value={rate}
          onChange={(e) => setRate(e.target.value)}
        />
        {canEdit && (
          <div className="sm:col-span-2">
            <Button type="submit" disabled={busy}>
              {t('common.save')}
            </Button>
          </div>
        )}
      </form>
    </Card>
  );
}
