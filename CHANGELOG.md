# Changelog

All notable changes, with requirement IDs. Iterations are tagged `v0.1.0-i<n>`.

## Unreleased — I7 Communications

### Added (I7 slice 0: communications foundations)
- ADR-0018 communications pipeline and ADR-0005 addendum A (one synchronous secret-message command); producers will write notice requests in their own transaction (COM-01, BR-COM-02, OQ-342, OQ-343).
- `communications` schema with outbox, inbox and idempotency tables under RLS (migration 0113); P1 flag `com.quiet_hours`, off (migration 0114) (COM-09, NFR-08, OQ-340).
- Notification port gains WhatsApp and staff audiences; notice request event contracts check template data by key suffix, so no names, contacts, document numbers or secrets (COM-15, ADR-0008, OQ-341, OQ-345).
- The cross-tenant isolation suite covers every application schema in the database (NFR-08, OQ-344).

### Added (I7 slice 1: templates and rendering)
- Notification templates: platform defaults loaded by migration, per-property overrides with append-only revisions, preview with sample data, and an idempotent test send to the caller's own verified contact (COM-05, COM-08, COM-15, OQ-348, OQ-349, OQ-352).
- WhatsApp template mappings with approval status and a platform sync (COM-15, OQ-334).
- `notification_template` permission; unknown merge fields answer 400 `TEMPLATE_MERGE_FIELD_UNKNOWN` (OQ-351, OQ-353).

### Added (I7 slice 2: channel policy, preferences, consent and metering)
- Channel decision per BR-COM-01 with skip reasons; resident notification preferences with in-app always on for invoice and receipt notices (COM-06, BR-COM-01, OQ-324, OQ-359).
- Recorded WhatsApp consent with who, when and source, append-only (NFR-10, OQ-330).
- Per-property communication channels within the plan; 422 `CHANNEL_NOT_IN_PLAN` (COM-08, OQ-358).
- Monthly notification usage per tenant with one alert at 100% of the plan; usage read for tenant admins (BR-COM-06, OQ-336, OQ-362).
- Preferences seeded from member events, copied from the I2 email setting until a direct save, and backfilled for existing members (OQ-329, OQ-357, OQ-360, OQ-361); 422 `ACTIVE_PROPERTY_REQUIRED` (OQ-363).

### Added (I7 slice 3: intake and delivery)
- Notices from bookings, billing, payments and receipts go through Communications: recorded with the change that causes them, decided per channel, sent once with retries, and metered (COM-01, BR-COM-02, BR-COM-04, BR-COM-06, OQ-342).
- Email by SES or SMTP and WhatsApp by Touchbaze (provisional request shape, OQ-367); in-app notification centre and staff delivery log with the new `notification_message` read permission (COM-07, COM-15, OQ-368).
- Daily usage alert check (BR-COM-06, OQ-365).
- Notices name the account by unit code, or member number when there is no unit (COM-05, OQ-369).

### Added (I7 slice 4: provider status webhooks)
- `POST /api/v1/webhooks/messaging/{provider}` for SES (through SNS) and Touchbaze delivery status: signature-verified, rate-limited per source, stored and applied once; messages move to delivered, read or failed (COM-07, OQ-375, OQ-376, OQ-378, OQ-379, OQ-383).
- Callbacks that arrive before their message is known are matched later or alerted after a grace period, and purged after 30 days (unmatched) or 90 days (processed) (NFR-13, OQ-381).
- Ops alert when a tenant's notices wait on the preference backfill for more than 30 minutes (OQ-371).

### Added (I7 exit reviews)
- Staff invitations are limited to 20 per user and 100 per tenant per hour (configurable tenant settings); over the limit the API answers 429 `RATE_LIMITED`, and an alert fires (IAM-03, NFR-07, NFR-13, OQ-468).
- CI fails when a released database migration is modified, deleted or renamed (`pnpm migrations:check`).

### Added (I7 slice 9: communications web and journeys)
- Residents get a notification bell and centre, per-type and per-channel preferences with WhatsApp consent, and an announcements view (COM-01, COM-04, COM-05, COM-06, COM-08).
- Staff screens for communication settings, templates, the dues reminder schedule, announcements with an audience builder and server counts, the delivery log with status history, the unit communication log and tenant usage (COM-03, COM-07, COM-09, COM-15, PRP-07).
- The staff invitation list shows whether an invitation awaits an in-person share or was shared, and a share screen re-shares only after confirmation; `GET /tenant/invitations/{invitationId}` (MEM-05, IAM-03, OQ-396, OQ-461, OQ-465).
- The I7 communications journey runs in the browser at 360 and 1280 px, and the earlier invoice, payment and booking journeys check their notices (E2E-02, E2E-03, E2E-06).

### Added (I7 slice 8: quiet hours)
- Behind the P1 flag `com.quiet_hours` (off by default), each property can set quiet hours, default 22:00 to 07:00 and off until enabled; email and WhatsApp notices inside them wait until they end, in the property's timezone (COM-09, BR-COM-05, OQ-449).
- Payment confirmations, OTPs and invitations are always sent at once; in-app notices and notices without a property are never held (BR-COM-05, OQ-447, OQ-448, OQ-454).
- Held messages go out when quiet hours end, each through its own timed job; changing the window or the property's timezone moves them (COM-09, OQ-452, OQ-455, OQ-457).
- A retry that falls inside quiet hours waits without spending an attempt, and a held message is metered only when sent (BR-COM-04, BR-COM-06, OQ-451).
- If the flag or the bypass list cannot be read, nothing is held (COM-09, OQ-453, OQ-456).

### Added (I7 slice 7: announcements)
- Staff can write announcements, preview who they reach, and send them now or schedule them up to 90 days ahead, by in-app, email and WhatsApp (COM-04, OQ-416).
- An announcement reaches a whole property, chosen towers or blocks, unit types, occupancy types, members with overdue dues, or a chosen list (COM-04, OQ-415, OQ-419).
- Residents see the announcements addressed to them, with attachments up to 3 files of 5 MB (COM-04, OQ-422).
- A scheduled announcement that runs past the plan limit, has nobody left to reach, or is more than 24 hours late is cancelled, and its author is told (COM-04, OQ-417).
- Announcements respect each resident's channel choices; WhatsApp is used once its template is approved (BR-COM-05, OQ-421).

### Added (I7 slice 6: dues reminders)
- Dues reminders go out on the BRD schedule (3 days before, on, and 3, 7 and 15 days after the due date) at each property's send time, by in-app, email and WhatsApp (COM-03).
- Staff can view a property's reminder schedule, set its own, and reset it to the default (COM-03, OQ-400).
- No reminder is sent for an invoice that is paid or cancelled, or after the schedule is disabled (BR-COM-03, OQ-406, OQ-407).
- A day missed by an outage is caught up the next day; anything older is alerted, never sent late (OQ-405).

### Added (I7 slice 5: notice catalogue and secret messages)
- Notices for payment failed, cheque bounced, payment reversed, invoice runs, payment confirmation and reversal requests, booking staff actions and deposit applied; each staff member gets one notice per event, and confirmation requests go only to those who may approve them (COM-02, OQ-392, OQ-393).
- Email OTPs and invitations are sent without storing the secret; the destination is kept only as a keyed hash (ADR-0005 A1, OQ-391).
- Members without an email are invited in person: staff issue a fresh link shown once, and the action is audited (MEM-05, OQ-396).
- A member invited by email can also sign in with their recorded mobile (OQ-398).
- Receipt emails attach the receipt version they are about, or carry the link only (RCT-01, OQ-394).

### Changed (I7 exit reviews)
- Only the author, or a user who may update announcements, can send or schedule an announcement (COM-04, BR-ACC-01).
- Invitation links are read only from the part after `#`; the older `?token=` form is no longer accepted, and the token is cleared from the address bar (IAM-03).
- Responses that carry a sign-in token or an invitation token are no longer cacheable (IAM-01, IAM-03, NFR-07).
- The worker refuses to start outside development and test without its system database connection (NFR-08).

### Changed (I7 slice 9)
- `UnitDetail.communications` is deprecated and always empty; use the unit communication log endpoint (PRP-07, OQ-462).

### Fixed (I7 slice 9)
- A resident's or staff user's recorded WhatsApp consent was never honoured, so WhatsApp notices, receipts, announcements and reminders were skipped for lack of consent, announcement previews counted no WhatsApp recipients, and WhatsApp sends were never metered; earlier slices proved these only with test fakes (COM-06, BR-COM-01, BR-COM-06, OQ-467).

### Changed (I7 slice 5)
- Staff notice texts name the account rather than the unit; tenant-wide notices sign off with the tenant name (OQ-387, OQ-388).
- Outside development and test the API refuses to start with invalid email provider settings (OQ-389).
- Invitation links carry the token after `#` rather than in the query string.

### Changed (I7 slice 2)
- A property's `notificationTypes` can no longer be set through `PATCH /properties/{id}/settings` (400); types follow the template and plan (OQ-364).

### Changed (I7 slice 3)
- The receipt and copy `deliveryOutcome` of `sent` now means the notice was handed to Communications; see the delivery log for each channel (RCT-07).
- The worker refuses to start outside development and test unless the email and WhatsApp providers are set explicitly (`none` is allowed).
- Outside development and test the API refuses to start when a messaging webhook provider is unset, a Touchbaze webhook secret is shorter than 32 bytes, TLS certificate checks are disabled, or the SES region is malformed (OQ-377).

### Fixed (I7 slice 3)
- The deposit-forfeited notice and, without a deposit decision, the deposit-released notice failed to render (OQ-370).

### Fixed (merged from main)
- Booking pages ignore stale availability answers (OQ-356, BR-BKG-06); the RCT-07 concurrent copy-render test accepts the legitimate `current` answer (OQ-347).
- The browser journeys no longer wait on requests of a page that was replaced, which timed out under load (OQ-366).

## v0.1.0-i6.1 — I6 hotfix (2026-12-10)

### Fixed
- Concurrent replays of a staff offline or add-to-invoice booking key after a crash always answer the final booking state; a replay racing another replay's decision no longer answers 201 `held` or overwrites the stored confirmed answer (OQ-346, ADR-0007, BKG-06).

### Changed (CI)
- The OQ-68 series race test accepts `VERSION_CONFLICT` when the posting wins (OQ-339); the CI job budget is 120 minutes (NFR-17).

## v0.1.0-i6 — I6 Paid Bookings, Deposits & Refunds as Credit (2026-12-10)

### Added (I6 slice 0: carry-ins)
- `GET /me/payments/{paymentId}`: a resident reads one of their own payments; the checkout and return pages show the server's payment state after a dismissed checkout (OQ-183, PAY-01, BR-ACC-01, NFR-08).
- Contracts for the paid-booking events (payment unplaced, refund due, deposit released, booking refund credited, booking credit reserved) and optional charge facts on confirmed and approved bookings; producers strict, consumers lenient (OQ-128, BR-BKG-03, BR-BKG-05, BKG-12, BR-MNY-01, OQ-224, OQ-226).
- P1 flag `bkg.deposit_release`, platform default on, migration 0090 (BKG-12, OQ-220).

### Added (I6 slice 10: web screens)
- Web screens for paid bookings: quote, hold countdown, online checkout with the server's remaining hold as the timeout, booking return page, and staff screens for offline payment, refund preview, deposit release and the defaulter block (BKG-04, BKG-06, BKG-12, BR-BKG-03, BR-BKG-06, OQ-218, OQ-306, PAY-03, PAY-09).
- Booking reads and write answers carry `paymentDecision` (pending, placed, unplaced) and, to staff only, `depositRelease.mode` (manual, automatic); a replayed deposit decision or staff cancel returns its stored first answer (OQ-308, OQ-309, OQ-312, OQ-313, OQ-314, ADR-0007).
- E2E-06 and E2E-08 run in Chromium at 360 and 1280 px with axe and keyboard checks; strings externalised (E2E-06, E2E-08, NFR-15).

### Added (I6 slice 8: deposit release and no-show)
- Staff release a booking deposit after the event in full, in part with a reason, or forfeit it; only managers and admins may deduct; the released amount becomes account credit, never more than was received (BKG-12, OQ-225, OQ-299).
- With deposit release switched off, deposits are released in full automatically after the booking ends; with it on, deposits left undecided past a per-property number of days raise an alert (OQ-300).
- Statements show `deposit_released` lines (OQ-294); members are notified of a release or forfeiture (BKG-10); a no-show keeps the fee and leaves the deposit for release (BR-BKG-09, BKG-11).

### Added (I6 slice 7: defaulter block)
- Amenities with "block defaulters" on refuse bookings from accounts with dues overdue by more than N days (default 60); staff may override with a reason, which is stored and audited (BR-BKG-06, AMN-05, OQ-20, OQ-219).
- The booking quote shows whether the account is blocked, or that standing could not be checked (OQ-292).
- The block cannot be turned on, and does not apply, while billing is switched off for the property (OQ-289).

### Added (I6 slice 6: staff booking with offline payment or add to invoice)
- Staff book on behalf of a member and take the payment offline (cash, bank transfer, UPI, demand draft) with a receipt, or add the fee to the member's next invoice; payments that would need approval are refused (BKG-06, OQ-214, OQ-215, BR-PAY-06, BR-PAY-07).
- An add-to-invoice booking invoice is due on the next recurring due date and never alters a run in flight (OQ-281); approval amenities wait for approval before invoicing or refund in full on rejection (OQ-282).
- A refusal from billing after the hold releases the slot at once (OQ-283); booking reads show the payment, receipt and invoice ids.

### Added (I6 slice 5: refunds as credit)
- Cancelling, rejecting or closing over a paid booking refunds to account credit by the booking's cancellation policy; a property-initiated cancellation, closure, rejection, pending-approval cancellation or a request not decided before the start refunds in full, round-off included (BR-BKG-05, BKG-07, BKG-08, AMN-09, OQ-222, OQ-268, OQ-270).
- `GET /properties/{propertyId}/bookings/{bookingId}/cancellation-preview` shows the refund before cancelling (OQ-56).
- The refund is credited against the booking invoice and applied to any open balance first, never cancelling the invoice; a later payment reversal takes back unspent refund credit first (BR-BIL-08, OQ-210, OQ-217).
- Statements and statement PDFs show "Booking refund" lines (OQ-271, OQ-275).

### Added (I6 slice 4: paid booking saga)
- A paid hold confirms when its online payment is captured; the money is reserved for the booking and the booking invoice is posted from the price fixed at the hold and paid from it (BKG-04, AMN-04, BR-MNY-05, OQ-212, OQ-259).
- A payment that arrives after the hold lapsed confirms only if the slot is still free (or goes to approval on an approval amenity); otherwise it stays as account credit and the payer is told (BR-BKG-03, OQ-09, OQ-216, OQ-256).
- A reversed payment cancels an unconfirmed booking or flags a confirmed one for staff (OQ-217, OQ-261).
- `POST /properties/{propertyId}/bookings/{bookingId}/pay-from-credit` pays a held booking from account credit, and `POST /properties/{propertyId}/bookings/{bookingId}/payment-option` switches a held booking between online payment and credit (OQ-213, OQ-236, OQ-253, OQ-262).
- Invoices carry an optional `bookingId` (OQ-260).

### Added (I6 slice 3: paid hold and payment order)
- A resident can hold a paid amenity for online payment; the price is fixed at the hold and the slot frees itself when the hold lapses (BKG-04, BR-BKG-01, BR-BKG-02, OQ-229, OQ-243, OQ-255).
- `POST /properties/{propertyId}/bookings/{bookingId}/payment-order` opens the Razorpay checkout for the held amount, with the time left on the hold; a changed collecting entity or convenience fee asks the resident to re-quote (PAY-01, OQ-218, OQ-235, OQ-246, OQ-254).
- Cancelling an unpaid hold refunds nothing (BR-BKG-08, OQ-244).

### Added (I6 slice 2: quote with tax and credit)
- The booking quote shows real tax, round-off, the untaxed deposit and the total from Receivables, and the resident's usable account credit; the accepted terms (v2) cover the whole charge (BKG-02, OQ-208, OQ-213, OQ-228 to OQ-230, OQ-235 to OQ-239).
- A paid booking in a property with billing disabled is refused with 403 `MODULE_DISABLED` (OQ-237).

### Fixed (I6)
- Two invoice-run stale posting sweep tests no longer fail after a fixed date; they backdate from the simulated clock (BIL-05, OQ-241).
- The start-month re-key test no longer fails before the 20th of a month; it signs in again after moving the clock (OQ-68, OQ-242).

### Added (I6 slice 1: pricing with a charge head)
- A paid amenity price rule names a receivables charge head (migration 0091); a paid rule without one is refused (422 `CHARGE_HEAD_REQUIRED`); the staff price form selects it (AMN-04, OQ-208, OQ-227, OQ-231).
- Receivables `BookingChargeQuery`: the booking fee taxed at the head's rate, the deposit untaxed, round-off as its own line, equal to a posted invoice; refusals carry a stable reason code (AMN-04, OQ-208, BR-MNY-02, OQ-232).

### Fixed (I6 slice 0)
- The start-month re-key test no longer fails on the last day of a month (OQ-68, OQ-223).

## v0.1.0-i5 — I5 Payments & Gapless Receipts (2026-11-29)

### Attribution note (owner ruling 2026-11-26)
- Many I4 commits (the 109 from slices 1 to 4, relabelled at the I4 release, and further commits from slices 5 to 8) and the 14 commits of I5 slice 0 were written by writer subagents running on Claude Haiku 5.5 or Sonnet 5.5. Their `Co-Authored-By` trailers were relabelled to Claude Opus 5.5 by message-only rewrites. The code is unchanged and the original messages are kept on the local `backup/*-pre-trailer` branches. History on `main` is not rewritten again. From I5 slice 1 on, subagents run on Opus, and any commit by another model keeps its true trailer.

### Added (I5 slice 0: I4 carry-overs)
- Render queue for invoice PDFs, cancelled-invoice re-renders and statement exports, fed from the outbox with one job per event, idempotent, retried with backoff and dead-lettered once with an alert on any final failure; dead letters hold ids only (BIL-07, BIL-13, RCT-01, ADR-0006, CLAUDE.md sections 9 and 10).
- One validated S3 client factory for every context, and optional server-side encryption on stored objects and signed uploads (API-07, ADR-0008, OQ-109).
- Bucket access checks (anonymous access denied, UUID-only keys, expiring signed links) and an unapplied production bucket policy template (OQ-109).

### Added (I5 slice 1: settings, gateway credential, payment rules)
- Payment, cheque and receipt state machines, approval rules for offline payments, oldest-due-first allocation at invoice level with a line breakdown, and the amount in words, all pure and in integer paise (ADR-0011, BR-PAY-04, BR-PAY-06, BR-PAY-07, PAY-06, RCT-03, OQ-104, OQ-105, OQ-106, OQ-112, OQ-114).
- Payment settings (`/payment-settings`) and a write-only, envelope-encrypted gateway credential per collecting entity (`/collecting-entities/{entityId}/gateway-credential`), guarded in the database against edits of its secrets and of its replacement chain (PAY-02, PAY-08, BR-PAY-09, OQ-110, OQ-111, OQ-115). Migrations 0045, 0046, 0048, 0049 (receivables) and 0047 (tenancy: the three P1 flags, OQ-113).

### Added (I5 slice 9: P1 convenience fee, settlement import, receipt copies, behind flags)
- Convenience fee per property and online method, absorbed by default or payer-borne, its own line on the order, payment, receipt and daily summary; flag `pay.convenience_fee` off at platform level until the fee's tax treatment is ruled (PAY-09, OQ-08, Q-12, OQ-186 to OQ-189).
- Settlement report import and matching with the settlement lag and line types, idempotent on the file, unmatched lines alerted through the outbox, never a payment change; flag `pay.settlement_import` (PAY-11, NFR-13, OQ-190 to OQ-192).
- Staff re-print and re-send of a receipt marked "Duplicate", no new number, rendered at low priority, idempotent and capped; flag `rct.duplicate_reprint` (RCT-07, OQ-161, OQ-193 to OQ-196).
- Migrations 0080 to 0088; OpenAPI additive.

### Fixed (I5 slice 9)
- Rate-limit tests no longer straddle a fixed window (NFR-07, OQ-185).
- The worker logs an event no consumer handles instead of acknowledging it silently (ADR-0006).
- Receipt copies: a repeated Idempotency-Key answers the first copy and is never rate limited; another property's requests never use a receipt's re-send cap (RCT-07, NFR-08, OQ-202).
- The settlement alert fires once under concurrent delivery; a stale copy render never overwrites a recorded copy (PAY-11, RCT-07, OQ-203).
- The default settlement lag is 5 days, migration 0089 (PAY-11, OQ-201).

### Added (I5 slice 8: payment screens, checkout, public verification, browser journeys)
- Staff payment screens: record with the server's allocation preview, approvals, cheque register, reversals (server filter `reversalRequest=pending`), payment and receipt detail, receipt number search, daily collections, payment settings and the write-only gateway credential, the document template (PAY-01 to PAY-10, RCT-01 to RCT-08, OQ-180, OQ-181).
- Consumer online payment through Razorpay Standard Checkout or the local fake checkout, decided before any order, always verified by the server; my payments and my receipts (PAY-01, PAY-03, OQ-177, OQ-179).
- Public `/verify/receipts` page outside any session, token from the fragment in a POST body, fragment cleared (RCT-08, OQ-160, OQ-182).
- Seed: a synthetic fake gateway credential per collecting entity; staff payment detail names the gateway ids (PAY-03, OQ-178).
- Browser journeys E2E-03, E2E-04 and E2E-05 at 360 and 1280 px with keyboard and axe (NFR-15, OQ-176).

### Added (I5 slice 7: daily collections and receipt number search)
- Daily collection summary `GET .../collections/daily` by mode, collector and both, with cheques subject to realisation shown apart, reversals and bounces on their posting day, and pending payments as at the day's end (PAY-10, OQ-167, OQ-169, OQ-171, OQ-173).
- Front desk sees its own collections through a new self-scoped `collections` grant (OQ-168).
- Staff receipt number search, and the number without its series prefix on invoices and receipts (ADR-0008 A1 and addendum C, OQ-116, OQ-170); the number budget is per tenant and user (OQ-172).

### Added (I5 slice 6: receipt PDFs, template, delivery, verification)
- Per-property document template with logo, signature and footer, versioned and recorded with each receipt and each invoice posted after the change (RCT-04, OQ-100, OQ-162).
- Receipt PDFs rendered by the worker within 60 seconds from facts fixed at issue, a key per render, names printed as at issue and a dash after erasure; cancelled and provisional copies (RCT-01, RCT-03, RCT-06, BR-PAY-05, OQ-161).
- Signed receipt PDF links for staff and `/me`, the staff instrument link, and delivery after render on the plan's channels (API-07, RCT-05, OQ-108).
- Public verification `POST /api/v1/public/receipts/verifications` answering five fields, with a tenant-carrying token printed as a QR and code in the link fragment (RCT-08, OQ-159, OQ-160, OQ-163, ADR-0008 addendum B, ADR-0017).

### Added (I5 slice 5: payment reversal with approval, partial payment and advance)
- Payment reversal with four-eyes approval: request, approve and reject routes; approval reverses allocations and applied credit, reopens invoices, writes one ledger row and cancels the receipt keeping its number; online reversals move only our books (PAY-07, RCT-06, BR-PAY-08, OQ-07, OQ-152 to OQ-158, ADR-0011 addendum D). Migrations 0070 and 0071 (receivables).
- A reversal approval runs the full posting-gate check, and a waiting reversal request blocks a collecting-entity change (OQ-155).
- Event `receivables.payment.reversed.v1` with optional `purpose` and `bookingId`; `receipt.cancelled.v1` cause `payment_reversed` (OQ-157).
- Order validity window editable in payment settings (OQ-150); 409 `ENTITY_CHANGE_PENDING` dropped from the order routes (OQ-151).
- Partial payments, overpayment advance and its application by the next invoice run proven end to end (PAY-02, BR-BIL-05, E2E-05 at API level).

### Added (I5 slice 4: online payments, webhook, server verification)
- Online orders for staff and consumers through Razorpay hosted checkout, bounded by the partial-payment setting, with server-to-server verification; success only from a verified webhook or verification, idempotent on the gateway payment id (PAY-01, PAY-02, PAY-03, PAY-08, BR-PAY-01, BR-PAY-02, BR-PAY-09, OQ-08, OQ-101, OQ-102, OQ-111). Migrations 0064 to 0069 (receivables).
- Webhook `POST /api/v1/webhooks/payments/razorpay/{tenantId}/{credentialId}`: stored as a projection without personal data, answered 200, applied inline with a worker backstop (OQ-143, OQ-144, ADR-0016).
- Captured money always reaches the ledger: retries after a failed attempt, late captures (ADR-0011 addendum C), a 24-hour order validity sweep, second captures and amount mismatches as advance credit, paid-meanwhile advance with a notice to the billing contact and opener (BR-PAY-03, OQ-141, OQ-142, OQ-145, OQ-146, OQ-149).
- Events `receivables.payment.failed.v1` and `receivables.gateway-event.received.v1`; optional `purpose` and `bookingId` on `payment.succeeded.v1` (OQ-147).
- A collecting entity's gateway credential keeps its tenant, property and entity and is never deleted (OQ-148).

### Added (I5 slice 3: cheques, bounce, bounce charge, credit on receipt)
- Cheques recorded with number, date and bank; provisional receipts watermarked "Subject to Realisation" at `received`; deposit, clearance and bounce through `POST .../payments/{paymentId}/cheque-status`, with credit on receipt on or off (PAY-04, PAY-05, BR-PAY-05, RCT-06, E2E-04, OQ-05, OQ-129, OQ-132). Migrations 0056 to 0063 (receivables).
- A bounce reverses its allocations exactly, reopens the invoices, reverses the applied credit of its lot, cancels the receipt keeping its number and may raise a bounce-charge invoice; an unpostable charge is skipped with an alert and a charge may be waived per bounce (BR-MNY-03, BR-MNY-04, BR-MNY-05, OQ-103, OQ-126, OQ-127, OQ-131, OQ-133, ADR-0015 addendum F).
- Instrument photo uploads through a server-issued key and signed link, Idempotency-Key required (API-07, OQ-119, OQ-134, OQ-135); `duplicateCheque` and `bounceChargeNotPostable` warnings (OQ-130, OQ-136); payment detail with cheque history and a payments list filtered by mode and state.
- Events `receivables.cheque.bounced.v1` and `receivables.cheque.bounce-charge-skipped.v1`; `payment.succeeded.v1` requires `realisation` and `postedOn`, receipt events carry `receiptVersion` (OQ-128).

### Fixed (I5 slice 3)
- The 0050 instrument key check, invalid in PostgreSQL, is corrected forward in 0056.

### Added (I5 slice 2: offline payments, approvals, gapless receipts)
- Offline payments (cash, bank transfer, UPI, demand draft) recorded, confirmed and rejected under the approval rules, allocated oldest due first or manually, posted with a gapless receipt number in one transaction (PAY-04, PAY-06, BR-PAY-04, BR-PAY-06, BR-PAY-07, BR-PAY-08, RCT-01, RCT-02, BR-MNY-04, BR-MNY-05, OQ-114, OQ-120 to OQ-125).
- Staff payments and receipts lists and detail, `/me/payments` and `/me/receipts` (BR-ACC-02, OQ-118); receipt series in the number-series routes (RCT-02, ADM-04, OQ-121); payment entry types on statements (BIL-13, OQ-117).

### Fixed (I5 slice 2)
- An impossible payment date is a validation error (400), not a server error.
- An invoice with any payment allocation can no longer be cancelled (BR-BIL-08).

### Fixed (I5 slice 1)
- Dead letters for domain events store the event's ids only, never its payload (BR-COM-04, CLAUDE.md section 10).
- A state machine refuses a corrupt state name instead of throwing.

### Fixed (I5 slice 0)
- The BR-ACC-02 move-out test uses the property's local date, so it no longer fails between 00:00 and 05:30 IST.

## v0.1.0-i4 — I4 Billing & Maintenance Fee Runs (2026-11-25)

### Added (I4 slice 1: receivables foundation)
- Receivables context (`receivables` schema, ADR-0002, ADR-0015): packages `domain|application|infrastructure/receivables`, path aliases, module guard `billing`. Migrations 0028 (flags `bil.pro_rata` and `prk.billing`, P1 defaults on), 0029 (collecting entity, property billing settings and posting gate, outbox, inbox, idempotency) and 0030 (billable accounts, append-only ledger, number series, advance credit lots and credit applications), each with RLS, property scope, composite same-property keys and no delete on financial rows.
- Collecting entity (RWA-01): the first entity may be back-dated; a change takes effect the next property-local day, is refused while a balance, an advance or an unfinished run exists (ENTITY_CHANGE_BLOCKED) or while another change is pending (ENTITY_CHANGE_PENDING), and can be cancelled before its date. Bank details are envelope-encrypted with the receivables key (`RECEIVABLES_KEK`) and returned masked; they never reach events, and reach audit only as protected, masked fields (ADR-0014). Tenant administrator only for entity writes (OQ-67, OQ-04, OQ-73, OQ-71).
- Billing settings with the BRD defaults as stored data, and number series keyed by property, entity, kind and financial year, with prefix and next number locked after first use (BIL-04, ADM-04, OQ-01, OQ-63, OQ-68, OQ-69). Gapless allocation primitive: row lock, no database sequence (BR-MNY-05).
- Matrix resource `billing_setup` (OQ-73): entity writes tenant admin; series and settings tenant admin and accountant; read for property manager and auditor.
- Routes: `GET|POST /properties/{propertyId}/collecting-entities`, `GET|PATCH .../collecting-entities/{entityId}`, `POST .../cancel-change`, `GET|PATCH /billing-settings`, `GET /number-series`, `PATCH /number-series/{seriesId}`; events `receivables.collecting-entity.changed.v1` (ids and dates only). Idempotency-Key on the entity POST (ADR-0007).
- Tests: domain rules, PostgreSQL constraints, grants and RLS, gapless allocation and lock proofs under concurrency, HTTP suites, and extended tenant-isolation and DB-role suites (NFR-08, ADR-0004, ADR-0008).

### Fixed (I4 slice 1 review: RWA-01, ADM-04, OQ-66, OQ-82 to OQ-86, BR-MNY-05, NFR-08, API-08)
- Series year (OQ-66, BR-MNY-05, M1): the initial series of a first entity are for the financial year of the later of its start date and today; the start date may move to another year. Start-month change re-keys unused series in the same transaction under the posting gate (M3; persisted since the second review fixes below).
- Entity PATCH is refused with ENTITY_CHANGE_BLOCKED while any balance, advance or unfinished run exists, under the gate (OQ-04, OQ-67, M4).
- Distinct invoice and opening prefixes per registration and year, in the use case and in the unique index, which no longer keys on the series kind (OQ-69, M5). Migration 0030 is amended in place; 0001 to 0027 are untouched.
- Default prefixes: the first free of INV, INV2 to INV9, IN10 to IN99 (OPN pattern for openings); a default that a racing property takes is re-chosen, never a 500; a typed prefix is never retried (OQ-83).
- Opening the current or next financial year: `POST /properties/{propertyId}/number-series` (tenant administrator and accountant, Idempotency-Key) (OQ-84, ADM-04).
- A change names the entity it replaces with `replacesEntityId` and `replacesVersion`; a create while an entity exists is 409 CONFLICT, a stale version is 409 VERSION_CONFLICT (OQ-86, RWA-01).
- Bank details: a stored idempotent response keeps the bank fields sealed and a replay opens them to the masked view (OQ-85, ADR-0014). A decrypted value of the wrong shape is refused without echoing it. Staging and production refuse to start without `RECEIVABLES_KEK` (RWA-01, NFR-06).
- Number format and setup defaults cite OQ-82 and OQ-81; financial-year labels follow the start month (OQ-82); a year before 2000 and a NUL character in text are 400 VALIDATION_FAILED, never 500 (RWA-01).
- Reads and lists accept `fields`, `include`, `limit` and `cursor`; lists answer `pageInfo`; a bad limit is 400 and an invalid cursor returns the first page (API-08, CLAUDE.md section 8).
- Common columns: created_by and updated_by carry the acting user on entity, series and settings writes (ADM-01, CLAUDE.md section 6).
- Sample bank data is synthetic everywhere (`Synthetic Test Bank`, `TEST0000001`).

### Fixed (I4 slice 1 second review: RWA-01, ADM-04, BIL-14, PRK-09, OQ-66 to OQ-69, OQ-82 to OQ-86, BR-MNY-05, BR-MNY-06, NFR-08, API-08)
- Start month (ADM-04, OQ-68, M3): the re-keyed financial year is persisted; several open years keep their order; a
  prefix clash is 409 and rolls the whole settings change back; series rows are locked and each move is audited.
- Prefixes (OQ-83, OQ-84, OQ-69): a prefix also counts as taken when an entity live in the year will carry it forward.
  One rule, under a per-registration lock, serves defaults, typed prefixes, series PATCH, a registration change and the
  re-key. Only a default is ever re-chosen. No free default is 409 CONFLICT on `prefix` (OQ-82).
- Opening a year (OQ-84, OQ-68, BR-MNY-06): only the current or next property-local year, when absent (409 if it
  exists) and the entity is live in it; the prefix is the latest one; the idempotency claim precedes the gate (ADR-0007).
- Lists (API-08): database keyset pages with the platform cursor check; only the returned page is decrypted.
- Versions (OQ-86, ADR-0007): scheduling or cancelling a change bumps the predecessor; retiring a series and copying a
  registration bump the series.
- Bank details (RWA-01, OQ-85, ADR-0014): create and edit audit the masked before and after as protected fields under
  `AUDIT_KEK` (they were wired to the receivables key); `kek_version` is written and honoured; database errors are
  redacted to SQLSTATE and constraint.
- P1 settings (BIL-14, PRK-09, Q-12): with `bil.pro_rata` or `prk.billing` off, a change of that setting is 404
  FEATURE_DISABLED and other settings still change.
- Schema (migrations 0029 and 0030 amended in place, 0001 to 0027 untouched): `ledger_entry.business_date`
  (BR-MNY-06), common columns on the ledger tables, credit applications bound to the lot's account (ADR-0015, OQ-62),
  `collecting_entity.kek_version`, and an explicit `ps_readonly` revoke per table (ADR-0004).
- Entity edits (RWA-01, ADM-01): a start on or after the entity's end and text with a lone surrogate are 400, never
  500; predecessor period changes and created or retired series are audited.
- The fakes of the application tests match their PostgreSQL adapters, and the documented error codes match the answers
  (API-03).

### Added (I4 slice 2: ledger, posting engine, ad-hoc invoices, cancellation)
- Pure domain for line tax half-up from basis points, the CGST/SGST or IGST split, the rupee round-off line, invoice totals, the invoice machine with computed `isOverdue`, and the ledger recomputation (BR-MNY-01, BR-MNY-02, BR-MNY-04, BR-MNY-06, BR-BIL-06, ADR-0011, OQ-70, OQ-72).
- Migration 0031: invoices and lines; number null exactly while draft; totals checked; nothing changes after posting except settlement, cancellation and the PDF key; append-only lines; one recurring invoice per account, plan and period and no overlapping recurring periods; RLS and no delete (BIL-07, BIL-09, BR-MNY-03, BR-BIL-01, OQ-03, OQ-72).
- Posting engine under the ADR-0015 addendum B lock order, gapless numbers taken in the posting transaction, the issuing entity and bill-to snapshotted on the invoice (BR-MNY-05, BR-RWA-01, OQ-64, OQ-67, OQ-78).
- Routes under tag `invoicing`: `POST /properties/{propertyId}/invoices` (ad-hoc, Idempotency-Key), `GET /invoices` (exact `number` filter, rate limited, OQ-14; sort by issue or due date; filters by source, dates and `isOverdue`; `include=lines`), `GET /invoices/{id}`, `POST /invoices/{id}/cancel` (reason, Idempotency-Key), `GET /accounts`, `GET /accounts/{id}` (BIL-07, BIL-08, BIL-10, API-08, ADR-0008).
- Events `receivables.invoice.posted.v1` and `receivables.invoice.cancelled.v1`: ids, dates and paise as digit strings, no number, name, reason or tax identifier.
- Refusals before any number is taken: 422 AMOUNT_OUT_OF_RANGE above 2^53-1 paise (BR-MNY-01), TAX_REGISTRATION_REQUIRED for a taxed line without a tax registration (OQ-70), UNIT_BLOCKED (BR-BIL-04) and UNIT_NOT_BILLABLE for a parking space (BR-PRK-08); 409 INVALID_STATE for an illegal transition.
- The cancellation reason is free text: audit keeps its length only, and a replay reads it from the cancelled invoice (ADR-0014).
- Property-registry unit facts carry `isParkingSpace` (additive, one batched lookup).

### Added (I4 slice 3: opening balances and advance credit)
- Migration 0032: opening imports (append-only), advance lot reversals, opening invoices untaxed by CHECK, opening dues may fall due before issue (BIL-11, OQ-02, BR-MNY-03).
- `POST /properties/{propertyId}/opening-balances/import` (text/csv, 2 MB; dry run or commit; at most 1,000 data rows on commit, 422 OPENING_FILE_TOO_LARGE; Idempotency-Key required on commit) and `GET .../opening-balances/imports/{id}` (`include=rows`; rows carry `rowNumber` and the file `line`). Opening dues are numbered on the separate `opening` series; one active opening set per account, 409 OPENING_SET_ACTIVE; whole-file 422 AMOUNT_OUT_OF_RANGE on overflow; CREDIT_DATE_IN_FUTURE, UNIT_NOT_BILLABLE and MEMBER_NOT_BILLABLE row faults; dry run and commit give the same verdicts (BIL-11, OQ-74).
- Advance credit applied at posting, oldest lot first (credit date, then id), never beyond the invoice total and never to opening dues (BIL-12, BR-BIL-05, OQ-71).
- `POST .../credit-applications/{id}/reverse` (OQ-62) and `POST .../advance-lots/{lotId}/reverse` (an unused opening advance, OQ-74): reason required, `invoice:delete`, Idempotency-Key, audited by length; an invoice with an allocation cannot be cancelled until it is reversed (BR-BIL-08, INVOICE_HAS_ALLOCATIONS).
- One shared posting gate runs before any money or advance write, the dry run included (422 NO_COLLECTING_ENTITY, 409 ENTITY_CHANGE_PENDING) (ADR-0015 addendum C, OQ-67).
- Events (additive on v1): `invoice.posted.v1` gains optional `source`, `creditAppliedMinor`, `amountDueMinor`; new `receivables.invoice.settlement-changed.v1`.
- Platform: the request id is assigned before body parsing, so 413 and malformed-body errors carry it (CLAUDE.md section 8).

### Added (I4 slice 4: charge heads, fee plans, assignments, billing cycle)
- Migration 0033: charge heads, fee plans, plan lines and assignments; RLS, same-property keys, one live assignment per target, one live line per plan, head and unit type, amounts above zero, no delete (BIL-01 to BIL-03, OQ-64, OQ-65).
- Charge heads with tax rate in basis points, HSN/SAC of 2 to 8 digits (the invoice-line rule), ledger code and allocation priority; the template's heads are copied on the first billing-settings write, invalid template entries skipped and counted in that audit row (BIL-01). New tenancy published query `getBillingProfile`.
- Fee plans with fixed, per-area (paise per area unit, integer hundredths, matching unit of measure) and per-unit-type lines; a per-unit-type line applies only to its type; amounts carry `currency` (BIL-02, BR-MNY-01).
- Assignments to a unit, structure node, unit type, member or the property default for members; unknown nodes and unit types are 404, unknown units and members 400; the assignment table is the only authority (BIL-03, OQ-64, OQ-65). New property-registry published query `getUnitTypes` (batched).
- Pure plan resolution (individual, nearest ancestor node, unit type, members' property default; no plan is an exception), line amounts, tax and round-off, billing periods anchored on the financial-year start and billed in advance, and the pro-rata function (BR-BIL-02, BR-BIL-07, BR-MNY-02, BIL-04, OQ-63, OQ-81).
- Billing cycle settings: cycle, invoice day 1 to 28 (default 1), due offset 0 to 90 days (default 15) (BIL-04, OQ-81).
- Routes under tag `billing`: `GET|POST /charge-heads`, `GET|PATCH /charge-heads/{id}`, `GET|POST /fee-plans`, `GET|PATCH /fee-plans/{id}` (`include=lines`), `GET|POST /fee-plan-assignments`, `DELETE /fee-plan-assignments/{id}`; keyset paging, `fields` and `include`; version-checked PATCH; 422 PROPERTY_ARCHIVED; every write audited with its line content (API-08, ORG-07, ADM-01). No events and no Idempotency-Key (no money is created).

### Added (I4 slice 5: invoice runs and bulk ad-hoc invoices)
- Migration 0034: invoice runs and run items, with RLS and no delete; a guard fixes a decided item; item codes limited to the documented list; one unfinished recurring run per property and period; the invoice line keeps its charge head, allocation priority and ledger code (BIL-05, BR-BIL-01, BR-BIL-03).
- Run preview with a stored, hashed snapshot per account. It reads the published queries in bounded batches, including residency's new `getBillableMembers`, and writes nothing financial. Units skipped by rule are skipped before plan lookup, and an account already invoiced for an overlapping period is skipped (BIL-05, BR-BIL-02, BR-BIL-04, OQ-03, OQ-64, OQ-72).
- Post (Idempotency-Key): 409 PREVIEW_STALE on a changed snapshot and 422 RUN_NOT_DUE before the invoice date. The worker then posts in batches under the ADR-0015 lock order, applying advance credit oldest lot first. One bad item becomes an exception without stopping the run, and contention is retried. Resume works on failed and posting runs. Re-runs bill only missing or cancelled accounts (BIL-05, BR-BIL-01, BR-BIL-05, NFR-02, OQ-66).
- Bulk ad-hoc runs of up to 5,000 units or members on the same path; an omitted description is the charge head name (BIL-08).
- Routes under `/invoice-runs`: create (preview), list, read, items, post, resume and discard.
- Events: `receivables.invoice-run.post-requested.v1`, `posted.v1`, `failed.v1` and `awaiting-approval.v1` (the last emitted by Slice 6). `invoice.posted.v1` `source` admits `recurring`, unreleased.
- An unfinished run blocks a collecting-entity change (OQ-04). A worker-only system entry point exists for the Slice 6 scheduler.

### Added (I4 slice 6: schedule, notifier, reconciliation)
- Scheduler: one recurring run per property and period on its invoice day in the property timezone, wait for approval (default) or auto-post per property, with catch-up within the period for properties configured before the invoice day; idempotent across re-fires, redelivery and two replicas (BIL-06, OQ-67, OQ-89, OQ-90).
- Stale-posting sweeper; per-property isolation and a refusal alert per property; retryable refusals retried by the queue; intervals as worker settings (BIL-06, NFR-13).
- Notifier on the fake notification port: "invoice issued" to the bill-to member, nothing for a vacant unit or opening dues; inbox-deduped, 3 retries then failed with a dead-letter record; retry attempts per consumer (BR-COM-04, OQ-12, OQ-91, OQ-92).
- Migration 0035: append-only reconciliation findings with RLS, and `number_series.start_number`. Nightly reconciliation of balances, advance, amount paid, number series and run counters writes audited findings and alerts, and never corrects (R-01, BR-MNY-04, BR-MNY-05, ADM-01, NFR-13).

### Added (I4 slice 7: PDFs, statements, /me, PRP-07)
- Invoice PDFs rendered by the worker in headless Chromium with JavaScript and network off, every value escaped, from the stored snapshot only (unit label included); a cancelled invoice is re-rendered with a CANCELLED mark (BIL-07, BIL-10, BR-BIL-03, OQ-79, OQ-93).
- Account statements: `GET /accounts/{id}/statement` (366-day maximum) and PDF statement exports with an Idempotency-Key, naming issuer, property and account (BIL-13, ADR-0007).
- Signed download links with a stored per-property lifetime (`signedLinkSeconds`, default 300 s, 60 to 900) through the billing-settings API; UUID-only object keys (API-07, ADR-0008).
- Consumer reads under `/me` (accounts, invoices, invoice PDFs, statements and exports) for active members and current occupants only, with a per-member hourly export limit (BR-ACC-02, OQ-78, OQ-94).
- Unit detail lists its recent invoices through a published receivables query, bounded and degrading safely (PRP-07).
- Migrations 0036 to 0043 (receivables).

### Added (I4 slice 9: P1 behind flags)
- Pro-rata of move-ins in recurring runs behind `bil.pro_rata` and the property setting (default off): only a subject with no occupancy covering the period start is pro-rated, for its occupied days (BIL-14, OQ-75, OQ-96, BR-MNY-02, BR-BIL-01).
- Parking billed separately behind `prk.billing`: one line per allotted space at the property's parking charge head and rate, set through `/properties/{propertyId}/parking-billing`; a flat is never billed without its parking line, and the run shows `PARKING_FLAG_OFF` or `PARKING_NOT_CONFIGURED` instead (PRK-09, OQ-76, OQ-81). Migration 0044 (receivables).
- With both flags off or both settings at their defaults, runs produce exactly what they did before.

### Fixed (I4 slice 9)
- Billing and booking screens show an error, instead of hanging or failing silently, when a request gets no answer (run discard, run and export polls, pickers, assignments, parking terms); booking cancel and blackout keys follow the edited payload, one per booking; billing keys are tied to their path; ad-hoc charge heads are read in one query (BIL-05, BIL-08, BIL-13, BKG-05, AMN-03).

### Added (I4 slice 8: web, seed, E2E-02)
- Staff billing screens under `/app/billing`: setup (entities, series, settings), charge heads, fee plans and assignments, invoice runs (preview, exceptions, post, progress, resume, discard), invoices (list with number search, detail, ad-hoc, bulk, cancel, PDF), opening balances, accounts and statements (RWA-01, ADM-04, BIL-01 to 13, API-04, API-07, ADR-0008).
- Consumer billing screens under `/app/my-billing`: dues, invoices, invoice PDF and statement with export (BR-ACC-02, OQ-78, OQ-94, BIL-07, BIL-13).
- Ad-hoc invoice lines may name a charge head; the server takes the tax rate, HSN and ledger code from the head in the posting transaction (BIL-08, BR-MNY-02; additive OpenAPI change).
- Demo seed for billing: Green Meadows 200 flats with occupants and a fixed plus per-area plan, Meadows Club 150 members and a membership plan, fake tax and bank identifiers, idempotent (E2E-02).
- E2E-02 journeys through the API and in Chromium, an axe accessibility and keyboard gate on every billing route at 360 px and 1280 px, and the NFR-02 performance harness (`pnpm test:e2e`, `pnpm test:perf`).

### Fixed (I4 slice 8)
- A member with neither an individual member plan nor a property members default is not a recurring-run subject: no item and no exception (OQ-95, BIL-05).
- Billing writes keep their Idempotency-Key across retryable answers (no answer, 5xx, 409 `IDEMPOTENCY_IN_PROGRESS`, 429), so a retry never posts a second invoice (BIL-08, BIL-09).
- Booking, cancellation and blackout screens keep their Idempotency-Key on the same retryable answers; they had treated every status below 500 as final (BKG-01, BKG-05, AMN-03).
- Billing pickers read every page instead of stopping at 200 rows; a busy posting run is no longer shown as stalled; amounts use the response currency; `TAX_REGISTRATION_REQUIRED` and `UNIT_BLOCKED` have messages (BIL-05, BIL-08).

### Fixed (I4 slice 7)
- Residency's "today" is the property-local date, not the UTC day, so occupancy changes take effect on the right local day in every timezone (BR-MNY-06).

### Changed
- Presentation imports go through application packages, not domain packages; a dependency-cruiser and ESLint rule forbids presentation to domain imports, and the three view mappers (tenancy, property-registry, residency) were fixed to match (OQ-61, CLAUDE.md section 4). No behaviour or OpenAPI change.

### Added
- CI compatibility gate: the oasdiff check runs on pushes to main as well as on pull requests, against the previous release tag, and fails closed (OQ-80, API-03).
- Staff list of the bookings a blackout affects: `GET /api/v1/properties/{propertyId}/amenities/{amenityId}/blackouts/{blackoutId}/affected-bookings`, staff with `booking:read` only, cursor paged, read only (nothing is cancelled and no event is written). It returns slot-blocking bookings (held and not lapsed, pending approval, confirmed, checked in) whose own time overlaps the blackout, buffers excluded (OQ-53, OQ-49, AMN-03, BKG-09). Other tenants, properties and amenities get an audited 404 (NFR-08).
- Amenity page: each non-closure blackout opens its affected-bookings list (day, time in the property timezone, status, link to the booking), with loading, empty and error states and a load-more control; a blackout just added opens its list (OQ-53, AMN-03).

### Slice 0 review fixes
- API-08 (m6): a forged cursor no longer answers 500. It did on 14 of 15 paged endpoints since I1; it now returns the
  first page, like an undecodable cursor.
- OQ-80 (M1): CI compares a push from its pre-push tip, runs on main are never cancelled, hardened container.
- OQ-61 (M2): a test fails when a code package has no dependency-cruiser alias; unused domain dependencies removed.
- OQ-53: affected statuses derive from the shared set (m4), `fields`/`include` accepted (m5), clearer screen errors (m8).

## v0.1.0-i3 — I3 Amenities & Free Bookings (2026-11-22)

### Added
- Bookings context (`bookings` schema, ADR-0002): amenity catalogue with status active, under maintenance and
  hidden (AMN-01), exclusive or shared booking mode with a mode guard while future bookings exist (AMN-02),
  weekly hours with non-overlapping windows per weekday, blackout periods (AMN-03), price rules for free, per slot,
  per hour and per head with peak and weekend rates and a refundable deposit, stored and quoted, never charged
  (AMN-04, OQ-40), eligibility by occupancy type and member-only access with the reserved plan list (AMN-05,
  OQ-37), booking limits (AMN-06), approval mode (AMN-07), cancellation refund tiers (AMN-08), structure-node link
  and browse behind flag `amn.structure_link` (AMN-13).
- Availability per slot for a day or week in the property timezone, DST-safe, with past, notice, window,
  blackout and maintenance reasons (BKG-01, BKG-05, BR-BKG-02 remaining capacity, BR-BKG-07).
- Quotes with fee, zero tax, deposit and a SHA-256 `termsHash` over the canonical terms; quoting holds nothing (BKG-02).
- Booking settings per property with BRD defaults: reminders 24 h and 2 h, grace 30 minutes, hold 10 minutes
  (BKG-04, BKG-10, BKG-11).
- Database constraints: exclusive bookings never overlap in held, pending or confirmed state, buffers included
  (BR-BKG-01, `btree_gist`); exclusive bookings hold one head; composite same-property keys; RLS on every table.
- Migrations 0022 (bookings schema) and 0023 (flags `amn.structure_link`, `bkg.attendance`).
- Worker outbox list includes `bookings`; demo seed adds six synthetic amenities with hours, prices, one policy and
  one blackout.

### Added (slice 3: booking core)
- Booking creation for free bookings: confirmed at once, or pending approval for staff-approval amenities (BKG-03).
  A charged quote is refused with 422 PAID_BOOKING_NOT_AVAILABLE until I6 (AMN-04, OQ-40).
- Staff book on behalf of an active member, and a consumer books its own unit (BKG-06, AMN-05, BR-ACC-02).
- Insert transaction (ADR-0007): amenity row lock, lapsed holds expired, unit and member advisory locks in ascending
  order, eligibility, terms, slot decisions, limits, then insert, audit, outbox and reminder rows. Exclusive slots:
  the `btree_gist` constraint decides, and SQLSTATE 23P01 maps to 409 BOOKING_SLOT_TAKEN (BR-BKG-01, E2E-07).
  Shared slots: seats per slot against capacity, 422 CAPACITY_EXCEEDED (BR-BKG-02).
- Per-unit, per-member and weekly-hour limits counted over held, pending and confirmed bookings, weeks in the property
  timezone, Monday to Sunday (BR-BKG-04, BKG-05, AMN-06, BR-BKG-07).
- Terms acceptance: missing is 400 TERMS_NOT_ACCEPTED; a changed quote is 409 TERMS_CHANGED (BKG-02).
- Booking snapshot of mode, slot length, buffer and approval at creation (BR-BKG-08).
- `POST /properties/{propertyId}/bookings` with a required Idempotency-Key (ADR-0007: replay, 422
  IDEMPOTENCY_KEY_REUSED, 400 IDEMPOTENCY_KEY_REQUIRED); `GET /properties/{propertyId}/bookings` (filters and keyset
  paging) and `GET .../bookings/{bookingId}` (BKG-09); `GET /me/bookings` and `GET /me/bookings/{bookingId}` for the
  signed-in consumer (BKG-09, BR-ACC-02).
- Residency publishes the read-only `bookingEligibility` and `memberIdForUser` queries (ADR-0005).
- Concurrency suites tagged `@concurrency`: E2E-07, BR-BKG-02, BR-BKG-04. Isolation cases tagged `@isolation NFR-08`.

### Added (slice 4: lifecycle)
- Approve and reject a pending booking, rejection needs a reason; `booking:update` so front desk may act (BKG-07, OQ-38).
  Approval schedules the reminders of a confirmed booking (BKG-10).
- Cancel a held, pending or confirmed booking (OQ-10). The consumer cancels its own bookings only; staff use
  `booking:delete`. Refund = fee x policy tier by notice, rounded half-up, deposit always in full, recorded on the
  booking; the tiers are snapshotted at creation so later policy edits do not change it (BKG-08, BR-BKG-05, BR-BKG-08).
  Idempotent (ADR-0007). A started booking cannot be cancelled (409 INVALID_STATE).
- Maintenance closure `POST /properties/{propertyId}/amenities/{amenityId}/closures` (amenity:update): creates a
  closure blackout and cancels every overlapping held, pending or confirmed booking with reason `maintenance`, one
  `bookings.booking.cancelled.v1` per booking and one `bookings.amenity.closed.v1`, in one transaction under the amenity
  row lock. Idempotent. Closures must start in the future (AMN-09).
- Attendance behind `bkg.attendance`: check-in, complete and no-show with legal transitions only; no-show only after
  the property grace period (BKG-11). Flag off: 404 FEATURE_DISABLED.
- Every lifecycle write locks the booking row, checks the version (409 VERSION_CONFLICT), writes audit and outbox in
  the same transaction, and voids the booking's unsent reminders when it leaves confirmed (BKG-10).
- Booking responses carry `decisionReason`, `cancelInitiator` and `cancelReason`; the list filters by status (BKG-09).
- Routes: approve, reject, cancel, check-in, complete, no-show and closure, all in OpenAPI; the marked idempotent routes
  are booking creation, cancellation and closure.

### Added (slice 5: notifications and scheduler)
- Reminder dispatcher, tenant job `bookings.reminder-dispatch` (BKG-10): a due, unsent reminder of a confirmed booking is
  marked sent and its `bookings.booking.reminder-due.v1` event is written in the same transaction; a reminder whose
  booking is no longer confirmed is voided and never sent. Rows are claimed `FOR UPDATE SKIP LOCKED` so two replicas
  never send one reminder.
- Stale-hold sweep, tenant job `bookings.stale-hold-sweep` (BKG-04): a held booking whose hold lapsed moves to `expired`
  (section 12, system trigger) with an audit record and `bookings.booking.expired.v1`. A booking confirmed meanwhile is
  untouched. Index migration 0025 for the sweep.
- Notification consumer `bookings.booking-notifier` (BKG-10): confirmed, pending-approval, approved, rejected, cancelled
  (including the property closure template) and reminder-due events notify the member through the notification port
  (fake adapter, OQ-12). The consumer records `(consumer, event id)` in the bookings inbox and re-reads the booking in
  its tenant, so a duplicate is not sent twice and a stale event (overtaken by a later transition) is skipped.
- Event payload schemas for every bookings event (`packages/contracts/src/events/bookings.ts`, registry
  `BOOKINGS_EVENT_SCHEMAS`). Additive: `bookings.booking.expired.v1` and `bookings.booking.reminder-due.v1` are new.
- Settings: `BOOKINGS_REMINDER_INTERVAL_MS`, `BOOKINGS_HOLD_SWEEP_INTERVAL_MS` (default 60 s, not shorter than
  `SCHEDULER_TICK_MS`) and `BOOKINGS_JOB_BATCH_SIZE` (default 100). Documented in `env.example`.
- Tests (names cite BKG-10, BKG-04, NFR-08): domain reminder and hold rules; application jobs and notifier with fakes;
  infrastructure claims against Postgres (`@concurrency`, `@isolation`); worker on a simulated clock through the real
  BullMQ scheduler and Redis (reminders at T-24h and T-2h, cancelled before T-2h, duplicate delivery, hold expiry, two
  replicas on one slot, tenant A job cannot touch tenant B, ps_system fan-out to active tenants only).

### Fixed (slice 5)
- Tenant job ids use `#` before the tenant id. BullMQ rejects a custom job id with three colons, so the parent job's
  fan-out failed for every tenant (ADR-0006). No tenant job had run before this fix.

### Added (slice 6: amenity photos and web screens)
- Amenity photos (AMN-01, API-07): `POST .../amenities/{amenityId}/photos/upload-url` issues a signed upload with a
  UUID-only object key (PNG, JPEG or WebP, up to 5 MB, amenity:update); `POST .../photos/{photoId}/confirm` checks the
  stored object (type and size, HEAD) before attaching it, is idempotent per photo and audits the change;
  `PUT .../amenities/{amenityId}/photos` reorders or removes attached photos; `GET .../photos/{photoId}/download-url`
  returns a short-lived signed link (consumers see photos of bookable amenities only). No migration: photos are
  ids on the amenity. OpenAPI regenerated.
- Web (Next.js, public API only, strings in `messages/en.json`): staff amenity list and create, amenity detail
  (details, weekly hours, blackouts, maintenance closure with Idempotency-Key, price rules, cancellation policy,
  photos), booking settings, booking list by day with filters, booking detail with approve, reject, cancel,
  check-in, complete and no-show as the state allows; consumer amenity browse, day availability, server quote with
  terms acceptance, booking with a fresh Idempotency-Key per submit attempt, and my bookings with the refund the
  server calculates on cancel. Navigation appears only for enabled modules and matching roles.
- Web unit tests (Vitest, `pnpm test`): money from integer paise, error-code mapping, idempotency-key attempts,
  property-timezone conversion (BR-MNY-01, ADR-0007).

### Review fixes (I3 architect review)
- B1 (OQ-52, BR-BKG-01, BR-BKG-02): a checked-in booking keeps blocking its slot in the exclusion constraint (migration
  0026 widens `booking_exclusive_no_overlap`), availability and shared capacity. Booking limits (BR-BKG-04) and closure
  cancellation (AMN-09) keep held, pending and confirmed only (OQ-57); a closure leaves a checked-in booking checked in.
- B2: no second pool connection inside a booking transaction, and a pool acquire timeout (BKG-08, BR-ACC-01, AMN-03).
- M1: the Idempotency-Key fingerprint covers the concrete request path (ADR-0007, CLAUDE.md section 8).
- m1 (ADR-0007): an expired idempotency key is taken over under a row lock, so two racing reuses run one effect.
- m2 (ADR-0007): expired idempotency keys of the bookings schema are purged by tenant job `bookings.idempotency-purge`,
  in batches on the injected clock; `IDEMPOTENCY_PURGE_INTERVAL_MS` is the new setting.
- m4 (BR-COM-04): the bookings notifier's jobs make 3 retries (4 attempts), then dead-letter with an alert; other jobs
  keep 5 attempts.
- m5 (BKG-04): an insert-time hold expiry writes its audit record and `bookings.booking.expired.v1` in the same
  transaction, as the sweep does.
- m6 (BKG-04): a booking insert persists `hold_expires_at`, so a held booking can be stored.
- m7 (AMN-02): the mode-change guard counts a booking in progress (`upper(blocked_during) > now`).
- m8 (BR-BKG-01): migration 0027 requires `blocked_during` to be a finite, non-empty, half-open range.
- m9 (AMN-03): @concurrency guard that blackouts and booking creates for one amenity serialise on the amenity lock.
- m12 (MEM-09, BKG-09): the member used for a user's bookings is an active member first, then the oldest by created_at, id.
- m17 (ADR-0006): scheduled tenant jobs run one batch per transaction, up to a safety cap of 20 transactions per slot.
- m18 (ADR-0004): the system tenant directory reads in a READ ONLY transaction.
- Migrations: 0026 is B1 and 0027 is m8 (the review numbered m8 as 0026 before B1 took it).

### Review fixes (I3 review, part 2) and web screens
- m10 (AMN-03, AMN-04, AMN-08, BR-BKG-08): the hours, price-rule and cancellation-policy writes take the amenity
  `version`, lock the amenity row, bump the version and answer 409 VERSION_CONFLICT when stale. Responses carry
  `amenityVersion`. Breaking for API clients: `version` is now required in those three bodies.
- m13 (AMN-01): create and patch amenity bodies no longer accept `photos` (400). Photos change only through the photo
  endpoints. Breaking for API clients that sent `photos` in those bodies.
- m15: the bookings API reads `parseHhmm`, `formatMinute` and the amenity value types through
  `@propsquare/application-bookings` (`presentation-values.ts`); no lint rule changed.
- m16 (AMN-13): browsing by structure node pages through every matching amenity with the keyset cursor.
- C1: every bookings and amenity operation documents its stable error codes per status in the OpenAPI document;
  idempotent writes document the Idempotency-Key codes (ADR-0007).
- C2: request and success-response examples for the 30 I3 operations, and an error envelope example per documented
  status. `bookings-docs.test.ts` checks that each example parses with the operation's Zod schema.
- AMN-05, AMN-06: the amenity form edits eligibility (occupancy types, member-only, defaulter block and days) and
  booking limits (advance window, minimum notice, per-unit and per-member caps, weekly hours). Membership plans stay
  reserved (OQ-37).
- BKG-01: consumer week availability beside the day view; a booking takes consecutive slots of one day.
- BKG-06: staff book on behalf of a member (`/app/bookings/new`), member picked from the unit's occupants or from the
  members of a property without units. Free bookings only.
- BKG-09: staff calendar per amenity (`/app/bookings/calendar`): seven days, bookings and closures.
- Tests: `m10`, `m13`, `m16` and `@concurrency m10` (six parallel hour writes on one version: one wins) in
  `bookings-catalogue.int.test.ts`; `bookings-docs.test.ts` (C1, C2); web unit tests for the rules form, slot selection
  and the calendar grouping.

### Browser check fixes (360 px and 1280 px, staff and resident journeys)
- BR-BKG-07: blackout periods show in the property timezone (they showed UTC timestamps).
- BKG-01, BKG-06: availability refreshes after a booking; the confirmation scrolls into view.
- BKG-08, OQ-47: staff cancel asks for the reason the API requires (the screen said it was optional).
- BKG-09: booking detail shows amenity, member and unit; day headings are readable dates.
- BKG-08: the consumer cancel confirmation says "Keep booking" in place of a second "Cancel".
- AMN-05: stored-only eligibility settings say they are not applied yet (BR-BKG-06, OQ-58).
- Seed: Green Meadows gets unit A-101 with the seeded resident, so booking journeys work (BKG-03, BKG-06).

### Not yet in this release
- OQ-53: staff list of bookings affected by a plain blackout (proposed I4 carry-over).
- OQ-54: property-initiated 100% refund option on staff cancel: I6.
- OQ-55, OQ-59: photo storage sweeper and content sniffing: I8. Notification send outside the transaction: I7.
- Real notification channels, templates and preferences (BKG-10 delivery through the fake port): I7.
- Refund settlement as credit or payment, and the no-show refund (BR-BKG-09): I6.
- Local photo storage needs an S3-compatible endpoint; without one the API signs uploads with the fake signer and
  the browser cannot POST to it.
- Playwright journeys for the web screens (E2E): not in this slice.
- AMN-13 web screen (P1, flag `amn.structure_link`): the API browses by structure node, the amenity form does not yet
  link a structure node.

## v0.1.0-i2 — I2 Property Registry, Parking & Residency (2026-11-22)

### Added
- Property registry context (PRP-01..07, PRP-09..14): structure levels (up to six, PRP-01, PRP-09),
  floor nodes with sort index and labels in physical order (PRP-10), node kinds with basement defaults
  (PRP-11), numbering patterns with skip lists and collision preview (PRP-12), area roll-up (PRP-13),
  units and unit types with custom attributes and parent units (PRP-02, PRP-03, PRP-05, PRP-14),
  search and filters (PRP-06), unit detail (PRP-07), CSV import with dry run, row-level report and
  formula-safe template (PRP-04).
- Parking (PRK-01..08, PRK-10): spaces with attributes, explicit tandem pair keys and serving towers
  (PRK-01, PRK-02), assignable/locked/allotted status (PRK-03), entitlements per unit type with
  per-flat override (PRK-04), manual allotment (PRK-05), CSV allotment import validated like the draw
  (PRK-06, BR-PRK-09), seeded reproducible draw that nets existing allotments, reports unmet
  attributes and shortfalls, blocks confirmation on shortfall and rejects a stale preview with 409
  `DRAW_STALE` (PRK-07, BR-PRK-02..07), release, transfer and swap with reason (PRK-08), bulk space
  generation behind flag `prk.bulk_generation` (PRK-10).
- Residency context (MEM-01..09): members with contact and notification preferences (MEM-01, MEM-08),
  occupancies by type and period (MEM-02), one primary billing contact per unit by exclusion
  constraint, history kept (MEM-03, MEM-06), member numbers for properties without units (MEM-04),
  CSV import with duplicate detection and dry run (MEM-05), family invitations behind flag
  `mem.family_invites` (MEM-07), member states with archive needing `member:delete` (MEM-09,
  BR-ACC-04), `/me/units` and `/me/profile` scoped to current CONSUMER grants (BR-ACC-02).
- IAM-04 carry-over: rotatable property join codes, self-registration join requests, staff approval;
  CONSUMER grant and consumer invitations delivered by worker consumers of outbox events
  (`residency.join-request.approved.v1`, `residency.member.invitation-requested.v1`,
  `identity.invitation.created.v1`), idempotent through inboxes (ADR-0006).
- OQ-27: optional `totp` on invitation acceptance, required when the user already has 2FA.
- Published batch queries for I4 snapshots: `getUnitFacts`, `getStructureAncestry`,
  `getParkingAllotments`, `countUnits`, `getPrimaryOccupants`, `getMembers`,
  `activeUnitIdsForUser`, `countMembers`.
- Migrations 0009–0017, 0020, 0021: registry and residency schemas with RLS on every table,
  same-property composite foreign keys, tandem pair keys, pending family-invitation uniqueness,
  identity invitation source event and sent marker; flags `prk.bulk_generation`, `mem.family_invites`.
- Throttles (OQ-34): join-code misses per user, family invitations per unit.
- Worker fails at startup when a consumer's source schema is missing from `OUTBOX_SCHEMAS`.

### Fixed (I2 architecture review)
- B1 orphan CONSUMER grant on failed or rejected join approval; B2 draw ignoring existing
  allotments; M1 draw attribute handling and tandem pairs; M2 release/swap races; M3 member plan
  limit counted tenant-wide under lock on every creation path (ORG-06); M4 cross-property structure
  references; M5 member PII in audit keyed to the person so ADM-08 erasure covers it; M6 consumer
  invitations retried through the outbox; M7 `/me` scope; M8 archive permission; m1..m7.
- MEM-06: closed occupancies keep their primary flag so past-date primary queries answer correctly.
- Registry domain errors that surfaced as 500 now answer 400/409; unit import template authorised.

### Tests
- E2E-01 and E2E-10 journeys; BR-PRK-01..07, 09; MEM-01..09; NFR-08 isolation extended to the new
  schemas and worker consumers; concurrency for primaries, allotments, draw confirm and plan limits.

## v0.1.0-i1 — I1 Tenancy, Identity & Access, Audit (2026-11-22)

### Added
- Tenancy context (ORG-01..08, ADM-05): tenant provisioning with first-admin invitation, profile and
  signed logo upload (ORG-02, API-07), properties created from copied templates (ORG-03), module
  flags with 403 `MODULE_DISABLED` guard (ORG-04), terminology (ORG-05, flag `org.terminology`), plan
  limits and usage with 422 `PLAN_LIMIT_REACHED` (ORG-06), archive (ORG-07, flag
  `org.property_archive`), property switcher (ORG-08), platform console and feature flags (ADM-05).
- Identity context (IAM-01..09, BR-ACC-03): OTP and password sign-in with verified identifiers,
  Argon2id + lockout (NFR-07), password reset, staff and consumer invitations (IAM-03, IAM-04
  partial — import and self-registration move to I2, OQ-23), RBAC in application use cases with
  404 for out-of-scope records (IAM-05, BR-ACC-01), context switching (IAM-06), Ed25519 access tokens
  with rotating refresh and reuse-family revocation, sessions and devices (IAM-07, API-02), TOTP 2FA
  (IAM-08, flag `iam.mfa`), staff deactivation revoking sessions at once (IAM-09).
- Audit module (ADM-01, ADM-02, OQ-16): append-only monthly-partitioned `audit_log`, crypto-shredded
  PII side-car, search with role scoping, audited CSV export.
- Access policy in the shared kernel (section 4 matrix, ADR-0012); application kernel ports.
- API v1: 42 paths generated from one route table; `fields`/`include` (API-08); auth rate limits.
- Web: sign-in (password and code), invitation acceptance, context switcher, properties, staff,
  organisation, audit and platform screens (strings externalised, 360 px responsive).
- Demo seed (`pnpm db:seed`): Demo Estates, Green Meadows, Meadows Club, one user per role.

### Changed (I0 carry-over hardening)
- H-1 `ps_system` narrowed to outbox tables; H-2 UUID v7 enforced on path ids; H-3 dead-letter
  table and alert hook; H-4 webhooks outside `/api` and exempt from the client-version check;
  H-5 Redis readiness grace at startup.
- Single `@opentelemetry/api` version across the workspace (prevented duplicate drizzle instances).

### Security fixes from the I1 architecture review
- B1: listing users requires `staff:read` (and `member:read` for consumers) without self-scoped
  qualifiers; consumers and front desk can no longer list people's contact details.
- M1: property scope and qualifiers derived only from grants that carry the permission, per property
  (audit search, user and invitation lists); multi-property audit search keeps its cursor.
- M2: platform feature-flag defaults written in platform scope; unknown tenant → 404.
- M3: `ps_readonly` has no access to identity tables (migration 0007).
- M4: `NODE_ENV` is required — development secret fallbacks never apply by default; seed refuses
  non-local databases.
- M5/M6: lockout counters row-locked; wrong TOTP counts as a failed attempt; auto-selected login
  context respects `mfaRequiredForStaff`.
- M7: invitation accept/revoke use optimistic versions (no grants from a revoked invitation).
- M8: invite/revoke/deactivate out-of-scope paths are audited 404s.
- M9: invitee PII encrypted under an identifier-derived subject; all tenant contact fields are PII;
  KEK rotation by re-wrapping allowed (migration 0008); unreadable keys read as `[erased]`.
- M10: web Content-Security-Policy and security headers; refresh serialised across tabs (Web Locks).
- M11: new boundary rules (controllers ↛ infrastructure, adapters ↛ other contexts' application,
  contracts are a leaf); idempotent `inviteFirstTenantAdmin` published in identity `public.ts`.
- Front desk may invite consumers in its own properties (IAM-04, section 4 `member:create`).

### Tests
- 561 unit tests (domain coverage: shared-kernel 93.7%, tenancy 99.2%, identity 100% lines) and 651
  Testcontainers integration tests, incl. the access-control matrix for every role, NFR-08
  cross-tenant isolation over every tenant table, refresh-reuse races, OTP/lockout limits,
  crypto-shredding, contract route parity and the E2E-09 generated-client precursor.

### Docs
- ADR-0012 (platform scope, access policy), ADR-0013 (authentication), ADR-0014 (audit
  crypto-shredding) with addenda; `docs/iterations/I1.md`; OQ-23 to OQ-29.

## v0.1.0-i0 — I0 Foundation

### Added
- Monorepo: pnpm workspaces + Turborepo; packages `@propsquare/config`, `@propsquare/shared-kernel`,
  `@propsquare/contracts`, `@propsquare/platform`; apps `api`, `worker`, `web` (ADR-0001, ADR-0003, OQ-22).
- Architecture boundaries enforced by dependency-cruiser and ESLint import rules, including
  unresolvable-import detection (ADR-0001, CLAUDE.md §4–5).
- Domain shared kernel: integer-paise `Money` with half-up rounding and lossless allocation
  (BR-MNY-01, BR-MNY-02 primitive, BR-BIL-07 primitive), `Result`, `DomainError`, UUID-branded ids,
  `Clock`/`IdGenerator` ports, declarative state machines (409 `INVALID_STATE`), local dates in the
  property timezone (BR-MNY-06), financial year April–March default (BR-MNY-05).
- PostgreSQL 16 platform migration `0001_platform`: `btree_gist`, fail-closed RLS context functions,
  default privileges for `ps_app`/`ps_system`/`ps_readonly` (ADR-0004); local role bootstrap.
- Migration runner with checksum ledger and advisory lock (NFR-18).
- Transaction-local tenant context (`withTenantTransaction`) and `ps_system` transactions (ADR-0004).
- Transactional outbox writer, `FOR UPDATE SKIP LOCKED` relay, BullMQ publisher with
  `jobId = event id`, event envelope contract, per-context outbox/inbox/idempotency DDL template
  (ADR-0006, OQ-12).
- API: `/api/v1` URI versioning, `GET /health`, `GET /health/ready`, error envelope filter, request
  ids, `X-Client-Version` minimum check → 426 `CLIENT_UPDATE_REQUIRED` (API-01, API-05, section 11).
- OpenAPI 3.1 generated from Zod, committed, with generated types and typed client (API-03, NFR-17).
- Worker: outbox relay loop and domain-event dispatcher skeleton.
- Web: Next.js + Tailwind PWA shell calling the API only through the generated client (API-01).
- Observability: pino with PII redaction, OpenTelemetry and Sentry (strict scrubbing) when configured
  (NFR-13, OQ-17).
- Local stack: Docker Compose with PostgreSQL 16, Redis 7, SeaweedFS S3 gateway (NFR-19).
- CI workflow: build, lint, typecheck, boundaries, format, unit, OpenAPI drift, oasdiff, integration.

### Tests
- 85 unit tests (shared-kernel 53 with 100% line coverage, api 24, worker 5, contracts 3) and 54
  Testcontainers integration tests (platform 52: migrations, `btree_gist` exclusion BR-BKG-01, RLS
  isolation NFR-08 incl. context-leak and concurrency checks, outbox commit/rollback, SKIP LOCKED
  relay, BullMQ jobId dedupe; api 2: readiness against real PostgreSQL/Redis).

### Docs
- CLAUDE.md, ADR-0000…0011 (with addenda to 0008, 0009, 0011), OPEN_QUESTIONS with owner rulings
  R-A…R-O and launch gates LG-01…LG-04, iteration plan `docs/iterations/I0.md`.
