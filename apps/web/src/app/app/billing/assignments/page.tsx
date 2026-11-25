'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { BillingGate, ErrorNotice, type BillingCtx } from '../../../../components/billing-ui';
import { Button, Card, Notice, Select } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import { canManageCatalogue, canReadBilling } from '../../../../lib/billing/access';
import { t } from '../../../../lib/i18n';
import { answerOrNull, readErrorOf } from '../../../../lib/billing/no-answer';
import { readAllPages } from '../../../../lib/paging';

type Assignment = ResponseOf<'/api/v1/properties/{propertyId}/fee-plan-assignments', 'get'>['items'][number];
type Target = 'unit' | 'structure_node' | 'unit_type' | 'member' | 'property_members';
type Option = { id: string; label: string };

const TARGETS: Target[] = ['unit', 'structure_node', 'unit_type', 'member', 'property_members'];

/** BIL-03: a fee plan assigned to a unit, a structure node, a unit type, a member or every member without units (OQ-64). */
export default function AssignmentsPage() {
  return <BillingGate allowed={canReadBilling}>{(ctx) => <Assignments ctx={ctx} />}</BillingGate>;
}

function Assignments({ ctx }: { ctx: BillingCtx }) {
  const { propertyId } = ctx;
  const canEdit = canManageCatalogue(ctx.roles);
  const [items, setItems] = useState<Assignment[] | null>(null);
  const [plans, setPlans] = useState<Option[]>([]);
  const [options, setOptions] = useState<Record<Target, Option[]>>({
    unit: [],
    structure_node: [],
    unit_type: [],
    member: [],
    property_members: [],
  });
  const [filter, setFilter] = useState<{ targetType: Target | ''; feePlanId: string }>({
    targetType: '',
    feePlanId: '',
  });
  const [form, setForm] = useState<{ feePlanId: string; targetType: Target; targetId: string }>({
    feePlanId: '',
    targetType: 'unit',
    targetId: '',
  });
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    // m7: the list reads every page (the server caps a page at 200).
    const r = await readAllPages((cursor) =>
      api.GET('/api/v1/properties/{propertyId}/fee-plan-assignments', {
        params: {
          path: { propertyId },
          query: {
            limit: 200,
            ...(cursor ? { cursor } : {}),
            ...(filter.targetType ? { targetType: filter.targetType } : {}),
            ...(filter.feePlanId ? { feePlanId: filter.feePlanId } : {}),
          },
        },
      }),
    );
    if (r.ok) {
      setItems(r.items);
      setError(null);
    } else setError(r.error);
  }, [propertyId, filter]);
  useEffect(() => void load(), [load]);

  useEffect(() => {
    // m7: every page is read; a failed page shows its error and never a short list.
    void readAllPages((cursor) =>
      api.GET('/api/v1/properties/{propertyId}/fee-plans', {
        params: { path: { propertyId }, query: { limit: 200, ...(cursor ? { cursor } : {}) } },
      }),
    ).then((r) => (r.ok ? setPlans(r.items.map((p) => ({ id: p.id, label: p.name }))) : setError(r.error)));
    void readAllPages((cursor) =>
      api.GET('/api/v1/properties/{propertyId}/units', {
        params: { path: { propertyId }, query: { limit: 200, ...(cursor ? { cursor } : {}) } },
      }),
    ).then((r) =>
      r.ok ? setOptions((o) => ({ ...o, unit: r.items.map((u) => ({ id: u.id, label: u.code })) })) : setError(r.error),
    );
    // R6: a read with no data, or no answer at all, is the screen's error state (never silently empty options).
    void answerOrNull(() =>
      api.GET('/api/v1/properties/{propertyId}/structure-nodes', { params: { path: { propertyId } } }),
    ).then((r) => {
      const failure = readErrorOf(r);
      if (failure !== null) setError(failure);
      else if (r?.data)
        setOptions((o) => ({ ...o, structure_node: r.data.items.map((n) => ({ id: n.id, label: n.name })) }));
    });
    void answerOrNull(() =>
      api.GET('/api/v1/properties/{propertyId}/unit-types', { params: { path: { propertyId } } }),
    ).then((r) => {
      const failure = readErrorOf(r);
      if (failure !== null) setError(failure);
      else if (r?.data)
        setOptions((o) => ({ ...o, unit_type: r.data.items.map((u) => ({ id: u.id, label: u.name })) }));
    });
    void readAllPages((cursor) =>
      api.GET('/api/v1/properties/{propertyId}/members', {
        params: { path: { propertyId }, query: { limit: 200, ...(cursor ? { cursor } : {}) } },
      }),
    ).then((r) =>
      r.ok
        ? setOptions((o) => ({ ...o, member: r.items.map((m) => ({ id: m.id, label: m.name })) }))
        : setError(r.error),
    );
  }, [propertyId]);

  const labelOf = (a: Assignment) => {
    if (a.targetType === 'property_members') return t('billing.assignment.propertyMembers');
    return options[a.targetType].find((o) => o.id === a.targetId)?.label ?? t('billing.none');
  };
  const planName = (id: string) => plans.find((p) => p.id === id)?.label ?? t('billing.none');

  async function create(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    const targetId = form.targetType === 'property_members' ? propertyId : form.targetId;
    const { data, error: err } = await api.POST('/api/v1/properties/{propertyId}/fee-plan-assignments', {
      params: { path: { propertyId } },
      body: { feePlanId: form.feePlanId, targetType: form.targetType, targetId },
    });
    setBusy(false);
    if (data) {
      setNotice(t('billing.assignment.saved'));
      setForm({ ...form, targetId: '' });
      await load();
    } else setError(err);
  }

  async function remove(a: Assignment) {
    setError(null);
    setNotice(null);
    const { data, error: err } = await api.DELETE(
      '/api/v1/properties/{propertyId}/fee-plan-assignments/{assignmentId}',
      {
        params: { path: { propertyId, assignmentId: a.id } },
      },
    );
    if (data) {
      setNotice(t('billing.assignment.removed'));
      await load();
    } else setError(err);
  }

  const targetOptions = form.targetType === 'property_members' ? [] : options[form.targetType];
  const canSubmit = Boolean(form.feePlanId) && (form.targetType === 'property_members' || Boolean(form.targetId));

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('billing.assignment.title')}</h1>
      <p className="text-sm text-slate-600 dark:text-slate-400">{t('billing.assignment.help')}</p>
      {notice && <Notice kind="info">{notice}</Notice>}
      {error !== null && <ErrorNotice error={error} onReload={() => void load()} />}
      <Card
        title={t('billing.assignment.listTitle')}
        actions={
          <div className="flex flex-wrap gap-2">
            <Select
              label={t('billing.assignment.filterTarget')}
              value={filter.targetType}
              onChange={(e) => setFilter({ ...filter, targetType: e.target.value as Target | '' })}
            >
              <option value="">{t('billing.all')}</option>
              {TARGETS.map((x) => (
                <option key={x} value={x}>
                  {t(`billing.assignment.target.${x}`)}
                </option>
              ))}
            </Select>
            <Select
              label={t('billing.assignment.filterPlan')}
              value={filter.feePlanId}
              onChange={(e) => setFilter({ ...filter, feePlanId: e.target.value })}
            >
              <option value="">{t('billing.all')}</option>
              {plans.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </Select>
          </div>
        }
      >
        {!items ? (
          <p aria-busy="true" className="text-sm">
            {t('common.loading')}
          </p>
        ) : items.length === 0 ? (
          <p className="text-sm">{t('billing.assignment.empty')}</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {items.map((a) => (
              <li
                key={a.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-slate-200 p-3 text-sm dark:border-slate-800"
              >
                <span>
                  {planName(a.feePlanId)} · {t(`billing.assignment.target.${a.targetType}`)} · {labelOf(a)}
                </span>
                {canEdit && (
                  <Button type="button" variant="secondary" onClick={() => void remove(a)}>
                    {t('billing.assignment.remove')}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>
      {canEdit && (
        <Card title={t('billing.assignment.new')}>
          <form onSubmit={create} className="grid gap-3 sm:grid-cols-2">
            <Select
              label={t('billing.assignment.plan')}
              required
              value={form.feePlanId}
              onChange={(e) => setForm({ ...form, feePlanId: e.target.value })}
            >
              <option value="">{t('billing.choose')}</option>
              {plans.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </Select>
            <Select
              label={t('billing.assignment.targetType')}
              value={form.targetType}
              onChange={(e) => setForm({ ...form, targetType: e.target.value as Target, targetId: '' })}
            >
              {TARGETS.map((x) => (
                <option key={x} value={x}>
                  {t(`billing.assignment.target.${x}`)}
                </option>
              ))}
            </Select>
            {form.targetType !== 'property_members' && (
              <Select
                label={t('billing.assignment.target')}
                required
                value={form.targetId}
                onChange={(e) => setForm({ ...form, targetId: e.target.value })}
              >
                <option value="">{t('billing.choose')}</option>
                {targetOptions.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.label}
                  </option>
                ))}
              </Select>
            )}
            <div className="sm:col-span-2">
              <Button type="submit" disabled={busy || !canSubmit}>
                {t('billing.assignment.create')}
              </Button>
            </div>
          </form>
        </Card>
      )}
    </div>
  );
}
