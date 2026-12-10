'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { StatusBadge, Placeholder } from '../../../../components/booking-ui';
import { Button, Card, Field, Notice, Select } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import {
  OCCUPANCY_TYPES,
  fromAmenityRules,
  toRulesBody,
  type OccupancyType,
  type RulesForm,
} from '../../../../lib/amenity-rules';
import { createAttempt, settleAnswer } from '../../../../lib/idempotency';
import { readAllPages } from '../../../../lib/paging';
import { chargeHeadChoices, toPriceRulesBody, type PriceForm as PriceFormState } from '../../../../lib/price-form';
import { formatDay, formatRange } from '../../../../lib/format';
import { affectedBookingRow, mergeAffectedPages, type AffectedBooking } from '../../../../lib/affected-bookings';
import { t } from '../../../../lib/i18n';
import { apiMessage } from '../../../../lib/messages';
import { formatMinor } from '../../../../lib/money';
import { useSession } from '../../../../lib/session';
import { useActiveProperty } from '../../../../lib/use-property';
import { localInZoneToInstant } from '../../../../lib/zoned-time';

type Detail = ResponseOf<'/api/v1/properties/{propertyId}/amenities/{amenityId}', 'get'>;
type Amenity = Detail['amenity'];
type Window = Detail['schedule'][number];
type Tier = Detail['cancellationPolicy'][number];
type Blackout = { id: string; startsAt: string; endsAt: string; reason: string; closure: boolean };

const WEEKDAYS = [1, 2, 3, 4, 5, 6, 7] as const;
const PHOTO_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
type PhotoType = (typeof PHOTO_TYPES)[number];
const isPhotoType = (v: string): v is PhotoType => (PHOTO_TYPES as readonly string[]).includes(v);
const PHOTO_MAX_BYTES = 5 * 1024 * 1024;

/** AMN-01..09 staff editing of one amenity. The server validates every rule; the screen only shapes the request. */
export default function AmenityDetailPage() {
  const { amenityId } = useParams<{ amenityId: string }>();
  const { me } = useSession();
  const prop = useActiveProperty();
  const propertyId = prop.propertyId;
  const [detail, setDetail] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const canManage = me?.grants.some((g) => g.role === 'TENANT_ADMIN' || g.role === 'PROPERTY_MANAGER') ?? false;

  const load = useCallback(async () => {
    if (!propertyId) return;
    const { data, error: err } = await api.GET('/api/v1/properties/{propertyId}/amenities/{amenityId}', {
      params: { path: { propertyId, amenityId } },
    });
    if (data) {
      setDetail(data);
      setError(null);
    } else setError(apiMessage(err));
  }, [propertyId, amenityId]);
  useEffect(() => void load(), [load]);

  /** Runs one save; on success shows the saved note and reloads so the version and derived values are fresh. */
  async function saved(result: { error?: unknown; response: Response }) {
    if (result.response.ok) {
      setNotice(t('common.saved'));
      setError(null);
      await load();
    } else {
      setNotice(null);
      setError(apiMessage(result.error));
    }
  }

  if (prop.status === 'loading' || prop.status === 'idle') return <Placeholder kind="loading" />;
  if (!propertyId || !prop.enabled('amenities')) return <Notice kind="error">{t('amenities.moduleOff')}</Notice>;
  if (error && !detail) return <Notice kind="error">{error}</Notice>;
  if (!detail || !propertyId) return <Placeholder kind="loading" />;

  const { amenity } = detail;
  const tz = prop.timezone;
  const readOnly = !canManage;

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center gap-3">
        <Link href="/app/amenities" className="text-sm underline">
          {t('amenities.back')}
        </Link>
        <h1 className="text-2xl font-semibold">{amenity.name}</h1>
        <StatusBadge kind="amenity" status={amenity.status} />
      </div>
      {error && <Notice kind="error">{error}</Notice>}
      {notice && <Notice kind="info">{notice}</Notice>}
      {readOnly && <Notice kind="info">{t('amenities.readOnly')}</Notice>}

      <DetailsForm
        key={amenity.version}
        propertyId={propertyId}
        amenity={amenity}
        readOnly={readOnly}
        onResult={saved}
      />
      <ScheduleForm
        key={`s-${amenity.version}`}
        propertyId={propertyId}
        amenityId={amenity.id}
        windows={detail.schedule}
        version={amenity.version}
        readOnly={readOnly}
        onResult={saved}
      />
      <BlackoutsPanel propertyId={propertyId} amenityId={amenity.id} tz={tz} readOnly={readOnly} onChanged={load} />
      {!readOnly && <ClosureForm propertyId={propertyId} amenityId={amenity.id} tz={tz} onChanged={load} />}
      <PriceForm
        key={`p-${amenity.version}`}
        propertyId={propertyId}
        amenityId={amenity.id}
        pricing={detail.pricing}
        version={amenity.version}
        readOnly={readOnly}
        onResult={saved}
      />
      <PolicyForm
        key={`c-${amenity.version}`}
        propertyId={propertyId}
        amenityId={amenity.id}
        tiers={detail.cancellationPolicy}
        version={amenity.version}
        readOnly={readOnly}
        onResult={saved}
      />
      <PhotosPanel propertyId={propertyId} amenity={amenity} readOnly={readOnly} onChanged={load} />
    </div>
  );
}

type Result = { error?: unknown; response: Response };

/** The form field that a refused rule names, as its label. */
const RULE_LABEL: Record<keyof RulesForm, string> = {
  occupancyTypes: 'amenities.occupancyTypes',
  memberOnly: 'amenities.memberOnly',
  blockDefaulters: 'amenities.blockDefaulters',
  defaulterDays: 'amenities.defaulterDays',
  advanceWindowDays: 'amenities.advanceWindow',
  minNoticeMinutes: 'amenities.minNotice',
  maxActivePerUnit: 'amenities.maxPerUnit',
  maxActivePerMember: 'amenities.maxPerMember',
  maxHoursPerWeek: 'amenities.maxHoursPerWeek',
};

function DetailsForm({
  propertyId,
  amenity,
  readOnly,
  onResult,
}: {
  propertyId: string;
  amenity: Amenity;
  readOnly: boolean;
  onResult: (r: Result) => Promise<void>;
}) {
  const [rules, setRules] = useState<RulesForm>(() => fromAmenityRules(amenity.eligibility, amenity.limits));
  const [rulesError, setRulesError] = useState<string | null>(null);
  const [form, setForm] = useState({
    name: amenity.name,
    category: amenity.category,
    description: amenity.description ?? '',
    locationText: amenity.locationText ?? '',
    rulesText: amenity.rulesText ?? '',
    status: amenity.status,
    mode: amenity.mode,
    capacity: String(amenity.capacity),
    approvalMode: amenity.approvalMode,
    slotMinutes: String(amenity.slotMinutes),
    bufferMinutes: String(amenity.bufferMinutes),
  });
  const [busy, setBusy] = useState(false);

  async function save(e: FormEvent) {
    e.preventDefault();
    const parsed = toRulesBody(rules);
    if (!parsed.ok) return setRulesError(t('amenities.rulesInvalid', { field: t(RULE_LABEL[parsed.field]) }));
    setRulesError(null);
    setBusy(true);
    const res = await api.PATCH('/api/v1/properties/{propertyId}/amenities/{amenityId}', {
      params: { path: { propertyId, amenityId: amenity.id } },
      body: {
        version: amenity.version,
        eligibility: parsed.value.eligibility,
        limits: parsed.value.limits,
        name: form.name,
        category: form.category,
        description: form.description || null,
        locationText: form.locationText || null,
        rulesText: form.rulesText || null,
        status: form.status,
        mode: form.mode,
        ...(form.mode === 'shared' ? { capacity: Number(form.capacity) } : {}),
        approvalMode: form.approvalMode,
        slotMinutes: Number(form.slotMinutes),
        bufferMinutes: Number(form.bufferMinutes),
      },
    });
    setBusy(false);
    await onResult(res);
  }

  const toggleOccupancy = (o: OccupancyType, on: boolean) =>
    setRules({
      ...rules,
      occupancyTypes: on ? [...rules.occupancyTypes, o] : rules.occupancyTypes.filter((x) => x !== o),
    });

  return (
    <Card title={t('amenities.details')}>
      {rulesError && <Notice kind="error">{rulesError}</Notice>}
      <form onSubmit={save} className="grid gap-3 sm:grid-cols-2">
        <Field
          label={t('amenities.name')}
          required
          disabled={readOnly}
          value={form.name}
          onChange={(e) => setForm({ ...form, name: e.target.value })}
        />
        <Field
          label={t('amenities.category')}
          required
          disabled={readOnly}
          value={form.category}
          onChange={(e) => setForm({ ...form, category: e.target.value })}
        />
        <Field
          label={t('amenities.description')}
          disabled={readOnly}
          value={form.description}
          onChange={(e) => setForm({ ...form, description: e.target.value })}
        />
        <Field
          label={t('amenities.location')}
          disabled={readOnly}
          value={form.locationText}
          onChange={(e) => setForm({ ...form, locationText: e.target.value })}
        />
        <Field
          label={t('amenities.rules')}
          disabled={readOnly}
          value={form.rulesText}
          onChange={(e) => setForm({ ...form, rulesText: e.target.value })}
        />
        <Select
          label={t('amenities.status')}
          disabled={readOnly}
          value={form.status}
          onChange={(e) => setForm({ ...form, status: e.target.value as Amenity['status'] })}
        >
          <option value="active">{t('amenity.status.active')}</option>
          <option value="under_maintenance">{t('amenity.status.under_maintenance')}</option>
          <option value="hidden">{t('amenity.status.hidden')}</option>
        </Select>
        <Select
          label={t('amenities.mode')}
          disabled={readOnly}
          value={form.mode}
          onChange={(e) => setForm({ ...form, mode: e.target.value as Amenity['mode'] })}
        >
          <option value="exclusive">{t('amenities.mode.exclusive')}</option>
          <option value="shared">{t('amenities.mode.shared')}</option>
        </Select>
        {form.mode === 'shared' && (
          <Field
            label={t('amenities.capacity')}
            type="number"
            min={1}
            max={500}
            required
            disabled={readOnly}
            value={form.capacity}
            onChange={(e) => setForm({ ...form, capacity: e.target.value })}
          />
        )}
        <Select
          label={t('amenities.approval')}
          disabled={readOnly}
          value={form.approvalMode}
          onChange={(e) => setForm({ ...form, approvalMode: e.target.value as Amenity['approvalMode'] })}
        >
          <option value="auto_confirm">{t('amenities.approval.auto_confirm')}</option>
          <option value="staff_approval">{t('amenities.approval.staff_approval')}</option>
        </Select>
        <Field
          label={t('amenities.slotMinutes')}
          type="number"
          min={15}
          max={1440}
          step={15}
          required
          disabled={readOnly}
          value={form.slotMinutes}
          onChange={(e) => setForm({ ...form, slotMinutes: e.target.value })}
        />
        <Field
          label={t('amenities.bufferMinutes')}
          type="number"
          min={0}
          max={240}
          disabled={readOnly}
          value={form.bufferMinutes}
          onChange={(e) => setForm({ ...form, bufferMinutes: e.target.value })}
        />
        <fieldset className="grid gap-3 sm:col-span-2 sm:grid-cols-2">
          <legend className="text-sm font-medium">{t('amenities.eligibility')}</legend>
          <p className="text-sm text-slate-600 dark:text-slate-400 sm:col-span-2">{t('amenities.eligibilityHelp')}</p>
          <div className="flex flex-wrap gap-3 sm:col-span-2" role="group" aria-label={t('amenities.occupancyTypes')}>
            {OCCUPANCY_TYPES.map((o) => (
              <label key={o} className="flex items-center gap-1 text-sm">
                <input
                  type="checkbox"
                  disabled={readOnly}
                  checked={rules.occupancyTypes.includes(o)}
                  onChange={(e) => toggleOccupancy(o, e.target.checked)}
                />
                {t(`occupancyType.${o}`)}
              </label>
            ))}
          </div>
          <label className="flex items-center gap-2 text-sm sm:col-span-2">
            <input
              type="checkbox"
              disabled={readOnly}
              checked={rules.memberOnly}
              onChange={(e) => setRules({ ...rules, memberOnly: e.target.checked })}
            />
            {t('amenities.memberOnly')}
          </label>
          <label className="flex items-center gap-2 text-sm sm:col-span-2">
            <input
              type="checkbox"
              disabled={readOnly}
              checked={rules.blockDefaulters}
              onChange={(e) => setRules({ ...rules, blockDefaulters: e.target.checked })}
            />
            {t('amenities.blockDefaulters')}
          </label>
          <Field
            label={t('amenities.defaulterDays')}
            type="number"
            min={1}
            max={365}
            disabled={readOnly || !rules.blockDefaulters}
            value={rules.defaulterDays}
            onChange={(e) => setRules({ ...rules, defaulterDays: e.target.value })}
          />
          <p className="text-xs text-slate-600 dark:text-slate-400 sm:col-span-2">{t('amenities.plansReserved')}</p>
        </fieldset>
        <fieldset className="grid gap-3 sm:col-span-2 sm:grid-cols-2">
          <legend className="text-sm font-medium">{t('amenities.limits')}</legend>
          <p className="text-sm text-slate-600 dark:text-slate-400 sm:col-span-2">{t('amenities.limitsHelp')}</p>
          <Field
            label={t('amenities.advanceWindow')}
            type="number"
            min={1}
            max={365}
            required
            disabled={readOnly}
            value={rules.advanceWindowDays}
            onChange={(e) => setRules({ ...rules, advanceWindowDays: e.target.value })}
          />
          <Field
            label={t('amenities.minNotice')}
            type="number"
            min={0}
            max={10080}
            required
            disabled={readOnly}
            value={rules.minNoticeMinutes}
            onChange={(e) => setRules({ ...rules, minNoticeMinutes: e.target.value })}
          />
          <Field
            label={t('amenities.maxPerUnit')}
            type="number"
            min={1}
            max={100}
            disabled={readOnly}
            value={rules.maxActivePerUnit}
            onChange={(e) => setRules({ ...rules, maxActivePerUnit: e.target.value })}
          />
          <Field
            label={t('amenities.maxPerMember')}
            type="number"
            min={1}
            max={100}
            disabled={readOnly}
            value={rules.maxActivePerMember}
            onChange={(e) => setRules({ ...rules, maxActivePerMember: e.target.value })}
          />
          <Field
            label={t('amenities.maxHoursPerWeek')}
            type="number"
            min={1}
            max={168}
            disabled={readOnly}
            value={rules.maxHoursPerWeek}
            onChange={(e) => setRules({ ...rules, maxHoursPerWeek: e.target.value })}
          />
        </fieldset>
        {!readOnly && (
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

function ScheduleForm({
  propertyId,
  amenityId,
  windows,
  version,
  readOnly,
  onResult,
}: {
  propertyId: string;
  amenityId: string;
  windows: Window[];
  /** m10: the amenity version the hours are saved against. */
  version: number;
  readOnly: boolean;
  onResult: (r: Result) => Promise<void>;
}) {
  const [rows, setRows] = useState<Window[]>(windows);
  const [busy, setBusy] = useState(false);

  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    const res = await api.PUT('/api/v1/properties/{propertyId}/amenities/{amenityId}/schedule', {
      params: { path: { propertyId, amenityId } },
      body: { windows: rows, version },
    });
    setBusy(false);
    await onResult(res);
  }

  return (
    <Card title={t('amenities.schedule')}>
      <form onSubmit={save} className="flex flex-col gap-3">
        {rows.length === 0 && <Placeholder kind="empty">{t('amenities.scheduleEmpty')}</Placeholder>}
        {rows.map((w, i) => (
          <fieldset key={i} className="grid items-end gap-2 sm:grid-cols-[1fr_1fr_1fr_auto]">
            <legend className="sr-only">{t('amenities.windowN', { n: i + 1 })}</legend>
            <Select
              label={t('amenities.weekday')}
              disabled={readOnly}
              value={w.weekday}
              onChange={(e) => setRows(rows.map((r, j) => (j === i ? { ...r, weekday: Number(e.target.value) } : r)))}
            >
              {WEEKDAYS.map((d) => (
                <option key={d} value={d}>
                  {t(`weekday.${d}`)}
                </option>
              ))}
            </Select>
            <Field
              label={t('amenities.opens')}
              type="time"
              required
              disabled={readOnly}
              value={w.opens}
              onChange={(e) => setRows(rows.map((r, j) => (j === i ? { ...r, opens: e.target.value } : r)))}
            />
            <Field
              label={t('amenities.closes')}
              type="time"
              required
              disabled={readOnly}
              value={w.closes}
              onChange={(e) => setRows(rows.map((r, j) => (j === i ? { ...r, closes: e.target.value } : r)))}
            />
            {!readOnly && (
              <Button type="button" variant="secondary" onClick={() => setRows(rows.filter((_, j) => j !== i))}>
                {t('amenities.removeWindow', { n: i + 1 })}
              </Button>
            )}
          </fieldset>
        ))}
        {!readOnly && (
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="secondary"
              onClick={() => setRows([...rows, { weekday: 1, opens: '06:00', closes: '22:00' }])}
            >
              {t('amenities.addWindow')}
            </Button>
            <Button type="submit" disabled={busy}>
              {t('common.save')}
            </Button>
          </div>
        )}
      </form>
    </Card>
  );
}

function BlackoutsPanel({
  propertyId,
  amenityId,
  tz,
  readOnly,
  onChanged,
}: {
  propertyId: string;
  amenityId: string;
  tz: string;
  readOnly: boolean;
  onChanged: () => Promise<void>;
}) {
  const [items, setItems] = useState<Blackout[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState({ startsAt: '', endsAt: '', reason: '' });
  /** OQ-53: the blackout whose affected-bookings list is open (one at a time). */
  const [openId, setOpenId] = useState<string | null>(null);

  const load = useCallback(async () => {
    const { data, error: err } = await api.GET('/api/v1/properties/{propertyId}/amenities/{amenityId}/blackouts', {
      params: { path: { propertyId, amenityId } },
    });
    if (data) setItems(data.items);
    else setError(apiMessage(err));
  }, [propertyId, amenityId]);
  useEffect(() => void load(), [load]);

  async function add(e: FormEvent) {
    e.preventDefault();
    setError(null);
    const { data, error: err } = await api.POST('/api/v1/properties/{propertyId}/amenities/{amenityId}/blackouts', {
      params: { path: { propertyId, amenityId } },
      body: {
        startsAt: localInZoneToInstant(form.startsAt, tz),
        endsAt: localInZoneToInstant(form.endsAt, tz),
        reason: form.reason,
      },
    });
    if (err) return setError(apiMessage(err));
    setForm({ startsAt: '', endsAt: '', reason: '' });
    // OQ-53: open the affected list of the blackout just added, so staff see what it touches.
    setOpenId(data?.id ?? null);
    await load();
  }

  async function remove(blackoutId: string) {
    setError(null);
    const { error: err } = await api.DELETE(
      '/api/v1/properties/{propertyId}/amenities/{amenityId}/blackouts/{blackoutId}',
      {
        params: { path: { propertyId, amenityId, blackoutId } },
      },
    );
    if (err) return setError(apiMessage(err));
    await Promise.all([load(), onChanged()]);
  }

  return (
    <Card title={t('amenities.blackouts')}>
      {error && <Notice kind="error">{error}</Notice>}
      {!items ? (
        <Placeholder kind="loading" />
      ) : items.length === 0 ? (
        <Placeholder kind="empty">{t('amenities.blackoutsEmpty')}</Placeholder>
      ) : (
        <ul className="mb-4 flex flex-col gap-2">
          {items.map((b) => (
            <li key={b.id} className="flex flex-col gap-2 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span>
                  {b.reason} · {formatRange(b.startsAt, b.endsAt, tz)}
                </span>
                <span className="flex flex-wrap gap-2">
                  {!b.closure && (
                    <Button
                      type="button"
                      variant="secondary"
                      aria-expanded={openId === b.id}
                      aria-controls={`affected-${b.id}`}
                      onClick={() => setOpenId(openId === b.id ? null : b.id)}
                    >
                      {openId === b.id ? t('amenities.affectedClose') : t('amenities.affectedOpen')}
                    </Button>
                  )}
                  {!readOnly && !b.closure && (
                    <Button type="button" variant="secondary" onClick={() => void remove(b.id)}>
                      {t('amenities.removeBlackout')}
                    </Button>
                  )}
                </span>
              </div>
              {openId === b.id && (
                <AffectedBookings
                  id={`affected-${b.id}`}
                  propertyId={propertyId}
                  amenityId={amenityId}
                  blackoutId={b.id}
                  tz={tz}
                />
              )}
            </li>
          ))}
        </ul>
      )}
      {!readOnly && (
        <form onSubmit={add} className="grid gap-3 sm:grid-cols-2">
          <Field
            label={t('amenities.from')}
            type="datetime-local"
            required
            value={form.startsAt}
            onChange={(e) => setForm({ ...form, startsAt: e.target.value })}
          />
          <Field
            label={t('amenities.to')}
            type="datetime-local"
            required
            value={form.endsAt}
            onChange={(e) => setForm({ ...form, endsAt: e.target.value })}
          />
          <Field
            label={t('amenities.reason')}
            required
            value={form.reason}
            onChange={(e) => setForm({ ...form, reason: e.target.value })}
          />
          <div className="self-end">
            <Button type="submit">{t('amenities.addBlackout')}</Button>
          </div>
        </form>
      )}
    </Card>
  );
}

/**
 * OQ-53: bookings a blackout affects, read only (staff, booking:read). Loads one page of 50 and more on request; the
 * blackout itself is not changed and nothing is cancelled here.
 */
function AffectedBookings({
  id,
  propertyId,
  amenityId,
  blackoutId,
  tz,
}: {
  id: string;
  propertyId: string;
  amenityId: string;
  blackoutId: string;
  tz: string;
}) {
  const [rows, setRows] = useState<AffectedBooking[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);

  const fetchPage = useCallback(
    async (cursor?: string) => {
      setBusy(true);
      setFailed(null);
      try {
        const { data, error } = await api.GET(
          '/api/v1/properties/{propertyId}/amenities/{amenityId}/blackouts/{blackoutId}/affected-bookings',
          {
            params: { path: { propertyId, amenityId, blackoutId }, query: { limit: 50, cursor } },
          },
        );
        if (!data) return setFailed(apiMessage(error));
        setRows((prev) => mergeAffectedPages(prev ?? [], data.items));
        setNext(data.pageInfo.nextCursor);
      } catch {
        setFailed(t('amenities.affectedError'));
      } finally {
        setBusy(false);
      }
    },
    [propertyId, amenityId, blackoutId],
  );
  useEffect(() => void fetchPage(), [fetchPage]);

  return (
    <section id={id} aria-label={t('amenities.affectedTitle')} className="rounded-md bg-slate-50 p-3 dark:bg-slate-900">
      <h3 className="mb-1 text-sm font-medium">{t('amenities.affectedTitle')}</h3>
      <p className="mb-2 text-xs text-slate-600 dark:text-slate-400">{t('amenities.affectedHint')}</p>
      {failed && (
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <Notice kind="error">{failed}</Notice>
          <Button type="button" variant="secondary" onClick={() => void fetchPage(next ?? undefined)}>
            {t('amenities.affectedRetry')}
          </Button>
        </div>
      )}
      {rows === null && !failed && <Placeholder kind="loading" />}
      {rows !== null && rows.length === 0 && <Placeholder kind="empty">{t('amenities.affectedEmpty')}</Placeholder>}
      {rows !== null && rows.length > 0 && (
        <ul className="mb-2 flex flex-col gap-2">
          {rows.map((b) => {
            const row = affectedBookingRow(b, tz);
            return (
              <li key={row.id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
                <span>
                  {formatDay(row.day)} · {row.time}
                </span>
                <span className="flex flex-wrap items-center gap-2">
                  <StatusBadge kind="booking" status={row.status} />
                  <Link href={row.href} className="underline">
                    {t('amenities.affectedOpenBooking')}
                  </Link>
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {busy && rows !== null && <Placeholder kind="loading" />}
      {next && !busy && (
        <Button type="button" variant="secondary" onClick={() => void fetchPage(next)}>
          {t('amenities.affectedMore')}
        </Button>
      )}
    </section>
  );
}

function ClosureForm({
  propertyId,
  amenityId,
  tz,
  onChanged,
}: {
  propertyId: string;
  amenityId: string;
  tz: string;
  onChanged: () => Promise<void>;
}) {
  const [form, setForm] = useState({ startsAt: '', endsAt: '', reason: '' });
  const [attempt] = useState(() => createAttempt());
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function close(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setMessage(null);
    try {
      const body = {
        startsAt: localInZoneToInstant(form.startsAt, tz),
        endsAt: localInZoneToInstant(form.endsAt, tz),
        reason: form.reason,
      };
      // m-b: the key follows the submitted closure, so an edited form is a new attempt.
      const res = await api.POST('/api/v1/properties/{propertyId}/amenities/{amenityId}/closures', {
        params: {
          path: { propertyId, amenityId },
          header: { 'idempotency-key': attempt.key(JSON.stringify([amenityId, body])) },
        },
        body,
      });
      settleAnswer(attempt, res);
      if (res.data) {
        setMessage(t('amenities.closureDone', { count: res.data.cancelledBookingIds.length }));
        setForm({ startsAt: '', endsAt: '', reason: '' });
        await onChanged();
      } else setError(apiMessage(res.error));
    } catch {
      attempt.settle('retryable');
      setError(t('common.error'));
    }
  }

  return (
    <Card title={t('amenities.closure')}>
      <p className="mb-3 text-sm text-slate-600 dark:text-slate-400">{t('amenities.closureHelp')}</p>
      {error && <Notice kind="error">{error}</Notice>}
      {message && <Notice kind="info">{message}</Notice>}
      <form onSubmit={close} className="grid gap-3 sm:grid-cols-2">
        <Field
          label={t('amenities.from')}
          type="datetime-local"
          required
          value={form.startsAt}
          onChange={(e) => setForm({ ...form, startsAt: e.target.value })}
        />
        <Field
          label={t('amenities.to')}
          type="datetime-local"
          required
          value={form.endsAt}
          onChange={(e) => setForm({ ...form, endsAt: e.target.value })}
        />
        <Field
          label={t('amenities.reason')}
          required
          value={form.reason}
          onChange={(e) => setForm({ ...form, reason: e.target.value })}
        />
        <div className="self-end">
          <Button type="submit" variant="danger">
            {t('amenities.closeNow')}
          </Button>
        </div>
      </form>
    </Card>
  );
}

function PriceForm({
  propertyId,
  amenityId,
  pricing,
  version,
  readOnly,
  onResult,
}: {
  propertyId: string;
  amenityId: string;
  pricing: Detail['pricing'];
  version: number;
  readOnly: boolean;
  onResult: (r: Result) => Promise<void>;
}) {
  const rupees = (minor: string | null | undefined) =>
    minor && minor !== '0' ? formatMinor(minor, 'INR').replace(/^₹/, '').replace(/,/g, '') : '';
  const [form, setForm] = useState<PriceFormState>({
    basis: pricing.basis,
    chargeHeadId: pricing.chargeHeadId ?? '',
    standard: rupees(pricing.standard),
    deposit: rupees(pricing.deposit),
    weekend: rupees(pricing.weekend),
    peakOn: pricing.peak !== null,
    peakWeekdays: pricing.peak?.weekdays ?? [6, 7],
    peakFrom: pricing.peak?.from ?? '17:00',
    peakTo: pricing.peak?.to ?? '21:00',
    peakAmount: rupees(pricing.peak?.amount),
  });
  const [localError, setLocalError] = useState<string | null>(null);
  const [headError, setHeadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // AMN-04 / OQ-208 (I6): the property's live charge heads, read through the generated client.
  const [heads, setHeads] = useState<Array<{ id: string; name: string }>>([]);
  useEffect(() => {
    void readAllPages((cursor) =>
      api.GET('/api/v1/properties/{propertyId}/charge-heads', {
        params: { path: { propertyId }, query: { limit: 200, ...(cursor ? { cursor } : {}) } },
      }),
    ).then((r) => {
      if (r.ok) setHeads(r.items.map((h) => ({ id: h.id, name: h.name })));
      else setLocalError(apiMessage(r.error));
    });
  }, [propertyId]);
  const choices = chargeHeadChoices(heads, pricing.chargeHeadId ?? null);

  async function save(e: FormEvent) {
    e.preventDefault();
    const built = toPriceRulesBody(form, version);
    if (!built.ok) {
      if (built.field === 'chargeHeadId') {
        setLocalError(null);
        return setHeadError(t('amenities.chargeHeadRequired'));
      }
      setHeadError(null);
      return setLocalError(t('amenities.moneyInvalid'));
    }
    setLocalError(null);
    setHeadError(null);
    setBusy(true);
    const res = await api.PUT('/api/v1/properties/{propertyId}/amenities/{amenityId}/price-rules', {
      params: { path: { propertyId, amenityId } },
      body: built.body,
    });
    setBusy(false);
    await onResult(res);
  }

  return (
    <Card title={t('amenities.pricing')}>
      <p className="mb-3 text-sm text-slate-600 dark:text-slate-400">{t('amenities.pricingHelp')}</p>
      {localError && <Notice kind="error">{localError}</Notice>}
      <form onSubmit={save} className="grid gap-3 sm:grid-cols-2">
        <Select
          label={t('amenities.basis')}
          disabled={readOnly}
          value={form.basis}
          onChange={(e) => setForm({ ...form, basis: e.target.value as typeof form.basis })}
        >
          <option value="free">{t('amenities.basis.free')}</option>
          <option value="per_slot">{t('amenities.basis.per_slot')}</option>
          <option value="per_hour">{t('amenities.basis.per_hour')}</option>
          <option value="per_head">{t('amenities.basis.per_head')}</option>
        </Select>
        {form.basis !== 'free' && (
          <div className="flex flex-col gap-1">
            <Select
              label={t('amenities.chargeHead')}
              disabled={readOnly}
              value={form.chargeHeadId}
              required
              aria-invalid={headError !== null}
              aria-describedby="price-charge-head-help"
              onChange={(e) => setForm({ ...form, chargeHeadId: e.target.value })}
            >
              <option value="">{t('amenities.chargeHeadNone')}</option>
              {choices.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label ?? t('amenities.chargeHeadStored')}
                </option>
              ))}
            </Select>
            <p id="price-charge-head-help" className="text-xs text-slate-600 dark:text-slate-400">
              {t('amenities.chargeHeadHelp')}
            </p>
            {headError && (
              <p role="alert" className="text-xs text-red-700 dark:text-red-400">
                {headError}
              </p>
            )}
          </div>
        )}
        <Field
          label={t('amenities.standardRate')}
          inputMode="decimal"
          disabled={readOnly}
          value={form.standard}
          onChange={(e) => setForm({ ...form, standard: e.target.value })}
        />
        <Field
          label={t('amenities.weekendRate')}
          inputMode="decimal"
          disabled={readOnly}
          value={form.weekend}
          onChange={(e) => setForm({ ...form, weekend: e.target.value })}
        />
        <Field
          label={t('amenities.deposit')}
          inputMode="decimal"
          disabled={readOnly}
          value={form.deposit}
          onChange={(e) => setForm({ ...form, deposit: e.target.value })}
        />
        <label className="flex items-center gap-2 text-sm sm:col-span-2">
          <input
            type="checkbox"
            disabled={readOnly}
            checked={form.peakOn}
            onChange={(e) => setForm({ ...form, peakOn: e.target.checked })}
          />
          {t('amenities.peakOn')}
        </label>
        {form.peakOn && (
          <fieldset className="grid gap-3 sm:col-span-2 sm:grid-cols-2">
            <legend className="text-sm font-medium">{t('amenities.peakWindow')}</legend>
            <div className="flex flex-wrap gap-3 sm:col-span-2">
              {WEEKDAYS.map((d) => (
                <label key={d} className="flex items-center gap-1 text-sm">
                  <input
                    type="checkbox"
                    disabled={readOnly}
                    checked={form.peakWeekdays.includes(d)}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        peakWeekdays: e.target.checked
                          ? [...form.peakWeekdays, d].sort()
                          : form.peakWeekdays.filter((x) => x !== d),
                      })
                    }
                  />
                  {t(`weekday.${d}`)}
                </label>
              ))}
            </div>
            <Field
              label={t('amenities.opens')}
              type="time"
              disabled={readOnly}
              value={form.peakFrom}
              onChange={(e) => setForm({ ...form, peakFrom: e.target.value })}
            />
            <Field
              label={t('amenities.closes')}
              type="time"
              disabled={readOnly}
              value={form.peakTo}
              onChange={(e) => setForm({ ...form, peakTo: e.target.value })}
            />
            <Field
              label={t('amenities.peakRate')}
              inputMode="decimal"
              disabled={readOnly}
              value={form.peakAmount}
              onChange={(e) => setForm({ ...form, peakAmount: e.target.value })}
            />
          </fieldset>
        )}
        {!readOnly && (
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

function PolicyForm({
  propertyId,
  amenityId,
  tiers,
  version,
  readOnly,
  onResult,
}: {
  propertyId: string;
  amenityId: string;
  tiers: Tier[];
  version: number;
  readOnly: boolean;
  onResult: (r: Result) => Promise<void>;
}) {
  const [rows, setRows] = useState<Tier[]>(tiers);
  const [busy, setBusy] = useState(false);

  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    const res = await api.PUT('/api/v1/properties/{propertyId}/amenities/{amenityId}/cancellation-policy', {
      params: { path: { propertyId, amenityId } },
      body: { tiers: rows, version },
    });
    setBusy(false);
    await onResult(res);
  }

  return (
    <Card title={t('amenities.policy')}>
      <p className="mb-3 text-sm text-slate-600 dark:text-slate-400">{t('amenities.policyHelp')}</p>
      <form onSubmit={save} className="flex flex-col gap-3">
        {rows.map((r, i) => (
          <fieldset key={i} className="grid items-end gap-2 sm:grid-cols-[1fr_1fr_auto]">
            <legend className="sr-only">{t('amenities.tierN', { n: i + 1 })}</legend>
            <Field
              label={t('amenities.hoursBefore')}
              type="number"
              min={0}
              max={8760}
              disabled={readOnly}
              value={r.hoursBefore}
              onChange={(e) =>
                setRows(rows.map((x, j) => (j === i ? { ...x, hoursBefore: Number(e.target.value) } : x)))
              }
            />
            <Field
              label={t('amenities.refundPercent')}
              type="number"
              min={0}
              max={100}
              disabled={readOnly}
              value={r.refundPercent}
              onChange={(e) =>
                setRows(rows.map((x, j) => (j === i ? { ...x, refundPercent: Number(e.target.value) } : x)))
              }
            />
            {!readOnly && rows.length > 1 && (
              <Button type="button" variant="secondary" onClick={() => setRows(rows.filter((_, j) => j !== i))}>
                {t('amenities.removeTier', { n: i + 1 })}
              </Button>
            )}
          </fieldset>
        ))}
        {!readOnly && (
          <div className="flex flex-wrap gap-2">
            {rows.length < 10 && (
              <Button
                type="button"
                variant="secondary"
                onClick={() => setRows([...rows, { hoursBefore: 0, refundPercent: 0 }])}
              >
                {t('amenities.addTier')}
              </Button>
            )}
            <Button type="submit" disabled={busy}>
              {t('common.save')}
            </Button>
          </div>
        )}
      </form>
    </Card>
  );
}

function PhotosPanel({
  propertyId,
  amenity,
  readOnly,
  onChanged,
}: {
  propertyId: string;
  amenity: Amenity;
  readOnly: boolean;
  onChanged: () => Promise<void>;
}) {
  const [links, setLinks] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const photos = amenity.photos;

  useEffect(() => {
    let cancelled = false;
    void Promise.all(
      photos.map(async (id) => {
        const { data } = await api.GET(
          '/api/v1/properties/{propertyId}/amenities/{amenityId}/photos/{photoId}/download-url',
          {
            params: { path: { propertyId, amenityId: amenity.id, photoId: id } },
          },
        );
        return [id, data?.url] as const;
      }),
    ).then((pairs) => {
      if (cancelled) return;
      setLinks(Object.fromEntries(pairs.filter((p): p is readonly [string, string] => typeof p[1] === 'string')));
    });
    return () => {
      cancelled = true;
    };
  }, [photos, propertyId, amenity.id]);

  async function upload(file: File) {
    setError(null);
    if (!isPhotoType(file.type)) return setError(t('amenities.photoType'));
    if (file.size > PHOTO_MAX_BYTES) return setError(t('amenities.photoSize'));
    setBusy(true);
    try {
      const signed = await api.POST('/api/v1/properties/{propertyId}/amenities/{amenityId}/photos/upload-url', {
        params: { path: { propertyId, amenityId: amenity.id } },
        body: { contentType: file.type },
      });
      if (!signed.data) return setError(apiMessage(signed.error));
      const form = new FormData();
      for (const [k, v] of Object.entries(signed.data.fields)) form.append(k, v);
      form.append('file', file);
      const stored = await fetch(signed.data.url, { method: 'POST', body: form });
      if (!stored.ok) return setError(t('amenities.photoStoreFailed'));
      const confirmed = await api.POST(
        '/api/v1/properties/{propertyId}/amenities/{amenityId}/photos/{photoId}/confirm',
        {
          params: { path: { propertyId, amenityId: amenity.id, photoId: signed.data.photoId } },
          body: { version: amenity.version, contentType: file.type },
        },
      );
      if (!confirmed.data) return setError(apiMessage(confirmed.error));
      await onChanged();
    } catch {
      setError(t('common.error'));
    } finally {
      setBusy(false);
    }
  }

  async function order(next: string[]) {
    setError(null);
    const res = await api.PUT('/api/v1/properties/{propertyId}/amenities/{amenityId}/photos', {
      params: { path: { propertyId, amenityId: amenity.id } },
      body: { photos: next, version: amenity.version },
    });
    if (!res.data) return setError(apiMessage(res.error));
    await onChanged();
  }

  const move = (i: number, by: number) => {
    const next = [...photos];
    const j = i + by;
    if (j < 0 || j >= next.length) return;
    [next[i], next[j]] = [next[j] as string, next[i] as string];
    void order(next);
  };

  return (
    <Card title={t('amenities.photos')}>
      {error && <Notice kind="error">{error}</Notice>}
      {photos.length === 0 ? (
        <Placeholder kind="empty">{t('amenities.photosEmpty')}</Placeholder>
      ) : (
        <ul className="grid gap-3 sm:grid-cols-3">
          {photos.map((id, i) => (
            <li key={id} className="flex flex-col gap-2 rounded-lg border border-slate-200 p-2 dark:border-slate-800">
              {links[id] ? (
                <img
                  src={links[id]}
                  alt={t('amenities.photoAlt', { n: i + 1 })}
                  className="aspect-video w-full rounded object-cover"
                />
              ) : (
                <div className="aspect-video w-full rounded bg-slate-100 dark:bg-slate-800" aria-hidden="true" />
              )}
              {!readOnly && (
                <div className="flex flex-wrap gap-2">
                  <Button type="button" variant="secondary" disabled={busy || i === 0} onClick={() => move(i, -1)}>
                    {t('amenities.photoUp', { n: i + 1 })}
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={busy || i === photos.length - 1}
                    onClick={() => move(i, 1)}
                  >
                    {t('amenities.photoDown', { n: i + 1 })}
                  </Button>
                  <Button
                    type="button"
                    variant="danger"
                    disabled={busy}
                    onClick={() => void order(photos.filter((x) => x !== id))}
                  >
                    {t('amenities.photoRemove', { n: i + 1 })}
                  </Button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {!readOnly && photos.length < 10 && (
        <label className="mt-4 flex flex-col gap-1 text-sm">
          <span className="font-medium">{t('amenities.uploadPhoto')}</span>
          <input
            type="file"
            accept={PHOTO_TYPES.join(',')}
            disabled={busy}
            className="text-sm file:mr-3 file:rounded-md file:border file:border-slate-300 file:px-3 file:py-1"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (file) void upload(file);
            }}
          />
          {busy && (
            <span aria-live="polite" className="text-slate-600 dark:text-slate-400">
              {t('amenities.uploading')}
            </span>
          )}
        </label>
      )}
    </Card>
  );
}
