import type { Page } from '@propsquare/application-kernel';
import type { AmenityDetail, AvailabilityView, BookingDto, QuoteView } from '@propsquare/application-bookings';
import {
  formatMinute,
  type Amenity,
  type Blackout,
  type CancellationTier,
  type PriceTable,
  type WeeklyWindow,
} from '@propsquare/application-bookings';

/** Presentation mapping: domain objects to the contract shapes (no domain entities leave the API, CLAUDE.md section 4). */

export const amenityView = (a: Amenity) => ({
  id: a.id,
  name: a.name,
  category: a.category,
  description: a.description,
  locationText: a.locationText,
  capacity: a.capacity,
  rulesText: a.rulesText,
  status: a.status,
  mode: a.mode,
  approvalMode: a.approvalMode,
  slotMinutes: a.slotMinutes,
  bufferMinutes: a.bufferMinutes,
  structureNodeId: a.structureNodeId,
  photos: [...a.photos],
  eligibility: {
    occupancyTypes: [...a.eligibility.occupancyTypes],
    memberOnly: a.eligibility.memberOnly,
    blockDefaulters: a.eligibility.blockDefaulters,
    defaulterDays: a.eligibility.defaulterDays,
    reservedPlanCodes: [...a.eligibility.reservedPlanCodes],
  },
  limits: { ...a.limits },
  version: a.version,
});

export const amenityPageView = (p: Page<Amenity>) => ({
  items: p.items.map(amenityView),
  pageInfo: { nextCursor: p.nextCursor, hasNextPage: p.nextCursor !== null },
});

export const windowView = (w: WeeklyWindow) => ({
  weekday: w.weekday,
  opens: formatMinute(w.openMinute),
  closes: formatMinute(w.closeMinute),
});

export const blackoutView = (b: Blackout) => ({
  id: b.id,
  startsAt: b.startsAt.toISOString(),
  endsAt: b.endsAt.toISOString(),
  reason: b.reason,
  closure: b.closure,
});

export const priceView = (t: PriceTable) => ({
  basis: t.basis,
  standard: t.standardMinor.toString(),
  deposit: t.depositMinor.toString(),
  weekend: t.weekendMinor === null ? null : t.weekendMinor.toString(),
  peak: t.peak
    ? {
        weekdays: [...t.peak.weekdays],
        from: formatMinute(t.peak.fromMinute),
        to: formatMinute(t.peak.toMinute),
        amount: t.peak.amountMinor.toString(),
      }
    : null,
  currency: t.currency,
  // AMN-04 / OQ-208 (I6 slice 1): the receivables charge head of the fee; null when free or set before I6.
  chargeHeadId: t.chargeHeadId ?? null,
});

export const tiersView = (tiers: readonly CancellationTier[]) => tiers.map((t) => ({ ...t }));

export const amenityDetailView = (d: AmenityDetail) => ({
  amenity: amenityView(d.amenity),
  schedule: d.schedule.map(windowView),
  // OQ-228 (I6 slice 2): whether the paid rule's charge head is usable now (null for a free rule).
  pricing: { ...priceView(d.pricing), chargeHeadUsable: d.chargeHeadUsable },
  cancellationPolicy: tiersView(d.cancellationPolicy),
});

export const availabilityView = (v: AvailabilityView) => ({
  timezone: v.timezone,
  mode: v.mode,
  capacity: v.capacity,
  slotMinutes: v.slotMinutes,
  bufferMinutes: v.bufferMinutes,
  slots: v.slots.map((s) => ({
    startsAt: s.startsAt.toISOString(),
    endsAt: s.endsAt.toISOString(),
    state: s.state,
    reason: s.reason,
    remainingCapacity: s.remainingCapacity,
  })),
});

export const quoteView = (v: QuoteView) => ({
  amenityId: v.quote.amenityId,
  currency: v.quote.currency,
  headCount: v.quote.headCount,
  fee: v.quote.feeMinor.toString(),
  tax: v.quote.taxMinor.toString(),
  deposit: v.quote.depositMinor.toString(),
  total: v.quote.totalMinor.toString(),
  // BR-MNY-02 (I6 slice 2): the round-off Receivables priced, signed; included in total.
  roundOff: v.quote.roundOffMinor.toString(),
  requiresPayment: v.quote.requiresPayment,
  lines: v.quote.lines.map((l) => ({ code: l.code, amount: l.amountMinor.toString(), description: l.description })),
  slots: v.quote.slotCharges.map((c) => ({
    startsAt: c.startsAt.toISOString(),
    endsAt: c.endsAt.toISOString(),
    rateKind: c.rateKind,
    amount: c.amountMinor.toString(),
  })),
  rulesText: v.quote.rulesText,
  cancellationPolicy: tiersView(v.quote.cancellationPolicy),
  termsHash: v.termsHash,
  // BKG-02 / OQ-208 (I6 slice 2): the charge facts the terms hash covers; null for a free quote.
  charge: v.quote.charge
    ? {
        chargeHeadId: v.quote.charge.chargeHeadId,
        taxRateBp: v.quote.charge.taxRateBp,
        hsnSac: v.quote.charge.hsnSac,
        lineDescription: v.quote.charge.lineDescription,
        collectingEntityId: v.quote.charge.collectingEntityId,
        roundOffEnabled: v.quote.charge.roundOffEnabled,
      }
    : null,
  termsVersion: v.quote.termsVersion,
  // OQ-213: consumers only; staff quotes carry no credit key.
  ...(v.credit === undefined
    ? {}
    : {
        credit: v.credit
          ? {
              accountId: v.credit.accountId,
              usable: v.credit.usableMinor.toString(),
              coversTotal: v.credit.coversTotal,
            }
          : null,
      }),
});

/** BKG-03 / BKG-09: the booking as the contract shows it (money as integer paise strings). */
export const bookingView = (b: BookingDto) => ({
  id: b.id,
  propertyId: b.propertyId,
  amenityId: b.amenityId,
  unitId: b.unitId,
  memberId: b.memberId,
  startsAt: b.startsAt,
  endsAt: b.endsAt,
  headCount: b.headCount,
  exclusive: b.exclusive,
  status: b.status,
  fee: b.feeMinor,
  tax: b.taxMinor,
  deposit: b.depositMinor,
  refund: b.refundMinor,
  currency: b.currency,
  termsHash: b.termsHash,
  createdByKind: b.createdByKind,
  decisionReason: b.decisionReason,
  cancelInitiator: b.cancelInitiator,
  cancelReason: b.cancelReason,
  version: b.version,
});

export const bookingPageOut = (p: Page<BookingDto>) => ({
  items: p.items.map(bookingView),
  pageInfo: { nextCursor: p.nextCursor, hasNextPage: p.nextCursor !== null },
});
