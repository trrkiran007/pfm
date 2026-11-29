'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { BillingGate, ErrorNotice, keyed, type BillingCtx } from '../../../../components/billing-ui';
import { PageStates } from '../../../../components/payments-ui';
import { ConvenienceFeesCard } from '../../../../components/payments-p1-ui';
import { Button, Card, Field, Notice, Select } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import { createAttempt } from '../../../../lib/idempotency';
import { readAllPages } from '../../../../lib/paging';
import {
  canEditGatewayCredential,
  canEditPaymentSettings,
  canReadPaymentSettings,
} from '../../../../lib/payments/access';
import {
  afterSettingsAnswer,
  credentialBody,
  settingsDraftOf,
  settingsPatch,
  type SettingsDraft,
} from '../../../../lib/payments/forms';
import { itemState, listState } from '../../../../lib/payments/view-state';
import { t } from '../../../../lib/i18n';

type Settings = ResponseOf<'/api/v1/properties/{propertyId}/payment-settings', 'get'>;
type Entity = ResponseOf<'/api/v1/properties/{propertyId}/collecting-entities', 'get'>['items'][number];
type Head = ResponseOf<'/api/v1/properties/{propertyId}/charge-heads', 'get'>['items'][number];
type Credential = ResponseOf<
  '/api/v1/properties/{propertyId}/collecting-entities/{entityId}/gateway-credential',
  'get'
>;

/**
 * PAY-02 / PAY-08 / BR-PAY-06 / BR-PAY-07 / OQ-05 / OQ-08 / OQ-103 / OQ-110 / OQ-150: payment settings (the server checks every
 * range) and the gateway credential of each collecting entity, write-only: the screen shows only whether one is configured and
 * the masked key id, never a secret. Payment and billing settings share one version: a 409 reloads the form.
 */
export default function PaymentSettingsPage() {
  return <BillingGate allowed={canReadPaymentSettings}>{(ctx) => <SettingsScreen ctx={ctx} />}</BillingGate>;
}

function SettingsScreen({ ctx }: { ctx: BillingCtx }) {
  const { propertyId } = ctx;
  const canEdit = canEditPaymentSettings(ctx.roles);
  const [current, setCurrent] = useState<Settings | null>(null);
  const [draft, setDraft] = useState<SettingsDraft | null>(null);
  const [heads, setHeads] = useState<Head[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [formErrors, setFormErrors] = useState<string[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const res = await api
      .GET('/api/v1/properties/{propertyId}/payment-settings', { params: { path: { propertyId } } })
      .catch(() => null);
    if (res?.data) {
      setCurrent(res.data);
      setDraft(settingsDraftOf(res.data));
      setError(null);
    } else setError(res?.error ?? { error: { code: 'NETWORK' } });
  }, [propertyId]);
  useEffect(() => {
    void load();
    void readAllPages((cursor) =>
      api.GET('/api/v1/properties/{propertyId}/charge-heads', {
        params: { path: { propertyId }, query: { limit: 200, ...(cursor ? { cursor } : {}) } },
      }),
    ).then((r) => r.ok && setHeads(r.items));
  }, [load, propertyId]);

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!current || !draft) return;
    setNotice(null);
    setError(null);
    const checked = settingsPatch(current, draft);
    if (!checked.ok) return setFormErrors(checked.errors);
    setFormErrors([]);
    setBusy(true);
    const res = await api
      .PATCH('/api/v1/properties/{propertyId}/payment-settings', {
        params: { path: { propertyId } },
        body: checked.body,
      })
      .catch(() => null);
    setBusy(false);
    if (res?.data) {
      setCurrent(res.data);
      setDraft(settingsDraftOf(res.data));
      setNotice(t('payments.settings.saved'));
      return;
    }
    const err = res?.error ?? { error: { code: 'NETWORK' } };
    // Slice 1 record: the shared version moved (a billing settings save, or another user): reload, keep the message.
    if (afterSettingsAnswer(err) === 'refetch-both') {
      await load();
      setNotice(t('payments.settings.reloaded'));
    }
    setError(err);
  }

  const set = <K extends keyof SettingsDraft>(key: K, value: SettingsDraft[K]) =>
    setDraft((d) => (d ? { ...d, [key]: value } : d));

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('payments.settings.title')}</h1>
      {notice && <Notice kind="info">{notice}</Notice>}
      {error !== null && draft && <ErrorNotice error={error} onReload={() => void load()} />}
      <Card title={t('payments.settings.formTitle')}>
        <PageStates state={itemState(draft, error)} error={error} onReload={() => void load()} />
        {draft && (
          <form onSubmit={save} className="grid gap-4 sm:grid-cols-2">
            <fieldset className="flex flex-col gap-2 text-sm sm:col-span-2">
              <legend className="font-medium">{t('payments.settings.switches')}</legend>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  disabled={!canEdit}
                  checked={draft.partialPaymentsEnabled}
                  onChange={(e) => set('partialPaymentsEnabled', e.target.checked)}
                />
                {t('payments.settings.partialPaymentsEnabled')}
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  disabled={!canEdit}
                  checked={draft.creditOnReceipt}
                  onChange={(e) => set('creditOnReceipt', e.target.checked)}
                />
                {t('payments.settings.creditOnReceipt')}
              </label>
            </fieldset>
            <Field
              label={t('payments.settings.partialMinimum')}
              inputMode="decimal"
              disabled={!canEdit}
              value={draft.partialMinimum}
              onChange={(e) => set('partialMinimum', e.target.value)}
            />
            <Field
              label={t('payments.settings.frontDeskCashLimit')}
              inputMode="decimal"
              disabled={!canEdit}
              value={draft.frontDeskCashLimit}
              onChange={(e) => set('frontDeskCashLimit', e.target.value)}
            />
            <Field
              label={t('payments.settings.backdateLimitDays')}
              type="number"
              min={0}
              max={365}
              disabled={!canEdit}
              value={draft.backdateLimitDays}
              onChange={(e) => set('backdateLimitDays', e.target.value)}
            />
            <Field
              label={t('payments.settings.onlineOrderValidityMinutes')}
              type="number"
              min={15}
              max={10080}
              disabled={!canEdit}
              value={draft.onlineOrderValidityMinutes}
              onChange={(e) => set('onlineOrderValidityMinutes', e.target.value)}
            />
            <Select
              label={t('payments.settings.bounceChargeHead')}
              disabled={!canEdit}
              value={draft.bounceChargeHeadId}
              onChange={(e) => set('bounceChargeHeadId', e.target.value)}
            >
              <option value="">{t('payments.settings.noBounceCharge')}</option>
              {heads.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.name}
                </option>
              ))}
            </Select>
            <Field
              label={t('payments.settings.bounceCharge')}
              inputMode="decimal"
              disabled={!canEdit}
              value={draft.bounceCharge}
              onChange={(e) => set('bounceCharge', e.target.value)}
            />
            {formErrors.length > 0 && (
              <div className="sm:col-span-2">
                <Notice kind="error">{formErrors.map((k) => t(k)).join(' ')}</Notice>
              </div>
            )}
            {canEdit && (
              <div className="sm:col-span-2">
                <Button type="submit" disabled={busy}>
                  {t('common.save')}
                </Button>
              </div>
            )}
          </form>
        )}
      </Card>
      {/* I5 slice 9 (PAY-09, flag pay.convenience_fee): hidden while the flag is off. */}
      <ConvenienceFeesCard propertyId={propertyId} canEdit={canEdit} />
      <Credentials propertyId={propertyId} canEdit={canEditGatewayCredential(ctx.roles)} />
    </div>
  );
}

function Credentials({ propertyId, canEdit }: { propertyId: string; canEdit: boolean }) {
  const [entities, setEntities] = useState<Entity[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    void readAllPages((cursor) =>
      api.GET('/api/v1/properties/{propertyId}/collecting-entities', {
        params: { path: { propertyId }, query: { limit: 200, ...(cursor ? { cursor } : {}) } },
      }),
    ).then((r) => (r.ok ? setEntities(r.items) : setError(r.error)));
  }, [propertyId]);
  return (
    <Card title={t('payments.credential.title')}>
      <p className="mb-3 text-sm">{t('payments.credential.help')}</p>
      <PageStates state={listState(entities, error)} error={error} empty={t('payments.credential.noEntity')} />
      <div className="flex flex-col gap-4">
        {(entities ?? []).map((e) => (
          <EntityCredential key={e.id} propertyId={propertyId} entity={e} canEdit={canEdit} />
        ))}
      </div>
    </Card>
  );
}

function EntityCredential({ propertyId, entity, canEdit }: { propertyId: string; entity: Entity; canEdit: boolean }) {
  const [view, setView] = useState<Credential | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [form, setForm] = useState({ keyId: '', keySecret: '', webhookSecret: '' });
  const [formErrors, setFormErrors] = useState<string[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const attempt = useRef(createAttempt());
  const path = { propertyId, entityId: entity.id };

  const load = useCallback(async () => {
    const res = await api
      .GET('/api/v1/properties/{propertyId}/collecting-entities/{entityId}/gateway-credential', {
        params: { path: { propertyId, entityId: entity.id } },
      })
      .catch(() => null);
    if (res?.data) setView(res.data);
    else setError(res?.error ?? { error: { code: 'NETWORK' } });
  }, [propertyId, entity.id]);
  useEffect(() => void load(), [load]);

  async function save(e: FormEvent) {
    e.preventDefault();
    setNotice(null);
    setError(null);
    const checked = credentialBody(form);
    if (!checked.ok) return setFormErrors(checked.errors);
    setFormErrors([]);
    setBusy(true);
    const res = await keyed(
      attempt.current,
      (key) =>
        api.PUT('/api/v1/properties/{propertyId}/collecting-entities/{entityId}/gateway-credential', {
          params: { path, header: { 'idempotency-key': key } },
          body: checked.body,
        }),
      checked.body,
      entity.id,
    );
    setBusy(false);
    // BR-PAY-09: the secrets leave the form as soon as they are sent, whatever the answer.
    setForm({ keyId: '', keySecret: '', webhookSecret: '' });
    if (res?.data) {
      setView(res.data);
      setNotice(t('payments.credential.saved'));
    } else setError(res?.error ?? { error: { code: 'NETWORK' } });
  }

  return (
    <section
      className="rounded-md border border-slate-200 p-3 text-sm dark:border-slate-800"
      aria-label={entity.legalName}
    >
      <h3 className="font-medium">{entity.legalName}</h3>
      <PageStates state={itemState(view, error)} error={error} />
      {view && (
        <p className="mt-1">
          {view.configured
            ? t('payments.credential.configured', { key: view.keyIdMasked ?? '' })
            : t('payments.credential.notConfigured')}
        </p>
      )}
      {notice && <Notice kind="info">{notice}</Notice>}
      {view && error !== null && <ErrorNotice error={error} />}
      {canEdit && (
        <form onSubmit={save} className="mt-3 grid gap-3 sm:grid-cols-3" autoComplete="off">
          <Field
            label={t('payments.credential.keyId')}
            value={form.keyId}
            autoComplete="off"
            onChange={(e) => setForm({ ...form, keyId: e.target.value })}
          />
          <Field
            label={t('payments.credential.keySecret')}
            type="password"
            autoComplete="new-password"
            value={form.keySecret}
            onChange={(e) => setForm({ ...form, keySecret: e.target.value })}
          />
          <Field
            label={t('payments.credential.webhookSecret')}
            type="password"
            autoComplete="new-password"
            value={form.webhookSecret}
            onChange={(e) => setForm({ ...form, webhookSecret: e.target.value })}
          />
          {formErrors.length > 0 && (
            <div className="sm:col-span-3">
              <Notice kind="error">{formErrors.map((k) => t(k)).join(' ')}</Notice>
            </div>
          )}
          <div className="sm:col-span-3">
            <Button type="submit" disabled={busy}>
              {view?.configured ? t('payments.credential.replace') : t('payments.credential.save')}
            </Button>
          </div>
        </form>
      )}
    </section>
  );
}
