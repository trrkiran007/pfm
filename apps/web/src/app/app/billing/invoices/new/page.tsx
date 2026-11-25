'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState, type FormEvent } from 'react';
import { BillingGate, ErrorNotice, keyed, type BillingCtx } from '../../../../../components/billing-ui';
import { Button, Card, Field, Notice, Select } from '../../../../../components/ui';
import { api } from '../../../../../lib/api';
import { canOperateRuns } from '../../../../../lib/billing/access';
import { buildInvoiceLines, type InvoiceLineRow } from '../../../../../lib/billing/forms';
import { createAttempt, type Attempt } from '../../../../../lib/idempotency';
import { t } from '../../../../../lib/i18n';
import { readAllPages } from '../../../../../lib/paging';

const BLANK_LINE: InvoiceLineRow = { description: '', hsnSac: '', taxPercent: '0', amount: '' };

/** BIL-08: one ad-hoc invoice for a unit or a member, with any number of lines and charge-head tax. */
export default function NewInvoicePage() {
  return <BillingGate allowed={canOperateRuns}>{(ctx) => <NewInvoice ctx={ctx} />}</BillingGate>;
}

function NewInvoice({ ctx }: { ctx: BillingCtx }) {
  const { propertyId } = ctx;
  const router = useRouter();
  const [kind, setKind] = useState<'unit' | 'member'>('unit');
  const [targetId, setTargetId] = useState('');
  const [units, setUnits] = useState<Array<{ id: string; label: string }>>([]);
  const [members, setMembers] = useState<Array<{ id: string; label: string }>>([]);
  const [lines, setLines] = useState<InvoiceLineRow[]>([BLANK_LINE]);
  const [formError, setFormError] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [attempt] = useState<Attempt>(() => createAttempt());
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void readAllPages((cursor) =>
      api.GET('/api/v1/properties/{propertyId}/units', {
        params: { path: { propertyId }, query: { limit: 200, ...(cursor ? { cursor } : {}) } },
      }),
    ).then((r) => {
      if (r.ok) setUnits(r.items.map((u) => ({ id: u.id, label: u.code })));
      else setError(r.error);
    });
    void readAllPages((cursor) =>
      api.GET('/api/v1/properties/{propertyId}/members', {
        params: { path: { propertyId }, query: { limit: 200, ...(cursor ? { cursor } : {}) } },
      }),
    ).then((r) => {
      if (r.ok) setMembers(r.items.map((m) => ({ id: m.id, label: m.name })));
      else setError(r.error);
    });
  }, [propertyId]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setFormError(null);
    setError(null);
    if (!targetId) return setFormError(t('billing.invoice.targetRequired'));
    const built = buildInvoiceLines(lines);
    if (!built.ok) return setFormError(t(built.messageKey));
    setBusy(true);
    const target = kind === 'unit' ? { unitId: targetId } : { memberId: targetId };
    const sent = await keyed(attempt, (key) =>
      api.POST('/api/v1/properties/{propertyId}/invoices', {
        params: { path: { propertyId }, header: { 'idempotency-key': key } },
        body: { target, lines: built.lines },
      }),
      { target, lines: built.lines },
    );
    setBusy(false);
    if (sent?.data) return router.push(`/app/billing/invoices/${sent.data.id}`);
    setError(sent?.error ?? { error: { code: 'NETWORK' } });
  }

  const set = (index: number, patch: Partial<InvoiceLineRow>) =>
    setLines(lines.map((l, i) => (i === index ? { ...l, ...patch } : l)));
  const options = kind === 'unit' ? units : members;

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('billing.invoice.newTitle')}</h1>
      <p className="text-sm">
        <Link className="underline" href="/app/billing/invoices">
          {t('billing.invoice.back')}
        </Link>
      </p>
      {formError && <Notice kind="error">{formError}</Notice>}
      {error !== null && <ErrorNotice error={error} />}
      <Card title={t('billing.invoice.target')}>
        <form onSubmit={submit} className="flex flex-col gap-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <Select
              label={t('billing.invoice.targetKind')}
              value={kind}
              onChange={(e) => {
                setKind(e.target.value as 'unit' | 'member');
                setTargetId('');
              }}
            >
              <option value="unit">{t('billing.invoice.targetUnit')}</option>
              <option value="member">{t('billing.invoice.targetMember')}</option>
            </Select>
            <Select
              label={kind === 'unit' ? t('billing.invoice.unit') : t('billing.invoice.member')}
              required
              value={targetId}
              onChange={(e) => setTargetId(e.target.value)}
            >
              <option value="">{t('billing.choose')}</option>
              {options.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.label}
                </option>
              ))}
            </Select>
          </div>
          <h2 className="font-medium">{t('billing.invoice.lines')}</h2>
          {lines.map((line, index) => (
            <fieldset
              key={index}
              className="grid gap-3 rounded-md border border-slate-200 p-3 sm:grid-cols-2 dark:border-slate-800"
            >
              <legend className="px-1 text-sm font-medium">{t('billing.plan.line', { n: index + 1 })}</legend>
              <Field
                label={t('billing.invoice.description')}
                maxLength={200}
                value={line.description}
                onChange={(e) => set(index, { description: e.target.value })}
              />
              <Field
                label={t('billing.head.hsnSac')}
                inputMode="numeric"
                maxLength={8}
                value={line.hsnSac}
                onChange={(e) => set(index, { hsnSac: e.target.value })}
              />
              <Field
                label={t('billing.head.taxPercent')}
                inputMode="decimal"
                value={line.taxPercent}
                onChange={(e) => set(index, { taxPercent: e.target.value })}
              />
              <Field
                label={t('billing.plan.amount')}
                inputMode="decimal"
                value={line.amount}
                onChange={(e) => set(index, { amount: e.target.value })}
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
            <Button type="submit" disabled={busy}>
              {t('billing.invoice.create')}
            </Button>
          </div>
        </form>
      </Card>
    </div>
  );
}
