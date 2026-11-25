'use client';

import { useEffect, useState } from 'react';
import { Button, Field, Select } from './ui';
import { api } from '../lib/api';
import { blankLineDraft, type LineDraft } from '../lib/billing/fee-plan-rows';
import { t } from '../lib/i18n';

export interface Option {
  id: string;
  name: string;
}

/** Charge heads and unit types, as the editor's options (loaded once per screen). */
export function useCatalogueOptions(propertyId: string): { heads: Option[]; unitTypes: Option[] } {
  const [heads, setHeads] = useState<Option[]>([]);
  const [unitTypes, setUnitTypes] = useState<Option[]>([]);
  useEffect(() => {
    void api
      .GET('/api/v1/properties/{propertyId}/charge-heads', { params: { path: { propertyId }, query: { limit: 200 } } })
      .then(({ data }) => data && setHeads(data.items.map((h) => ({ id: h.id, name: h.name }))));
    void api
      .GET('/api/v1/properties/{propertyId}/unit-types', { params: { path: { propertyId } } })
      .then(({ data }) => data && setUnitTypes(data.items.map((u) => ({ id: u.id, name: u.name }))));
  }, [propertyId]);
  return { heads, unitTypes };
}

/** BIL-02: the line editor of a fee plan. Rows are typed in rupees; the server's amounts are integer paise. */
export function FeePlanLinesEditor({
  drafts,
  onChange,
  chargeHeads,
  unitTypes,
  disabled,
}: {
  drafts: LineDraft[];
  onChange: (next: LineDraft[]) => void;
  chargeHeads: readonly Option[];
  unitTypes: readonly Option[];
  disabled?: boolean;
}) {
  const update = (index: number, patch: Partial<LineDraft>) =>
    onChange(drafts.map((d, i) => (i === index ? { ...d, ...patch } : d)));
  return (
    <div className="flex flex-col gap-3">
      <h3 className="font-medium">{t('billing.plan.lines')}</h3>
      {drafts.length === 0 && <p className="text-sm">{t('billing.plan.noLines')}</p>}
      {drafts.map((d, index) => (
        <fieldset
          key={index}
          className="grid gap-3 rounded-md border border-slate-200 p-3 sm:grid-cols-2 dark:border-slate-800"
        >
          <legend className="px-1 text-sm font-medium">{t('billing.plan.line', { n: index + 1 })}</legend>
          <Select
            label={t('billing.plan.kind')}
            disabled={disabled}
            value={d.kind}
            onChange={(e) => update(index, { kind: e.target.value as LineDraft['kind'] })}
          >
            <option value="fixed">{t('billing.plan.kind.fixed')}</option>
            <option value="per_area">{t('billing.plan.kind.per_area')}</option>
            <option value="per_unit_type">{t('billing.plan.kind.per_unit_type')}</option>
          </Select>
          <Select
            label={t('billing.plan.chargeHead')}
            disabled={disabled}
            value={d.chargeHeadId}
            onChange={(e) => update(index, { chargeHeadId: e.target.value })}
          >
            <option value="">{t('billing.choose')}</option>
            {chargeHeads.map((h) => (
              <option key={h.id} value={h.id}>
                {h.name}
              </option>
            ))}
          </Select>
          {d.kind === 'per_unit_type' && (
            <Select
              label={t('billing.plan.unitType')}
              disabled={disabled}
              value={d.unitTypeId}
              onChange={(e) => update(index, { unitTypeId: e.target.value })}
            >
              <option value="">{t('billing.choose')}</option>
              {unitTypes.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.name}
                </option>
              ))}
            </Select>
          )}
          <Field
            label={d.kind === 'per_area' ? t('billing.plan.ratePerArea') : t('billing.plan.amount')}
            inputMode="decimal"
            disabled={disabled}
            value={d.amount}
            onChange={(e) => update(index, { amount: e.target.value })}
          />
          {d.kind === 'per_area' && (
            <Select
              label={t('billing.plan.uom')}
              disabled={disabled}
              value={d.uom}
              onChange={(e) => update(index, { uom: e.target.value as LineDraft['uom'] })}
            >
              <option value="sqft">{t('billing.plan.uom.sqft')}</option>
              <option value="sqm">{t('billing.plan.uom.sqm')}</option>
            </Select>
          )}
          <div>
            <Button
              type="button"
              variant="secondary"
              disabled={disabled}
              onClick={() => onChange(drafts.filter((_, i) => i !== index))}
            >
              {t('billing.plan.removeLine')}
            </Button>
          </div>
        </fieldset>
      ))}
      <div>
        <Button
          type="button"
          variant="secondary"
          disabled={disabled}
          onClick={() => onChange([...drafts, blankLineDraft()])}
        >
          {t('billing.plan.addLine')}
        </Button>
      </div>
    </div>
  );
}
