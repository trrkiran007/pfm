'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { BillingGate, ErrorNotice, type BillingCtx } from '../../../../components/billing-ui';
import { PageStates, ScrollRegion, usePagedList } from '../../../../components/payments-ui';
import { Button, Card, Field, Notice, Select } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import { readAllPages } from '../../../../lib/paging';
import { canDecidePayments, canReadPayments } from '../../../../lib/payments/access';
import { isFeatureOff, settlementImportBody, uploadFormOf } from '../../../../lib/payments/p1';
import { t } from '../../../../lib/i18n';

type Import = ResponseOf<'/api/v1/properties/{propertyId}/settlements/imports', 'get'>['items'][number];
type Entity = ResponseOf<'/api/v1/properties/{propertyId}/collecting-entities', 'get'>['items'][number];

const NETWORK = { error: { code: 'NETWORK' } };

/**
 * PAY-11 / OQ-99 / NFR-13 (I5 slice 9, P1 behind pay.settlement_import): the gateway settlement reports of the property. Staff
 * who reconcile upload the report through a short-lived signed upload and import it for one collecting entity and period; the
 * server matches it to the captured online payments and flags what does not match (it never corrects anything). While the flag
 * is off the screen says so and offers nothing.
 */
export default function SettlementsPage() {
  return <BillingGate allowed={canReadPayments}>{(ctx) => <Settlements ctx={ctx} />}</BillingGate>;
}

function Settlements({ ctx }: { ctx: BillingCtx }) {
  const { propertyId } = ctx;
  const fetchPage = useCallback(
    (cursor: string | undefined) =>
      api.GET('/api/v1/properties/{propertyId}/settlements/imports', {
        params: { path: { propertyId }, query: { limit: 50, ...(cursor ? { cursor } : {}) } },
      }),
    [propertyId],
  );
  const list = usePagedList<Import>(fetchPage);
  const off = isFeatureOff(list.error);

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('payments.settlements.title')}</h1>
      {off ? (
        <Notice kind="info">{t('payments.settlements.disabled')}</Notice>
      ) : (
        <>
          {canDecidePayments(ctx.roles) && <ImportForm propertyId={propertyId} onImported={list.reload} />}
          <Card title={t('payments.settlements.imports')}>
            <PageStates
              state={list.state}
              error={list.error}
              onReload={list.reload}
              empty={t('payments.settlements.none')}
            />
            {list.items && list.items.length > 0 && (
              <ScrollRegion label={t('payments.settlements.importsTable')}>
                <table className="w-full text-left text-sm">
                  <thead>
                    <tr>
                      <th scope="col">{t('payments.settlements.period')}</th>
                      <th scope="col">{t('payments.settlements.lines')}</th>
                      <th scope="col">{t('payments.settlements.matched')}</th>
                      <th scope="col">{t('payments.settlements.flagged')}</th>
                      <th scope="col">{t('payments.settlements.importedAt')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {list.items.map((i) => (
                      <tr key={i.id}>
                        <td>
                          <Link className="underline" href={`/app/payments/settlements/${i.id}`}>
                            {i.periodFrom} – {i.periodTo}
                          </Link>
                        </td>
                        <td>{i.lineCount}</td>
                        <td>{i.counts.matched}</td>
                        <td>{i.flagged}</td>
                        <td>{new Date(i.importedAt).toLocaleString('en-IN')}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </ScrollRegion>
            )}
            {list.more}
          </Card>
        </>
      )}
    </div>
  );
}

function ImportForm({ propertyId, onImported }: { propertyId: string; onImported: () => void }) {
  const [entities, setEntities] = useState<Entity[]>([]);
  const [draft, setDraft] = useState({ collectingEntityId: '', periodFrom: '', periodTo: '' });
  const [uploadKey, setUploadKey] = useState<string | null>(null);
  const [fileName, setFileName] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [formErrors, setFormErrors] = useState<string[]>([]);
  const [result, setResult] = useState<{ id: string; fresh: boolean; flagged: number } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void readAllPages((cursor) =>
      api.GET('/api/v1/properties/{propertyId}/collecting-entities', {
        params: { path: { propertyId }, query: { limit: 200, ...(cursor ? { cursor } : {}) } },
      }),
    ).then((r) => {
      if (!r.ok) return;
      setEntities(r.items);
      const first = r.items[0];
      if (first) setDraft((d) => (d.collectingEntityId ? d : { ...d, collectingEntityId: first.id }));
    });
  }, [propertyId]);

  async function upload(file: File) {
    setError(null);
    setUploadKey(null);
    setBusy(true);
    try {
      const signed = await api.POST('/api/v1/properties/{propertyId}/settlements/uploads', {
        params: { path: { propertyId } },
      });
      if (!signed.data) return setError(signed.error ?? NETWORK);
      const stored = await fetch(signed.data.url, { method: 'POST', body: uploadFormOf(signed.data, file) });
      if (!stored.ok) return setError(NETWORK);
      setUploadKey(signed.data.key);
      setFileName(file.name);
    } catch {
      setError(NETWORK);
    } finally {
      setBusy(false);
    }
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setResult(null);
    const checked = settlementImportBody({ ...draft, uploadKey });
    if (!checked.ok) return setFormErrors(checked.errors);
    setFormErrors([]);
    setBusy(true);
    const res = await api
      .POST('/api/v1/properties/{propertyId}/settlements/import', {
        params: { path: { propertyId } },
        body: checked.body,
      })
      .catch(() => null);
    setBusy(false);
    if (res?.data) {
      setResult({ id: res.data.id, fresh: res.response.status === 201, flagged: res.data.flagged });
      setUploadKey(null);
      setFileName('');
      onImported();
    } else setError(res?.error ?? NETWORK);
  }

  return (
    <Card title={t('payments.settlements.importTitle')}>
      <form onSubmit={submit} className="grid gap-3 text-sm sm:grid-cols-2">
        <p className="sm:col-span-2">{t('payments.settlements.help')}</p>
        <label className="flex flex-col gap-1 sm:col-span-2">
          <span className="font-medium">{t('payments.settlements.file')}</span>
          <input
            type="file"
            accept=".csv,text/csv"
            disabled={busy}
            className="rounded-md text-sm file:mr-3 file:rounded-md file:border file:border-slate-300 file:px-3 file:py-1 focus:outline focus:outline-2 focus:outline-teal-600 focus:ring-2 focus:ring-teal-600"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (file) void upload(file);
            }}
          />
          {uploadKey && <span aria-live="polite">{t('payments.settlements.fileReady', { name: fileName })}</span>}
        </label>
        <Select
          label={t('payments.settlements.entity')}
          value={draft.collectingEntityId}
          onChange={(e) => setDraft({ ...draft, collectingEntityId: e.target.value })}
        >
          <option value="">{t('payments.settlements.chooseEntity')}</option>
          {entities.map((x) => (
            <option key={x.id} value={x.id}>
              {x.legalName}
            </option>
          ))}
        </Select>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field
            label={t('payments.settlements.from')}
            type="date"
            value={draft.periodFrom}
            onChange={(e) => setDraft({ ...draft, periodFrom: e.target.value })}
          />
          <Field
            label={t('payments.settlements.to')}
            type="date"
            value={draft.periodTo}
            onChange={(e) => setDraft({ ...draft, periodTo: e.target.value })}
          />
        </div>
        {formErrors.length > 0 && (
          <div className="sm:col-span-2">
            <Notice kind="error">{formErrors.map((k) => t(k)).join(' ')}</Notice>
          </div>
        )}
        {error !== null && (
          <div className="sm:col-span-2">
            <ErrorNotice error={error} />
          </div>
        )}
        {result && (
          <div className="sm:col-span-2">
            <Notice kind="info">
              {t(result.fresh ? 'payments.settlements.imported' : 'payments.settlements.importedBefore', {
                flagged: result.flagged,
              })}{' '}
              <Link className="underline" href={`/app/payments/settlements/${result.id}`}>
                {t('payments.settlements.open')}
              </Link>
            </Notice>
          </div>
        )}
        <div className="sm:col-span-2">
          <Button type="submit" disabled={busy}>
            {t('payments.settlements.import')}
          </Button>
        </div>
      </form>
    </Card>
  );
}
