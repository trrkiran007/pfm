// Published interface of the receivables context (ADR-0005). Other contexts reach receivables only through this file.
// Queries and commands are added with the slices that need them (invoices from slice 2, statements from slice 7).
export type { CollectingEntityChange, CollectingEntityChangedPayload } from './events';
// m5 (PRP-07): the unit detail's published query of receivables (batched by unit ids).
export { UnitInvoiceQuery, type UnitInvoicesPage, type UnitInvoiceView } from './unit-invoices';
// I6 slice 1 (AMN-04, BKG-02, OQ-208): the booking charge (tax per line, round-off, total) from the receivables domain.
export {
  BookingChargeQuery,
  type BookingChargeFeeLine,
  type BookingChargePrice,
  type BookingChargeRefusal,
  type BookingChargeRequest,
} from './booking-charge-query';
// I6 slice 2 (BKG-02, OQ-213, BR-BIL-05): the usable advance credit of accounts by party (read-only, batched).
export { AdvanceCreditQuery, type UsableCredit, type UsableCreditRequest } from './advance-credit-query';
// I6 slice 3 (BKG-04, PAY-01, OQ-147, OQ-218, OQ-235): the booking order command (hosted checkout of a held paid booking).
export {
  BookingCheckout,
  type BookingChargeSnapshotInput,
  type BookingCreditRequest,
  type BookingCreditReservation,
  type BookingOrder,
  type BookingOrderRequest,
} from './booking-checkout';
// I6 slice 6 (BKG-06, OQ-214, OQ-215): the staff booking commands (offline payment, add to the next invoice), bound into
// BookingCheckout by the composition root.
export {
  BookingStaffPayments,
  type BookingInvoiceChargeRequest,
  type BookingOfflineDetails,
  type BookingOfflineRecorded,
  type BookingOfflineRequest,
  type BookingPaymentRefs,
} from './booking-staff-payments';
// I6 slice 4 (ADR-0006 step 5, OQ-212): the consumer of the Bookings decisions (the worker binds it).
export { BookingSettlement, BOOKING_SETTLEMENT_CONSUMER, BOOKING_SETTLEMENT_EVENTS } from './booking-settlement';
// I6 slice 7 (BR-BKG-06, AMN-05, OQ-20, OQ-219): the standing of parties' accounts (account, oldest overdue due date), batched.
// Fix F9: only what Bookings uses (no amounts, no lookup by account id).
export { AccountStandingQuery, type PartyStanding, type PartyStandingRequest } from './account-standing-query';
/** I7 slice 3 (COM-01): what a notice shows about an invoice, receipt or payment (see notice-display-query.ts). */
export {
  createNoticeDisplayQueries,
  type InvoiceNoticeFact,
  type NoticeDisplayQueries,
  type PaymentNoticeFact,
  type ReceiptNoticeFact,
} from './notice-display-query';
/** I7 slice 6 (COM-03, BR-COM-03): the dues reminders' open invoices by due date and the send-time settlement state. */
export {
  createDuesReminderQueries,
  type DuesReminderQueries,
  type InvoiceReminderState,
  type OpenInvoiceForReminder,
} from './dues-reminder-query';
/** I7 slice 7 (COM-04, OQ-327): the defaulters audience of an announcement (member ids only). */
export {
  createAnnouncementAudienceQueries,
  DEFAULTER_AUDIENCE_MAX_PAGE,
  type DefaulterAccountRef,
  type DefaulterAudiencePage,
  type DefaulterAudienceQuery,
} from './announcement-audience-query';
