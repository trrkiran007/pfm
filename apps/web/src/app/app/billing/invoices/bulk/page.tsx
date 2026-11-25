'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState, type FormEvent } from 'react';
import { BillingGate, ErrorNotice, keyed, type BillingCtx } from '../../../../../components/billing-ui';
import { Button, Card, Field, Notice, Select } from '../../../../../components/ui';
import { api } from '../../../../../lib/api';
import { canOperateRuns } from '../../../../../lib/billing/access';
import { buildBulkAdHocBody, type BulkLineRow, type BulkTargetKind } from '../../../../../lib/billing/bulk';
import { createAttempt, type Attempt } from '../../../../../lib/idempotency';
import { t } from '../../../../../lib/i18n';
import { readAllPages } from '../../../../../lib/paging';

const BLANK_LINE: BulkLineRow = { chargeHeadId: '', amount: '', description: '' };
const LIST_LIMIT = 200;

interface Option {
  id: string;
  label: string;
}

/** BIL-08: one run that bills the same lines to many units or members. The preview is the run; its rows are read there. */
export default function BulkInvoicesPage() {
  return <BillingGate allowed={canOperateRuns}>{(ctx) => <BulkInvoices ctx={ctx} />}</BillingGate>;
}

function BulkInvoices({ ctx }: { ctx: BillingCtx }) {
  const { propertyId } = ctx;
  const router = useRouter();
  const [kind, setKind] = useState<BulkTargetKind>('unit');
  const [units, setUnits] = useState<Option[] | null>(null);
  const [members, setMembers] = useState<Option[] | null>(null);
  const [heads, setHeads] = useState<Option[] | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [lines, setLines] = useState<BulkLineRow[]>([BLANK_LINE]);
  const [formError, setFormError] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [attempt] = useState<Attempt>(() => createAttempt());
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    // m7: every page is read; a failed page is an error, never a short list.
    void readAllPages((cursor) =>
      api.GET('/api/v1/properties/{propertyId}/units', {
        params: { path: { propertyId }, query: { limit: LIST_LIMIT, ...(cursor ? { cursor } : {}) } },
      }),
    ).then((r) => {
      if (r.ok) setUnits(r.items.map((u) => ({ id: u.id, label: u.code })));
      else setError(r.error);
    });
    void readAllPages((cursor) =>
      api.GET('/api/v1/properties/{propertyId}/members', {
        params: { path: { propertyId }, query: { limit: LIST_LIMIT, ...(cursor ? { cursor } : {}) } },
      }),
    ).then((r) => {
      if (r.ok) setMembers(r.items.map((m) => ({ id: m.id, label: m.name })));
      else setError(r.error);
    });
    void readAllPages((cursor) =>
      api.GET('/api/v1/properties/{propertyId}/charge-heads', {
        params: { path: { propertyId }, query: { limit: LIST_LIMIT, ...(cursor ? { cursor } : {}) } },
      }),
    ).then((r) => {
      if (r.ok) setHeads(r.items.map((h) => ({ id: h.id, label: h.name })));
      else setError(r.error);
    });
  }, [propertyId]);

  const options = (kind === 'unit' ? units : members) ?? [];

  function chooseKind(next: BulkTargetKind) {
    setKind(next);
    setPicked([]);
  }

  function toggle(id: string, on: boolean) {
    setPicked((prev) => (on ? [...prev, id] : prev.filter((x) => x !== id)));
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setFormError(null);
    setError(null);
    const built = buildBulkAdHocBody(kind, picked, lines);
    if (!built.ok) return setFormError(t(built.messageKey));
    setBusy(true);
    const sent = await keyed(
      attempt,
      (key) =>
        api.POST('/api/v1/properties/{propertyId}/invoice-runs', {
          params: { path: { propertyId }, header: { 'idempotency-key': key } },
          body: built.body,
        }),
      built.body,
      propertyId,
    );
    setBusy(false);
    if (sent?.data) return router.push(`/app/billing/runs/${sent.data.id}`);
    setError(sent?.error ?? { error: { code: 'NETWORK' } });
  }

  const set = (index: number, patch: Partial<BulkLineRow>) =>
    setLines(lines.map((l, i) => (i === index ? { ...l, ...patch } : l)));

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('billing.bulk.title')}</h1>
      <p className="text-sm">{t('billing.bulk.help')}</p>
      <p className="text-sm">
        <Link className="underline" href="/app/billing/invoices">
          {t('billing.bulk.back')}
        </Link>
      </p>
      {formError && <Notice kind="error">{formError}</Notice>}
      {error !== null && <ErrorNotice error={error} />}
      <form onSubmit={submit} className="flex flex-col gap-6">
        <Card title={t('billing.bulk.targets')}>
          <div className="flex flex-col gap-4">
            <Select
              label={t('billing.bulk.targetKind')}
              value={kind}
              onChange={(e) => chooseKind(e.target.value as BulkTargetKind)}
            >
              <option value="unit">{t('billing.invoice.targetUnit')}</option>
              <option value="member">{t('billing.invoice.targetMember')}</option>
            </Select>
            {!units || !members ? (
              <p aria-busy="true" className="text-sm">
                {t('common.loading')}
              </p>
            ) : options.length === 0 ? (
              <p className="text-sm">{t('common.empty')}</p>
            ) : (
              <fieldset className="flex flex-col gap-2">
                <legend className="sr-only">
                  {kind === 'unit' ? t('billing.invoice.unit') : t('billing.invoice.member')}
                </legend>
                <div className="flex flex-wrap gap-2 text-sm">
                  <Button type="button" variant="secondary" onClick={() => setPicked(options.map((o) => o.id))}>
                    {t('billing.bulk.selectAll')}
                  </Button>
                  <Button type="button" variant="secondary" onClick={() => setPicked([])}>
                    {t('billing.bulk.clear')}
                  </Button>
                  <span aria-live="polite" className="self-center">
                    {t('billing.bulk.selected', { n: picked.length })}
                  </span>
                </div>
                <ul className="grid gap-1 sm:grid-cols-3">
                  {options.map((o) => (
                    <li key={o.id}>
                      <label className="flex items-center gap-2 text-sm">
                        <input
                          type="checkbox"
                          className="size-4"
                          checked={picked.includes(o.id)}
                          onChange={(e) => toggle(o.id, e.target.checked)}
                        />
                        <span>{o.label}</span>
                      </label>
                    </li>
                  ))}
                </ul>
              </fieldset>
            )}
          </div>
        </Card>
        <Card title={t('billing.bulk.lines')}>
          {heads && heads.length === 0 ? (
            <p className="text-sm">{t('billing.bulk.chargeHeadsEmpty')}</p>
          ) : (
            <div className="flex flex-col gap-4">
              {lines.map((line, index) => (
                <fieldset
                  key={index}
                  className="grid gap-3 rounded-md border border-slate-200 p-3 sm:grid-cols-3 dark:border-slate-800"
                >
                  <legend className="px-1 text-sm font-medium">{t('billing.plan.line', { n: index + 1 })}</legend>
                  <Select
                    label={t('billing.bulk.chargeHead')}
                    required
                    value={line.chargeHeadId}
                    onChange={(e) => set(index, { chargeHeadId: e.target.value })}
                  >
                    <option value="">{t('billing.choose')}</option>
                    {(heads ?? []).map((h) => (
                      <option key={h.id} value={h.id}>
                        {h.label}
                      </option>
                    ))}
                  </Select>
                  <Field
                    label={t('billing.plan.amount')}
                    inputMode="decimal"
                    value={line.amount}
                    onChange={(e) => set(index, { amount: e.target.value })}
                  />
                  <Field
                    label={t('billing.invoice.description')}
                    maxLength={200}
                    value={line.description}
                    onChange={(e) => set(index, { description: e.target.value })}
                  />
                  <div>
                    <Button
                      type="button"
                      variant="secondary"
                      disabled={lines.length === 1}
                      onClick={() => setLines(lines.filter((_, i) => i !== index))}
                    >
                      {t('billing.plan.removeLine')}
                    </Button>
                  </div>
                </fieldset>
              ))}
              <div className="flex flex-wrap gap-2">
                <Button type="button" variant="secondary" onClick={() => setLines([...lines, BLANK_LINE])}>
                  {t('billing.plan.addLine')}
                </Button>
              </div>
            </div>
          )}
        </Card>
        <div>
          <Button type="submit" disabled={busy}>
            {t('billing.bulk.preview')}
          </Button>
        </div>
      </form>
    </div>
  );
}
