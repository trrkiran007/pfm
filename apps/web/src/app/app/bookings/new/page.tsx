'use client';

import Link from 'next/link';
import { useEffect, useState, type FormEvent } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { Placeholder } from '../../../../components/booking-ui';
import { QuoteSummary, type Quote } from '../../../../components/quote-summary';
import { Button, Card, Field, Notice, Select } from '../../../../components/ui';
import { api } from '../../../../lib/api';
import {
  defaulterRefusal,
  rolesAt,
  staffBookingExtras,
  submissionKey,
  type StaffBookingDraft,
} from '../../../../lib/bookings/paid';
import { createAttempt, settleAnswer } from '../../../../lib/idempotency';
import { applyLatest } from '../../../../lib/latest-answer';
import { dayKey, formatDay, timeOfDay, todayIn } from '../../../../lib/format';
import { t } from '../../../../lib/i18n';
import { apiMessage } from '../../../../lib/messages';
import { toggleConsecutive, type SelectableSlot } from '../../../../lib/slot-selection';
import { useActiveProperty } from '../../../../lib/use-property';
import { useSession } from '../../../../lib/session';
import { formatMinor } from '../../../../lib/money';

type Amenity = ResponseOf<'/api/v1/properties/{propertyId}/amenities', 'get'>['items'][number];
type Unit = ResponseOf<'/api/v1/properties/{propertyId}/units', 'get'>['items'][number];
type UnitDetail = ResponseOf<'/api/v1/properties/{propertyId}/units/{unitId}', 'get'>;
type Occupant = UnitDetail['occupants'][number];
type Member = ResponseOf<'/api/v1/properties/{propertyId}/members', 'get'>['items'][number];
type Availability = ResponseOf<'/api/v1/properties/{propertyId}/amenities/{amenityId}/availability', 'get'>;
type Slot = Availability['slots'][number];
type Booking = ResponseOf<'/api/v1/properties/{propertyId}/bookings', 'post'>;

/**
 * BKG-06 staff booking on behalf of a member (free bookings in I3; offline payment and the next invoice are I6).
 * The member is chosen from the occupants of a unit (unit detail), or from the members when the property has no
 * units. Availability, the quote and the terms come from the server; the booking carries an Idempotency-Key.
 * I6 slice 10 (BKG-06, OQ-214, OQ-215, BR-BKG-06, OQ-219): a paid quote is booked with the money taken offline (cash, bank
 * transfer, UPI or demand draft for the quoted total; no cheque) or added to the member's next invoice; a payment that would
 * need an approval is refused by the server (add it to the invoice instead). While the member's account is blocked as a
 * defaulter the quote says so (days only) and staff book over the block only with a reason.
 */
export default function NewBookingPage() {
  const { me } = useSession();
  const prop = useActiveProperty();
  const propertyId = prop.propertyId;
  const tz = prop.timezone;
  // OQ-299 (fix F10): the roles of the active property's grants (and tenant-wide grants) only.
  const canBook = rolesAt(me?.grants ?? [], propertyId ?? null).some((r) =>
    ['TENANT_ADMIN', 'PROPERTY_MANAGER', 'FRONT_DESK'].includes(r),
  );
  const [amenities, setAmenities] = useState<Amenity[] | null>(null);
  const [amenityId, setAmenityId] = useState('');
  const [units, setUnits] = useState<Unit[] | null>(null);
  const [unitId, setUnitId] = useState('');
  const [occupants, setOccupants] = useState<Occupant[] | null>(null);
  const [occupantsVisible, setOccupantsVisible] = useState(true);
  const [members, setMembers] = useState<Member[] | null>(null);
  const [memberId, setMemberId] = useState('');
  const [day, setDay] = useState('');
  const [availability, setAvailability] = useState<Availability | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [selectedDay, setSelectedDay] = useState<string | null>(null);
  const [headCount, setHeadCount] = useState(1);
  const [quote, setQuote] = useState<Quote | null>(null);
  const [accepted, setAccepted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [booked, setBooked] = useState<Booking | null>(null);
  const [bookedCount, setBookedCount] = useState(0);
  const [attempt] = useState(() => createAttempt());
  const [busy, setBusy] = useState(false);
  const [pay, setPay] = useState<StaffBookingDraft>({
    option: '',
    mode: 'cash',
    receivedOn: '',
    reference: '',
    bankName: '',
    overrideReason: '',
  });
  const currentDay = day || todayIn(tz);
  const amenity = amenities?.find((a) => a.id === amenityId) ?? null;
  const maxHeads = amenity?.mode === 'shared' ? amenity.capacity : 1;

  useEffect(() => {
    if (!propertyId) return;
    void api
      .GET('/api/v1/properties/{propertyId}/amenities', { params: { path: { propertyId }, query: { limit: 200 } } })
      .then(({ data, error: err }) => (data ? setAmenities(data.items) : setError(apiMessage(err))));
    void api
      .GET('/api/v1/properties/{propertyId}/units', { params: { path: { propertyId }, query: { limit: 200 } } })
      .then(({ data, error: err }) => (data ? setUnits(data.items) : setError(apiMessage(err))));
  }, [propertyId]);

  /** A property with units books for an occupant of the unit; without units the member is chosen directly. */
  useEffect(() => {
    if (!propertyId || units === null || units.length > 0) return;
    void api
      .GET('/api/v1/properties/{propertyId}/members', {
        params: { path: { propertyId }, query: { limit: 200, status: 'active' } },
      })
      .then(({ data, error: err }) => (data ? setMembers(data.items) : setError(apiMessage(err))));
  }, [propertyId, units]);

  /** The occupants whose occupancy is open today (property time) are the members this unit can book for. */
  useEffect(() => {
    setMemberId('');
    setOccupants(null);
    if (!propertyId || !unitId) return;
    const today = todayIn(tz);
    void api
      .GET('/api/v1/properties/{propertyId}/units/{unitId}', { params: { path: { propertyId, unitId } } })
      .then(({ data, error: err }) => {
        if (!data) return setError(apiMessage(err));
        setOccupantsVisible(data.occupantsVisible);
        setOccupants(data.occupants.filter((o) => o.endDate === null || o.endDate >= today));
      });
  }, [propertyId, unitId, tz]);

  useEffect(() => {
    if (!propertyId || !amenityId) return;
    setAvailability(null);
    // OQ-356: only the current day's answer reaches the screen (today's, read when the amenity was chosen, may land later).
    return applyLatest(
      () =>
        api.GET('/api/v1/properties/{propertyId}/amenities/{amenityId}/availability', {
          params: { path: { propertyId, amenityId }, query: { from: currentDay, to: currentDay } },
        }),
      setAvailability,
      (err) => setError(apiMessage(err)),
    );
  }, [propertyId, amenityId, currentDay, bookedCount]);

  /** Any change to what is booked is a new request: the quote and the attempt no longer apply. */
  function changed() {
    setQuote(null);
    setAccepted(false);
    setBooked(null);
    attempt.settle('final');
  }

  const daySlots: Slot[] = (availability?.slots ?? []).filter((s) => dayKey(s.startsAt, tz) === currentDay);

  function pick(slot: Slot) {
    const list: SelectableSlot[] = daySlots.map((x) => ({ startsAt: x.startsAt, free: x.state === 'free' }));
    const base = selectedDay === currentDay ? selected : [];
    const next = toggleConsecutive(list, base, slot.startsAt);
    setSelected(next);
    setSelectedDay(next.length > 0 ? currentDay : null);
    changed();
  }

  const needsUnit = (units?.length ?? 0) > 0;
  const memberReady = memberId !== '';
  const unitReady = !needsUnit || unitId !== '';

  async function getQuote() {
    if (!propertyId || !amenityId || selected.length === 0) return;
    setError(null);
    setBusy(true);
    const { data, error: err } = await api.POST('/api/v1/properties/{propertyId}/bookings/quote', {
      params: { path: { propertyId } },
      body: {
        amenityId,
        startsAt: [...selected].sort(),
        headCount,
        // BR-BKG-06 (I6 slice 7): the defaulter status is read for the member's unit (the server checks the member occupies it),
        // or for the member in a property without units: the member is always named once chosen.
        ...(unitId ? { unitId } : {}),
        ...(memberId ? { memberId } : {}),
      },
    });
    setBusy(false);
    if (data) {
      setQuote(data);
      setPay({
        option: '',
        mode: 'cash',
        receivedOn: todayIn(tz),
        reference: '',
        bankName: '',
        overrideReason: '',
      });
    } else setError(apiMessage(err));
  }

  async function book(e: FormEvent) {
    e.preventDefault();
    if (!propertyId || !quote || !memberReady || !unitReady) return;
    setError(null);
    const extras = staffBookingExtras(quote, pay);
    if (!extras.ok) return setError(extras.errors.map((k) => t(k)).join(' '));
    setBusy(true);
    try {
      const body = {
        amenityId,
        startsAt: [...selected].sort(),
        headCount,
        memberId,
        ...(unitId ? { unitId } : {}),
        acceptedTermsHash: quote.termsHash,
        ...extras.body,
      };
      // OQ-56 (fix F9): a changed pay option or payment detail is a new attempt with a new key.
      const res = await api.POST('/api/v1/properties/{propertyId}/bookings', {
        params: { path: { propertyId }, header: { 'idempotency-key': submissionKey(attempt, body) } },
        body,
      });
      settleAnswer(attempt, res);
      if (res.data) {
        setBooked(res.data);
        setBookedCount((n) => n + 1);
        window.scrollTo({ top: 0 });
        setQuote(null);
        setSelected([]);
        setSelectedDay(null);
        setAccepted(false);
      } else {
        if ((res.error as { error?: { code?: string } } | undefined)?.error?.code === 'TERMS_CHANGED') {
          setQuote(null);
          setAccepted(false);
        }
        // BR-BKG-06 (fix F8): a standing that could not be read is "could not check", never "overdue".
        const refusal = defaulterRefusal(res.error);
        setError(
          refusal?.kind === 'overdue'
            ? t('quote.defaulterBlocked', { days: refusal.days })
            : refusal?.kind === 'unavailable'
              ? t('quote.defaulterUnavailable')
              : apiMessage(res.error),
        );
      }
    } catch {
      attempt.settle('retryable');
      setError(t('common.error'));
    } finally {
      setBusy(false);
    }
  }

  if (prop.status === 'loading' || prop.status === 'idle') return <Placeholder kind="loading" />;
  if (!propertyId || !prop.enabled('booking')) return <Notice kind="error">{t('booking.moduleOff')}</Notice>;
  if (!canBook) return <Notice kind="error">{t('book.staffOnly')}</Notice>;

  const memberPickerReady = needsUnit ? unitId !== '' && occupants !== null : members !== null;
  const memberChoices = needsUnit
    ? (occupants ?? []).map((o) => ({ id: o.memberId, label: o.memberName }))
    : (members ?? []).map((m) => ({ id: m.id, label: m.name }));

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center gap-3">
        <Link href="/app/bookings" className="text-sm underline">
          {t('bookings.back')}
        </Link>
        <h1 className="text-2xl font-semibold">{t('staffBook.title')}</h1>
      </div>
      {error && <Notice kind="error">{error}</Notice>}
      {booked && (
        <Notice kind="info">
          {t('staffBook.booked', { status: t(`booking.status.${booked.status}`) })}{' '}
          <Link href={`/app/bookings/${booked.id}`} className="underline">
            {t('staffBook.open')}
          </Link>
        </Notice>
      )}

      <Card title={t('staffBook.who')}>
        {!units || !amenities ? (
          <Placeholder kind="loading" />
        ) : (
          <div className="grid gap-3 sm:grid-cols-2">
            {needsUnit && (
              <Select
                label={t('staffBook.unit')}
                value={unitId}
                onChange={(e) => {
                  setUnitId(e.target.value);
                  changed();
                }}
              >
                <option value="">{t('staffBook.chooseUnit')}</option>
                {units.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.code}
                  </option>
                ))}
              </Select>
            )}
            {needsUnit && unitId !== '' && !occupantsVisible && (
              <Notice kind="info">{t('staffBook.occupantsHidden')}</Notice>
            )}
            {needsUnit && unitId !== '' && occupants !== null && occupants.length === 0 && (
              <Notice kind="info">{t('staffBook.noOccupants')}</Notice>
            )}
            {memberPickerReady &&
              (memberChoices.length === 0 ? (
                <Placeholder kind="empty">{t('staffBook.noMembers')}</Placeholder>
              ) : (
                <Select
                  label={t('staffBook.member')}
                  value={memberId}
                  onChange={(e) => {
                    setMemberId(e.target.value);
                    changed();
                  }}
                >
                  <option value="">{t('staffBook.chooseMember')}</option>
                  {memberChoices.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label}
                    </option>
                  ))}
                </Select>
              ))}
            {!memberPickerReady && (needsUnit ? unitId !== '' : true) && <Placeholder kind="loading" />}
          </div>
        )}
      </Card>

      <Card title={t('staffBook.what')}>
        <div className="mb-3 grid gap-3 sm:grid-cols-3">
          <Select
            label={t('bookings.amenity')}
            value={amenityId}
            onChange={(e) => {
              setAmenityId(e.target.value);
              setSelected([]);
              setSelectedDay(null);
              changed();
            }}
          >
            <option value="">{t('staffBook.chooseAmenity')}</option>
            {(amenities ?? []).map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </Select>
          <Field
            label={t('book.day')}
            type="date"
            value={currentDay}
            onChange={(e) => {
              setDay(e.target.value);
              setSelected([]);
              setSelectedDay(null);
              changed();
            }}
          />
          {amenity?.mode === 'shared' && (
            <Field
              label={t('book.headCount')}
              type="number"
              min={1}
              max={maxHeads}
              value={headCount}
              onChange={(e) => {
                setHeadCount(Math.min(maxHeads, Math.max(1, Number(e.target.value) || 1)));
                changed();
              }}
            />
          )}
        </div>
        {!amenityId ? (
          <Placeholder kind="empty">{t('staffBook.pickAmenityFirst')}</Placeholder>
        ) : !availability ? (
          <Placeholder kind="loading" />
        ) : daySlots.length === 0 ? (
          <Placeholder kind="empty">{t('book.noSlots')}</Placeholder>
        ) : (
          <fieldset className="grid gap-2 sm:grid-cols-3">
            <legend className="sr-only">{t('book.slots')}</legend>
            {daySlots.map((s) => {
              const isFree = s.state === 'free';
              return (
                <label
                  key={s.startsAt}
                  className={`flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-sm ${isFree ? 'border-slate-300 dark:border-slate-700' : 'border-slate-200 text-slate-500 dark:border-slate-800'}`}
                >
                  <span className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      disabled={!isFree}
                      checked={selectedDay === currentDay && selected.includes(s.startsAt)}
                      onChange={() => pick(s)}
                    />
                    {timeOfDay(s.startsAt, tz)}–{timeOfDay(s.endsAt, tz)}
                  </span>
                  <span>{isFree ? t('book.free') : t(`availability.${s.reason ?? 'taken'}`)}</span>
                </label>
              );
            })}
          </fieldset>
        )}
        <p className="mt-3 text-sm text-slate-600 dark:text-slate-400">{formatDay(currentDay)}</p>
        <div className="mt-4">
          <Button
            type="button"
            disabled={busy || selected.length === 0 || !amenityId || !memberReady || !unitReady}
            onClick={() => void getQuote()}
          >
            {t('book.getQuote')}
          </Button>
        </div>
      </Card>

      {quote && (
        <Card title={t('staffBook.terms')}>
          <QuoteSummary quote={quote} />
          <form onSubmit={book} className="mt-4 flex flex-col gap-3">
            {quote.requiresPayment && (
              <fieldset className="flex flex-col gap-3">
                <legend className="text-sm font-medium">{t('staffBook.payment')}</legend>
                <Select
                  label={t('staffBook.option')}
                  value={pay.option}
                  onChange={(e) => setPay({ ...pay, option: e.target.value as StaffBookingDraft['option'] })}
                >
                  <option value="">{t('staffBook.chooseOption')}</option>
                  <option value="offline">{t('paid.option.offline')}</option>
                  <option value="add_to_invoice">{t('paid.option.add_to_invoice')}</option>
                </Select>
                {pay.option === 'add_to_invoice' && <p className="text-sm">{t('staffBook.addToInvoiceHelp')}</p>}
                {pay.option === 'offline' && (
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Select
                      label={t('staffBook.mode')}
                      value={pay.mode}
                      onChange={(e) => setPay({ ...pay, mode: e.target.value as StaffBookingDraft['mode'] })}
                    >
                      {(['cash', 'bank_transfer', 'upi', 'demand_draft'] as const).map((m) => (
                        <option key={m} value={m}>
                          {t(`staffBook.mode.${m}`)}
                        </option>
                      ))}
                    </Select>
                    <Field
                      label={t('staffBook.receivedOn')}
                      type="date"
                      value={pay.receivedOn}
                      onChange={(e) => setPay({ ...pay, receivedOn: e.target.value })}
                    />
                    {pay.mode !== 'cash' && (
                      <Field
                        label={t('staffBook.reference')}
                        value={pay.reference}
                        maxLength={100}
                        onChange={(e) => setPay({ ...pay, reference: e.target.value })}
                      />
                    )}
                    {pay.mode === 'demand_draft' && (
                      <Field
                        label={t('staffBook.bankName')}
                        value={pay.bankName}
                        maxLength={100}
                        onChange={(e) => setPay({ ...pay, bankName: e.target.value })}
                      />
                    )}
                    <p className="text-sm sm:col-span-2">
                      {t('staffBook.offlineHelp', { amount: formatMinor(quote.total, quote.currency) })}
                    </p>
                  </div>
                )}
              </fieldset>
            )}
            {quote.defaulter?.blocked && (
              <Field
                label={t('staffBook.overrideReason')}
                value={pay.overrideReason}
                maxLength={300}
                onChange={(e) => setPay({ ...pay, overrideReason: e.target.value })}
              />
            )}
            <label className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-1"
                checked={accepted}
                onChange={(e) => setAccepted(e.target.checked)}
              />
              <span>{t('staffBook.acceptTerms')}</span>
            </label>
            <div>
              <Button type="submit" disabled={busy || !accepted || !memberReady || !unitReady}>
                {t('staffBook.submit')}
              </Button>
            </div>
          </form>
        </Card>
      )}
    </div>
  );
}
