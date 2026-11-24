# Open questions, rulings and gates

Working rules:

- A **conflict** between binding sources stops the affected work item until the owner rules.
- A **gap** (not covered by the BRD) is recorded here and not built; other work continues.
- A "proposed default" is not a decision. It may be implemented only after its status is
  `Accepted`.
- When an item is resolved, record the ruling here and, if architectural, in an ADR.

Status values: Open, Proposed (default awaiting owner), Accepted, Answered, Resolved, Launch gate.

Last updated: 2026-11-22 (OQ-81 to OQ-87 accepted)

## 1. BRD questions (section 14)

| ID | Question | Status | Answer / next step | Blocks |
|---|---|---|---|---|
| Q-01 | Brand name and owning company | Answered | PropSquare; owned by OMHOME Services, built by BlueMount Software, marketed by ZenStudios | — |
| Q-02 | Pricing model, plan tiers and limits | Open | Plans and limits are modelled as seeded, editable data; real tiers needed before launch | ORG-06 seed data |
| Q-03 | Native apps in MVP? | Answered | Web/PWA for MVP; backend platform-agnostic (section 6.15) | — |
| Q-04 | Which gateway; own merchant account per customer? | Accepted | Razorpay first; one merchant account and credential per collecting entity (A-05 accepted as baseline by owner) | — |
| Q-05 | WhatsApp through Touchbaze Engage, in MVP? | Answered | Yes, in MVP (COM-15). Start Meta template approval during I1 | — |
| Q-06 | Pilot property types | Answered | High-rise residential; Candeur group as reference pilot | — |
| Q-07 | GST on maintenance charges | Answered | Tax configurable per charge head and property; customer's accountant sets values | — |
| Q-08 | Consent, retention and data-protection obligations | Open | Legal counsel to confirm (DPDP Act) | NFR-10, ADM-08; see OQ-16 |
| Q-09 | Retention period for financial records | Open | Default 8 years, configurable (NFR-12); accountant to confirm | NFR-12 |
| Q-10 | Cloud provider and region | Accepted | Akamai Cloud (Linode) Mumbai accepted as baseline, conditional on the pre-I0 gate (section 4); fallback AWS Mumbai | I0 |
| Q-11 | Association roles with approval powers | Answered | Yes, in R1 (section 6.16) | — |
| Q-12 | Is a launch date driving scope? | Resolved | Owner ruling: all P0 MVP items are strict scope. P1 MVP items are built modular and feature-flagged and never block P0 | — |
| Q-13 | Legal confirmation that the own-merchant-account model keeps OMHOME outside payment-aggregator regulation | Launch gate | Owner ruling: launch/compliance gate, not a build blocker. Build proceeds; production launch requires written confirmation | Production launch |
| Q-14 | Does the Candeur pilot bill parking separately or include it in maintenance? | Open | Default is the configurable property setting (PRK-09); pilot value needed for onboarding only | Pilot onboarding |

## 2. Owner rulings recorded on 2026-11-21

| Ref | Ruling | Recorded in |
|---|---|---|
| R-A | Payment gains `pending_confirmation` for BR-PAY-07 and BR-PAY-06; no receipt until confirmed | ADR-0011 |
| R-B | Invoice `overdue` is the computed flag `is_overdue`; settlement states are draft, posted, partially_paid, paid, cancelled | ADR-0011 |
| R-C | Cheque: received (provisional receipt, "Subject to Realisation") → deposited → cleared or bounced | ADR-0011 |
| R-D | Q-12: P0 strict scope; P1 MVP feature-flagged | CLAUDE.md section 14 |
| R-E | A-05 and Q-10 accepted as baseline | ADR-0009, this file |
| R-F | Q-13 is a launch gate | this file |
| R-G | Sequential numbers are never lookup keys; UUID v7 ids; separate verification token for RCT-08 | ADR-0008 |
| R-H | Gateway credential is per collecting entity; webhook URL identifies the credential (`/webhooks/payments/razorpay/{credentialId}`). Supersedes the BRD text "encrypted per property" (PAY-08) and `/webhooks/payments/{provider}` (section 11) | ADR-0010 |

## 2a. Owner rulings, second batch (2026-11-21)

| Ref | Ruling | Recorded in |
|---|---|---|
| R-I | Proposed defaults of OQ-01 to OQ-13, OQ-16, OQ-20, OQ-21 and OQ-22 accepted as written. OQ-16: crypto-shredding of personal-data fields in the audit log is approved to satisfy DPDP erasure and 8-year immutability | this file, CLAUDE.md |
| R-J | OQ-14: a `number` query filter is allowed only on authenticated, RLS-guarded staff list endpoints (`GET /invoices`, `GET /receipts`). Never in URL path segments, `/me/*` routes or public endpoints | ADR-0008 addendum |
| R-K | OQ-15: the hashed verification token is generated and stored from I5; the public verification response adds a non-PII validity indicator: `VALID`, `CANCELLED` or `SUBJECT_TO_REALISATION` | ADR-0008 addendum |
| R-L | OQ-17: India-region email and Sentry with strict PII scrubbing. Written residency confirmation for Touchbaze Engage and the SMS provider is a launch gate | this file |
| R-M | OQ-18: the PostgreSQL read replica is deferred to I8 (reporting reads the primary through `rpt_*` views until then); staging shares node resources, to stay under USD 300/month (NFR-20) | this file, ADR-0009 addendum |
| R-N | OQ-19: SMS built against the provider interface with a fake adapter; DLT registration is a launch gate starting in I1 | this file |
| R-O | Pre-I0 gate: local I0 scaffolding is not blocked on cloud provisioning. I0 runs on Docker Compose (PostgreSQL 16 with `btree_gist`, roles `ps_migrator`, `ps_app`, `ps_system`, `ps_readonly`, Redis, MinIO). PI-01 to PI-14 become the **staging deployment gate** that must pass before I0 staging sign-off | this file, docs/iterations/I0.md |

## 2b. Owner rulings, third batch (2026-11-22)

| Ref | Ruling | Recorded in |
|---|---|---|
| R-P | Access matrix confirmed as implemented: TENANT_ADMIN has full CRUD on tenant settings; CONSUMER has `C own (online)` on payments and reads its financial history through invoices and receipts (BRD section 4) | shared-kernel `access/permissions.ts` |
| R-Q | OQ-23 to OQ-29 accepted with their proposed defaults | this file |
| R-R | I1 signed off; merged to main and tagged `v0.1.0-i1` | CHANGELOG |

## 2c. Owner rulings, fourth batch (2026-11-22)

| Ref | Ruling | Recorded in |
|---|---|---|
| R-S | OQ-41 to OQ-61 accepted as recommended: OQ-52 `checked_in` blocks its slot; OQ-57 limits keep BR-BKG-04 (`held`, `pending_approval`, `confirmed`); OQ-60 moves the AMN-13 screen to I8; OQ-61 is I4 slice 0 | this file, ADR-0007 addendum |
| R-T | `docs/brd/*.pdf` is gitignored so confidential BRD PDFs stay local | `.gitignore` |
| R-U | I3 signed off; merged to main and tagged `v0.1.0-i3` | CHANGELOG |

## 2d. Owner rulings, fifth batch (2026-11-22)

| Ref | Ruling | Recorded in |
|---|---|---|
| R-V | I4 plan approved; OQ-62 to OQ-80 accepted as proposed | this file, ADR-0015, ADR-0007 and ADR-0011 addenda |
| R-W | OQ-79: download of a version-pinned Chromium (about 150 MB, Playwright CDN) approved for local, CI and the worker image | this file |
| R-X | OQ-69 and OQ-70 accountant review is launch gate LG-05 and does not block I4 | this file |
| R-Y | The BRD PDFs v0.0.1 and v0.0.2 are untracked going forward; history is not rewritten | `.gitignore`, `docs/brd/README.md` |
| R-Z | OQ-81 to OQ-86 (found in the I4 slice 1 review) accepted with the recommended defaults; the OQ-82 number format is included under LG-05 | this file, ADR-0015 addendum A, `docs/iterations/I4.md` |
| R-AA | OQ-87: the API-08 gap on reads released up to `v0.1.0-i3` is closed in I8 hardening | this file |

### Launch gates (must be closed before production launch, never block the build)

| Gate | Item |
|---|---|
| LG-01 | Q-13 payment-aggregator regulation, legal confirmation |
| LG-02 | OQ-17 written data-residency confirmation from Touchbaze Engage and the SMS provider |
| LG-03 | OQ-19 SMS provider chosen and DLT sender/template registration complete (started in I1) |
| LG-04 | Q-08 DPDP legal review; Q-09 retention period confirmed |
| LG-05 | Chartered-accountant confirmation of GST invoice numbering (OQ-69) and format (OQ-82), and tax split, exemption and place-of-supply defaults (OQ-70) |

## 3. New questions found while reading the BRD

| ID | Requirements | Issue and why it matters | Proposed default | Blocks | Status |
|---|---|---|---|---|---|
| OQ-01 | BR-MNY-05, BR-RWA-02, ADM-04, `number_series` | BR-MNY-05 keys a series by property, series and financial year; BR-RWA-02 starts a new series when the collecting entity changes mid-year. The `number_series` entity has no collecting-entity field, so two series would collide | Series key = property, collecting entity, series, financial year; prefix configurable per series | I4 | Accepted |
| OQ-02 | BIL-11, PAY-06, BR-PAY-04, RPT-03, BR-MNY-04 | Opening dues are imported, but allocation and ageing work on invoices with due dates. The BRD does not say how an opening due is represented | Import each opening due as a system invoice with `source = opening`, original due date, no tax lines, on a separate non-statutory series; opening advances as ledger credit | I4 | Accepted |
| OQ-03 | BR-BIL-01, BIL-05, BIL-10 | BR-BIL-01 says unique per account, fee plan and period; BIL-05 says idempotent per unit and period. If a unit's plan is reassigned after invoicing, a re-run would create a second invoice. It is also unstated whether a cancelled recurring invoice may be regenerated | Unique on account + fee plan + period among non-cancelled recurring invoices, and the run also skips any account that already has a non-cancelled recurring invoice for the period; a cancelled one may be regenerated | I4 | Accepted |
| OQ-04 | RWA-01, BR-RWA-01/02/03, RWA-06 (R1) | RWA-01 (MVP) allows a collecting entity change by effective date, but carry-forward rules are R1. BR-RWA-03 routes an online payment to the entity effective at payment time even when the invoice was issued by the previous entity, and advance credit collected by one entity could settle another entity's invoice | In MVP, block a collecting-entity change while the property has open invoices or advance balances; full handover arrives with RWA-06 | I4, I5 | Accepted |
| OQ-05 | BR-PAY-05, PAY-05, E2E-04, BR-MNY-04 | With "credit on receipt" off, invoices show paid only at clearance, yet E2E-04 expects a bounce (which precedes clearance) to "reverse allocations and reopen invoices". When allocations and ledger entries are written for a cheque is undefined | Allocations are recorded at `received` as provisional and affect invoice state and balance only at `cleared`; with the setting on they take effect at `received`. E2E-04 runs with the setting on | I5 | Accepted |
| OQ-06 | BR-PAY-08, RCT-06, section 8 receipt machine, ruling R-C | Ruling R-C implies a receipt state before `issued`. ADR-0011 derives `provisional` → `issued` or `cancelled` on one row with one number; owner confirmation wanted | As in ADR-0011 | I5 | Accepted |
| OQ-07 | BR-PAY-06, BR-PAY-07, PAY-07, section 8 payment machine | (a) No outcome is defined when a `pending_confirmation` payment is declined. (b) Approver differs: accountant for the cash limit, property manager for back-dating; a payment can trigger both. (c) Reversal is defined from `success` only; a cleared cheque cannot be reversed | (a) Add terminal `rejected` with reason, no number consumed. (b) Require each applicable approval. (c) Allow `cleared` → `reversed` under PAY-07 approval | I5 | Accepted |
| OQ-08 | BR-PAY-01, PAY-02, PAY-09 | BR-PAY-01 says the order is for "the exact open amount"; PAY-02 allows partial payment and PAY-09 can add a convenience fee for the payer, so the order amount differs from the open amount. Tax treatment of the fee is unstated | Order amount = amount chosen by payer (between configured minimum and open amount) plus any payer-borne convenience fee recorded as its own line; PAY-09 stays behind its feature flag until tax treatment is confirmed | I5 | Accepted |
| OQ-09 | BR-BKG-03, BKG-04, section 8 booking machine | A payment arriving after hold expiry must be honoured if the slot is free, but `expired` has no outgoing transition | Allow `expired` → `confirmed` only from the payment-event handler, re-checking the constraint or capacity | I6 | Accepted |
| OQ-10 | BKG-08, AMN-09, section 8 booking machine | Cancel is defined only from `confirmed`. A consumer abandoning a hold, or cancelling a request in `pending_approval`, and a maintenance closure hitting such bookings, have no legal transition | Add `held` → `cancelled` and `pending_approval` → `cancelled` | I3 | Accepted |
| OQ-11 | BKG-04, BKG-12, BR-BKG-05, BR-BIL-08, RCT-03, `invoice.source = booking` | Unstated: when the booking invoice is posted (at hold it burns numbers for abandoned holds; BR-BIL-08 forbids cancelling it once paid), how the deposit is accounted (it is not revenue and should carry no tax), and what the receipt lists as "invoices settled" if the slot is lost | Post the booking invoice only on booking confirmation, settled from the payment; payment for an unplaced booking stays advance credit; deposit held as a separate non-taxable line and released to advance credit or an offline refund | I6 | Accepted |
| OQ-12 | IAM-01, IAM-03, E2E-01, E2E-02, E2E-03, RCT-05, COM-02, section 13 | Exit criteria for I1 to I5 need OTPs, invitations, "residents are notified" and "receipt emailed", but Communications and (per the BRD table) the outbox are delivered in I7 | Outbox and a thin notification port with fake and real adapters land in I0/I1; I1 to I5 tests assert the emitted event and the fake delivery; templates, rules, preferences and delivery log arrive in I7 | I1 | Accepted |
| OQ-13 | IAM-01, IAM-06, section 11 (`/me/...`) | One user identity spans tenants and properties, the tenant comes from the token, and `/me` paths carry no property. Whether `/me/invoices` covers one context or all of a user's contexts is unstated; RLS context is single-tenant | `/me/*` is scoped to the active context in the token (one tenant), with an optional `propertyId` filter; cross-tenant aggregation is not built | I1 | Accepted |
| OQ-14 | ADR-0008, RPT-05, ADM-02, RCT-07 | The owner rule forbids numbers as API parameters. Staff will expect to find an invoice or receipt by typing its number | Not built until ruled. Suggested: a number filter allowed only on authenticated, RLS-guarded staff list endpoints, never on `/me` or public endpoints, never as a path segment | I4, I5 | Accepted |
| OQ-15 | RCT-08 (R1), RCT-06, ADR-0008 | (a) The public page is R1, but tokens must exist on receipts issued in MVP. (b) The page may reveal only number, date, amount and property name, so a cancelled or provisional receipt would verify as if valid | (a) Generate and store the token hash from I5. (b) Owner to decide whether a validity indicator (valid, cancelled, subject to realisation) may be added | I5 (column), R1 (page) | Accepted |
| OQ-16 | ADM-01, ADM-08 (R1), NFR-10, NFR-12, Q-08 | The audit log stores before and after values, is immutable and kept 8 years, while personal data must be erasable on request. The audit schema is fixed in I1 | Classify personal-data fields; store their audit values separately encrypted so they can be made unreadable on erasure without altering audit rows | I1 | Accepted |
| OQ-17 | NFR-11, NFR-13, section 10 integrations | Data residency for third parties is unstated: email provider region, Sentry hosting, Touchbaze Engage hosting, SMS provider. Message bodies and error payloads can carry personal data | India-region email sending; Sentry with scrubbing and no request bodies; confirm Touchbaze and SMS provider regions in writing | I0 (Sentry), I7 | Launch gate |
| OQ-18 | NFR-20, NFR-04, NFR-05, ADR-0009 | USD 300 per month for the first ten properties must cover LKE nodes, managed PostgreSQL with replica and PITR, Redis, object storage, staging and observability | Price the footprint during the pre-I0 gate; if over, defer the replica until I8 and share staging nodes | I0 | Accepted |
| OQ-19 | IAM-01, section 10 integrations, R-04 | SMS is required for OTP in MVP; no provider is named and DLT registration has lead time | Build against the provider interface with a fake; owner to choose the provider and start DLT registration during I1 | Launch (not build) | Launch gate |
| OQ-20 | BR-BKG-06, AMN-05 | "A consumer whose account has dues overdue" is ambiguous when a consumer has several units or is both resident and club member | Evaluate the billable account the booking is made against | I6 | Accepted |
| OQ-21 | BR-ACC-01, section 5, ADR-0004 | Tenant admins and multi-property staff need queries across properties, so property-level RLS cannot always be set. Property scoping for those requests rests on application authorisation | Accept as designed in ADR-0004, with isolation tests per role covering property-to-property access inside one tenant | I1 | Accepted |
| OQ-23 | IAM-04, MEM-05, section 11 `/join-requests` | Consumer bulk import and property-code self-registration need member records (MEM-01) that arrive in I2 | I1 ships staff invitations for consumers; import and self-registration land with I2 | I2 | Accepted |
| OQ-24 | Q-02, ORG-06 | Plan tiers and limits are still open, but ORG-06 needs seeded plans | Seed placeholder plans Starter / Growth / Enterprise with editable limits; real values replace them when Q-02 is answered | Launch | Accepted |
| OQ-25 | ADR-0012, NFR-08 | `identity.session` and `identity.invitation_token` carry a `tenant_id` but are global lookup tables without RLS (they must be readable before a tenant context exists). Isolation relies on the identity repositories; the NFR-08 suite lists them as known global lookups | Accept as designed; revisit if another context ever needs them | — | Accepted |
| OQ-26 | NFR-07, ADR-0013 | Password lockout answers 423 ACCOUNT_LOCKED, which reveals that an account exists once someone has made 10 failed attempts against it. A uniform 401 would hide this but give real users no hint that OTP sign-in still works | Keep 423 (usability); OTP sign-in remains available; review with the security baseline (I8) | I8 | Accepted |
| OQ-27 | IAM-08 | (a) Accepting an invitation for an existing user who has 2FA on does not ask for the authenticator code (the OTP proves possession of the identifier). (b) An OTP sign-in consumes the code before answering MFA_REQUIRED, so the user requests a new code | (a) Add optional `totp` to invitation acceptance in I2; (b) accept | I2 | Accepted |
| OQ-28 | ORG-01, IAM-06 | Tenant status `suspended` exists but nothing enforces it at sign-in, refresh or context switch | Enforce in `resolveActor` and `switchContext` when a suspend endpoint is added (platform console) | I8 | Accepted |
| OQ-29 | Web, ADR-0013 | The web CSP allows inline scripts because Next.js hydration needs them | Move to a nonce-based CSP via middleware before launch | I8 | Accepted |
| OQ-30 | IAM-04, MEM-05, MEM-07, ADR-0006 | Join approval grants CONSUMER access, and member/family invitations are sent, by worker consumers of outbox events rather than inside the request (I2 review B1, M6). An approved or imported resident gets access or their invitation a few seconds later; import answers `invitesQueued` instead of `invitesSent` | Accept: the request records the decision, the worker delivers it (at-least-once, deduplicated) | — | Accepted |
| OQ-31 | PRK-04, BR-PRK-04/05 | A flat whose required attribute (accessible, EV) no free space meets: allot nothing and report the unmet attribute, which blocks confirmation, or allot a plain space and count the gap | Allot nothing; report and block until the flat is excluded or spaces change | — | Accepted |
| OQ-32 | PRK-01, PRK-07 | Tandem pairs now need an explicit `tandemPairKey`; tandem spaces without a key never pair. The bulk generator (PRK-10) does not set keys | Accept; staff set keys on the space; pattern-based keys in the generator if the owner wants them | — | Accepted |
| OQ-33 | PRP-06, PRP-07, section 4 matrix | Occupant names on unit detail and the occupant-name filter now need `member:read` and the members module. No MVP staff role has structure read without member read, so the permission branch is defence in depth | Accept; owner confirmed no MVP staff role sees structure without member read | — | Accepted |
| OQ-34 | IAM-04, MEM-07, NFR-07 | New abuse throttles: join-code misses per user per hour (default 10, 429) and family invitations per unit per day (default 10, 429), plus one pending invitation per unit and contact (409). They are deployment settings, not per-property settings | Accept as deployment settings; no per-user family limit in MVP | — | Accepted |
| OQ-35 | PRK-06 | The CSV allotment import locks every unit of the property for its duration (consistent lock order with draws and swaps), which serialises it against other parking writes on that property | Accept for MVP volumes; revisit under k6 in I8 | I8 | Accepted |
| OQ-36 | IAM-03, IAM-04, launch | Invitations are still delivered by the fake sender (logged, dropped in production). The worker derives the invitation token from the event id under `AUTH_OTP_PEPPER`, which must match on every API and worker instance | Real SMS/email adapter in I7 (Communications); pepper consistency is staging gate PI-15 | I7 | Accepted |
| OQ-37 | AMN-05 | Eligibility names "membership plans", but MVP has no membership-plan entity (subscriptions are later releases) | Store a reserved plan list on the amenity; enforce occupancy types, member-only access and member state (MEM-09) now | I3 | Accepted |
| OQ-38 | BKG-07, BKG-11, section 4 matrix | The matrix has no separate approve action for bookings; approve, reject, check-in, complete and no-show need a permission | Use `booking:update`, so tenant admin, property manager and front desk can act | I3 | Accepted |
| OQ-39 | DoD (UI), I2 | I2 shipped APIs for registry, parking and residency without web screens | Owner ruling: I3 backend invariants and the I3 amenity/booking screens first; I2 registry and residency screens move to I8 unless capacity remains at the end of I3, so I4 is not delayed | I8 | Accepted |
| OQ-40 | AMN-04, BKG-04, I3 scope | Pricing is stored, not charged, in I3. A booking whose quote is non-zero cannot be paid yet | Quote it, refuse creation with 422 `PAID_BOOKING_NOT_AVAILABLE` until I6 | I3 | Accepted |
| OQ-41 | AMN-07, BKG-08 | The BRD gives no default cancellation policy for a new amenity | Default tiers: 100% refund if cancelled 24 h or more before start, 0% after; deposit always refunded in full; refund rounded half-up to the paisa (BR-MNY-02) | I3 | Accepted |
| OQ-42 | AMN-03, BR-BKG-02 | Whether the buffer around a shared-amenity booking counts against capacity | Yes: the blocked range including buffers is used for both exclusive and shared amenities | I3 | Accepted |
| OQ-43 | AMN-03, AMN-06, BKG-01 | Buffers inside a multi-slot booking, and whether a blackout blocks a slot whose buffer (not core time) overlaps it | Internal buffers of a multi-slot booking are blocked; a blackout closes a slot only if it overlaps the slot's own time, not its buffer | I3 | Accepted |
| OQ-44 | BKG-10, section 4 matrix | Who may read and change booking settings | Read with `booking:read` (front desk included); change with `amenity:update` (tenant admin, property manager) | I3 | Accepted |
| OQ-45 | AMN-05, BKG-05, BR-BKG-04 | How booking limits are counted | Weekly-hours cap per member across amenities, by local week Monday–Sunday (split at midnight); per-unit cap counts active bookings across all amenities of the unit | I3 | Accepted |
| OQ-46 | AMN-05, MEM-03 | Unit and occupancy requirements for a booking | A booking names a unit in properties with units (consumer and staff); member-only properties need none; the member's occupancy must be active on the first slot's local date | I3 | Accepted |
| OQ-47 | BKG-08, BKG-07 | Reason rules for cancel and reject | Reason required for staff cancel, property cancel and rejection; optional for consumer cancel | I3 | Accepted |
| OQ-48 | BKG-07, BKG-08, BKG-11 | Actions after a booking has started | Consumer or staff cancel and approve after start are 409 `INVALID_STATE`; a maintenance closure may cancel an in-progress booking; check-in allowed any time before end (early included); complete not time-gated; no-show only after start plus a grace period (default 30 min, stored setting) | I3 | Accepted |
| OQ-49 | AMN-09 | Closure timing and overlap | A closure must start in the future (400); overlap uses the booking's own time, buffers excluded | I3 | Accepted |
| OQ-50 | BKG-08, AMN-09, section 4 matrix | Permissions for cancel and closure | Staff cancel uses `booking:delete`; consumer cancels own bookings only; closure uses `amenity:update` (front desk cannot close an amenity) | I3 | Accepted |
| OQ-51 | BKG-10, COM (I7) | Booking notification recipients and events | Notices go to the booking member only until a published staff-recipient query exists (I7); check-in, completed and no-show send no notification; reminders are created only for confirmed bookings and fire at the first scheduler tick at or after the due time (default up to 60 s late) | I3 | Accepted |
| OQ-52 | BR-BKG-01, BR-BKG-02, BKG-11, CLAUDE.md section 6, ADR-0007 | I3 architect blocker B1: `confirmed → checked_in` takes a booking out of the exclusion constraint, availability, capacity and limits, so the rest of a checked-in booking can be double-booked. CLAUDE.md section 6 lists only `held`, `pending_approval`, `confirmed` | Owner ruling (2026-11-22): `checked_in` blocks its slot like `held`, `pending_approval` and `confirmed` in the exclusion constraint, availability, shared capacity and mode-change guard; forward migration and regression tests; CLAUDE.md section 6 and ADR-0007 amended. Booking limits are split out to OQ-57 (conflict with BR-BKG-04). Closures still cannot cancel a checked-in booking (section 12) | I3 | Accepted |
| OQ-53 | AMN-03, AMN-09 | I3 architect m9: a plain blackout added over existing confirmed bookings leaves them in place | a plain blackout only stops new bookings and lists the affected bookings to staff; cancelling them is done through a maintenance closure (AMN-09), which refunds 100% (the staff list is not built in I3; it is proposed as I4 carry-over) | I3 | Accepted |
| OQ-54 | BKG-08, BR-BKG-05 | I3 architect m11: BRD says property cancellation refunds 100%; unclear whether a staff-initiated cancel is a property cancellation | staff cancel on a member's request uses the policy tiers; staff may mark the cancel as property-initiated (reason required), which refunds 100%. Refunds are 0 in I3 (free bookings); settles before I6 (the property-initiated option is built in I6) | I3, I6 | Accepted |
| OQ-55 | AMN-01, I8 | Removed or never-confirmed amenity photos stay in object storage | keep them in I3; add a storage sweeper for detached and unconfirmed objects in I8 hardening | I3 | Accepted |
| OQ-56 | BKG-08, web | Consumers cannot see the refund before confirming a cancel | leave as is in I3 (refunds are 0 for free bookings); add a refund-preview endpoint with paid bookings in I6 | I3 | Accepted |
| OQ-57 | BR-BKG-04, OQ-52 | The B1 option put to the owner also counted `checked_in` toward booking limits, but BR-BKG-04 says limits count held, pending and confirmed bookings, and BRD section 7 outranks rulings | follow the BRD, so limits do not count `checked_in` (a checked-in member may book again; the occupied slot stays blocked). Counting it needs a BRD amendment | I3 | Accepted |
| OQ-58 | AMN-05 | Contract-tester finding: `eligibility.memberOnly` is stored and returned but has no effect, because every booker is already a member | keep it as a stored field in I3 with no extra check; define its effect (for example, excluding family or non-member guests) before membership plans are built | I3 | Accepted |
| OQ-59 | BKG-10, AMN-01, NFR-07 | Two I3 architect minors cannot be completed properly in I3: m3 (notification send inside the inbox transaction) and m14 (photo type check trusts uploader metadata) | m3 moves to I7 with the message table and real channels (the I3 adapter is a fake that dedupes on key); m14 content sniffing joins the OQ-55 sweeper in I8 hardening | I3 | Accepted |
| OQ-60 | AMN-13, Q-12 | AMN-13 (P1, flagged) is built in the API; the amenity form has no structure-node picker | accept without the screen in I3 and build the picker with the registry screens in I8 (OQ-39) | I3 | Accepted |
| OQ-61 | CLAUDE.md section 4 | Found during I3 (m15): `apps/api` view mappers for tenancy, property-registry and residency import domain packages directly, and no lint rule forbids it. Bookings is fixed | re-export through each application package and add the dependency-cruiser rule as the first slice of I4, before receivables views are written | I4 | Accepted |
| OQ-62 | BR-BIL-08, BIL-10, BIL-12, ADR-0011 | BR-BIL-05 applies advance credit automatically, and BR-BIL-08 forbids cancelling an invoice with any allocation unless the payment is reversed first. An opening advance has no payment to reverse, so a wrong invoice that absorbed credit could never be cancelled in MVP | Credit application counts as an allocation. Add an explicit, audited reversal of the application (reason, `invoice:delete`) that returns the amount to its original lot by a new ledger entry; cancellation is then allowed. Adds credit reversal as a cause of `paid` or `partially_paid` → `posted` in ADR-0011 and CLAUDE.md section 12 | I4 | Accepted |
| OQ-63 | BIL-04, section 8 `fee_plan.cycle` | The cycle is per property in BIL-04 and a field of the fee plan in the data model. Period anchoring and billing in advance or arrears are unstated | The property cycle is authoritative and a plan must match it (mismatch is a preview exception). Periods are anchored on the financial-year start and billed in advance, with a configurable invoice day within the first month of the period | I4 | Accepted |
| OQ-64 | BIL-03, BR-BIL-02, BR-BIL-04, E2E-08 | Assignment targets are unit, node and unit type only, but a property without units bills members. Imported members stay `invited` until they sign in | Add member and property-default-for-members assignment targets, individual first. Bill `invited`, `active` and `suspended` members, never `archived`. A vacant unit is billed to the unit account with no bill-to person and a preview warning | I4 | Accepted |
| OQ-65 | BR-BIL-02, BIL-03, PRP | A unit-type default can live in `unit_type.default_fee_plan_id` (property-registry) or in `fee_plan_assignment` (receivables) | `fee_plan_assignment` is the only authority. The registry column is not read and is dropped in a later contract migration | I4 | Accepted |
| OQ-66 | BR-BIL-03, BIL-05, BIL-06, NFR-02 | Area must be that of the invoice date, but the registry keeps no area history, and a preview or a late post can be on another day | Issue date = the property-local day posting starts, never before the configured invoice date; due = issue + offset. Re-snapshot at post and return 409 `PREVIEW_STALE` if it differs from the preview. Resume keeps the issue date and snapshot | I4 | Accepted |
| OQ-67 | RWA-01, OQ-04, BR-RWA-01/02, ADR-0007 | A change takes effect by date, but invoices or advances created between the request and that date would defeat the OQ-04 guard. A same-day change puts two entities on one issue date | A change takes effect the next property-local day. The guard (no open invoice, advance or unfinished run) is checked at request; until the date, posting returns 409 `ENTITY_CHANGE_PENDING` and the change can be cancelled. A property posting-gate lock is taken before account locks; the series stays last. The first entity may be back-dated | I4, I5 | Accepted |
| OQ-68 | ADM-04, BR-MNY-05 | "Only before first use" may qualify only the next number or all three settings. A start-month change after use would overlap financial years | All three lock after first use: prefix and next number per series row (so a new year's row can be set before its first use), start month per property once any series is used | I4 | Accepted |
| OQ-69 | BR-MNY-05, OQ-01, Q-07 | GST requires an invoice number unique per supplier registration and financial year, at most 16 characters of letters, digits, hyphen and slash. Under OQ-01 two properties with one GSTIN would both issue number 1 | Prefix unique per tax registration, series and financial year within the tenant; the formatted number is validated to the 16-character format. Opening series uses a distinct prefix. Accountant to confirm | I4 | Accepted |
| OQ-70 | BR-MNY-02, BIL-07, Q-07 | "Tax breakdown" does not say how CGST and SGST are split or rounded. RWA maintenance exemption thresholds would make the rate depend on the amount | Round the line tax at the full rate, then CGST = floor(tax / 2) and SGST = remainder; supplies are intra-state at the property. No threshold logic in MVP: the accountant sets each head's rate. An entity without a tax registration cannot post taxed lines (preview exception). Accountant to confirm | I4 | Accepted |
| OQ-71 | BR-MNY-04, BIL-12, OQ-02, section 8 | The balance formula has no term for unallocated advance, OQ-02 turns the opening balance into invoices, and the data model has nowhere to hold credit that has no payment | Balance = unpaid dues, with opening invoices forming the opening-balance term (counted once) and applied credit counting as allocated payment. `advance_balance` is separate and both are ledger-derived. Add tables `advance_credit` and `credit_application` (ADR-0015) | I4, I5 | Accepted |
| OQ-72 | BR-BIL-01, OQ-03 | A cycle change can create a period overlapping one already invoiced. A zero-total invoice would consume a number | Block overlapping non-cancelled recurring periods per account by constraint and report the account as skipped. Never issue a zero-total invoice; list it as an exception | I4 | Accepted |
| OQ-73 | Section 4 matrix, RWA-01, ADM-04 | The matrix has no row for collecting entity, bank details, series or billing settings. A changed bank account is a fraud risk | New `billing_setup` resource: entity writes by tenant admin only; series and billing settings by tenant admin and accountant; read by property manager and auditor too. Posting and approving a run use `invoice:create`; cancel uses `invoice:delete` | I4 | Accepted |
| OQ-74 | BIL-11, OQ-02, BR-BIL-05 | Re-import, partial failure, and an account with both an opening due and an advance are unstated | Dry run first; valid rows load and bad rows are reported. One active opening set per account: cancel or reverse before re-import. An advance is not set off against opening dues and waits for the next posted invoice. Opening dues may be imported for blocked units | I4 | Accepted |
| OQ-75 | BIL-14, BR-BIL-07, BR-BIL-04 | Occupied days mean nothing when vacant units are billed in full; move-out and a move-in after the run are unstated | Move-in only: member accounts, and units when "skip vacant units" is on. All recurring lines are pro-rated. A move-in after posting is picked up by re-running the period, which invoices only that account. No move-out refund | I4 | Accepted |
| OQ-76 | PRK-09, BR-PRK-08, Q-14 | The separate parking charge has no defined rate, and the outcome with the flag off is unstated | One charge head and rate per allotted space per property cycle, default "included in plan". If set to separate while `prk.billing` is off, affected accounts are preview exceptions, never billed without the line | I4 | Accepted |
| OQ-77 | BIL-07, PAY-12, ADR-0008 | Invoices carry a payment link, but payment is I5 and login-free links are R1 | Print a signed-in deep link to the invoice by UUID; the pay action appears on that page in I5 | I4 | Accepted |
| OQ-78 | BR-ACC-02, ADM-08, BR-MNY-03, OQ-16 | A new occupant sees the unit's earlier invoices, which can name the previous occupant. An immutable bill-to name also conflicts with later erasure | Follow BR-ACC-02: every active occupant sees the unit's documents. Documents carry name and unit, never contact details. The bill-to name is encrypted with the ADR-0014 subject key; erasure in R1 shreds it and removes rendered PDFs | I4 | Accepted |
| OQ-79 | ADR-0003, BIL-07, BIL-13, E2E-02 | PDF rendering and the Playwright journey need a Chromium binary, which is a download of roughly 150 MB from the Playwright CDN | Owner approves installing a version-pinned Playwright Chromium locally, in CI and in the worker image | I4 | Accepted |
| OQ-80 | OQ-53, NFR-17, CI | The staff list of bookings affected by a blackout (OQ-53) has no iteration. The oasdiff gate runs only on pull requests, and releases are pushed straight to main, so it has never guarded a release | Add both to I4 slice 0: the list, and the oasdiff gate on pushes to main against the previous release tag | I4 | Accepted |
| OQ-81 | BIL-04, PRK-09, Q-14 | The BRD gives no default invoice day, due-date offset or parking mode, and no limits for them or for the run batch size | Invoice day 1 (allowed 1 to 28); due 15 days later (allowed 0 to 90); batch 100 (allowed 1 to 1,000); parking included in the plan, subject to pilot confirmation under Q-14 | I4 | Accepted |
| OQ-82 | ADM-04, BR-MNY-05, OQ-69, LG-05 | OQ-69 fixes the length and characters of a number but not its format. The first issued number freezes it | `PREFIX/YYYY/NNNNNN`, for example `INV/2627/000001`: prefix of up to 4 characters, two-digit start and end year (`2626` for a January start), 6 digits. After 999,999 in one series and year: 422 `NUMBER_SERIES_EXHAUSTED`. Included under LG-05 | I4 | Accepted |
| OQ-83 | RWA-01, BR-RWA-02, OQ-69 | The default prefixes collide for a second property or a same-year entity change under one GSTIN. The scope of the check for entities without a GSTIN is unstated | A default is the first free of `INV`, `INV2` to `INV9`, `IN10` to `IN99` (same pattern for `OPN`). A prefix entered by the user that clashes stays 409. Entities without a GSTIN share one tenant-wide check | I4 | Accepted |
| OQ-84 | ADM-04, OQ-68 | A new financial year's series only came to exist inside its first posting, so it could never be set before first use as OQ-68 requires | `POST /properties/{propertyId}/number-series` opens the next financial year's series (tenant admin and accountant, Idempotency-Key). If not opened, the first posting creates it with the same prefix, starting at 1 | I4 | Accepted |
| OQ-85 | RWA-01, OQ-73 | RWA-01 does not say which bank fields are masked | The account number is masked to its last four digits. Readers of billing setup see holder name, IFSC and bank name. All bank fields stay encrypted at rest, stored idempotent responses included | I4 | Accepted |
| OQ-86 | RWA-01, OQ-67, OQ-73 | A repeated create call silently schedules a change of collecting entity, and with it of the bank account | A change must name the replaced entity's id and version (`replacesEntityId`). Without them a create is 409 once an entity exists | I4 | Accepted |
| OQ-87 | API-08, CLAUDE.md section 8 | 39 of the 50 GET operations released in `v0.1.0-i3` do not declare `fields`, which API-08 requires on every read | Close it in I8 hardening as an additive, non-breaking change, with a contract test over every GET in the OpenAPI document. New reads from I4 onward comply when built | I8 | Accepted |
| OQ-88 | BIL-03, BR-BIL-02, OQ-64 | With a property default plan for members, a member who is the primary occupant of a billed unit would be billed twice: on the member account and on the unit account | The property default for members bills only members who are not the primary occupant of a unit billed in the same run; such a member is a skipped run item (`MEMBER_IS_OCCUPANT`). An individual member assignment always bills the member. Owner ruling, 2026-11-24 | I4 | Accepted |
| OQ-22 | Section 13 repository layout | The BRD layout has no home for application and infrastructure layers shared by `apps/api` and `apps/worker` | `packages/application/<context>` and `packages/infrastructure/<context>` (ADR-0001, ADR-0003) | I0 | Accepted |

## 4. Staging deployment gate (formerly pre-I0 gate; Akamai Cloud, Mumbai)

Per ruling R-O these checks gate the first staging deployment and I0 staging sign-off, not local I0 work. PI-03 (read replica) is needed by I8 only (ruling R-M).

Items PI-01 to PI-03 are the gate: any failure triggers the AWS Mumbai fallback (ADR-0009). The
rest must be answered before I0 infrastructure work is declared done. Record evidence (date,
service plan, command output summary) against each item.

| ID | Check | Needed for | Status |
|---|---|---|---|
| PI-01 | `btree_gist` extension can be created on managed PostgreSQL 16 | BR-BKG-01 | Open (staging gate) |
| PI-02 | Point-in-time recovery achieves a 15-minute recovery point; a restore is demonstrated | NFR-05 | Open (staging gate) |
| PI-03 | Read replica available in Mumbai | Reporting context, NFR-01 | Open (staging gate) |
| PI-04 | PostgreSQL major version 16 offered; upgrade policy known | Section 10 | Open (staging gate) |
| PI-05 | Role model: non-owner runtime role, `FORCE ROW LEVEL SECURITY` honoured, and either `BYPASSRLS` grantable or role-targeted policies workable for `ps_system` | ADR-0004, NFR-08 | Open (staging gate) |
| PI-06 | Daily backups retained 35 days | NFR-05 | Open (staging gate) |
| PI-07 | Connection pooling in transaction mode (managed or self-run PgBouncer) with transaction-local settings and the chosen driver's prepared-statement mode | ADR-0004 | Open (staging gate) |
| PI-08 | Private networking between LKE and managed PostgreSQL; TLS enforced | NFR-06 | Open (staging gate) |
| PI-09 | Object storage in Mumbai: encryption at rest, signed URLs, lifecycle rules | API-07, NFR-06, NFR-11 | Open (staging gate) |
| PI-10 | Secrets vault and key management option for envelope encryption of gateway credentials | NFR-06, PAY-08 | Open (staging gate) |
| PI-11 | Redis on LKE with persistent volumes and a tested restart and re-relay drill | ADR-0006 | Open (staging gate) |
| PI-12 | Worker node sizing for headless Chromium | RCT-01, RCT-04 | Open (staging gate) |
| PI-13 | Monthly cost of the full footprint against NFR-20 | NFR-20, OQ-18 | Open (staging gate) |
| PI-14 | Stable egress IP if the gateway or Touchbaze Engage require allow-listing | PAY-01, COM-15 | Open (staging gate) |
| PI-15 | `AUTH_OTP_PEPPER` is the same secret on every API and worker deployment (vault-sourced, one value per environment); a worker-sent invitation token verifies on the API | OQ-36, IAM-03, IAM-04 | Open (staging gate) |
| PI-16 | `RECEIVABLES_KEK` is vault-sourced, one value per environment and different from every other key; a deployment without it refuses to start | RWA-01, OQ-85, NFR-06 | Open (staging gate) |
