import { describe, expect, it } from 'vitest';
import { IDEMPOTENCY_KEY_RE, IDEMPOTENCY_KEY_HEADER } from './common';
import { idempotencyHeaderOf, V1_ROUTES, type RouteDef } from './v1/routes';

describe('ADR-0007 Idempotency-Key format (shared by the API and the OpenAPI document)', () => {
  it('ADR-0007: Given a UUID or a 16 to 128 character token of safe characters, Then the key is accepted', () => {
    expect(IDEMPOTENCY_KEY_RE.test('0193a1c2-7b4e-7c1d-9f00-1a2b3c4d5e6f')).toBe(true);
    expect(IDEMPOTENCY_KEY_RE.test('a'.repeat(16))).toBe(true);
    expect(IDEMPOTENCY_KEY_RE.test('A_b.c-9'.padEnd(128, 'x'))).toBe(true);
  });

  it('ADR-0007: Given a key shorter than 16, longer than 128, or with other characters, Then it is rejected', () => {
    expect(IDEMPOTENCY_KEY_RE.test('a'.repeat(15))).toBe(false);
    expect(IDEMPOTENCY_KEY_RE.test('a'.repeat(129))).toBe(false);
    expect(IDEMPOTENCY_KEY_RE.test('has space in it 1234')).toBe(false);
    expect(IDEMPOTENCY_KEY_RE.test('colon:is:not:safe:1')).toBe(false);
  });

  it('ADR-0007: the header name is the lower-case Idempotency-Key of API conventions', () => {
    expect(IDEMPOTENCY_KEY_HEADER).toBe('idempotency-key');
  });
});

describe('ADR-0007 OpenAPI documents the header on marked routes only', () => {
  const marked: RouteDef = { ...V1_ROUTES[0]!, idempotent: true };
  it('ADR-0007: Given a route marked idempotent, Then the header is a required parameter with the key format', () => {
    const header = idempotencyHeaderOf(marked);
    expect(header).toBeDefined();
    expect(header?.name).toBe('Idempotency-Key');
    expect(header?.required).toBe(true);
  });

  it('ADR-0007: Given the route table, Then only the writes that create bookings or record refunds are marked and document the header', () => {
    // I3 slice 3 marks POST /properties/{propertyId}/bookings. Slice 4 marks the cancellation (it records a refund)
    // and the maintenance closure (it creates a blackout and cancels bookings). Every other route stays unmarked.
    const marked = V1_ROUTES.filter((route) => idempotencyHeaderOf(route) !== undefined);
    // I4 slice 1 (approved plan, RWA-01): creating a collecting entity schedules a change of the account that receives
    // money, so a repeated request must not schedule a second change. OQ-84 (ADR-0015 addendum A) also marks opening a
    // financial year's number series, so a repeated request returns the series it opened. These are the two I4 additions.
    // I4 slice 2 (ADR-0007, BIL-08, BIL-10): posting an invoice creates money and cancelling one reverses a balance, so a
    // repeated request must not post or cancel twice. These are the two slice-2 additions, appended in route order.
    // I4 slice 3 (ADR-0007, OQ-62): reversing a credit application moves money back to a lot, so a repeated request must
    // not reverse twice. The opening import is not marked: its dry run needs no key, and a commit checks the key itself.
    // I4 slice 3 fix (M2, OQ-74, OQ-62): reversing an opening advance lot moves money back to the account, so it is marked too
    // (the list gains the lot reversal, appended in route order; nothing else in this list changed).
    expect(marked.map((r) => `${r.method.toUpperCase()} ${r.path}`)).toEqual([
      'POST /properties/{propertyId}/bookings',
      'POST /properties/{propertyId}/bookings/{bookingId}/cancel',
      'POST /properties/{propertyId}/amenities/{amenityId}/closures',
      'POST /properties/{propertyId}/collecting-entities',
      // I5 slice 1 (ADR-0007, PAY-08, BR-PAY-09): replacing a gateway credential is a write that changes money-moving secrets, so a
      // repeated request must not rotate twice. Appended in route order; the existing entries are unchanged.
      'PUT /properties/{propertyId}/collecting-entities/{entityId}/gateway-credential',
      'POST /properties/{propertyId}/number-series',
      'POST /properties/{propertyId}/invoices',
      'POST /properties/{propertyId}/invoices/{invoiceId}/cancel',
      'POST /properties/{propertyId}/credit-applications/{applicationId}/reverse',
      'POST /properties/{propertyId}/advance-lots/{lotId}/reverse',
      // I4 slice 7 (ADR-0007, BIL-13): a statement export writes a row and a render request, so a repeated request must
      // return the first export. The staff route and the consumer route are marked (route order: between the lot reversal
      // and the invoice runs, where the route table declares them).
      'POST /properties/{propertyId}/accounts/{accountId}/statement-exports',
      'POST /me/accounts/{accountId}/statement-exports',
      // I4 slice 5 (ADR-0007, BIL-05): a preview, a post and a resume are keyed writes; a discard is not (appended).
      'POST /properties/{propertyId}/invoice-runs',
      'POST /properties/{propertyId}/invoice-runs/{runId}/post',
      'POST /properties/{propertyId}/invoice-runs/{runId}/resume',
      // I5 slice 2 (ADR-0007, PAY-04, BR-PAY-07, OQ-113 ruling: the list may gain new entries, existing ones unchanged): recording
      // an offline payment and confirming a pending one create money, so a repeated request must not post twice. Appended in
      // route order (the payment routes are appended to the table); a rejection moves no money and is versioned only.
      'POST /properties/{propertyId}/payments/offline',
      'POST /properties/{propertyId}/payments/{paymentId}/confirm',
      // I5 slice 3 (ADR-0007, PAY-05, OQ-113 ruling: the list may gain new entries, existing ones unchanged): a cheque status
      // clears or reverses money and may raise a bounce charge, so a repeated request must not apply twice. Appended in route
      // order; the instrument upload signs a link and writes no money, so it is not marked.
      'POST /properties/{propertyId}/payments/{paymentId}/cheque-status',
      // I5 slice 3 fix pass 2 (OQ-135 ruling: the instrument upload requires the key so a retry never issues a second key).
      // Appended; the existing entries and their order are unchanged.
      'POST /properties/{propertyId}/payments/instrument-uploads',
      // I5 slice 4 (ADR-0007, PAY-01, PAY-03, OQ-113 ruling: the list may gain new entries, existing ones unchanged): an online
      // order creates a payment at the gateway and a verification may post one, so a repeated request must not do either twice.
      // Appended in route order; the webhook is idempotent on the gateway event and payment ids, not on a header.
      'POST /properties/{propertyId}/payments/online/orders',
      'POST /properties/{propertyId}/payments/{paymentId}/verify',
      'POST /me/invoices/{invoiceId}/pay',
      'POST /me/payments/{paymentId}/verify',
      // I5 slice 5 (ADR-0007, PAY-07, OQ-113, OQ-152): requesting and approving a payment reversal are keyed writes.
      'POST /properties/{propertyId}/payments/{paymentId}/reversal-requests',
      'POST /properties/{propertyId}/payments/{paymentId}/reversal-requests/{requestId}/approve',
      // I5 slice 6 (ADR-0007, RCT-04, OQ-100, OQ-113; the OQ-135 precedent): a template image upload issues and records a key,
      // so a retried request must return the same key, freshly signed. Appended; the existing entries are unchanged.
      'POST /properties/{propertyId}/document-template/image-uploads',
      // I5 slice 9 fix (coordinator default C7, OQ-113 ruling: appended): a re-print and a re-send honour an optional key, so a
      // retried request answers the first copy. Appended in route order; the existing entries are unchanged.
      'POST /properties/{propertyId}/receipts/{receiptId}/reprints',
      'POST /properties/{propertyId}/receipts/{receiptId}/resend',
      // I6 slice 3 (ADR-0007, BKG-04, PAY-01, OQ-113 ruling: appended): opening a held booking's payment order creates an order at
      // the gateway, so a repeated request must answer the first order. Appended last; the existing entries are unchanged.
      'POST /properties/{propertyId}/bookings/{bookingId}/payment-order',
      // I6 slice 4 (ADR-0007, OQ-213, OQ-113 ruling: appended): paying a held booking from credit reserves money, so a repeated
      // request must answer the first answer. Appended last; the existing entries are unchanged.
      'POST /properties/{propertyId}/bookings/{bookingId}/pay-from-credit',
      // I6 slice 4 fix F13 (ADR-0007, R14, OQ-113 ruling: appended): switching a held booking's payment option. Appended last.
      'POST /properties/{propertyId}/bookings/{bookingId}/payment-option',
      // I6 slice 8 (ADR-0007, BKG-12, OQ-220, OQ-113 ruling: appended): a deposit decision gives money back as credit, so a repeated
      // request must answer the first decision. Appended last; the existing entries are unchanged.
      'POST /properties/{propertyId}/bookings/{bookingId}/deposit-release',
      // I7 slice 1 (ADR-0007, COM-05, OQ-113 ruling; OQ-354, owner ruling R12: new routes are appended): a template test send
      // calls a provider, so a repeated request answers the first send. Appended last; the existing entries are unchanged.
      'POST /properties/{propertyId}/notification-templates/{templateId}/test-send',
      // I7 slice 7 (ADR-0007, COM-04, OQ-336, OQ-113 ruling; R12: new routes are appended): an announcement send starts a fan-out
      // that meters the plan, so a repeated request answers the first send (I7.md "Endpoints"). Appended last; the existing
      // entries are unchanged.
      'POST /properties/{propertyId}/announcements/{announcementId}/send',
    ]);
  });
});
