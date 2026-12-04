import type { Page } from '@propsquare/application-kernel';
import type {
  AmenityDetail,
  AvailabilityView,
  BookingDto,
  CancellationPreviewDto,
  BookingPaymentOrderDto,
  QuoteView,
} from '@propsquare/application-bookings';
import {
  formatMinute,
  type Amenity,
  type Blackout,
  type CancellationTier,
  type PriceTable,
  type WeeklyWindow,
} from '@propsquare/application-bookings';

import { shape } from '../http/shape';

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
  // BR-BKG-06 / AMN-05 (I6 slice 7): present only while the amenity blocks defaulters (days only, ADR-0008).
  ...(v.defaulter !== undefined
    ? {
        defaulter: v.defaulter
          ? {
              blocked: v.defaulter.blocked,
              daysOverdue: v.defaulter.daysOverdue,
              // Fix F7: why it is blocked (overdue or unavailable); absent when not blocked.
              ...(v.defaulter.reason ? { reason: v.defaulter.reason } : {}),
            }
          : null,
      }
    : {}),
  // PAY-09 / OQ-246 (I6 slice 3 fix, R17): consumers only, present only while a convenience fee applies.
  ...(v.convenienceFees
    ? {
        convenienceFees: {
          methodRequired: v.convenienceFees.methodRequired,
          methods: v.convenienceFees.methods.map((m) => ({
            method: m.method,
            bearer: m.bearer,
            convenienceFee: m.convenienceFeeMinor.toString(),
            amountPayable: m.orderAmountMinor.toString(),
          })),
        },
      }
    : {}),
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
  // I6 slice 3 (BKG-04, OQ-229, OQ-235): the hold, the payment option and the charge snapshot. A response stored for an
  // idempotent replay before slice 3 has none of them: null, round-off 0 and the total of fee, tax and deposit.
  holdExpiresAt: b.holdExpiresAt ?? null,
  paymentOption: b.paymentOption ?? null,
  roundOff: b.roundOffMinor ?? '0',
  total: b.totalMinor ?? (BigInt(b.feeMinor) + BigInt(b.taxMinor) + BigInt(b.depositMinor)).toString(),
  charge: b.charge ?? null,
  // I6 slice 5 (BR-BKG-05, OQ-209): the recorded refund split of a paid booking; null otherwise (and for stored replays before).
  // OQ-268 (fix pass): the signed round-off a full-basis refund returned ("0" for a tier refund and stored replays before).
  refundSplit: b.refundSplit
    ? {
        fee: b.refundSplit.feeMinor,
        tax: b.refundSplit.taxMinor,
        deposit: b.refundSplit.depositMinor,
        roundOff: b.refundSplit.roundOffMinor ?? '0',
      }
    : null,
  // I6 slice 6 (BKG-06, API-08): the Receivables ids of a paid booking where known; absent when not read with them.
  ...(b.paymentRefs ? { paymentRefs: { ...b.paymentRefs } } : {}),
  // I6 slice 6 fix F11 (OQ-125): the duplicate-reference warning of a staff offline creation (payment ids only).
  ...(b.duplicateReference ? { duplicateReference: { paymentIds: [...b.duplicateReference.paymentIds] } } : {}),
  // I6 slice 7 (OQ-219): the staff override reason, set by the use case on staff views only.
  ...(b.defaulterOverrideReason ? { defaulterOverrideReason: b.defaulterOverrideReason } : {}),
  // I6 slice 8 (BKG-12): the deposit's state and its release decision (the reason is on staff answers only, set by the use case).
  ...(b.deposit
    ? {
        depositRelease: {
          state: b.deposit.state,
          held: b.deposit.heldMinor,
          released: b.deposit.releasedMinor,
          deducted: b.deposit.deductedMinor,
          decidedBy: b.deposit.decidedBy,
          decidedAt: b.deposit.decidedAt,
          ...('reason' in b.deposit ? { reason: b.deposit.reason ?? null } : {}),
          // I6 slice 10 fix (R38 / OQ-309): who decides it, on the staff single read only.
          ...(b.deposit.mode ? { mode: b.deposit.mode } : {}),
        },
      }
    : {}),
  // I6 slice 10 fix (R37 / OQ-308, BR-BKG-03): the payment decision, on the single reads of a paid booking only (no amounts).
  ...(b.paymentDecision ? { paymentDecision: b.paymentDecision } : {}),
});

/** OQ-56 (I6 slice 5): the cancellation preview (paise as decimal strings, the instant it was computed for). */
export const cancellationPreviewView = (p: CancellationPreviewDto) => ({
  bookingId: p.bookingId,
  initiator: p.initiator,
  basis: p.basis,
  percent: p.percent,
  fee: p.feeMinor,
  tax: p.taxMinor,
  deposit: p.depositMinor,
  roundOff: p.roundOffMinor,
  total: p.totalMinor,
  currency: p.currency,
  asOf: p.asOf,
});

/** API-08: `fields` trims each booking's top-level fields (`id` always kept); `include` names nothing yet. */
export const bookingPageOut = (p: Page<BookingDto>, fields: Set<string> = new Set()) => ({
  items: p.items.map((b) => shape(bookingView(b), fields)),
  pageInfo: { nextCursor: p.nextCursor, hasNextPage: p.nextCursor !== null },
});

/** BKG-04 / PAY-01 / OQ-218 (I6 slice 3): the payment order of a held booking (hosted checkout data only, BR-PAY-09). */
export const bookingPaymentOrderView = (o: BookingPaymentOrderDto) => ({
  bookingId: o.bookingId,
  paymentId: o.paymentId,
  state: o.state,
  amount: o.amountMinor,
  currency: o.currency,
  checkout: { provider: o.checkout.provider, keyId: o.checkout.keyId, orderId: o.checkout.orderId },
  holdExpiresAt: o.holdExpiresAt,
  checkoutTimeoutSeconds: o.checkoutTimeoutSeconds,
  // PAY-09 / OQ-08 (I6 slice 3 fix, R17): only when the payer bears a convenience fee.
  ...(o.convenienceFee
    ? {
        convenienceFee: { method: o.convenienceFee.method, amount: o.convenienceFee.amountMinor },
        ...(o.orderAmountMinor ? { orderAmount: o.orderAmountMinor } : {}),
        ...(o.checkoutRestriction ? { checkoutRestriction: { method: o.checkoutRestriction.method } } : {}),
      }
    : {}),
});
