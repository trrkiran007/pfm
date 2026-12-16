# Track A — Platform extensibility baseline

> **Status: descriptive, non-binding research.** Dated 2026-12-13, read from branch `i7-communications` (I0–I6 built,
> I7 at slice 4 fix pass). It records what the existing design and code can flex to and where they hard-code
> residential/club assumptions. It decides nothing: BRD section 7, the ADRs and `docs/OPEN_QUESTIONS.md` stay binding.
> Any change suggested by this track needs a BRD revision, an ADR or an owner ruling first.
>
> Paths are repository-relative. `file:N` is a line number on this branch. "Data" = stored row/JSON a tenant or
> platform admin can change at runtime; "migration" = SQL `CHECK`/constraint (changing it is a forward-only migration);
> "code" = TypeScript union/constant (changing it is a release, plus an OpenAPI change gated by oasdiff).

## 0. Method and sources

Read: `CLAUDE.md`; `docs/brd/PropSquare-BRD-v0.0.2.extracted.txt` (sections 2–9, 14); `docs/adr/README.md`, ADR-0002,
-0014, -0015, -0018; `docs/architecture/02-actors-entities-and-modules.md`, `04-bigger-picture-readiness-and-gaps.md`;
`docs/OPEN_QUESTIONS.md` (OQ-46, -63, -64, -70, -325); `docs/iterations/I7.md`. Verified against
`packages/domain/*`, `packages/application/*`, `infra/db/migrations/0001–0125`, `packages/contracts/src/v1/*`,
`apps/api/src/modules/*` (32 controllers/views; generated OpenAPI has 213 paths).

"Institutional campus" below means a generic customer such as a multi-speciality hospital campus, a doctor's office
chain, a school/college/university, a coaching centre or a hostel operator, viewed **only** as a facility-management,
fee-collection, booking and communications customer (not clinical or academic systems).

---

## 1. Extensibility inventory

Legend for "Config kind": **D** data (runtime), **J** JSON inside a row (data, but shape validated in code),
**M** migration `CHECK`, **C** code constant/union, **—** not present.

### 1.1 Tenancy, templates, modules, terminology, settings

| Mechanism | What it supports today | Config kind | Evidence | Extension seam |
|---|---|---|---|---|
| Organisation-type template (`property_template`) | Named, versioned bundle: `modules`, `hasUnits`, `billingBasis`, `structureLevels`, `unitTypes`, `defaultChargeHeads`, `amenityCategories`, `terminology`, `notificationTypes`, `defaultRoles`. Seeded rows only: `RESIDENTIAL_COMMUNITY`, `CLUBHOUSE_GYM` (v1). Copied into `property.settings` at creation (ORG-03) | Rows are **D** (platform-seeded by migration; `ps_app` has no write grant), but the **code list** gates them | `infra/db/migrations/0004_tenancy.sql:17-26` (`release IN ('MVP','R1')` at :22); `0006_tenancy_reference_data.sql:23-54`; `packages/domain/tenancy/src/template.ts:10-20` (`TemplateCodes` incl. R1 `COMMERCIAL_BUILDING`, `PUBLIC_MALL`, `ENTERTAINMENT_VENUE`; `MvpTemplateCodes` = the two MVP codes); `property.ts:67` rejects any template not in `MvpTemplateCodes`; contract `packages/contracts/src/v1/resources.ts:290` `templateCode: z.enum(['RESIDENTIAL_COMMUNITY','CLUBHOUSE_GYM'])` | Add a template = migration row **plus** code change to `TemplateCodes`/`MvpTemplateCodes` **plus** contract enum (oasdiff). The template *content* is data-shaped and generic enough for "Hospital campus", "School", "Hostel" bundles. Not yet "configuration is data" end to end |
| Template → live behaviour coupling | `hasUnits` and `defaultChargeHeads` are **re-read from the current template by `property.type`**, not from the property's copied settings | **C** | `packages/application/tenancy/src/queries.ts:47,55` (`hasUnits.get(p.type)`), `:70-73` (`defaultChargeHeads` from template) | A property cannot switch between unit-billed and member-billed after creation, and a mixed campus (units *and* unit-less members in one property) has no flag. Seam: read `hasUnits` from `property.settings` (already copied) |
| `billingBasis` | Union `per_unit` \| `per_member` \| `per_unit_area` \| `per_booking` stored in template JSON | **C** (type) / **J** | `template.ts:22` | Informational only: no code path reads `billingBasis` (grep finds only the type and seed). Real billing behaviour comes from fee-plan lines (1.4) |
| Property modules (ORG-04) | 8 fixed codes: `structure`, `parking`, `members`, `amenities`, `booking`, `billing`, `communications`, `reports`; dependencies `parking→structure`, `booking→amenities`. Disabled → 403 `MODULE_DISABLED` | Row per property is **D**; module list is **C** | `packages/domain/tenancy/src/modules.ts:6-25`; table `0004_tenancy.sql:95-102`; enforced in `packages/application/{residency,bookings,receivables}/src/*access*.ts` | A new bounded context (helpdesk, visitor, assets) needs one appended code. Mechanism is generic and cheap to extend |
| Feature flags (Q-12, ADM-05) | Platform default + tenant override; 14 keys (`org.terminology`, `iam.mfa`, `prk.*`, `mem.family_invites`, `amn.structure_link`, `bkg.attendance`, `bil.pro_rata`, `pay.*`, `rct.duplicate_reprint`, `bkg.deposit_release`, `com.quiet_hours`) | Values **D**; key list **C** | `packages/domain/tenancy/src/feature-flags.ts:5-47`; `0004_tenancy.sql:123-130` | Tenant-level only (not per property). Fine for P1 slices; vertical-specific behaviour should not be modelled as flags (CLAUDE.md §1.12 forbids code branches per organisation type) |
| Terminology dictionary (ORG-05) | 14 fixed keys: `unit(s)`, `member(s)`, `resident`, `amenity/amenities`, `maintenance`, `booking`, `structure.phase/block/tower/floor/zone`; labels 1–40 chars; used by UI and merge field `term.unit` | Labels **D/J** (`property.terminology`); key set **C** | `packages/domain/tenancy/src/terminology.ts:7-29`; `0004_tenancy.sql:81`; `packages/domain/communications/src/merge-fields.ts:24` | Re-labelling works ("Flat"→"Room"/"Bed", "Resident"→"Student"/"Patient", "Maintenance"→"Tuition fee"). Missing keys for `invoice`, `fee plan`, `charge head`, `occupancy type` labels, `guardian`, `structure.wing/sector/building`. Adding keys is an append to a code list |
| Settings as data | Per context, typed columns not a generic bag: `receivables.property_billing` (cycle, invoice day, due offset, skip vacant, round-off, run mode, batch size, pro-rata, parking included, FY start month, + I5 payment settings), `bookings` settings (reminder offsets, grace, hold minutes), `residency.property_setting` (one key `family_invites_require_approval`), `communications.property_channel_setting` | **D** per column, shape **M** | `0029_receivables_foundation.sql:52-76`; `packages/domain/bookings/src/settings.ts:8-14`; `0011_residency.sql:67`; `0118_communications_preferences.sql:10-25` | Good: every "configurable" BRD value is a stored setting with the BRD default. Adding a vertical setting = migration + domain validation. No generic custom-settings store |
| Plans and limits (ORG-06) | `properties`, `units`, `members`, `staffUsers`, `monthlyNotifications`; placeholder tiers Starter (2/500/750/10/10k), Growth (10/5,000/7,500/50/100k), Enterprise (unlimited) | **D** (`plan.limits` JSON); limit kinds **C** | `0006_tenancy_reference_data.sql:10-19`; `packages/domain/tenancy/src/plan.ts:4-10,57` | Limit kinds are residential-shaped (units/members). A campus pricing metric (beds, students, admissions) would need a new limit kind |
| Tenant → property hierarchy | Two levels only: tenant (isolation root) → property. No region/campus-group/brand level | **M** | `0004_tenancy.sql:37-92`; role `TENANT_ADMIN` is tenant-wide, every other role per property (`roles.ts:26`) | A university with many campuses, or a hospital group with many clinics, maps to one tenant with N properties. No intermediate "cluster" scope for a regional manager except assigning each property individually |
| Archive | `active → archived` one-way | **C** | `packages/domain/tenancy/src/property.ts:25-28` | Fits seasonal sites poorly (coaching batch centres open/close); no "suspended" property state |

### 1.2 Property structure, units and parking

| Mechanism | What it supports today | Config kind | Evidence | Extension seam |
|---|---|---|---|---|
| Structure depth | 0–6 named levels per property, any number of nodes per level, materialised `path`, optional `area_x100` rolling up (PRP-09, PRP-12) | Level names **D**; depth **M**+**C** | `0009_property_registry.sql:15-49` (`level BETWEEN 1 AND 6` at :19, :34); `packages/domain/property-registry/src/structure.ts:5` `MAX_DEPTH = 6` | Six generic levels cover Campus › Block › Wing › Floor › Ward/Department › Room. Level names are free text. Good fit |
| Node kind (PRP-11) | `basement`, `podium`, `residential_floor`, `amenity_floor`, `refuge_floor`, `terrace`, `other`; kind drives rule "basement holds parking only"; default kind inferred from floor sort index | **M** + **C** | `0009_property_registry.sql:38`; `structure.ts:7-16,140-141,204-206` | Residential vocabulary. `other` is the escape hatch; no `ward`, `ot_block`, `classroom_block`, `lab`, `hostel_block`, `academic`, `clinical`, `utility` kinds. Kinds carry behaviour, so adding one is code + migration |
| Floor label | Sort index + display label parsed as `B<n>`, `G` or integer (PRP-10) | **C** | `structure.ts:53` | Only floor-shaped nodes get ordering; "LG", "UG", "Mezzanine" need the integer form |
| Bulk generation (PRP-13) | Pattern-based floors × units, preview, ≤5,000 per batch | **C** | `packages/domain/property-registry/src/numbering.ts:6` `MAX_BATCH = 5000` | Works for beds/rooms/lockers; pattern is generic |
| Unit type (PRP-03) | Free-text name per property (unique), `kind` in `flat`/`parking`/`other`, optional `default_fee_plan_id` | Name **D**; kind **M**+**C** | `0009_property_registry.sql:53-67` (kind :58); `packages/domain/property-registry/src/units.ts:5`; contract `registry.ts:28` `UnitKindSchema` | Names like "Private room", "Twin-sharing bed", "Consulting room", "Lab", "Shop" are free. `kind` is the behaviour switch: `flat` = draw-eligible and the only kind a parking draw serves (`packages/application/property-registry/src/registry-service.ts:1610`) |
| Unit | Code (≤40, unique per property), node, area (`sqft`/`sqm`), `bedrooms` 0–10, status `occupied`/`vacant`/`blocked`, ≤10 custom attributes (JSON), `parent_unit_id` | Status/uom **M**; attributes **J** | `0009_property_registry.sql:69-93` (`area_uom` :77, `bedrooms` :78, `status` :79, `custom_attributes_ok` :10-12, `parent_unit_id` :81) | `parent_unit_id` is generic (room → bed, ward → bed, shop → kiosk) beyond its PRP-14 parking purpose. `bedrooms` is residential; harmless if null. Typed custom fields (PRP-08) are R1. No unit capacity (beds per room) column |
| Unit billing rule | `blocked` never billed, parking never billed alone (BR-PRK-08), `vacant` billed unless `skip_vacant_units` | **C** + setting | `packages/domain/receivables/src/invoice-run.ts:271-279`; BRD BR-BIL-04 | Fits hostel rooms (vacant bed not billed with the setting on). Billing a *unit* still bills its primary occupant (1.3) |
| Parking (PRK-01..10) | Space = unit of kind parking; vehicle `car`/`two_wheeler`; covered, EV, accessible, tandem; status `assignable`/`locked`/`allotted`; lock reasons `reserved`/`sold_separately`/`visitor`/`management_held`; serving tags to "tower" nodes; entitlement per unit type or unit (≤10 spaces); seeded-PRNG draw; one active allotment per space (BR-PRK-01) | **M** + **C** | `0009_property_registry.sql:96-180` (vehicle :102, status :107, lock :108, entitlement scope :130, allotment source :167, unique active :179) | Allotment is *space → flat unit*, never space → person/vehicle/staff. Hospitals and universities allot parking to staff, students and visitors (permits, pay-and-park) — not expressible. The draw algorithm is reusable for hostel-room lotteries only after generalisation |

### 1.3 People: members, occupancy, billable party

| Mechanism | What it supports today | Config kind | Evidence | Extension seam |
|---|---|---|---|---|
| Member (MEM-01) | Property-scoped person: name, mobile/email (**at least one required**), language, prefs, `member_no` (unit-less properties), status, optional `user_id` | **M** | `0011_residency.sql:10-34` (`CHECK (mobile IS NOT NULL OR email IS NOT NULL)` :28; unique per property on `member_no`, `mobile`, `lower(email)`, `user_id` :31-34) | A person with no own contact (child, in-patient minor, dependent) cannot be a member. Two dependents sharing a guardian's mobile cannot both be members of one property. One user can be only one member per property |
| Member state machine | `invited → active ↔ suspended`, any → `archived` | **C** | CLAUDE.md §12; `0011_residency.sql:21` | Generic; maps to enrolled/active/suspended/alumni |
| Occupancy (MEM-02/03) | Member ↔ unit, type `owner`/`tenant_occupant`/`family`/`lessee`, dated half-open range, `is_primary`; exactly one primary per unit at a time (exclusion constraint); `family` cannot be primary | **M** + **C** (duplicated in two contexts) | `0011_residency.sql:37-57` (type :43, :49, exclusion :51-54); `packages/domain/residency/src/occupancy.ts:5`; `packages/domain/bookings/src/amenity.ts:7,12`; contracts `residency.ts:14`, `registry.ts:170` | Residential vocabulary in a DB CHECK, two domain unions and two contract enums. Hostel "resident student", "warden", staff quarters "allottee", hospital "patient"/"attendant" need new types or relabelling. Booking eligibility (AMN-05) keys on the same four types |
| Membership (unit-less) | In `hasUnits=false` properties members link to the property with a member number (MEM-04); billed directly | **C** (`hasUnits`) | `packages/application/residency/src/residency-service.ts:148`; OQ-64 | This is the closest fit for students/patients/members without rooms. Membership plans (MEM-10) are R1 |
| Family invitation (MEM-07) | Primary occupant invites a family member to the unit; approval configurable | **M** | `0011_residency.sql` family_invitation (`invitee_mobile/email` required) | Only relationship-like construct; it records the inviter but no lasting relationship type |
| Billable party / account | `billable_account` holds exactly one of `unit_id` or `member_id` per property; balance and advance are ledger caches | **M** | `0030_receivables_ledger.sql:10-32` (`CHECK ((unit_id IS NULL) <> (member_id IS NULL))` :26) | No third party (guardian, employer, sponsor, insurer/TPA, scholarship body). No split billing of one charge across two payers. No account hierarchy (family account over sibling accounts) |
| Bill-to person | Unit invoice bill-to = primary occupant at issue; name sealed under that member's subject key (OQ-78) | **C** | `0031_receivables_invoices.sql` (`bill_to_member_id`, `bill_to_sealed`) | A guardian is only bill-to if the guardian *is* the unit's primary occupant |

### 1.4 Receivables: charge heads, plans, runs, tax, entity, payments, receipts, credit

| Mechanism | What it supports today | Config kind | Evidence | Extension seam |
|---|---|---|---|---|
| Charge head (BIL-01) | Name, tax rate (bp, 0–10000, 0 allowed), HSN/SAC 2–8 digits, ledger code, allocation priority 1–1000; template defaults copied at first billing setup | **D** | `0033_receivables_plans.sql:11-31` | Fully data. "Tuition", "Hostel rent", "Mess", "Transport", "Lab", "CAM", "Equipment rental" are just rows |
| Fee plan (BIL-02) | Plan with `cycle` and ≤50 lines; line kinds `fixed`, `per_area` (rate per sqft/sqm), `per_unit_type` | Lines **D**; kinds **M**+**C** | `0033_receivables_plans.sql:36-98` (cycle :41, kind :65, shape :76-80); `packages/domain/receivables/src/fee-plan.ts:48,55`; contract `receivables-catalogue.ts:127` | No `per_head`/`per_member_count`, no `per_bed`/`per_seat`, no instalment schedule, no tiered/slab rates, no metered (BIL-18 R2), no discount (BIL-17 R1). A member subject only prices `fixed` lines (`fee-plan.ts:48`) |
| Fee plan assignment (BIL-03, BR-BIL-02) | Targets `unit`, `structure_node`, `unit_type`, `member`, `property_members`; **one live assignment per target**; resolution individual → nearest node → unit type → property default | **M** + **C** | `0033_receivables_plans.sql:104-126` (targets :110, unique :124-126); `packages/domain/receivables/src/resolution.ts:8-29` | One plan per party: a student with tuition + hostel + transport needs one combined plan per combination. No assignment by "programme/batch/grade/department" (only structure node or unit type) |
| Billing cycle and periods (BIL-04, OQ-63) | Property-level cycle `monthly`/`quarterly`/`half_yearly`/`yearly`, authoritative for the property; periods anchored on the FY start month; invoice day 1–28; due offset 0–90 | **M** + **C** | `0029_receivables_foundation.sql:56-67`; `packages/domain/receivables/src/periods.ts:5-35`; contract `receivables.ts:107` | One cycle per property. Academic terms (3 terms of unequal length), semester fees, admission-time one-offs, or "annual + monthly transport" in one property do not fit recurring runs; workaround is ad-hoc runs. The FY start month doubles as the period anchor **and** the number-series year, so an academic-year anchor (June) would also move the GST financial year |
| Invoice run (BIL-05/06, BR-BIL-01) | Previewed → awaiting approval/auto → posting → posted/failed/discarded; items per subject `unit`/`member`; resumable, idempotent; batch 1–1000; snapshot of area, ancestry, occupants, parking | **M** + **C** | `0034_receivables_runs.sql:16-20,102-105`; `invoice-run.ts:15-81` | Generic engine; scaling evidence only to 5,000 units (NFR-02). Kind `recurring`/`ad_hoc` |
| Ad-hoc invoice (BIL-08) | One or many units or members, any charge head lines | **D** | `packages/contracts/src/v1/receivables-runs.ts:47`; `routes.ts:2112` | The practical seam for admission fees, exam fees, fines, one-time levies |
| Invoice and lines | Sources `ad_hoc`/`recurring`/`opening`/`booking`; states `draft`/`posted`/`partially_paid`/`paid`/`cancelled` (`is_overdue` computed); number `PREFIX/YYYY/NNNNNN` (prefix 1–4 chars, ≤999,999 per series-year); posted substance frozen by trigger | **M** | `0031_receivables_invoices.sql:16,24,29,56`; `0095_receivables_booking_invoice.sql:18` | Sound; vertical-neutral |
| Tax (BR-MNY-02, OQ-70) | Per-line rate in bp, half-up rounding, CGST = floor(tax/2), SGST = remainder; supplies assumed intra-state; taxed lines need an entity GSTIN (preview exception `TAX_REGISTRATION_REQUIRED`); 0% allowed | **M** + **C** | `0031_receivables_invoices.sql:163-176` (`invoice_line_tax_split CHECK (tax_minor = cgst_minor + sgst_minor)`); OQ-70 row in `docs/OPEN_QUESTIONS.md`; `invoice-run.ts:80` | No IGST column (inter-state supply impossible), no cess, no distinction between exempt / nil-rated / zero-rated / non-GST (all are "0 bp"), no "bill of supply" document type for wholly exempt suppliers, no reverse charge, no TDS/TCS. Healthcare and most school education are GST-exempt in India: the data fits (0 bp) but the document title and reporting (RPT-09, R1) do not distinguish. LG-05 is still open |
| Collecting entity (RWA-01, OQ-67) | Legal name, 15-char tax registration (nullable), bank details envelope-encrypted, effective-dated; **one live entity per property at any date** (gist exclusion) | **M** | `0029_receivables_foundation.sql:20-46` (exclusion :43-45) | A hospital (trust) + pharmacy (company) + canteen (vendor), or a school (trust) + transport (company), collect as different legal entities **at the same time** in the same premises. Today that means one property per entity, with members and structure duplicated |
| Number series (BR-MNY-05) | Keyed property × collecting entity × series × FY; series `invoice`/`opening`/`receipt`; row-locked | **M** | `0030_receivables_ledger.sql:66-80` (series :77); `0051_receivables_receipts.sql:102` | Generic; would carry multi-entity once the entity constraint relaxes |
| Payments (PAY-01..11) | Online (Razorpay hosted checkout, one credential per entity) and offline `cash`/`cheque`/`bank_transfer`/`upi`/`demand_draft`; cheque lifecycle; cash-limit and back-date approvals; reversal with approval; allocation oldest-due first then head priority; convenience fee (flag off); settlement import | **M** + **C** | `0050_receivables_payments.sql:18-22,176`; contract `receivables-payments.ts:45-76` | Payer is the account, not a person; no third-party payer (insurer/TPA, sponsor, employer, scholarship), no payment plans/EMI, no auto-debit (PAY-14 R2), no payment link without login (PAY-12 R1) |
| Receipts (RCT-01..08) | One per successful payment, gapless, provisional for cheques, cancelled on reversal keeping number, duplicate copies, public verification token (ADR-0017) | **M** | `0051_receivables_receipts.sql:22`; ADR-0017 | Vertical-neutral |
| Advance credit (BIL-12, OQ-71) | Per billable account lots (`opening_advance`, `payment_overpayment`, `booking_refund`, `deposit_release`), oldest-first application, explicit reversal | **M** | `0030_receivables_ledger.sql:186`; `0109_receivables_deposit_release.sql:11` | Credit stays on one account; no transfer between accounts (sibling, guardian), no refund to source (PAY-13 R1), no credit notes (BIL-16 R1). An in-patient "advance deposit" is a different instrument (held against an open running bill) |
| Account standing (BR-BKG-06) | Defaulter block from overdue days | **C** | `packages/domain/receivables/src/account-standing.ts` | Reusable for "fee defaulter cannot book lab/hall" |

### 1.5 Amenities and bookings

| Mechanism | What it supports today | Config kind | Evidence | Extension seam |
|---|---|---|---|---|
| Amenity (AMN-01/02/13) | Name, free-text category (template seeds categories), location text, structure node link, status `active`/`under_maintenance`/`hidden`, `capacity` 1–500, ≤10 photos | Category **D**; enums **M** | `0022_bookings.sql:11-41` (capacity :20) | "Seminar hall", "Auditorium", "Badminton court", "Guest room", "Consulting room", "Lab" are just rows. Capacity cap 500 excludes large auditoria/convocation halls |
| Booking mode (AMN-02, BR-BKG-01/02) | `exclusive` (gist exclusion on `blocked_during`, statuses `held`, `pending_approval`, `confirmed`; I3 migration 0026 adds `checked_in` per CLAUDE.md) or `shared` (per-amenity lock + head-count sum) | **M** | `0022_bookings.sql:23,176-178`; `0026_bookings_checked_in_blocks.sql` | Strong, generic, proven by E2E-07 (50 parallel requests). Multi-resource amenities (AMN-12, R1) absent: "4 courts" = 4 amenities |
| Schedule and slots (AMN-03) | Weekly windows per weekday (minute resolution), `slot_minutes` 15–1440 **multiple of 5**, buffer 0–240, blackouts and maintenance closures; consecutive multi-slot selection | **M** | `0022_bookings.sql:25-26,45-60`; `packages/domain/bookings/src/quote.ts:17-32` | No sub-15-minute slots (10-minute OPD consults impossible), no per-resource calendars, no date-specific schedules (term calendar, exam timetable), no multi-day stays beyond consecutive ≤24 h slots |
| Price rules (AMN-04) | `standard`/`peak`/`weekend`; basis `free`/`per_slot`/`per_hour`/`per_head`; deposit on standard row; charge head for tax (0091); `currency CHECK (currency = 'INR')` | **M** | `0022_bookings.sql:89-96`; `0091_bookings_price_rule_charge_head.sql` | No price by eligibility group (member vs non-member vs staff vs student rate), no add-ons (AMN-10 R1). INR hard-coded in two CHECKs (:96, :149) |
| Eligibility (AMN-05) and limits (AMN-06) | JSON: `occupancyTypes` (the 4 residential types), `memberOnly`, `blockDefaulters`, `defaulterDays`, `reservedPlanCodes` (placeholder until MEM-10); limits: advance window 1–365 d, notice, per unit/member caps ≤100, hours per week ≤168 | **J** with **C** shape | `packages/domain/bookings/src/amenity.ts:14-30,188-209` | Eligibility is keyed on occupancy type, so "students of block A only", "faculty only", "staff only" need either new occupancy types or a group concept |
| Approval (AMN-07) | `auto_confirm` / `staff_approval` | **M** | `0022_bookings.sql:24` | Single-step staff approval; no multi-level (HoD → Registrar) |
| Cancellation policy (AMN-08) | 1–10 tiers of (hours before, refund %) | **J** | `0022_bookings.sql:117` | Generic |
| Deposits (BKG-12) | Held, released in full/part with reason, forfeited (flag `bkg.deposit_release`) | **M** | `0108_bookings_booking_deposit.sql:16`; `0109_receivables_deposit_release.sql` | Generic |
| Booking subject | `member_id NOT NULL`, `unit_id` required when the property has units (OQ-46); `created_by_kind` consumer/staff | **M** | `0022_bookings.sql:133-134,152`; `packages/application/bookings/src/booking-service.ts:197` | No booking for a non-member (visitor, external guest, walk-in patient) or for an organisational unit (department booking a hall). Guest/day passes (MEM-11) are R1 |
| Booking state machine | `held`, `pending_approval`, `confirmed`, `checked_in`, `completed`, `no_show`, `cancelled`, `rejected`, `expired`; OQ-09/10/256 additions | **C** + **M** | `packages/domain/bookings/src/booking-state.ts:5-38`; `0022_bookings.sql:142-144` | Generic slot-reservation lifecycle; adequate for facility booking. No `rescheduled` (BKG-13 R1), no waitlist (BKG-14 R1), no recurring series (BKG-15 R1) |

### 1.6 Communications

| Mechanism | What it supports today | Config kind | Evidence | Extension seam |
|---|---|---|---|---|
| Channels (COM-01) | `in_app`, `email`, `whatsapp` built; `sms`, `push` shape only; property can enable a subset (in-app mandatory) | **C** + **M** | `packages/domain/communications/src/channels.ts:5-8`; `0118_communications_preferences.sql:14-16` | Provider-agnostic port (ADR-0018); SMS/push R1 |
| Notification types (COM-02/08) | 12 types: `invitation`, `invoice_posted`, `payment_received`, `payment_failed`, `dues_reminder`, `booking_confirmed`, `booking_reminder`, `booking_cancelled`, `booking_money`, `approval_needed`, `staff_operational`, `announcement`; per-property offered set copied from template (`settings.notificationTypes`) | Offered set **J**; type list **C** | `packages/domain/communications/src/notice-catalogue.ts:10-24`; `categories.ts:7-23`; `0120_tenancy_notification_types.sql` | A new vertical event (visitor arrived, ticket updated, attendance) = new catalogue entries + types in code |
| Templates (COM-05) | Platform defaults + per-property overrides per catalogue key × channel × language; WhatsApp template mapping per tenant; merge-field allowlist per key | **D** | `0115_communications_templates.sql:36-71`; `notice-catalogue.ts:52-58` | Text is data; merge fields are code (`unit.code`, `account.label`, `invoice.*`, `booking.*`) |
| Rules and reminders (COM-03) | Dues reminder offsets per property (slice 6, pending) | **D** (planned) | `docs/iterations/I7.md:46,368` | Not yet built on this branch |
| Quiet hours (COM-09) | Per property window, bypass list as data (`payment_received`, `identity.otp`), flag `com.quiet_hours` off | **J** + flag | `categories.ts:36-56`; `0114_tenancy_flag_quiet_hours.sql` | Slice 8 pending. No emergency bypass (COM-12 R1) — relevant to hospitals/schools |
| Recipients | `member`, `user`, or staff audience by permission | **C** | `packages/domain/communications/src/recipient.ts:7-10` | No guardian-of-member, no "contact person" not being a member |
| Announcements (COM-04) | Audiences: whole property, structure node, unit type, occupancy type, defaulters, individual list (slice 7, pending) | planned | `docs/iterations/I7.md:47,221-225` | No audience by cohort/class/department/role |
| Metering (BR-COM-06) | Monthly per tenant vs plan, alert at 100%, transactional never blocked | **D** | `0119_communications_usage.sql` | Generic |

### 1.7 Identity, roles, audit, reporting

| Mechanism | What it supports today | Config kind | Evidence | Extension seam |
|---|---|---|---|---|
| User (IAM-01) | Global, no tenant; unique email and unique mobile platform-wide; one of them required | **M** | `0005_identity.sql:11-30` | Fine for adults; a minor without own contact cannot be a user |
| Roles (section 4) | 7 fixed: `PLATFORM_ADMIN`, `TENANT_ADMIN`, `PROPERTY_MANAGER`, `ACCOUNTANT`, `FRONT_DESK`, `AUDITOR`, `CONSUMER`; ranks 50/40/30/20/20/0; `TENANT_ADMIN` tenant-wide, others per property | **M** + **C** | `packages/domain/shared-kernel/src/access/roles.ts:2-42`; `0005_identity.sql:104` (`role IN (...)`), `CHECK ((role = 'TENANT_ADMIN') = (property_id IS NULL))` | No custom roles (IAM-11, R2), no department-scoped roles, no second consumer role (guardian vs student, patient vs attendant) |
| Permission matrix | 22 resources × C/R/U/D/approve/request with qualifiers (`own`, `below_own_level`, `cash_within_limit`, …) as a code constant | **C** | `packages/domain/shared-kernel/src/access/permissions.ts:13-296` | IAM-11 would turn this into data; `own` means "linked to the user's units or memberships" |
| Audit / crypto-shredding | Append-only, monthly partitions, 8-year retention; personal data sealed per subject DEK; erasure destroys the key | **M** | `0003_audit.sql:21-58`; ADR-0014 | Strong DPDP base. Children's data/verifiable parental consent not addressed (04 doc G4); no consent table (G3) |
| Reporting (RPT-01..08) | Not built (I8). Plan: versioned `<schema>.rpt_*` views read as `ps_readonly`. No `rpt_` view exists yet in migrations | — | `grep CREATE VIEW infra/db/migrations` returns none; CLAUDE.md §5 | Seam is clean (views per context); content is residential (ageing by unit, collection %, bookings) |

---

## 2. Hard-coded assumptions (what would block or distort a hospital or school)

Each item is an exact enum or constant. "Severity" is for a generic institutional campus: **B** blocks a core use case,
**D** distorts (workable via relabel/workaround), **N** neutral.

| # | Assumption (exact values) | Where | Kind | Severity | Why it matters for hospital / education |
|---|---|---|---|---|---|
| H1 | Template codes `RESIDENTIAL_COMMUNITY`, `CLUBHOUSE_GYM` (+ R1 `COMMERCIAL_BUILDING`, `PUBLIC_MALL`, `ENTERTAINMENT_VENUE`); only the two MVP codes may create a property | `packages/domain/tenancy/src/template.ts:10-20`; `property.ts:67`; `0004_tenancy.sql:22` `release IN ('MVP','R1')`; contract `resources.ts:290` | C + M + contract | B (onboarding) | A "Hospital campus" or "School" template is a code release, not data |
| H2 | `hasUnits` read from the live template by code, not from the property | `packages/application/tenancy/src/queries.ts:47,55` | C | D | Campus mixing room-billed (hostel) and person-billed (day scholars, OP patients) in one property is impossible |
| H3 | Occupancy type `owner`, `tenant_occupant`, `family`, `lessee`; `family` cannot be primary | `0011_residency.sql:43,49`; `residency/src/occupancy.ts:5`; `bookings/src/amenity.ts:7,12`; contracts `residency.ts:14`, `registry.ts:170` | M + C ×2 + contract ×2 | B | Student/resident-student/warden/patient/attendant/staff-allottee are not types; eligibility keys on them |
| H4 | Member must have mobile or email; mobile, email, user and `member_no` unique per property | `0011_residency.sql:28,31-34` | M | B | Minors and dependents without own contact; siblings sharing a guardian's phone; one guardian user with two children in one property |
| H5 | Billable account = exactly one unit **xor** one member | `0030_receivables_ledger.sql:26` | M | B | No guardian/sponsor/insurer/employer as payer; no family account |
| H6 | Node kinds `basement`, `podium`, `residential_floor`, `amenity_floor`, `refuge_floor`, `terrace`, `other`; basement holds parking only | `0009_property_registry.sql:38`; `structure.ts:7-16,204-206` | M + C | D | High-rise vocabulary; `other` works but carries no behaviour |
| H7 | Unit kinds `flat`, `parking`, `other`; draw only serves `flat` | `0009_property_registry.sql:58`; `units.ts:5`; `registry-service.ts:1610`; contract `registry.ts:28` | M + C | D | Beds/rooms/labs/shops must be `other`; hostel-room lottery cannot reuse the draw |
| H8 | `bedrooms` 0–10; `area_uom` `sqft`/`sqm` | `0009_property_registry.sql:77-78` | M | N | Residential attribute, nullable |
| H9 | Parking: vehicle `car`/`two_wheeler`; lock reasons `reserved`/`sold_separately`/`visitor`/`management_held`; allotment only space → flat; serving tags to "tower" nodes | `0009_property_registry.sql:102,108,117-125,160-179` | M | B (if parking is in scope) | Campus parking is permit-based per person/vehicle, plus ambulance/visitor bays and pay-and-park |
| H10 | Fee-line kinds `fixed`, `per_area`, `per_unit_type`; member subject prices only `fixed` | `0033_receivables_plans.sql:65,76-80`; `fee-plan.ts:48` | M + C | D | No per-seat/per-bed/per-head-count, no slabs, no instalments |
| H11 | One live fee-plan assignment per target; targets `unit`, `structure_node`, `unit_type`, `member`, `property_members` | `0033_receivables_plans.sql:110,124-126`; `resolution.ts:8` | M + C | D | Students carry several independent fee streams (tuition, hostel, mess, transport) |
| H12 | Billing cycle `monthly`/`quarterly`/`half_yearly`/`yearly`, one per property, periods anchored on FY start month | `0029_receivables_foundation.sql:56-57`; `0033_receivables_plans.sql:41`; `periods.ts:5-35`; contracts `receivables.ts:107`, `receivables-catalogue.ts:21` | M + C + contract | B (education) | Terms/semesters of unequal length; academic year ≠ financial year |
| H13 | `financial_year_start_month` default 4 drives **both** periods and number-series FY | `0029_receivables_foundation.sql:67`; `0030_receivables_ledger.sql:66-80` | M | D | Re-anchoring periods to the academic year moves GST numbering too |
| H14 | GST split CGST + SGST only; `tax_minor = cgst_minor + sgst_minor`; intra-state assumed; 0 bp = every non-taxable case | `0031_receivables_invoices.sql:163-176`; OQ-70 | M | D | Exempt healthcare/education services need "bill of supply" semantics and exempt/nil/non-GST reporting; inter-state (IGST) for multi-state groups |
| H15 | One collecting entity per property at any date | `0029_receivables_foundation.sql:43-45` | M | B | Trust + pharmacy company + canteen/transport vendor on one campus |
| H16 | `currency CHECK (currency = 'INR')` on price rules and bookings; tenant/property currency is a free ISO code elsewhere | `0022_bookings.sql:96,149` | M | N (India) | Only matters outside India |
| H17 | Roles `TENANT_ADMIN`, `PROPERTY_MANAGER`, `ACCOUNTANT`, `FRONT_DESK`, `AUDITOR`, `CONSUMER` (+ `PLATFORM_ADMIN`) | `0005_identity.sql:104`; `roles.ts:2-42`; `permissions.ts` | M + C | B | Registrar, warden, HoD, facility engineer, nursing in-charge, security supervisor, guardian; department-scoped access |
| H18 | Amenity `capacity` 1–500; `slot_minutes` 15–1440, multiple of 5 | `0022_bookings.sql:20,25` | M | D | Auditoria > 500 seats; 10-minute consult slots |
| H19 | Price rule kinds `standard`/`peak`/`weekend`; basis `free`/`per_slot`/`per_hour`/`per_head` | `0022_bookings.sql:89-90` | M | D | No member/non-member/staff/student rate groups |
| H20 | Booking requires a member (`member_id NOT NULL`) and a unit in unit properties | `0022_bookings.sql:133-134`; `booking-service.ts:197` | M + C | D | External visitors, walk-ins, departments as bookers |
| H21 | Terminology keys (14, residential: `resident`, `maintenance`, `structure.tower/floor`) | `terminology.ts:7-22` | C | D | Relabel works; missing keys for guardian/department/programme |
| H22 | Notification types (12) and merge fields (`unit.code`, `account.label`, `invoice.*`, `booking.*`) | `notice-catalogue.ts:10-24,52-58` | C | D | New events need code |
| H23 | Channels limited to `in_app`/`email`/`whatsapp` at property level | `0118_communications_preferences.sql:14-16` | M | D | Schools and hospitals rely heavily on SMS (COM-11 R1) |
| H24 | Plan limit kinds `properties`, `units`, `members`, `staffUsers`, `monthlyNotifications` | `plan.ts:4-10` | C | D | Pricing metric for beds/students/admissions |
| H25 | Payment modes `cash`/`cheque`/`bank_transfer`/`upi`/`demand_draft`/`online`; approval kinds `cash_limit`/`backdate`/`reversal` | `0050_receivables_payments.sql:20,176`; contract `receivables-payments.ts:45-76` | M + contract | N | Adequate; no insurer/TPA settlement, no scholarship/waiver instrument |
| H26 | Ledger entry types (`opening_due`, `opening_advance`, `invoice_posted`, `invoice_cancelled`, `credit_applied`, `credit_reversed` + payment/booking/deposit types added up to 0111) | `0030_receivables_ledger.sql:44-46`; latest redefinition `0111_receivables_deposit_released_admitted.sql:8` | M | N | Credit notes, write-offs, waivers/concessions are absent (R1) |
| H27 | Invoice number format `^[A-Z0-9-]{1,4}/[0-9]{4}/[0-9]{6}$` | `0031_receivables_invoices.sql:56` | M | N | 999,999 per series-year is ample |
| H28 | Ageing buckets 0–30/31–60/61–90/>90 (RPT-03) | BRD section 6.11 | BRD | N | Not built yet |

Pattern worth stating: every residential vocabulary item is enforced **three to five times** — DB `CHECK`, domain union,
sometimes a second domain union in another context (H3), and a closed `z.enum` in the published contract. Adding a value
is additive under oasdiff for request enums, but a new value appearing in **responses** can break generated clients;
each such change is a contract-version decision (CLAUDE.md §8).

---

## 3. Scale and NFR envelope

### 3.1 What the BRD states

| Item | Stated target | Source |
|---|---|---|
| Platform | 200 properties, 100,000 units, 5,000 concurrent users, 99.5% monthly (99.9% from R2) | BRD section 9 headline; NFR-04 |
| API latency | p95 < 400 ms reads, < 800 ms writes at target load | NFR-01 |
| Invoice run | 1,000 units < 5 min (G-2); 5,000 units < 10 min, resumable, no duplicates | BRD section 2 goals; NFR-02 |
| Run batch | 1–1,000 accounts per batch, default 100 | `0029_receivables_foundation.sql:64`; `invoice-run.ts:47-48` |
| Booking concurrency | 50 parallel requests for one exclusive slot → exactly 1 (E2E-07) | BRD section 12 |
| Receipt numbering | 20 concurrent payments gapless (RCT-02) | BRD section 12 |
| Receipt latency | PDF within 60 s (RCT-01) | BRD 6.9 |
| Notifications | Monthly volume metered per plan (placeholder 10k / 100k / unlimited); announcement fan-out tested at 5,000 units (I7 slice 7 exit) | BR-COM-06; `0006_tenancy_reference_data.sql:10-19`; `docs/iterations/I7.md:370` |
| Plan limits (placeholder) | Growth: 10 properties, 5,000 units, 7,500 members, 50 staff | `0006_tenancy_reference_data.sql:14-16` (OQ-24, Q-02 open) |
| Bulk generation | ≤ 5,000 per batch | `numbering.ts:6` |
| Cost | < USD 300/month infrastructure for the first 10 properties | NFR-20 (no cost model exists, PI-13) |
| Exports | > 10,000 rows run in background | RPT-07 |
| Retention | Financial and permission events 8 years | NFR-12 |

Implied design point: ~500 units per property on average (100,000 / 200), one cycle per month, a few hundred bookings
a day per property, a few notices per unit per month.

### 3.2 What it implies for a 1,000-bed hospital campus

| Dimension | Rough campus magnitude (illustrative) | Fit against envelope |
|---|---|---|
| Rooms/beds as units | 1,000–1,500 beds + staff quarters + shops | Within one property's comfort range; bulk generation and structure depth fit |
| People | Staff 2,000–4,000 (quarters, parking, canteen, crèche); patients and attendants turn over daily (tens of thousands of admissions and hundreds of thousands of OP visits a year) | Staff as members is plausible (Growth's 7,500 members). Patients as members would breach plan limits, the member uniqueness rules (H4), and are a clinical-billing domain anyway (F4). Treat patients as out of scope |
| Bookings | Halls, guest rooms, attendant dorms, staff sports; OPD appointments would be 10-minute slots | Facility bookings fit; OPD scheduling breaches H18 and is HIS territory |
| Concurrency | Low for facility bookings | E2E-07 shape suffices |
| Billing | Staff-quarter rent, shop CAM/rent, canteen licence fees: hundreds of accounts monthly | Well inside NFR-02. Multiple legal entities on one campus (H15) is the real constraint |
| Communications | Staff notices, vendor notices; emergency broadcasts | Volumes small; emergency broadcast (COM-12) is R1 and quiet hours would hold urgent notices today |
| Availability | Hospitals expect 24×7; maintenance windows are 23:00–06:00 IST (NFR-04) | 99.5% may be below procurement expectations for anything near clinical operations |

### 3.3 What it implies for a 30,000-student university

| Dimension | Magnitude | Fit against envelope |
|---|---|---|
| Fee accounts | 30,000 student accounts, term or semester runs, plus hostel 5,000–10,000 beds | 6× the NFR-02 tested size per run. Linear extrapolation from "5,000 in < 10 min" is ~60 min per run at the limit; unproven. Resumable design helps, but k6 evidence exists only locally |
| Members | 30,000 students + guardians + 3,000 staff in one property | 4–5× Growth's placeholder member limit; Enterprise only. Guardians cannot be modelled (H4, H5) |
| Notifications | One run × (invoice + up to 5 dues reminders + receipt) × up to 3 channels ≈ 0.5 M messages per cycle | 5× Growth's monthly placeholder; announcement fan-out tested at 5,000 recipients only |
| Peak concurrency | Fee deadlines, hostel allotment, sports-court booking opening at a fixed time can bring thousands of simultaneous users to one property | Platform-wide target is 5,000 concurrent users across 200 properties; a single property with a 30,000-user peak is outside the stated envelope. Payment webhook bursts (BR-PAY-02) are proven for correctness, not volume |
| Structure | Multiple campuses, 50–200 buildings | Depth 6 is fine; campuses = properties or level-1 nodes |
| Cost | NFR-20 (< USD 300 / 10 properties) assumes small residential sites | One university is likely larger than the whole first-10 assumption; FinOps model (PI-13) does not exist |

---

## 4. Identity and person-relationship model

- **Global user, contextual roles.** `identity.user` is global (no `tenant_id`), unique by email and by mobile
  (`0005_identity.sql:11-30`). `role_assignment` gives a user a role per tenant and per property (TENANT_ADMIN
  tenant-wide) (`0005_identity.sql:101-112`). The user switches context without signing out (IAM-06,
  `POST /auth/context`); `/me/*` is scoped to the active context (OQ-13). So one person can be staff at one campus and a
  consumer at another: this part generalises well.
- **Consumer linkage.** A consumer reaches data through a `residency.member` row (`user_id`, unique per property) and,
  in unit properties, through an active `occupancy` (BR-ACC-02: unit financials only while the occupancy is active).
  In unit-less properties the member's own `billable_account` is the link (OQ-64).
- **Can "a guardian pays for a dependent who is not a user" be expressed?**
  - *Unit-shaped workaround:* model the student/patient as a "unit" (e.g. a `kind = other` unit per enrolment), make
    the guardian the `owner`/`tenant_occupant` primary occupant (bill-to), and the dependent a `family` occupant. This
    gives billing to the guardian and lets one guardian hold several "units". But: the dependent still needs a mobile or
    email to be a member (`0011_residency.sql:28`), and two siblings cannot share the guardian's mobile
    (`:32`); booking limits and eligibility then run per "unit"; structure (rooms) and "students as units" collide.
  - *Member-shaped workaround:* the dependent is a member with a member account; the guardian logs in *as* that member
    (shared `user_id`). One user can be only one member per property (`:34`), so a guardian with two children in one
    school cannot.
  - **Conclusion:** not expressible cleanly. There is **no person-relationship entity** (no guardian, dependent,
    sponsor, employer, emergency contact) anywhere in identity, residency or receivables. The only relationship-like
    construct is `family_invitation` (inviter → invitee for one unit), which does not persist a relationship type.
  - DPDP: minors' data and verifiable parental consent are an open gap (04 doc §3b, G4); there is no consent table (G3).
- **Seam.** A `party`/`person_relationship` concept would sit in residency (person ↔ person, typed, dated) with a new
  billable-party target in receivables (payer ≠ beneficiary). That touches BR-ACC-02 (who sees which financials),
  BR-MNY-04 (account definition) and the `billable_account` XOR constraint: an F2/F3 change needing an ADR.

---

## 5. Roadmap items (BRD R1–R3) relevant to other verticals

| BRD ID / item | Release | Relevance to hospital / education | Note |
|---|---|---|---|
| MEM-10 Membership plans (duration, price, included amenities, visit limits, freeze, renewal) | R1 | High: course/batch enrolment for coaching, gym/sports memberships on campus, hostel tenure | `reservedPlanCodes` placeholder in eligibility (`amenity.ts:14-21`, OQ-37) |
| MEM-11 Guest and day passes | R1 | High: visitors, attendants, alumni, event guests | Would also fix "booking needs a member" (H20) |
| MEM-12 Document upload with expiry reminders | R2 | Medium: ID proofs, medical fitness, hostel agreements | |
| PRP-08 Up to 10 typed custom fields | R1 | Medium: roll number, programme, ward, department | JSON `custom_attributes` exists untyped |
| AMN-10 Add-ons; AMN-11 services catalogue (one-time invoices); AMN-12 multi-resource amenities | R1 | High: lab equipment, projector, AV; "4 courts", "10 practice rooms" | |
| BKG-13 Reschedule; BKG-14 Waitlist; BKG-15 Recurring bookings; BKG-16 QR check-in | R1 | High: weekly lab/hall timetables (recurring), full sports slots (waitlist), desk check-in | |
| BIL-15 Late fee; BIL-16 Credit notes; BIL-17 Early-payment/annual-prepayment discounts; BIL-18 Metered charges | R1 / R1 / R1 / R2 | High: school late fines, concessions/scholarship adjustments, hostel electricity | |
| PAY-12 Payment link without login; PAY-13 Refund to source; PAY-14 Auto-debit mandates; PAY-15 Bank statement import | R1 / R1 / R2 / R2 | High: guardians paying by link (partial answer to section 4), refunds of caution deposits | |
| RCT-08 Verification QR (built in I5 per ADR-0017); RCT-09 Bulk ZIP | R1 | Medium | |
| COM-10 Push; COM-11 SMS with DLT; COM-12 Emergency broadcast; COM-13 Polls; COM-14 Multi-language | R1 / R1 / R1 / R2 / R2 | High: SMS and emergency broadcast are expected in schools and hospitals | |
| RPT-09 GST tax summary; RPT-10 Scheduled reports; RPT-11 Tally/Zoho export | R1 / R2 / R2 | Medium: exempt-supply reporting (H14) | |
| IAM-10 SSO (Google, Microsoft); IAM-11 Custom roles | R2 | High: universities run Google/Microsoft tenants; registrar/warden/HoD roles | |
| ADM-07 Tenant data export; ADM-08 Personal-data requests; ADM-09 Public API keys and outbound webhooks | R1 / R1 / R3 | High: integration with HIS/ERP/LMS is the likely model (F4) | |
| ORG-09 Self-signup trial; ORG-10 White-label | R1 / R3 | Medium: institutions want their own brand/domain | |
| PRK-11 Overflow draw; PRK-12 Visitor parking | R1 / R2 | Medium | |
| RWA-02..06 Association governance and approval policy | R1 | Analogue: trust/board approval thresholds (ninth context per ADR-0002) | |
| API-09 GraphQL read layer | R1 | Low | |
| Helpdesk and complaints | R2 | High: maintenance tickets, hostel complaints, biomedical/facility requests | New context |
| Visitor management | R2 | High: hospital attendant passes, school gate | New context |
| Staff and vendor directory, staff attendance | R2 | Medium-high: housekeeping, security, contractors | New context |
| Polls and surveys; multi-language UI; desktop apps; tenant subscription billing | R2 | Medium | |
| Asset and preventive maintenance | R3 | High for hospitals (HVAC, medical gas, lifts, DG; NABH/JCI expectations) | New context |
| Vendor contracts (AMC) | R3 | High | New context |
| Access control and IoT | R3 | Medium-high: turnstiles, RFID cards, hostel gates | Integration |
| Analytics and AI assistance | R3 | Low-medium | |

---

## 6. Summary verdict for a generic "institutional campus" customer

Verdicts: **F0** fits as-is · **F1** configuration/template only (may still need a data migration adding a template row
plus the code list change in H1) · **F2** extension of an existing context (schema/code change inside its boundary) ·
**F3** needs a new bounded context · **F4** out of product scope, integrate.

| Capability | Verdict | Basis |
|---|---|---|
| Multi-site tenant, one login across campuses | F0 | Tenant → properties; context switch (IAM-06) |
| Campus/building/floor/room hierarchy | F0 | 6 named levels, unlimited nodes (1.2) |
| Room/bed/shop/lab inventory with bulk generation | F1 | Unit types are data; `kind = other`; parent unit for room → bed |
| Vertical template ("School", "Hospital campus", "Hostel") | F1 (+ code gate) | Template content is data; H1 code/contract gate and H2 coupling |
| Terminology relabel (Resident → Student/Staff, Flat → Room) | F1 | Dictionary (ORG-05); add missing keys = small F2 |
| Node and unit kinds beyond residential | F2 | H6, H7 |
| Occupancy types for student/staff/attendant | F2 | H3 (DB + two domains + two contracts) |
| Dependents without contact; guardian/sponsor payer; person relationships | F2/F3 | H4, H5, section 4; likely a residency extension plus a receivables payer concept, ADR needed |
| Fee heads, ad-hoc fees, posted invoices, gapless numbering, receipts, ledger | F0 | 1.4 |
| Term/semester/academic-year billing, multiple fee streams per person, instalments | F2 | H10–H13 |
| Late fees, concessions, credit notes, refunds to source | F2 (roadmap R1) | BIL-15..17, PAY-13 |
| Exempt-supply (bill of supply), IGST, tax reporting | F2 | H14; LG-05 open |
| Multiple collecting entities on one campus | F2 | H15 (exclusion constraint, posting gate, series key already per entity) |
| Online/offline payments, cheques, cash controls | F0 | 1.4 |
| Insurer/TPA, scholarship body settlements | F4 | Third-party payer accounting belongs to HIS/ERP |
| Facility booking (halls, courts, guest rooms) with no-double-booking | F0 | BR-BKG-01/02 in DB |
| Booking rates by group, multi-resource, recurring timetables, waitlist, QR check-in | F2 (roadmap R1) | AMN-10/12, BKG-13..16, H19 |
| Auditoria > 500 seats; < 15-minute slots | F2 | H18 |
| Visitor/guest bookings and passes | F2 (roadmap R1) | MEM-11, H20 |
| Clinical appointments (OPD), admissions, in-patient running bills | F4 | Clinical scope, HIS |
| Academic timetabling, attendance, exams, LMS | F4 | Academic scope, SIS/ERP |
| Notifications (in-app, email, WhatsApp), templates, preferences, metering | F0 | 1.6 |
| SMS, push, emergency broadcast, cohort audiences | F2 (roadmap R1) | COM-10..12; audience kinds (I7 slice 7) |
| Fixed roles; department-scoped staff; custom roles; SSO | F2 (roadmap R2) | H17; IAM-10/11 |
| Audit, crypto-shredding, RLS isolation | F0 | ADR-0004, ADR-0014 |
| Minors' consent / DPDP children's data | F2 | 04 doc G3/G4 (no consent table) |
| Portfolio and property dashboards, dues/collection registers | F1 | RPT-01..08 (I8), vertical-neutral finance reports |
| Campus parking permits per person/vehicle, pay-and-park | F2/F3 | H9; current model is space → flat |
| Helpdesk / complaints | F3 | R2 new context |
| Visitor management | F3 | R2 new context |
| Asset and preventive maintenance, vendor contracts (AMC) | F3 | R3 new contexts |
| Access control / IoT | F4 | R3 integration |
| Public API and outbound webhooks for HIS/ERP/LMS integration | F2 | ADM-09 (R3); OpenAPI-first design already in place |
| Scale: one 30,000-person property, 0.5 M messages per cycle | F2 (non-functional) | Outside the stated NFR envelope (section 3) |

### Bottom line

The **financial core** (ledger-first receivables, gapless numbering, payments, receipts, audit, RLS) and the **booking
core** (DB-proven no-double-booking, holds, deposits, policies) are vertical-neutral and would carry an institutional
campus largely unchanged. The **people model** (property-scoped member requiring own contact, four residential
occupancy types, unit-xor-member billable party, no relationships) and the **billing calendar** (one cycle per property,
FY-anchored periods, one plan per target, one collecting entity per property) are the residential/club assumptions that
block schools and hospitals. Most vocabulary is enforced in several layers at once (DB `CHECK`, domain union, contract
`z.enum`), so each relaxation is small but touches migrations, two or more packages and the public contract.
