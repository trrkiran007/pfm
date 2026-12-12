# Track A — Platform baseline for a service-vendor ecosystem

> **Descriptive and non-binding.** Research track, dated **2026-12-13**, branch `i7-communications` (after commit
> `37f6fcb6`). Where this file disagrees with BRD section 7, an ADR or `docs/OPEN_QUESTIONS.md`, those sources win.
> Nothing here changes scope. It reuses the vertical-expansion study (`docs/research/vertical-expansion/`, "VX") and does
> not repeat it. Gap IDs are `VBL-Gnn`.

> **Correction notice (2026-12-13).** Some recommendations here were checked against the code later and
> corrected. Where this file and the [corrections table](../artifacts/README.md#corrections-found-while-writing-the-artifacts) disagree, the corrections table wins:
>
> - **R2-F03 / R2-F04:** the final map has four new contexts (`vendors` with a procurement module, `estate-ops`, `visitors`, `integrations`). `visitors.pass_holder`, not `vendors`, owns the worker person record.

**Study question.** How should PropSquare support the service vendors and providers that consumers (residents, members,
lessees, students, attendants, staff) and operators (property managers, front desk, associations, institutions) rely on.
Examples: ISP, DTH, laundry, milk, flowers, LPG and piped gas, courier, car cleaning, painters, handymen, repair
technicians, packers and movers, tutors, food vendors, domestic help, security agencies and AMC contractors. This track
sets the **platform baseline**: what exists, what constrains, which actor model fits, and how far each engagement
model is from the code. Vendor categories are covered by other tracks.

Legend for verdicts: **F0** fits as is; **F1** configuration or data only; **F2** extend an existing context;
**F3** new context; **F4** integrate or partner (out of product scope).

---

## 1. Scope position today

| Source | What it says about vendors | Evidence |
|---|---|---|
| BRD scope, out of MVP | "Marketplace for third-party home services." | `docs/brd/PropSquare-BRD-v0.0.2.extracted.txt:210` |
| BRD release plan R2 | Helpdesk and complaints, visitor management, **staff and vendor directory** | BRD `:187-188`, `:2751` |
| BRD release plan R3 | Asset and preventive maintenance, **vendor contracts**, access-control and IoT integrations, **public API and webhooks** | BRD `:193-196`, `:2758-2760` |
| BRD 6.16 "Later modules" | "staff attendance and vendor directory (R2)"; access-control integrations (R3), named "so the data model leaves room" | BRD `:1252-1254` |
| BRD out of scope | Hardware integrations (boom barriers, turnstiles, biometrics) | BRD `:209` |
| BRD integrations table | Access control and IoT is R3. Razorpay: "each collecting entity brings its own merchant account. Split settlement through one master account is a later option, after legal advice" | BRD `:2276-2306` |
| Assumption A-05 | The collecting entity collects into its own bank account; "OMHOME never holds customer funds" | BRD `:2828-2832` |
| Q-13 | Legal confirmation that the own-merchant model keeps OMHOME outside payment-aggregator regulation | BRD `:2937-2939`; `docs/OPEN_QUESTIONS.md:31`; launch gate **LG-01** (`:90`) |
| VX study | Vendor directory goes into a proposed `maintenance` context. `vendors` is extracted "only when contracts or AMC arrive". Vendor technicians are global users with expiring per-tenant grants | `vertical-expansion/artifacts/adr-drafts/VX-15-estate-operations-context-map.md:43,56,67`; `VX-17-...md:56-58` |

**Conclusion.** A vendor directory (R2) and vendor contracts (R3) are on the roadmap. A consumer-facing marketplace is
explicitly out of MVP and has no release. Any vendor ecosystem work is post-MVP and needs a BRD amendment
(CLAUDE.md §1.1: "Anything not in the BRD is out of scope").

---

## 2. What exists today that a vendor ecosystem can build on

### 2.1 Identity (global users, fixed roles)

| Fact | Evidence | Vendor implication |
|---|---|---|
| `identity.user` is **global**: no `tenant_id`, unique mobile and email | `infra/db/migrations/0005_identity.sql:11-29` | A vendor owner or worker can be one user across many tenants (IAM-01 "one user identity works across tenants and properties", BRD `:515-517`) |
| Roles are a closed list: 7 system roles, no vendor role | `packages/domain/shared-kernel/src/access/roles.ts:2-10`; DB CHECK `0005_identity.sql:104` | **No vendor or vendor-worker role exists.** Adding one is a migration (widen the CHECK) plus shared-kernel policy change (ADR-0012: "a change to it is reviewed as a policy change") |
| Grants are `role_assignment(tenant_id, user_id, role, property_id)`, loaded per request, never trusted from the token | `0005_identity.sql:100-115`; ADR-0012 "Access policy" | Revocation is immediate. This is the right hook for per-property vendor grants. There is no `expires_at` (VX-17 proposes it) |
| Only TENANT_ADMIN is tenant-wide; every other role is per property | `roles.ts:25-26`; CHECK `0005:111` | A vendor serving 30 properties of one tenant needs 30 grants, or a new tenant-wide vendor role |
| Context switching re-issues a token for one tenant and property | ADR-0013 "Context switching"; OQ-13 (`OPEN_QUESTIONS.md:112`: `/me/*` scoped to the active tenant, no cross-tenant aggregation) | A multi-tenant vendor sees one tenant at a time. This is the right isolation posture, but the UX is a "context picker" |
| Permission resources are a closed list (no vendor, ticket, work order, visitor) | `packages/domain/shared-kernel/src/access/permissions.ts:13-38` | New resources are appended (the established pattern, see comments at `:32-37`) |
| Custom roles are R2 (IAM-11); MFA for staff is IAM-08 (P1 MVP, flag `iam.mfa`) | `roles.ts:1`; ADR-0013 "2FA" | VX-17 makes MFA mandatory for users with grants in 2+ tenants (`VX-17:59-60`) |
| No service accounts or API keys for machines | ADR-0013 (users only); VX-16/VX-17 propose them | An aggregator or vendor system cannot call PropSquare today |

### 2.2 Residency (people tied to a property)

| Fact | Evidence | Vendor implication |
|---|---|---|
| `residency.member` is property-scoped with name, mobile/email, status, optional `user_id` | `0011_residency.sql:10-34` | A member is a **resident or club member**, not a business. There is no member kind |
| Occupancy type is a closed list: `owner`, `tenant_occupant`, `family`, `lessee` | `0011_residency.sql:43` | A kiosk or shop operator fits as a `lessee` of a unit. A milkman, maid or ISP technician does not fit at all |
| Member statuses `invited/active/suspended/archived`; suspended cannot book | `0011:21`; MEM-08 | Reusable state model for a vendor worker's access, but semantics differ |
| Join codes and join requests (self-registration with staff approval) | `0011:75-130`; IAM-05 | The pattern (a property code plus staff approval) is reusable for vendor onboarding requests |
| Published residency queries feed communications audiences | `packages/application/residency/src/public.ts` (163 lines); `docs/iterations/I7.md:110` | A vendor recorded as a member would **land in announcement and defaulter audiences**. This is a strong reason not to model vendors as members |

### 2.3 Property registry (spaces a vendor can occupy)

| Fact | Evidence | Vendor implication |
|---|---|---|
| Unit type kinds `flat`, `parking`, `other` | `0009_property_registry.sql:58` | A kiosk, laundry room, ISP rack room or telecom tower site can be a unit of kind `other` (the BRD glossary already names "kiosk" as a unit, `:374`) |
| Structure nodes with kinds (basement, podium, terrace…) | `0009:38` | A tower on the `terrace` node, a laundry in the `basement` |
| Unit status `occupied/vacant/blocked` | `0009:79` | Enough for a licensed space |

### 2.4 Bookings (time slots on a resource)

| Fact | Evidence | Vendor implication |
|---|---|---|
| `amenity` has `mode exclusive|shared`, `capacity 1..500`, `slot_minutes 15..1440`, buffers, approval mode, eligibility, limits | `0022_bookings.sql:12-40` | A vendor service could be modelled as an amenity: "Car wash bay, 30-minute slots" or "Laundry pickup window, capacity 20". This is a workaround: an amenity is a **property-owned facility**, priced and collected by the property |
| `booking.member_id NOT NULL`; `created_by_kind IN ('consumer','staff')` | `0022:134`, `:152` | Only members book. A vendor cannot be the provider party of a booking. There is no provider or assignee column |
| Exclusion constraint for exclusive amenities; per-amenity lock and sum check for shared | CLAUDE.md §1.10; BR-BKG-01/02 | Proven no-double-booking machinery. Reusable for a vendor's own calendar only if bookings gain a provider dimension (VX-14 discusses inventory and time models) |
| Price rules `free/per_slot/per_hour/per_head` with a charge head | `0022:84-106`; `0091_bookings_price_rule_charge_head.sql` | The fee always becomes a **receivables charge of the property's collecting entity** |
| Paid-booking saga: hold → receivables order on the **collecting entity's** credential → verified webhook → `PaymentSucceeded` → confirm, else advance credit | ADR-0006 `:43-66`; BR-BKG-03 | Money from a "vendor slot" lands with the property's collecting entity, not the vendor. Fine for a **property-run** service (a car wash the RWA operates). Wrong for an independent vendor's service |
| Deposits and refunds of bookings (I6) | `0108_bookings_booking_deposit.sql`, `0101/0102` refunds | Same: property money only |

**Verdict.** Bookings fits "a property-run service with a slot" (F1). It does not fit "a third-party vendor sells a
slot to a resident" without a provider party and a different payee (F2 plus a payment model change).

### 2.5 Receivables (billing and collection)

| Question | Answer | Evidence |
|---|---|---|
| Can PropSquare's customer (the property) **invoice a vendor** for a licence, kiosk or space fee? | **Yes, with limits.** Billable accounts are **a unit XOR a member**. A vendor occupying a kiosk unit (`unit_type.kind='other'`) as a `lessee` member is billable by a fee plan (`fee_plan_assignment.target_type` includes `unit`, `member`). Ad-hoc invoices work for one-off fees | `0030_receivables_ledger.sql:10-33` (`CHECK ((unit_id IS NULL) <> (member_id IS NULL))`); `0033_receivables_plans.sql:110`; `0031:24` (`source IN ('ad_hoc','recurring','opening')`) |
| Can it invoice a vendor **that does not occupy a unit** (a commission, a lead fee, a gate pass fee for a milk vendor)? | **Only by creating a member** for the vendor, which pollutes residency (audiences, member counts, plan limits) and the CONSUMER role | `0030:14-16`; plan limits count members (BRD `:451-453`) |
| A proper **B2B tax invoice** to a GST-registered vendor? | **No.** The invoice snapshots the **seller** entity's legal name and GSTIN only; there is no buyer GSTIN, buyer legal name or place of supply. A licence fee to a registered business is B2B supply | `0031:20-23`; no `recipient_gstin` or equivalent in any migration (grep). VX-11 (tax document model) is the proposed home |
| Can **PropSquare itself** invoice a vendor (platform commission, listing fee)? | **No.** Receivables bills only on behalf of a property's collecting entity. Tenant subscription billing (PropSquare billing its own customers) is R2 and does not exist | BRD `:189-191` (R2 "tenant subscription billing"); `collecting_entity` is per property (`0029:20-46`) |
| Can the property **pay** a vendor (AMC, purchase order)? | **No.** No payables, no payouts, no refund-to-bank. "Full double-entry accounting, expense management" is out of scope | BRD `:206`; VX-10 option C (PropSquare executes payouts) **rejected** (`VX-10:47`) |
| Number series kinds | `invoice`, `opening` (+ `receipt`) only | `0030:77`; VX-10 notes no refund or credit-note series (`VX-10:26`) |

### 2.6 Payments (who receives the money)

| Fact | Evidence |
|---|---|
| **One live Razorpay credential per collecting entity**; provider CHECK `= 'razorpay'`; secrets sealed and write-only | `0046_receivables_gateway_credential.sql:9-45` (`gateway_credential_one_live`); PAY-08 (BRD `:858-864`) |
| One collecting entity live per property at a time (exclusion on date range) | `0029:42-45` (OQ-67) |
| Webhook route keyed by tenant and credential; signature verified with the owning credential; idempotent on gateway payment id | ADR-0016 "Route and body", "Verification and storage"; BR-PAY-01/02 |
| Card data never touches servers; hosted checkout only | BR-PAY-09 (BRD `:1348-1350`); API-07 |

**Can a consumer pay a vendor without PropSquare holding funds?**

- **Today: no product path.** Every gateway order is created on the property collecting entity's credential (ADR-0006
  step 2, BR-RWA-03). A payment to a vendor would settle to the **property**, which would then owe the vendor. That is
  money-out, which PropSquare does not do, and it makes the property (often an RWA) a collector for third parties.
- **Option P1, the vendor's own merchant account (same model as PAY-08).** A vendor gets a "collecting entity" or a
  sibling "payee" with its own Razorpay credential. Funds settle directly to the vendor and never pass through PropSquare
  or the property. This is the A-05 posture extended. It needs a second payee per property (VX-06 collection routes is
  the nearest design: `collection_route` and an entity per route, `VX-06:50-61`). However:
  - a vendor serving 40 properties would register its webhook and keys 40 times, or the credential must become
    vendor-owned and referenced by many tenants, which crosses tenant isolation;
  - receipts and ledgers for vendor sales would sit in the property's receivables, and BR-MNY-05 series would be per
    vendor payee;
  - the vendor's KYC, chargebacks and refunds are the vendor's relationship with Razorpay.
- **Option P2, Razorpay Route (split settlement, linked accounts).** One merchant (the "platform" account) collects and
  Route transfers shares to linked accounts. The BRD calls this "a later option, after legal advice" (`:2280-2282`).
  Razorpay's documentation states that Route is now governed by the RBI's updated Payment Aggregator guidelines of
  September 2025, applies to every business category, and is gated on a minimum turnover; ineligible accounts settle in
  full to the primary account (Razorpay Route docs and FAQ, see Sources). If PropSquare (or OMHOME) owned the master
  account, it would be the merchant of record for vendors' sales. That breaks A-05 and pushes Q-13 from "confirm we are
  outside" to "we are inside". If the **property's** entity owned the master account and vendors were its linked
  accounts, the RWA becomes a marketplace operator. **Do not adopt without counsel**; at minimum it is a new launch
  gate beside LG-01.
- **Option P3, hand-off (deep link or vendor's own payment link).** PropSquare shows the vendor's own pay link or UPI ID
  and records nothing as payment truth. It fits non-negotiable 9 trivially (no payment truth claimed) and keeps Q-13
  unchanged. It loses reconciliation and receipts in PropSquare.

**Recommendation for the baseline:** P3 first; P1 only for property-scoped vendors that need receipts; P2 never without
a written legal opinion and an owner ruling.

### 2.7 Communications (I7, in progress on this branch)

| Fact | Evidence | Vendor implication |
|---|---|---|
| Recipients are `member` or `user` (or a staff audience expanded to users); ids only | `packages/domain/communications/src/recipient.ts:7-10`; `0122_communications_messages.sql:43` | A vendor worker who is a `user` with a grant can receive notices. A vendor organisation cannot (no org recipient) |
| Notification categories are `transactional`, `financial`, `announcement`, `staff` | `packages/domain/communications/src/categories.ts:7-23` | **There is no `promotional` or third-party category.** Vendor offers broadcast to residents would fall under `announcement` (property's own notices, COM-04). Third-party promotional content needs its own category, consent purpose and DLT/WhatsApp template class |
| Channels per property: `in_app`, `email`, `whatsapp` (SMS for OTP only until LG-03) | `0118_communications_preferences.sql:14-16`; OQ-331 | WhatsApp marketing templates differ from utility templates at Meta; Touchbaze templates are per property (`0115:13-30`) |
| WhatsApp consent is recorded per recipient; preferences per (type, channel) | `0118:27-72` | A consent model exists but is per **channel**, not per **purpose** (VX-04 proposes a purpose-scoped consent ledger, `VX-04:43-55`) |
| Other contexts request notices only by an outbox event `<context>.notification.requested.v1`; intake applies policy | ADR-0018 `:23-29`, `:54-70` | A future `vendors` context would emit its own `vendors.notification.requested.v1`; no synchronous call into communications (ADR-0005 `:31`) |
| Announcement audiences: whole property, structure node, unit type, occupancy type, defaulters, individual list | `docs/iterations/I7.md:47` (COM-04) | A "deals and offers" feature can reuse audience resolution, but must not reuse the announcement category (opt-out, quiet hours, BR-COM-05) |
| Metering per tenant (BR-COM-06) | BRD `:1403-1405` | Vendor broadcasts consume the tenant's quota unless metered separately |

### 2.8 Audit, outbox and integrations

| Fact | Evidence | Vendor implication |
|---|---|---|
| `audit.audit_log` is append-only, monthly partitions, `tenant_id` nullable for platform events | `0003_audit.sql:7-31`; ADR-0014 (crypto-shredding of personal data) | Vendor onboarding, document verification and grant changes are auditable as ADM-01 events. Platform-level vendor records would be `tenant_id IS NULL` audit rows |
| Every context has `outbox_event`, `inbox_event`, `idempotency_key`; at-least-once delivery | ADR-0006 `:14-38`; e.g. `0011:157-190`, `0022:219-250` | A new vendor context gets the same plumbing on day one |
| No outbound webhooks, no public API keys, no inbound partner API | BRD R3 "public API and webhooks" (`:195`); VX-16 proposes an `integrations` schema with versioned integration events, SSRF controls and service accounts (`VX-16:59-85`) | Aggregator integrations (Urban Company, Swiggy, Zepto, ISPs) need VX-16 first, or are pure deep links (no API) |
| Module flags per property; `module_code` has no DB CHECK; disabled → 403 `MODULE_DISABLED` | `packages/domain/tenancy/src/modules.ts:6-15`; `0004_tenancy.sql:95-101` | A `vendors` module code is a code list change plus data, the cheapest seam in the codebase |

### 2.9 The earlier study's proposed contexts (VX-15, VX-16, VX-17)

| Proposed context | Vendor content | Status |
|---|---|---|
| `maintenance` (helpdesk, PPM, work orders, technician assignment, SLA, **vendor directory**) | Ticket state machine `open → assigned → in_progress → resolved → closed`; vendor directory inside; rechargeable damage drafts a receivables invoice via event | VX-15 option C, W5, ≈10–12 TI with compliance and visitors (`VX-15:43-60`) |
| `visitors` | Pass `issued → checked_in → checked_out | expired | revoked`, host by UUID, short PII retention | VX-15 `:61-65`. Recurring domestic help and delivery staff are the visitor context's highest-volume users in Indian residential estates, but VX-15 was written for hospitals and schools and does not model recurring workers |
| `compliance` | Permits, certificates, licences with renewal reminders | VX-15 `:49-55`. Vendor documents (police verification, insurance, GST certificate, AMC certificates) fit the same "evidence with validity range" pattern |
| `integrations` | Outbound webhooks and service accounts | VX-16 (W4) |
| identity changes | Roles as data, `expires_at` on grants, platform-level suspend, MFA for 2+ tenants | VX-17 (`:49-60`); security model T17 (`security-privacy-model.md:71`, `:364-369`) |

VX-15 states `vendors` is "extracted only when contracts or AMC arrive" (`VX-15:43`). This study's scope (directory,
gate access, work orders, subscriptions, offers, space licences, marketplace) is wider than VX-15 assumed and argues
for a `vendors` context **from the start** (see §5, VBL-G01).

---

## 3. Hard constraints that shape any vendor feature

| # | Constraint | Source | Effect on vendor design |
|---|---|---|---|
| C1 | **Never hold customer funds**; each collecting entity uses its own merchant account | A-05 (BRD `:2828-2832`); PAY-08; Q-13 / LG-01 | No PropSquare wallet, no PropSquare master account for vendor sales, no escrow, no payouts. Route only after counsel |
| C2 | **Payment truth only from the gateway** (signature-verified webhook or server-to-server) | NN 9; BR-PAY-01/02; ADR-0016 | Vendor-collected payments (cash to the milkman, vendor's own UPI) are never "paid" in PropSquare. At most "reported by resident" or "reported by vendor", clearly labelled |
| C3 | **Payout truth is undefined** | VX-10 D13 / OQC-10 (`VX-10:11-13`) | Paying AMC vendors (B2B) cannot be built until an owner ruling defines what confirms an outflow. Payables are also out of BRD scope (`:206`) |
| C4 | **Tenant isolation** (RLS on every tenant table, 404 for others' records, cross-tenant test fails the build) | NN 3; NFR-08; ADR-0004; ADR-0012 | A vendor serving many tenants cannot have one shared tenant-owned row. Either a global platform row (no tenant data in it) or a per-tenant copy. Platform scope is SELECT-only on a short allow-list (ADR-0012 "RLS scopes"); adding a platform-wide vendor registry widens that allow-list and needs an ADR |
| C5 | **No cross-context writes; no cross-schema FKs; events for reactions; one-hop sync queries** | ADR-0005 `:14-32`; CLAUDE.md §5 | A vendor context references units, members, bookings and invoices by UUID only. A work order that recharges a resident emits an event; receivables drafts the invoice (VX-15 pattern) |
| C6 | **Configuration is data** | NN 12 | Vendor categories, required documents, gate rules, offer approval, commission rates are stored settings with defaults, never per-organisation-type code |
| C7 | **DPDP** (Q-08, LG-04 open) | `OPEN_QUESTIONS.md:93` | Domestic help and drivers are individuals: police verification, Aadhaar, photos are sensitive. Minimise (store verification status and expiry, not the ID number), purpose-scoped consent, short retention for gate logs. Never Aadhaar numbers (also UIDAI rules). Crypto-shredding applies (ADR-0014) |
| C8 | **No PII in logs, traces, events** | CLAUDE.md §10; ADR-0018 (ids only) | Vendor events carry ids only |
| C9 | **Hardware out of scope** (turnstiles, boom barriers, biometrics) | BRD `:209`; R3 access control | Gate attendance for workers must be app- or QR-based at the front desk until R3 |
| C10 | **Marketplace out of MVP; only BRD-tagged work is built** | BRD `:210`; CLAUDE.md §1.1 | Every item below is a candidate for a BRD amendment, not a build item |
| C11 | **Sequential numbers are never identifiers; UUID v7 ids; signed URLs for files** | NN 8; ADR-0008; API-07 | Vendor documents use UUID storage keys and short-lived signed links |
| C12 | **Authorisation in use cases, not controllers; grants loaded per request** | ADR-0012; CLAUDE.md §4 | Vendor permissions are catalogue entries evaluated in application code |
| C13 | **Consent and marketing rules** (BR-COM-01, BR-COM-05; TRAI DLT for SMS; Meta template categories) | BRD `:1392-1405`; LG-03 | Third-party offers are promotional: opt-in, quiet hours, opt-out, separate quota |

---

## 4. Candidate vendor actor models

### 4.1 Options

| | (a) Platform-level global vendor organisation | (b) Tenant-scoped vendor record | (c) Property-scoped approved vendor |
|---|---|---|---|
| Shape | `vendor_org` row with no `tenant_id` (like `identity.user`); tenants "engage" it | `vendors.vendor(tenant_id, …)`; usable at any of the tenant's properties | `vendors.vendor(tenant_id, property_id, …)` |
| Who creates it | The vendor self-registers, or PropSquare ops | Tenant admin or property manager | Property manager or association |
| RLS | Global table. Must be **readable across tenants** → needs a new platform-readable policy or a public directory table with no tenant data; ADR-0012 allows platform scope SELECT only on a fixed list | Standard tenant policy. Fits RLS today | Standard tenant + property policy. Fits RLS today |
| Isolation risk | High: ratings, engagement counts or "also works at X" leak tenant facts across tenants. Engagement rows **must** be tenant-scoped; the global row holds only public business facts | Low | Lowest |
| Identity fit | Mirrors `identity.user` (global). Owner and workers are global users | Vendor workers are global users with per-property grants | Same |
| Verification | Done once (GST, PAN, business KYC) and reused: efficient | Repeated per tenant | Repeated per property |
| Data ownership under DPDP | PropSquare becomes **data fiduciary** for vendor master data (not a processor for the tenant): counsel needed (security model notes the same open point for multi-tenant users, `security-privacy-model.md:34`) | Tenant is fiduciary; PropSquare processor (today's posture) | Same as (b) |
| Commercial fit | Needed for a marketplace, platform commission, aggregator deals | Fits management companies with a panel of approved contractors | Fits RWAs approving local vendors (milkman, maid agency) |
| Scope fit | Out of scope (marketplace, BRD `:210`) | R2 "vendor directory" | R2 "vendor directory" |

### 4.2 Recommended model: hybrid, built in two steps

1. **Now (post-MVP, R2 directory): (b) tenant-scoped vendor with property-scoped "approval" rows (c).**
   - `vendors.vendor` (tenant): business name, category codes (platform lookup, VX-02 pattern), GSTIN optional,
     status, documents.
   - `vendors.property_vendor` (tenant + property): approval state, allowed services, gate rules, validity.
   - `vendors.vendor_worker` (tenant + optional property): person record with verification status and expiry, optional
     `user_id`. Many domestic workers will never sign in.
   - Identity: a new `VENDOR_ADMIN` and `VENDOR_WORKER` role (or VX-17 custom roles), per property, grants **with
     `expires_at`**, MFA if grants in 2+ tenants (VX-17 §3–4).
   - Fits RLS and ADR-0012 without new platform scope.
2. **Only if a marketplace is ever approved: add (a) as a thin global "vendor identity" layer.** A global
   `vendor_profile` holds only public business facts and verification badges; each tenant's `vendors.vendor` row may
   **link** to it by UUID. Engagements, ratings, prices and documents stay tenant-scoped. Platform aggregation is
   counts only, never cross-tenant ratings without explicit design.

### 4.3 Vendor worker identities

- **Sign-in workers** (technicians, security supervisors): global `identity.user` plus vendor grants. Reuses OTP login,
  sessions, devices, context switching (ADR-0013).
- **Non-sign-in workers** (maids, drivers, milk delivery): a `vendor_worker` record and a gate pass (QR or code) only. No
  user account. Daily attendance is recorded by front desk (`FRONT_DESK` role).
- **Resident-employed help** (a maid hired by a flat, not by an agency): the "vendor" is the resident's household. This is
  a visitor or regular-pass problem (`visitors` context), not a vendor-org problem. Do not force it into the vendor
  model.

---

## 5. Engagement-model taxonomy and fit

| # | Engagement model | Example | Nearest existing machinery | Verdict | Notes |
|---|---|---|---|---|---|
| E1 | Directory / listing (contacts, categories, hours) | Plumber, ISP helpline, LPG agency | None. Amenity or announcement are workarounds | **F3** (new `vendors` context, or inside VX-15 `maintenance`) | R2 "vendor directory" (BRD `:188`). Smallest useful slice |
| E2 | Approved-vendor list with documents and verification | Police-verified maid agency, insured electrician | Upload signing (API-07, `infrastructure/platform` signer, OQ-134); VX-15 `compliance` pattern | **F3** | Store verification status + expiry, not ID numbers (C7). Reminders by outbox to communications |
| E3 | Gate access and attendance for recurring workers | Maid, driver, milkman, newspaper | Nothing. `visitors` proposed in VX-15 | **F3** (`visitors` context) | Highest daily volume in Indian estates. QR/app first; hardware is R3 (C9). Short PII retention |
| E4 | Service requests / work orders assigned to vendors | Leak in flat 1204 → plumber | Nothing. VX-15 `maintenance` ticket machine | **F3** | Helpdesk is R2. Assignment to vendor worker with grant; recharge via event to receivables (draft only) |
| E5 | Slot booking of a vendor service | Car wash, salon visit, tutor session | `bookings` amenity, slots, capacity, saga | **F1** if property-run and property-collected; **F2** for a third-party provider (provider party on booking; payee ≠ collecting entity) | `booking.member_id NOT NULL`, no provider column (`0022:134`) |
| E6 | Subscriptions (daily milk, newspaper, laundry plan) | Daily 1 L milk, monthly bill | Receivables fee plans bill **for the property**; no vendor payee | **F4** (vendor's own app or aggregator) or **F3 + P1** | Building vendor subscriptions = vendor billing on PropSquare = marketplace |
| E7 | Ordering / catalogue | Flowers, food vendor menu, groceries | None | **F4** | Inventory, fulfilment, returns. Out of product identity |
| E8 | Marketplace with consumer → vendor payment | Book & pay a painter in app | None; payment model forbids routing via property | **F4**, or F3 + legal gate | C1, C2, Q-13. Route needs counsel and RBI PA eligibility (Sept 2025 guidelines per Razorpay) |
| E9 | B2B vendor contracts, AMC, POs paid by management | Lift AMC, DG AMC, security agency | Nothing. Payables out of scope (`:206`); payout truth open (VX-10 D13) | **F3** for contract register and renewal reminders; **F4** for paying (accounting export R2: Tally/Zoho) | Contracts are R3 (`:193`). Payment stays in the customer's bank/accounting |
| E10 | Space licensing to vendors billed by the property | Kiosk, laundry room, ISP rack, telecom tower | Unit `kind='other'` + `lessee` occupancy + fee plan / ad-hoc invoice | **F1** today for basic billing; **F2** for B2B GST invoice (buyer GSTIN, place of supply) and licence term | Works now with workarounds: vendor must be a member (pollutes audiences). VX-05 payer model and VX-11 tax documents are the clean path |
| E11 | Commission / lead fees billed to vendors | Property charges vendor 5% or ₹500/lead | Ad-hoc invoice to a member account | **F2** (needs vendor as billable party) if billed by the property; **F4 / out of scope** if billed by PropSquare (no platform billing, R2 subscription billing only) | Commission computed on vendor sales requires seeing vendor sales: only with E8 |
| E12 | Ratings and reviews | Rate the plumber | None | **F3** inside `vendors` | Defamation and moderation risk; keep tenant-scoped; never cross-tenant (C4) |
| E13 | Deals / offers broadcast | Laundry 20% off for Green Meadows | COM-04 announcements, audiences | **F2** (communications: `promotional` category, purpose consent, separate quota, approval) | Must not reuse `announcement` category (`categories.ts:7`); BR-COM-05 opt-out; VX-04 consent ledger |
| E14 | Integration with aggregators (deep links, APIs) | Open Urban Company / ISP portal; ISP outage feed | None; VX-16 integrations proposed | **F1** for deep links (configured URL list per property); **F4** for API integrations, requiring VX-16 + VX-17 service accounts | Deep links claim no payment truth: compatible with C1/C2 |

---

## 6. Capability summary

| Capability | Exists? | Evidence | Verdict |
|---|---|---|---|
| Vendor worker as a signed-in user | Partly (global user exists; no role) | `0005:11-29`, `roles.ts:2-10` | F2 (identity) |
| Vendor organisation entity | No | — | F3 |
| Per-property approval with expiry | No (`role_assignment` has no `expires_at`) | `0005:100-111` | F2 (identity) + F3 |
| Vendor documents with validity | No; upload signer exists | OQ-134 | F3 |
| Gate pass / attendance | No | VX-15 `visitors` | F3 |
| Work orders | No | VX-15 `maintenance` | F3 |
| Property-run service slots | Yes | `0022` amenity + saga | F1 |
| Third-party provider slots | No provider party | `0022:134,152` | F2 |
| Bill a kiosk / space licensee | Yes (as unit + lessee member) | `0009:58`, `0011:43`, `0030:14-16` | F1 |
| B2B tax invoice to a vendor | No buyer GSTIN | `0031:20-23` | F2 (VX-11) |
| Bill a non-occupant vendor | Only as a fake member | `0030:16` | F2 (VX-05 payer model) |
| PropSquare bills vendors (commission) | No | BRD `:189-191` | F4 / out of scope |
| Consumer pays vendor directly through PropSquare | No | ADR-0006 step 2; `0046:40-43` | F4 or F3 + legal gate |
| Property pays vendor | No | BRD `:206`; VX-10 | F4 (accounting export) |
| Vendor notifications | Yes for vendor workers who are users | `recipient.ts:7-10` | F0/F1 |
| Promotional offers to residents | No category, no purpose consent | `categories.ts:7` | F2 |
| Audit of vendor actions | Yes (pattern) | `0003:7-31`; ADR-0014 | F0 |
| Outbox/inbox for a new context | Yes (pattern) | ADR-0006 | F0 |
| Module flag for a vendors module | Yes (code list) | `modules.ts:6-15` | F1 |
| Outbound webhooks / partner API | No | VX-16 | F3 (W4) |

---

## 7. Gap register

| ID | Gap | Verdict | Sev | Effort | Roadmap overlap | Dependencies |
|---|---|---|---|---|---|---|
| VBL-G01 | No vendor organisation, category, approval or worker record anywhere. Recommend a dedicated `vendors` context (tenant record + property approval + worker), not a sub-module of `maintenance`, because directory, gate, offers and licences all use it | F3 | H | L | R2 vendor directory (BRD `:188`); VX-15 option C puts it in `maintenance` | ADR (new context, ADR-0002); module code; BRD amendment |
| VBL-G02 | No vendor roles; role list closed in code and DB CHECK | F2 | H | M | IAM-11 custom roles (R2); VX-17 | VX-17 roles-as-data or a CHECK widening; shared-kernel policy review |
| VBL-G03 | Grants never expire; no platform-level suspend for a multi-tenant vendor user | F2 | H | M | VX-17 §3 | Expiry sweeper (injected clock); audit |
| VBL-G04 | MFA not mandatory for users with grants in 2+ tenants (T17) | F2 | M | S | IAM-08 (P1 MVP); VX-17 §4 | IAM-08 shipped |
| VBL-G05 | No gate pass / attendance for recurring workers (maids, drivers, milk) | F3 | H | L | R2 visitor management; VX-15 `visitors` | VBL-G01 for agency-linked workers; DPDP counsel (LG-04) |
| VBL-G06 | No vendor document verification with validity and reminders | F3 | M | M | VX-15 `compliance` pattern | Signed uploads (exists); retention per class (Q-09) |
| VBL-G07 | No work orders assignable to vendor workers | F3 | M | XL | R2 helpdesk; R3 PPM; VX-15 `maintenance` | VBL-G01, G02 |
| VBL-G08 | Bookings has no provider party; payee is always the property's collecting entity | F2 | M | M | VX-14 inventory/time models | Payment model decision (G10) |
| VBL-G09 | A billable party is unit XOR member; vendors without a unit must be faked as members (pollutes audiences, plan limits) | F2 | M | M | VX-05 payer model / billing profile | Receivables migration (expand/contract) |
| VBL-G10 | No payee other than the property's single collecting entity; consumer → vendor payment impossible without holding funds | F4 (or F3 + legal) | H | XL | VX-06 collection routes; BRD "split settlement later, after legal advice" (`:2280`) | Q-13/LG-01 extended; RBI PA guidelines (Sept 2025, via Razorpay docs); owner ruling |
| VBL-G11 | No B2B invoice fields (buyer legal name, GSTIN, place of supply) for licence fees to vendors | F2 | M | M | VX-11 tax document model; LG-05 | CA confirmation (LG-05) |
| VBL-G12 | PropSquare cannot bill vendors itself (commission, listing) | F4 / out of scope | L | L | R2 tenant subscription billing | Business-model decision; would make PropSquare a seller with its own GST invoicing |
| VBL-G13 | No payables, AMC contracts, POs, payouts | F3 (register) / F4 (pay) | M | L | R3 vendor contracts; R2 accounting export; VX-10 D13 | Payout truth ruling (OQC-10) |
| VBL-G14 | No `promotional` notification category, purpose-scoped consent or separate quota for third-party offers | F2 | M | M | COM-04 announcements; VX-04 consent ledger | LG-04 DPDP; LG-03 DLT; Meta marketing templates |
| VBL-G15 | No organisation-level recipient (a vendor org cannot receive a notice; only its users) | F2 | L | S | ADR-0018 recipient kinds | VBL-G01 |
| VBL-G16 | No ratings and reviews; moderation and defamation exposure | F3 | L | M | none | VBL-G01; moderation policy |
| VBL-G17 | No outbound webhooks or service accounts for aggregator/vendor-system integration | F3 | M | L | R3 public API; VX-16; VX-17 service accounts | Pen test; SSRF controls |
| VBL-G18 | No configured deep-link directory (vendor apps, ISP portals) | F1 | L | S | none | VBL-G01 or a property setting |
| VBL-G19 | DPDP role for platform-level vendor data (if model (a)) undetermined | — (legal) | H for (a), L for (b)/(c) | S | security model §2 note (`security-privacy-model.md:34`) | Counsel (LG-04) |
| VBL-G20 | Platform scope is SELECT-only on a fixed list; a global vendor registry needs a new readable surface | F2 (platform) | M (only for model (a)) | M | ADR-0012 | New ADR; isolation tests |
| VBL-G21 | No reported-payment record for vendor-collected money (cash or vendor UPI) distinct from payment truth | F2 | L | S | none | Must never post to the ledger (C2) |

---

## 8. Top seams (cheapest places to build)

1. **Module flags and code lists** (`modules.ts:6-15`; `module_code` has no CHECK, `0004:98`): a `vendors` (and `visitors`)
   module is configuration plus a new schema.
2. **Context template** (schema, RLS ENABLE+FORCE, outbox/inbox/idempotency, `public.ts`): copy of any I2–I7 context;
   VX-15 already specifies it for `maintenance`, `visitors`, `compliance`.
3. **Global identity plus per-property grants** (`0005:11-29`, `:100-115`; ADR-0012 per-request grants): vendor workers
   who sign in need only a role and expiry, not a new identity model.
4. **Space licensing via units** (`unit_type.kind='other'`, `lessee` occupancy, fee plans): kiosks, laundry rooms,
   ISP rack rooms and towers can be billed today.
5. **Property-run services as amenities** (slots, capacity, paid saga): car wash bay, in-house laundry.
6. **Notification request event** (ADR-0018): any new context can notify vendor users and residents without touching
   communications internals.
7. **Signed upload/download** (API-07, platform signer): vendor documents.

## 9. Top blockers

1. **Payment model (C1, Q-13/LG-01).** Consumer → vendor payment through PropSquare is incompatible with A-05 unless each
   vendor brings its own merchant account; Route is now explicitly PA-regulated and turnover-gated. Owner ruling plus
   counsel before any marketplace payment.
2. **Scope (BRD `:210`).** Marketplace is out of MVP and unscheduled; directory R2, contracts R3. Needs a BRD amendment.
3. **Payout truth (VX-10 D13)** blocks anything where the property pays vendors.
4. **Identity model changes (VX-17)**: roles as data, grant expiry, MFA for multi-tenant users: prerequisite for any
   vendor sign-in.
5. **DPDP (LG-04)** for domestic workers' verification data and for any platform-level vendor registry.
6. **Billable party (VX-05) and B2B tax documents (VX-11)** for clean vendor invoicing.

## 10. Recommended actor model (summary)

Tenant-scoped vendor (b) with property-scoped approval rows (c), workers as global users only when they sign in,
otherwise pass-only records; grants with expiry and MFA for multi-tenant users. Defer a global vendor profile (a) until a
marketplace is approved and counsel has ruled on data role and payments; even then, keep engagements, documents,
ratings and prices tenant-scoped and link to the global profile by UUID only.

---

### Sources

- Razorpay Route documentation: <https://razorpay.com/docs/payments/route/>
- Razorpay Route FAQs (RBI PA guidelines September 2025, eligibility): <https://razorpay.com/docs/payments/route/faqs>
- Razorpay linked accounts: <https://razorpay.com/docs/payments/route/linked-account.md>

The RBI circular itself was not read for this track; turnover thresholds and scope must be confirmed with counsel or
Razorpay before any decision.
