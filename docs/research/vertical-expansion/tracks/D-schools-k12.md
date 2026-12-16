# Track D — Schools (pre-primary to K-12, day and boarding)

> **Status: descriptive research, non-binding. Dated 2026-12-13.** Nothing here changes the BRD, an ADR,
> `docs/OPEN_QUESTIONS.md` or the iteration order in `CLAUDE.md`. Schools are not a BRD org type: every build
> item below would need an owner ruling and a BRD revision first (CLAUDE.md §1.1: "Anything not in the BRD is out of
> scope"). Code evidence is from branch `i7-communications` as of this date. Legal and tax statements are research
> pointers for counsel and a CA, not advice.

**Verdict in one line.** The receivables engine (ledger, gapless receipts, cash/cheque/online, per-entity gateway,
reminders) is the strongest asset PropSquare has for schools and fits the school fee office closely. The *data model
around it* does not: it bills a **unit or a member** on **one plan, one cycle, one account**, while a school bills a
**student** (a child with no login) on **several fee schedules** (monthly tuition, term transport, annual charges,
unequal instalments), with **guardians paying**, **sibling/staff concessions**, **late fees** and **academic-year
cohorts**. A pilot is possible today with a "student as unit" mapping (section 3.4); a real product needs about
six F2 extensions to Receivables and Residency, one small F3 context at most, and a firm line that admissions,
attendance, timetable, exams and report cards stay in the school's ERP/SIS.

---

## 1. Segment definition

### 1.1 Sub-types

| Sub-type | Typical size (students) | Fee profile | Facility profile | Notes |
|---|---|---|---|---|
| Preschool / play school (standalone or franchise: e.g. large franchise chains) | 30–300 | Monthly or quarterly tuition, admission, annual kit/uniform, day-care add-on hours | 1 building, few rooms, play area | Franchise model: many small sites under one brand, often one owner per site (multi-tenant, not multi-property) |
| K-12 day school, state board | 300–2,000 | Term or monthly; often regulated; RTE 25% quota | Classrooms, labs, ground | Largest count; price-sensitive |
| K-12 day school, CBSE / CISCE | 800–4,000 | Quarterly (Apr/Jul/Oct/Jan) is the dominant pattern; transport separate | Labs, library, auditorium, sports | CBSE affiliation norms drive infrastructure compliance |
| International (IB, Cambridge/IGCSE) | 300–1,500 | High fees, term/annual, development fund, caution deposit, foreign-currency payers occasionally | Pools, sports complexes, performing-arts centres | Academic year often Aug–Jun; facility hire common |
| Residential / boarding | 300–1,500 | Annual or term; hostel, mess, laundry, pocket-money wallet, travel | Dorms (houses), mess, infirmary, campus estate | Closest to PropSquare's "property with units" model: rooms and beds are real units |
| Chains / trusts / societies | 5–200+ campuses | Central fee policy, campus-level collection, sometimes per-campus trust or society | Mixed | The "one tenant, many properties" value proposition (BRD §2) fits exactly |

### 1.2 Size bands (for packaging)

| Band | Students per campus | Buyer behaviour |
|---|---|---|
| Micro | < 300 | Owner-principal buys; WhatsApp + Excel + receipt book today; price ceiling very low |
| Small | 300–1,000 | Owner/correspondent + accountant; usually has a basic ERP with a fee module |
| Mid | 1,000–3,000 | Administrator, accounts head, IT coordinator; ERP + separate payment gateway or fee-collection fintech |
| Large / chain | 3,000+ or 5+ campuses | Central finance, procurement, integration requirements (Tally, SIS, audit) |

### 1.3 Buyers, users, decision makers

| Role | Decides / uses | PropSquare analogue |
|---|---|---|
| Trust/society chairperson, correspondent, director (chains) | Signs the contract; cares about collection %, leakage, cash risk | `TENANT_ADMIN` |
| Principal / head of school | Approves concessions, waivers, circulars; cares about parent experience | `PROPERTY_MANAGER` (new label "Principal") |
| Administrator / estate manager | Facilities, transport, hostel, vendors, safety compliance | `PROPERTY_MANAGER` |
| Accounts head / bursar | Fee structures, reconciliation, Tally, audit | `ACCOUNTANT` |
| Fee clerk / cashier (counter) | Cash and cheque at the counter, receipts, daily handover | `FRONT_DESK` (cash limit, BR-PAY-07) |
| Hostel warden / house master | Rooms, beds, roll-call (SIS), mess | New role or `FRONT_DESK` scoped (gap) |
| Parent / guardian | Pays, gets receipts, books PTM slots, receives circulars | `CONSUMER` |
| Student | Mostly no direct login below class 9; older students may book sports facilities | New: dependent person without contact (gap) |
| Auditor / CA, trust auditor, fee-regulation committee | Read-only finance, audit trail | `AUDITOR` |

---

## 2. Jobs to be done

| Group | Jobs | Owner system today |
|---|---|---|
| **A. Fee setup** | Define fee heads per grade; instalment calendar; concessions (sibling, staff ward, merit, need-based, RTE); transport slabs by route/stop; hostel and mess; publish fee structure to parents (often required by regulation) | ERP fee module / Excel |
| **B. Fee demand** | Raise instalment demands for the whole school; mid-year joiners; withdrawals; promotions roll-over; one-off charges (trip, exam, uniform) | ERP |
| **C. Collection** | Online (UPI, cards, netbanking) via gateway; counter cash and cheque; DD; NEFT; fee-finance partners (EMI); auto-debit; partial payment | Gateway + ERP + counter receipt books |
| **D. Receipts and documents** | Instant receipt; duplicate copies; fee certificate for income-tax (tuition fee deduction under the old regime); 80G for donations; no-dues certificate before TC | ERP / manual |
| **E. Dues follow-up** | Reminders (WhatsApp-first); late fee; defaulter lists by class; block report card/hall ticket (policy-sensitive); escalation to principal | ERP + WhatsApp groups |
| **F. Corrections** | Waivers, concession granted late (credit note), refunds (caution deposit on leaving, excess payment), cheque bounce | Manual journal entries |
| **G. Finance close** | Daily collection by mode/collector; bank/gateway reconciliation; Tally export; FY close; fee-regulation filings (audited accounts, fee proposals) | Accountant |
| **H. Facilities** | Classroom/lab/auditorium/ground scheduling (internal), weekend hire to outsiders (taxable), PTM and event slots, sports coaching batches, pool sessions | Paper registers, Google Sheets |
| **I. Estate and safety** | Fire NOC, building safety certificate, sanitation certificate, water testing, lift/AMC, CCTV uptime, bus fitness/permits, visitor management, staff police verification | Paper; compliance consultants |
| **J. Boarding** | Room and bed allotment per house, hostel fees, mess plans, laundry, pocket-money wallet, leave/out-pass | ERP hostel module / paper |
| **K. Communications** | Circulars to class/section, fee reminders, event invites, emergency broadcast (school closure), multilingual | WhatsApp groups, ERP app, SMS |
| **L. Academics (not PropSquare)** | Admissions enquiry/CRM, attendance, timetable, exams, report cards, LMS, homework, library | School ERP / SIS / LMS |

---

## 3. Fit matrix

Verdicts: **F0** fits as-is · **F1** configuration/template only · **F2** extend an existing context · **F3** new bounded
context · **F4** out of scope, integrate.

### 3.1 Capability by capability

| PropSquare capability | School need | Verdict | Evidence / reasoning |
|---|---|---|---|
| Tenant → many properties (ORG-01..08, BRD §5) | Trust/chain → campuses | **F0** | Tenancy model is exactly this; portfolio dashboard RPT-02 |
| Org-type templates (`tenancy.property_template`, migration `0006_tenancy_reference_data.sql`) | "School (Day)", "Boarding School" templates | **F1** | Template JSON carries modules, structure levels, unit types, charge heads, amenity categories, terminology, notification types, roles. New rows only (section 6) |
| Terminology dictionary (`org.terminology` flag) | Member→Student/Parent, Unit→Seat/Room, Maintenance→Fee | **F1** | Per-property dictionary, code keeps canonical names |
| Structure tree, 0–6 levels, bulk generator (PRP-*, `property_registry.structure_node`) | Physical: Campus > Block > Floor > Room; academic: Grade > Section | **F1 / F2** | One tree per property. Physical and academic trees compete for the same tree (risk R-3). Academic year versioning of the tree does not exist |
| Units (`property_registry.unit`, kinds `flat`/`parking`/`other`) | Boarding: rooms and beds are real units. Day school: no natural unit | **F1** (boarding) / see 3.4 (day) | `UnitKinds` in `packages/domain/property-registry/src/units.ts`; `parentUnitId` supports bed-in-room |
| Member (`residency.member`) | Parent/guardian | **F0** | Name, mobile/email, prefs, statuses |
| Member for a child | Student without mobile/email | **F2** | `residency.member` has `CHECK (mobile IS NOT NULL OR email IS NOT NULL)` (migration `0011_residency.sql` line 28): a child cannot be a member without inventing contact data |
| Occupancy types (`owner`, `tenant_occupant`, `family`, `lessee`) | Guardian-of relation (father, mother, legal guardian, sponsor), custody flags | **F2** | Fixed CHECK list in `0011_residency.sql` line 43 and `OCCUPANCY_TYPES` in `packages/domain/residency/src/occupancy.ts` |
| Primary billing contact, exactly one per unit (MEM-03) | One fee payer per student; but separated parents may split | **F0 / F2** | Single payer fits 90% of cases; split billing needs F2 |
| Join code + approval (IAM-04/05) | Parent self-onboarding by admission number | **F1** | Join request carries `unit_code`; works if student = unit (3.4) |
| Amenities, exclusive/shared, capacity, buffers (AMN-01..09, BR-BKG-01/02) | Auditorium, labs, grounds, pool sessions, PTM slots | **F0 / F1** | Exclusion constraint and shared-capacity proof are directly reusable |
| Eligibility by occupancy type / plan codes (`Eligibility` in `packages/domain/bookings/src/amenity.ts`) | Eligibility by grade, house, staff/outsider | **F2** | Eligibility keys are occupancy types and plan codes only |
| Paid booking saga (ADR-0006, BKG-04, BR-BKG-03) | Weekend hire to outsiders, coaching batches | **F0** | Outsider as member on the property; GST 18% charge head (section 5.4) |
| Recurring bookings (BKG-15, R1), multi-resource (AMN-12, R1) | Weekly timetable of lab/ground use; 4 badminton courts | **F0 when R1 ships** | Roadmap overlap |
| Internal timetable scheduling of classrooms | Daily periods for every section | **F4** | This is the SIS timetable engine; do not build |
| PTM / event slot booking | Parent books 10-minute slot with class teacher | **F1** | Amenity = "Class 5A PTM with teacher X", exclusive, slot 10 min, eligibility = guardians of that section (needs F2 eligibility) |
| Fee charge heads with HSN/SAC and tax rate in bp, 0 allowed (BIL-01, `charge-head.ts`, OQ-70) | Exempt education heads; taxable hire | **F0** | `taxRateBp` 0 allowed for exempt/nil |
| Fee plans: lines `fixed` / `per_area` / `per_unit_type`, one cycle per plan (BIL-02, `fee-plan.ts`) | Grade-wise fee with heads | **F1** for simple; **F2** for real schedules | See 3.2 |
| One live plan per target (`fee_plan_assignment_one_live_target`, `0033_receivables_plans.sql` line 124) and one non-overlapping recurring invoice per account (`invoice_recurring_once` + gist exclusion, `0031_receivables_invoices.sql` lines 86–91) | Tuition monthly + transport quarterly + annual charges, concurrently | **F2 (design-level)** | A student cannot hold two recurring plans with overlapping periods today. This is the single biggest receivables gap |
| Property cycle authoritative (OQ-63) | Different heads on different cycles | **F2** | Same root as above |
| Invoice run, preview, idempotent, resumable (BIL-05/06, BR-BIL-01, NFR-02) | Term demand for 3,000 students | **F0** | Throughput target 1,000 units < 5 min fits |
| Ad-hoc invoices (BIL-08) | Trip, exam, uniform, admission fee | **F0** | |
| Pro-rata by days (BIL-14, BR-BIL-07, `pro-rata.ts`) | Mid-year joiner: usually month-wise or "from the instalment of joining" | **F2** | Day-based formula is fixed by BR-BIL-07; school rules are period-granular |
| Advance credit, oldest-first application (BIL-12, BR-BIL-05) | Excess payment, annual prepayment | **F0** | |
| Late fee (BIL-15, **R1**) | Ubiquitous; per-day or slab, sometimes capped by regulation | **F2 (roadmap overlap)** | Not built; school variants (per day, slab, cap) exceed the BRD wording |
| Credit notes (BIL-16, **R1**) | Waivers, late concessions | **F2 (roadmap overlap)** | |
| Early/annual-prepayment discount (BIL-17, R1 P2) | "Pay annual fee by 30 April, get 5%" | **F2 (roadmap overlap)** | |
| Concessions (sibling, staff ward, scholarship, RTE) | Rule-based, percentage of specific heads, auditable | **F2** | No discount/concession entity anywhere in `packages/domain/receivables/src` |
| Online payments, per-entity gateway, webhook truth (PAY-01/03/08, BR-PAY-01/02) | Same | **F0** | Funds settle to the trust's own account: a strong selling point |
| Partial payment, minimum (PAY-02, OQ-111) | Instalment-of-instalment | **F0** | |
| Offline cash with limit and approval, cheque lifecycle, DD, bounce charge (PAY-04/05, BR-PAY-05/06/07) | School fee counter | **F0** | Arguably the best-fitting feature: cheque "subject to realisation" is standard in schools |
| Daily collection summary by mode/collector (PAY-10) | Counter handover | **F0** | |
| Settlement reconciliation (PAY-11) | Same | **F0** | |
| Payment links without login (PAY-12, R1) | WhatsApp fee link to a parent | **F0 when R1 ships** | |
| Auto-debit mandates (PAY-14, R2) | Monthly tuition e-mandate | **F0 when R2 ships** | |
| Refund to source (PAY-13, R1) | Caution deposit and excess refunds | **F2 (roadmap overlap)** | Booking deposits exist (`deposit-release.ts`), fee-side caution deposit refund does not |
| One payment = one account (`receivables.payment.account_id` NOT NULL FK, `0050_receivables_payments.sql`) | One parent pays for 2–3 siblings in one transaction | **F2** | Today: three payments, three receipts, three gateway orders |
| Gapless receipts per property × entity × series × FY (BR-MNY-05, `number_series` keyed in `0030_receivables_ledger.sql`; receipt kind `0051`) | Same; per campus entity | **F0** | |
| FY start month configurable (`financial_year_start_month`, `0029_receivables_foundation.sql` line 67) | Academic year ≠ FY for June- or August-start schools | **F2** | Same setting drives both billing periods (`periods.ts`) and numbering FY; decoupling needed (SCH-G07) |
| Receipt content, verification QR (RCT-03/08) | Same; plus "fee certificate" for income-tax, 80G receipts | **F0** / **F2** | 80G donation receipts are a different document class (SCH-G12) |
| Statement per account (BIL-13) | Student ledger / fee card | **F0** | |
| Reminders relative to due date (COM-03, BR-COM-03) | Same, WhatsApp-first | **F0** | |
| Announcements targeted by structure node, unit type, occupancy, defaulters (COM-04) | Circular to Class 5A guardians; to bus route 7; to hostel house | **F1 / F2** | Works for grade/section if they are structure nodes; route and house targeting need F2 |
| Channel consent ledger (`communications.channel_consent`, `0118_communications_preferences.sql`) | WhatsApp opt-in of guardians | **F0** | Base for a DPDP consent record (SCH-G10) |
| Quiet hours, emergency broadcast (COM-09, COM-12 R1) | School-closure alert | **F0 / R1** | |
| Multi-language templates (COM-14, R2) | Regional languages essential for state-board schools | **R2 overlap** | |
| Reports: dues ageing by unit (RPT-03), registers | Defaulter list by class/section | **F1** | If grade/section are structure nodes |
| Accounting export Tally (RPT-11, R2) | Almost mandatory for mid/large schools | **R2 overlap** | |
| Audit with crypto-shredding (ADR-0014) | Same; children's data erasure | **F0** | |
| Visitor management (R2), helpdesk (R2) | Child-safety visitor logs, parent grievances | **R2 overlap**, raised priority | |
| Asset and preventive maintenance (R3), vendor contracts (R3) | Fire extinguishers, lifts, RO plants, buses | **R3 overlap** | |
| Compliance certificates with expiry (fire NOC, building safety, sanitation, water test, bus fitness) | Required for affiliation and inspections | **F3 or R3** | MEM-12 (R2) has member/unit documents with expiry; an estate compliance register is new (SCH-G15) |
| Transport: routes, stops, bus allocation, GPS | Large operational domain | **F4** for operations/GPS; **F2** for transport *fees* by route/stop slab | |
| Hostel room/bed allotment | Rooms, beds, houses | **F1/F2** | Units with `parentUnitId` + occupancy; allotment run concept exists for parking (draw) but not for beds |
| Mess plans, pocket-money wallet | Prepaid wallet with spends | **F4 / out** | A stored-value wallet raises RBI PPI questions; integrate with a canteen/cashless vendor |
| Admissions, attendance, timetable, exams, report cards, LMS | Core school ERP/SIS | **F4** | Integrate; never build |

### 3.2 Deep dive: school fee collection on the receivables model

Tables refer to `infra/db/migrations/0029`–`0051`; domain to `packages/domain/receivables/src`.

| Receivables object | Current shape (evidence) | School mapping | Fits | Missing |
|---|---|---|---|---|
| `collecting_entity` | Effective-dated legal entity per property with GSTIN (nullable), bank details encrypted (`collecting-entity.ts`, `0029`) | The trust/society running the campus; a chain may have one entity per campus or one for all | Yes. Nullable tax registration suits GST-unregistered trusts | Fields for PAN, 12A/80G registration number and validity, UDISE code, affiliation number on documents (template data, SCH-G12); a second entity on the same campus (e.g. a transport company or a separate hostel trust) for different heads |
| `charge_head` | Name, `taxRateBp` 0–10000, HSN/SAC, ledger code, allocation priority (`charge-head.ts`) | Tuition, Admission, Annual, Development, Transport, Hostel, Mess, Activity, Exam, Lab, Caution Deposit, Late Fee, Facility Hire | Yes | Head **attributes**: refundable (caution deposit is a liability, not income), one-time-per-student (admission), regulated (counts toward fee cap), tax-deductible (tuition component for parents' tax certificate), collecting entity override |
| `fee_plan` + `fee_plan_line` | Lines `fixed` / `per_area` / `per_unit_type`; one `cycle` per plan; member subjects only `fixed` (`fee-plan.ts` lines 184–190) | "Grade 5 fee structure 2026-27" | Fixed amounts per head: yes | (1) **Per-line schedule** (tuition monthly, transport quarterly, annual once in April, admission once ever); (2) **Unequal instalments** (40/30/30 on named dates); (3) **Slab lines** by attribute (transport by route/stop distance band, hostel by room type); (4) **Academic-year versioning** of the plan |
| `fee_plan_assignment` | Targets `unit`, `structure_node`, `unit_type`, `member`, `property_members`; one live plan per target (unique index); resolution individual > node > type (BR-BIL-02, `resolution.ts`) | Grade node → grade plan; individual override for special cases | Grade-wise via structure node: yes | **Several concurrent plans per subject** (tuition plan + transport plan + hostel plan); assignment by **attribute** (route, house, day-scholar vs boarder) |
| `invoice_run` | Preview, approval, idempotent posting per account × plan × period (BR-BIL-01); exceptions listed | Term/month demand run | Yes | Run per **schedule instalment** rather than per property cycle (OQ-63 makes the property cycle authoritative); preview should show concessions applied |
| `invoice` (+lines) | Recurring/ad-hoc/opening; `bill_to_member_id` + sealed bill-to name; period; gist exclusion on overlapping recurring periods per account | Fee demand note / fee bill | Yes for one schedule | Overlap exclusion blocks concurrent schedules (needs re-keying by schedule or plan); **student name + guardian name** both on the document; academic year label |
| `billable_account` | Exactly one of `unit_id` / `member_id`; balance and advance ledger-derived (`0030` lines 10–33) | Student fee account | Yes, if the student is the unit or a member | **Beneficiary ≠ payer**: the account belongs to the student; the payer is a guardian. No "family/guardian account" that groups siblings |
| `payment` + `payment_allocation` | Payment bound to one account (`0050`); allocation oldest due first, then head priority (BR-PAY-04, `allocation.ts`) | Parent pays the term fee | Single child: yes | **Family payment** splitting across sibling accounts in one transaction with one gateway order; **per-head allocation choice** (parent pays transport only); payer identity on the receipt distinct from the student |
| `advance_credit` | Lots, oldest first, explicit reversal (`credit.ts`, OQ-62) | Excess or annual prepayment | Yes | Transfer of credit between sibling accounts (with audit); credit from a scholarship sponsor |
| `number_series` | Per property × entity × kind (`invoice`, `opening`, `receipt`) × FY; prefix `^[A-Z0-9-]{1,4}$`; row-locked (BR-MNY-05) | Campus receipt series | Yes | Kinds for **credit note** (R1 anyway), **donation (80G) receipt**, possibly **fee certificate**; FY must stay the Indian FY even when the academic year differs |
| `receipt` | One per successful payment (BR-PAY-08), provisional for cheques, verification token | Fee receipt | Yes, strong fit | Student name, admission number, class/section, academic year and heads paid; parent PAN optional (for tax certificate); 80G receipts are a separate document |
| Pro-rata (`pro-rata.ts`, BR-BIL-07) | Day-based for move-in | Mid-year admission | Partially | School policies: "full instalment if joined before the 15th", "from the next instalment", "annual charge in full regardless" → a **policy enum per head** |
| Opening balances (BIL-11) | Import dues/advances | Migration from previous ERP | Yes | Per-head opening (arrears by head) is useful for regulation reports |
| Reconciliation (R-01) | Nightly ledger and series check | Same | Yes | — |

**Concepts with no home today**

1. **Payer ≠ beneficiary and guardian relationships.** Student (beneficiary, usually no login) ↔ one or more guardians
   (relationship, custody/contact flags, fee-paying share). Separated parents: two payers each responsible for named
   heads or a percentage, each seeing only their share (BR-ACC-02 equivalent). Court-order situations (one parent
   barred from contact or information) must be representable.
2. **Concessions / discount rules.** Typed (sibling: 2nd child 10% tuition; staff ward: 50% tuition; merit
   scholarship; need-based; RTE 100%), scoped to heads, effective-dated per academic year, approved by the principal,
   shown as a separate negative line (BR-MNY-02 per-line rounding holds), and reported (concession register is a
   standard fee-regulation and audit artefact).
3. **Third-party payer: RTE 12(1)(c) reimbursement.** The school charges the RTE child nothing; the state reimburses
   the lesser of per-child expenditure and actual fee (section 5.2). Model: a sponsor/third-party account (the state
   department) receiving a claim invoice for a cohort, settled months later, partially. This is "payer ≠ beneficiary"
   at cohort scale.
4. **Instalment schedule.** Named instalments with due dates and percentages per head; late fee per instalment.
5. **Academic-year cohorts.** Grade/section per academic year as billing groups; promotion rolls every student to the
   next grade's plan on a date without touching posted invoices (BR-BIL-03 snapshot already protects history).
   With student-as-unit, promotion is `UnitPatch.structureNodeId` (`packages/domain/property-registry/src/units.ts`
   line 129), which is already supported.
6. **Withdrawal / transfer certificate.** "No dues" check before a TC: a published `AccountStanding`-like query
   (BR-BKG-06 pattern) consumed by the SIS through the API.
7. **Caution deposit lifecycle.** Collected at admission, held as a liability, refunded or adjusted at exit. The
   booking deposit release (`deposit-release.ts`, migrations `0108`–`0111`) is the pattern to generalise.

### 3.3 Facilities

| Facility | Mapping | Verdict |
|---|---|---|
| Auditorium, seminar hall, AV room | Exclusive amenity, approval mode, deposit, add-ons (AMN-10 R1) | F0 |
| Labs, computer lab | Exclusive amenity for internal booking by staff; but daily use is timetable-driven (SIS) | F1 (ad-hoc), F4 (timetable) |
| Sports grounds, courts, pool | Shared (pool sessions, capacity) or exclusive (ground hire); multi-resource R1 | F0 / R1 |
| Weekend hire to outsiders | Paid booking with taxable charge head and outsider as member; collecting entity may need GST registration | F0 product-wise; F1 tax config; legal check |
| PTM / counselling slots | Exclusive amenity per teacher with short slots; eligibility by section | F1 + SCH-G09 |
| Coaching batches (swimming, skating) | Membership plans MEM-10 (R1) or recurring bookings BKG-15 (R1) | R1 overlap |
| Hostel rooms/beds | Units (room) with child units (bed); occupancy = student | F1/F2 |
| Canteen vendor | Vendor directory (R2) and rent/licence fee invoice to vendor as member | F1 for invoicing; R2 for vendor |
| Buses | Asset (R3); route fee slabs F2; GPS F4 | Mixed |
| Estate maintenance and safety compliance | Asset & PM (R3), helpdesk (R2), new compliance register | R2/R3 + F3 candidate |

### 3.4 Interim mapping usable without schema change ("student as unit")

For a design-partner pilot, a school can be configured on today's model without code changes:

| School concept | Mapped to | Consequence |
|---|---|---|
| Campus | Property | Fine |
| Grade > Section | Structure levels (`structureLevels: ["Grade", "Section"]`) | Fee plan per grade node (BR-BIL-02); circulars by section node (COM-04); dues by section |
| Student | Unit, `code` = admission number, `kind: other`, unit type = "Day scholar"/"Boarder" | Billable account per student; plan limits count students (a natural pricing meter) |
| Father/mother | Member with occupancy `owner` (primary billing contact) and `family` | Guardian sees dues while occupancy active (BR-ACC-02); invites second parent (MEM-07) |
| Promotion | Move units to the next grade node before the first run of the year | History intact (BR-BIL-03) |
| Concession | Individual plan assignment with reduced fixed amounts | Works, but no concession register and one plan per student |
| Transport, annual, admission | Ad-hoc invoices (BIL-08) | Manual, no schedule |
| Facilities | Amenities | Fine |

**Limits:** no student name on the unit (arguably good for DPDP minimisation, bad for receipts — the receipt would show
the guardian and the admission number); one recurring plan per student; sibling payments are separate; physical
rooms cannot also be structure; parking and area fields are meaningless. Acceptable for a pilot measuring collection
efficiency, not for general availability.

---

## 4. Gap register

Severity: **Critical** blocks a credible school offering · **High** blocks mid-size schools · **Medium** workaround exists ·
**Low** nice to have. Effort: S < 1 week, M 1–3 weeks, L 3–6 weeks, XL > 6 weeks (one slice team).

| ID | Gap | Verdict | Severity | Effort | R1–R3 overlap | Dependencies |
|---|---|---|---|---|---|---|
| SCH-G01 | Several concurrent recurring fee schedules per student (per-line or per-plan schedule; relax one-plan-per-target and re-key the recurring-invoice uniqueness and gist exclusion by schedule) | F2 Receivables | Critical | L | None (OQ-63 would need revisiting) | Owner ruling on BR-BIL-01 wording |
| SCH-G02 | Instalment calendar: named instalments, due dates, unequal percentages, per-academic-year | F2 Receivables | Critical | M | BIL-04 cycles only | G01 |
| SCH-G03 | Dependent person (child) without contact details, with guardian relationships, custody/visibility flags | F2 Residency (+ Identity none: no login) | Critical | L | MEM-07 family invites | DPDP design (G10) |
| SCH-G04 | Payer ≠ beneficiary: guardian payer on documents; split payers by head or percentage | F2 Receivables + Residency query | High | L | — | G03 |
| SCH-G05 | Family payment across sibling accounts in one gateway order and one receipt (or one payment with multi-account allocation) | F2 Receivables | High | L | — | Touches BR-PAY-08 (one receipt per payment), ADR-0015 lock order (ascending account ids already defined) |
| SCH-G06 | Concession and scholarship rules (sibling, staff ward, merit, need, RTE), approval, register | F2 Receivables | Critical | M | BIL-17 discounts (R1, P2) | G01; approval pattern from PAY-07 |
| SCH-G07 | Academic year decoupled from financial year: billing calendar per academic year, numbering per Indian FY | F2 Receivables | High | M | — | `financial_year_start_month` semantics; CA sign-off (LG-05) |
| SCH-G08 | Late fee variants: per day, per instalment slab, cap, waiver with approval | F2 Receivables | High | M | **BIL-15 (R1)** | G02 |
| SCH-G09 | Booking and announcement eligibility/targeting by cohort attributes (grade, section, house, route, boarder) | F2 Bookings, Communications | Medium | M | COM-04 targeting | G03 / cohort model |
| SCH-G10 | Children's data: guardian-as-consent-giver, consent record per purpose, no child-directed tracking or marketing, minimal child fields, retention | F2 Residency, Communications, Audit | Critical (legal) | M | DPDP gaps G3/G4 in doc 04 | Counsel (LG-04) |
| SCH-G11 | Credit notes and waivers against posted fee demands | F2 Receivables | High | M | **BIL-16 (R1)** | — |
| SCH-G12 | Document classes: 80G donation receipt (Form 10BD/10BE data), annual fee certificate (tuition component), no-dues certificate; entity fields (PAN, 80G/12A, UDISE, affiliation no.) | F2 Receivables | Medium | M | RCT templates | Donation flows are not invoices: needs a "donation" payment kind and series |
| SCH-G13 | Caution deposit as a liability with refund at exit; refund to source | F2 Receivables | Medium | M | **PAY-13 (R1)** | Generalise booking deposit release |
| SCH-G14 | Third-party sponsor account (RTE state reimbursement, corporate/NGO scholarship) with cohort claim invoices | F2 Receivables | Medium (High in RTE-heavy states) | M | — | G04, G06 |
| SCH-G15 | Estate compliance register: certificates with issuer, validity, expiry reminders, evidence upload (fire NOC, building safety, sanitation, water, bus fitness, lift) | F3 "estate-compliance" or early slice of R3 assets | Medium | M | MEM-12 (R2), R3 assets | Object storage signed uploads exist |
| SCH-G16 | Mid-year joiner and leaver policy per head (period-granular pro-rata, full-instalment rules) | F2 Receivables | Medium | S | BIL-14 | Conflicts with BR-BIL-07 day formula: needs ruling |
| SCH-G17 | Transport fee by route/stop slab; hostel fee by room type; attribute-based plan lines | F2 Receivables (+ registry attributes) | Medium | M | — | G01 |
| SCH-G18 | Roles: Principal, Fee clerk, Warden, Transport in-charge as labels on existing roles; custom roles later | F1 now, R2 for custom | Low | S | IAM-11 (R2) | — |
| SCH-G19 | SIS/ERP integration: student roster and guardian sync, promotions, withdrawals, no-dues query (inbound API + outbound events) | F2 (public API) | High | L | **Public API and webhooks (R3)** | G03; API-first already (API-01) |
| SCH-G20 | Tally export with head-wise ledgers | R2 | High for mid/large | M | **RPT-11 (R2)** | — |
| SCH-G21 | Regional-language circulars and templates | R2 | High for state-board | M | **COM-14 (R2)** | — |
| SCH-G22 | Visitor management with child-pickup authorisation | R2 module | Medium | L | **Visitor management (R2)** | G03 (authorised pickup persons) |
| SCH-G23 | Physical and academic structure in one property (rooms vs grades) | F2 Property registry (second tree or "cohort" outside the tree) | Medium | M | — | Choice between G03-cohort model and tree reuse |
| SCH-G24 | Fee-regulation compliance aids: published fee structure, year-on-year increase report per head vs cap, head whitelist per state | F1 (reports) + F2 (validation) | Medium (High in Delhi) | M | Reports (RPT) | G06, G07 |
| SCH-G25 | Auto-debit e-mandate and fee-finance partner settlement (EMI providers pay school in lump sum) | R2 + F2 | Medium | M | **PAY-14 (R2)** | Payment mode "financier" with external reference |

---

## 5. Regulatory and compliance impacts on design

### 5.1 Children's data: DPDP Act 2023 and DPDP Rules 2025

Facts (from sources below):

- Section 9 of the Act requires **verifiable parental consent** before processing a child's (under 18) personal data and
  bars **tracking, behavioural monitoring and targeted advertising** directed at children. Rule 10 sets out how a
  fiduciary verifies the parent is an identifiable adult: reliable identity/age details already held, or details or a
  virtual token from an authorised entity (including DigiLocker).
- The **Fourth Schedule** (referenced from the rule on exemptions) lists classes exempted to a limited extent.
  **Educational institutions** may track and behaviourally monitor children only for their educational activities or in
  the interests of the safety of enrolled children; **crèches/day-care** for safety; **transport providers engaged by
  schools** may track location during travel to and from the institution. The Note defines "educational institution"
  broadly (includes vocational).
- Child-data obligations largely commence 18 months after notification (reported as around 13 May 2027). Before that
  date the platform should already be built to the end state.
- The school is the **Data Fiduciary**; PropSquare is a **Data Processor** for school data. Commentators note the
  consent obligation sits with the school as fiduciary when the vendor acts only as processor.

Design impact (research view; counsel must confirm):

| Area | Impact |
|---|---|
| Residency (member/occupancy) | Model the **guardian as the consenting principal** and the student as a dependent record with minimal fields (name, admission no., grade/section, date of birth only if needed for age-based rules). No mobile/email for children below a configurable age; that removes the `mobile OR email` constraint for dependents only (SCH-G03). Store guardian-student relationship and who may consent |
| Consent record | Extend the append-only `communications.channel_consent` pattern (`0118`) into a general **consent ledger** per guardian × purpose × version, with the verification basis used (school-held KYC at admission, DigiLocker token, etc.). Doc 04 G3 already flags "no consent-record entity" |
| Identity | Students under the threshold get **no login** by default. If older students get logins (e.g., to book sports slots), the account is created under the guardian's consent and is purpose-limited; no profiling |
| Communications | Children are never message recipients for promotional content; only guardians. No open/click tracking on messages to children (the open/click-as-read decision for SES in OQ-376 should default off for any child recipient). Announcements are informational; marketing to parents is a separate purpose with separate consent |
| Bookings | Booking history of a child is "behavioural" data: retain only as long as needed, don't derive analytics on individual children; aggregate utilisation only (RPT-06 is already aggregate) |
| Reporting / AI (R3 "collection forecasting") | Forecasts operate on guardian accounts, never on child behaviour; exclude child-level features |
| Audit and erasure | Crypto-shredding (ADR-0014) works; fee records are retained under financial-record rules (never deleted) while the child's PII is shredded after the retention period |
| Logs/observability | Already "no PII"; add admission numbers to the PII list (they identify children) |
| Location | PropSquare should not ingest bus GPS; leave it with the transport vendor who holds the specific Fourth Schedule exemption |

### 5.2 RTE Act section 12(1)(c)

Private unaided (non-minority) schools must admit at least 25% of the entry class from weaker sections and
disadvantaged groups; the state reimburses the **lower of its per-child expenditure and the fee actually charged**,
at rates each state notifies. Design impact: RTE students carry a 100% concession on reimbursable heads (other heads
may still be charged per state rules), and the state is a **third-party payer** with slow, partial settlements
(SCH-G06, SCH-G14). Minority unaided schools are outside 12(1)(c) per a Supreme Court ruling noted in the sources:
the concession type must be configurable, not hard-wired.

### 5.3 State fee-regulation laws

| State | Instrument | Design-relevant content |
|---|---|---|
| Delhi | Delhi School Education (Transparency in Fixation and Regulation of Fees) Act, 2025, notified 14 Aug 2025 | School-level fee regulation committee; approved fee binding for 3 academic years; caps on registration (₹25) and admission charges (₹200) reported; heavy per-student penalties. Needs: fee structure frozen per block of years, head whitelist and caps, evidence reports |
| Maharashtra | Maharashtra Educational Institutions (Regulation of Fee) Act, 2011 (in force 2014; amended 2018) | PTA executive committee approves fees; divisional fee regulatory committees for disputes. Needs: fee proposal versioning and approvals |
| Tamil Nadu | Tamil Nadu Schools (Regulation of Collection of Fee) Act, 2009 | State committee fixes fees per school; collecting above fixed fee is barred. Needs: plan amounts validated against a fixed ceiling per grade |
| Gujarat | Gujarat Self-Financed Schools (Regulation of Fees) Act, 2017 | Fee Regulatory Committee scrutinises proposed fees and accounts; caps by band reported. Needs: per-head reporting |
| Karnataka | Karnataka Education Act, 1983 | High Court (2023) struck down the state's power to prescribe fees for unaided schools under s.48 (status of appeal to be checked) |

Design principle: **regulation is configuration** (CLAUDE.md §1.12). A per-property "fee regulation profile" (allowed
heads, caps, freeze period, approval evidence) validates fee plans at creation and produces a compliance report; no
state-specific code branches (SCH-G24).

### 5.4 GST

- Notification 12/2017-Central Tax (Rate), entry 66: services **by an educational institution to its students,
  faculty and staff** are exempt; "educational institution" includes pre-school and education up to higher secondary.
  Services **to** such institutions (transport of students/staff, catering incl. mid-day meals, security/cleaning/
  housekeeping within the premises, admission/exam-related services) are also exempt for pre-school to higher
  secondary. Hostel accommodation provided by the school to its own students is generally treated as part of exempt
  education services (to confirm with CA).
- Commentary flags that a **third-party** caterer or transporter billing students directly is taxable; the canteen
  vendor billing students is outside the exemption.
- **Facility hire to outsiders** (auditorium, ground) is a commercial supply, generally taxable at 18% (no AAR
  directly on point found; treat as a CA question). Once taxable turnover crosses the threshold the trust registers
  for GST and must issue tax invoices numbered per FY under CGST Rule 46: this is why numbering must stay on the
  Indian FY even for August-start schools (SCH-G07).
- Product impact: charge heads already allow 0 bp and HSN/SAC; templates should ship education heads at 0% with a
  note, and the hire head at 18% with SAC for renting of immovable property, all editable (BRD Q-07).

### 5.5 Income tax: 80G and fee certificates

Donations to an 80G-approved trust need a statement of donations (Form 10BD) by 31 May after the FY and a donor
certificate (Form 10BE) generated from it (Rule 18AB, with successor forms under the Income-tax Act, 2025 per the ITD
FAQ). Product impact: donations are not fee invoices; they need a donation payment kind, donor PAN capture (sensitive),
a separate series and an annual export in the department's format (SCH-G12). Separately, parents claim tuition-fee
deductions (old regime, s.80C) using a school certificate showing the tuition component only: charge-head attribute
"tax-deductible tuition" (SCH-G12).

### 5.6 Affiliation and safety norms

- CBSE Affiliation Bye-Laws 2018 require, among others, a **fire safety certificate**, **building safety
  certificate**, health/sanitation and drinking-water compliance, and adherence to state/municipal/transport
  department prescriptions; infrastructure is verified by the inspection committee against Chapter 4 (classroom
  minimum 500 sq ft per circular). Design impact: the estate compliance register (SCH-G15) with expiry reminders and
  evidence, and room areas already supported by `unit.area_x100` (structure-as-rooms).
- Ministry of Education **Guidelines on School Safety and Security 2021** (issued pursuant to a Supreme Court order,
  aligned with POCSO) and the NCPCR manual (Sept 2021) cover safety audits, staff verification, visitor management
  and CCTV monitoring. Design impact: visitor management (R2) should be raised for schools, with authorised-pickup
  persons per child; PropSquare should **not** store CCTV footage (integrate with the VMS vendor; record only uptime/
  maintenance tickets).

---

## 6. Proposed org-type templates

Both follow the existing template JSON shape in `infra/db/migrations/0006_tenancy_reference_data.sql`. All values are
defaults, editable after provisioning (BRD §5). Items marked † need a gap closed first.

### 6.1 "School (Day)"

| Setting | Value |
|---|---|
| `code` / release | `SCHOOL_DAY` / proposed R1 or R2 (business decision) |
| `modules` | `structure`, `members`, `amenities`, `booking`, `billing`, `communications`, `reports` (parking off) |
| `hasUnits` / `billingBasis` | Interim: `true` / `per_unit` (student-as-unit, 3.4). Target: `per_student` † (SCH-G03) |
| `structureLevels` | Interim: `["Grade", "Section"]`. Target: academic cohorts outside the tree †, physical `["Campus", "Block", "Floor", "Room"]` |
| `unitTypes` | Interim: `["Day scholar"]`; target: rooms `["Classroom", "Lab", "Hall", "Office"]` |
| `defaultChargeHeads` (tax bp) | Tuition 0, Admission (one-time †) 0, Annual 0, Development 0, Transport 0, Activity 0, Exam 0, Lab 0, Caution Deposit (refundable †) 0, Late Fee 0 (follows the principal supply; CA to confirm), Facility Hire 1800 |
| `amenityCategories` | Auditorium, Sports ground, Court, Swimming pool, Lab, Music/Art room, PTM slot, Counselling slot |
| `terminology` | member → Parent; members → Parents; unit → Student (interim) ; units → Students; maintenance → Fee; amenity → Facility; structure.grade → Class; structure.section → Section; resident → Parent; invoice → Fee demand |
| Roles (labels on existing roles) | TENANT_ADMIN → Trust admin; PROPERTY_MANAGER → Principal / Administrator; ACCOUNTANT → Accounts; FRONT_DESK → Fee clerk; AUDITOR → Auditor; CONSUMER → Parent |
| `notificationTypes` | invitation, invoice_posted (fee demand), payment_received, payment_failed, dues_reminder, booking_confirmed, booking_reminder, booking_cancelled, approval_needed, announcement (circular) |
| Billing defaults | Cycle quarterly (interim) or instalment calendar †; FY start April; partial payments on; cheque credit on receipt off; cash limit ₹20,000 (BR-PAY-07 default); pro-rata off (school policy †) |
| Reminders | 7 days before, on the day, 3, 10, 20 days after (schools escalate slower than societies; COM-03 configurable) |
| Booking defaults | PTM slots 10 min, exclusive, eligibility = guardians of the section †; outsider hire approval mode on, deposit on |
| Communications | Quiet hours 20:00–07:00; channels WhatsApp + in-app + email; regional languages when COM-14 lands |

### 6.2 "Boarding School"

As 6.1, plus:

| Setting | Value |
|---|---|
| `code` | `SCHOOL_BOARDING` |
| `modules` | 6.1 + structure used for hostels |
| `structureLevels` | `["Campus", "House", "Floor", "Room"]` with beds as child units (`parentUnitId`) |
| `unitTypes` | `["Dorm room", "Bed", "Single room"]` |
| Billing subject | Student (target) with hostel plan by room type † (SCH-G17) |
| Extra charge heads | Hostel 0 (to own students), Mess 0 (own mess; third-party caterer differs), Laundry 0, Infirmary 0, Travel/escort 0, Pocket money — **not** a charge head (wallet out of scope, see 7) |
| Amenity categories | + Infirmary appointment, Visiting room slot (parents' visit days), Guest room |
| Roles | + Warden (label on FRONT_DESK scoped to a property; finer scoping needs custom roles R2) |
| Notifications | + emergency broadcast (COM-12, R1) for health/safety events |

### 6.3 Notification rule examples

| Rule | Trigger | Recipients |
|---|---|---|
| Fee demand posted | `invoice_posted` | Primary payer guardian (+ co-guardian if configured) |
| Instalment reminder | due date offsets | Payer guardian; stops at payment (BR-COM-03) |
| Late fee applied † | late-fee posting | Payer guardian |
| Concession approved † | concession approval | Payer guardian, accounts |
| Circular | announcement | Guardians of target cohort |
| Facility hire confirmation | `booking_confirmed` | Outsider hirer |

---

## 7. Integration map

| System | Direction | What flows | Contract style | Notes |
|---|---|---|---|---|
| School ERP / SIS (Entab CampusCare, Fedena, Teachmint, MyClassboard, Edunext, in-house) | Inbound | Student roster, guardians, grade/section, admission/withdrawal, promotion | REST bulk import + idempotent upsert by external id; later outbound webhooks (R3) | SIS is system of record for students; PropSquare stores the minimum for billing (DPDP minimisation) |
| School ERP / SIS | Outbound | Dues standing per student ("no dues" for TC, hall-ticket policy), payment and receipt events | Published read API + outbox-driven webhooks (R3 public API) | Same pattern as `AccountStanding` (BR-BKG-06) |
| LMS | None | — | — | Out of scope |
| UDISE+ | None (reference only) | UDISE code printed on documents | Manual field | No API integration needed; UDISE+ data entry stays in the school |
| Transport GPS / bus-tracking apps | Optional outbound | Route membership for transport fee slabs (inbound) | CSV/REST | PropSquare never stores live location (DPDP Fourth Schedule exemption sits with the transport provider) |
| Biometric / RFID attendance, access control | None in scope | — | — | BRD excludes hardware; R3 access-control integrations |
| Tally / Zoho Books | Outbound | Head-wise ledgers, receipts, concessions, deposits | File export (R2, RPT-11), API later | Most requested by school accountants |
| Payment gateway (Razorpay) | Both | Orders, webhooks, settlements | Existing ADR-0016 design | Per-campus merchant account |
| Fee-finance providers (EMI partners) | Inbound | Lump-sum settlement on behalf of a parent | Offline payment mode "financier" + reference (SCH-G25), later API | Avoid becoming a lender's servicer |
| Cashless canteen / wallet vendors | None | — | — | Stored-value wallets are PPI-regulated; integrate or exclude |
| CCTV / VMS | None (tickets only) | — | — | Keep footage out of PropSquare |
| WhatsApp BSP (Touchbaze) | Outbound | Templates (utility category for fees) | Existing ADR-0018 | School templates per language |
| DigiLocker (consent verification) | Optional | Parent age/identity token for verifiable consent | Via school's KYC at admission first; DigiLocker later | Counsel decides which basis the school uses |

Boundary: **PropSquare = money, facilities, estate, notices. ERP/SIS = learners, academics, staff HR.** Where a school
has no ERP (micro/small), PropSquare's minimal student roster suffices for fees; it must not grow attendance or exams.

---

## 8. Design-breaking risks vs CLAUDE.md non-negotiables

| # | Risk | Non-negotiable touched | Mitigation |
|---|---|---|---|
| R-1 | Allowing several recurring plans per student weakens the "one recurring invoice per account, plan and period" guarantee (BR-BIL-01) and the gist overlap exclusion | §1.6 ledger-first; BR-BIL-01 | Re-key uniqueness to (account, plan, schedule instalment) and keep idempotency proven by the invoice-run concurrency harness; needs an owner ruling on BR-BIL-01 wording, recorded in OPEN_QUESTIONS (precedence rule §0) |
| R-2 | Family payment across sibling accounts conflicts with "exactly one receipt per payment" (BR-PAY-08) and the one-account payment row | BR-PAY-08, ADR-0015 lock order | Option A: one payment, one receipt, allocations across accounts locked in ascending id order (already the defined lock order). Option B: one gateway order, N payments, N receipts (keeps BR-PAY-08 literally). B is safer; A is nicer for parents. Decide by ADR |
| R-3 | Using the structure tree for grades and sections mixes academic cohorts with physical space and makes promotions mutate the registry yearly | §3 context ownership; §12 configuration is data | Interim only. Target: cohort membership as a Residency concept (student × academic year × grade × section), physical tree stays physical |
| R-4 | "School-specific" branches in receivables (RTE, concessions) | §1.12 no code branch per organisation type | Generic concepts: *concession rule*, *third-party payer*, *instalment schedule*, *regulation profile*. Schools are just configuration; the same concepts serve colleges, hostels, clubs |
| R-5 | Storing child PII (names, DOB, class) in a platform built for adults | §1.14 no real PII in tests; §10 no PII in logs; DPDP | Dependent records with minimal fields, guardian consent ledger, admission numbers treated as PII, synthetic seed for a "Demo School" only |
| R-6 | Concession or waiver edits to posted invoices | §1.6 append-only | Concessions apply at posting; late changes are credit notes (BIL-16) with approval; never edits |
| R-7 | Late fee or penalty computed client-side by the ERP | §1.13 logic on the server | Late fee is a domain function in Receivables; ERP only reads |
| R-8 | Using academic-year start as the FY for numbering | §1.7 gapless by FY (BR-MNY-05); CGST Rule 46 | Decouple billing calendar from numbering FY (SCH-G07) |
| R-9 | Admission or receipt numbers used as lookup keys by SIS integrations | §1.8 numbers never identifiers | External ids (SIS student id) and UUIDs only; receipt numbers only as display |
| R-10 | Accepting money for donations through fee flows | §1.9 payment truth; §1.11 no dual writes | Donation is its own payment kind and series; same gateway truth rules |
| R-11 | Pocket-money wallets turning PropSquare into a holder of funds | BRD value prop "never holds customer funds" | Exclude; integrate with a licensed provider |
| R-12 | Bus GPS or CCTV ingestion | DPDP; BRD hardware exclusion | Exclude |

---

## 9. Market and commercial notes

### 9.1 Size

- UDISE+ 2024-25: **14.71 lakh schools** and **24.69 crore** students (pre-primary to higher secondary); private
  unaided enrolment grew while government enrolment fell; private share about 39% (2024-25), reported to cross 40% in
  2025-26.
- Private unaided recognised schools: about **3.4 lakh** (2024-25, secondary analysis of UDISE+ tables).
- The fee-paying addressable market for PropSquare is the private unaided segment plus fee-charging aided schools
  and preschools (preschools are under-counted in UDISE+).

### 9.2 Competitors

| Player | Category | Relevance |
|---|---|---|
| Entab CampusCare | Full school ERP (reported 900–1,200+ schools; reported joining Nelnet Business Services in Oct 2026) | Strong in CBSE mid/large; fee module bundled |
| Fedena | Open-core ERP | Price-competitive, global |
| Teachmint | ERP + digital boards + fee collection | Aggressive bundling; acquired MyClassCampus (reported) |
| Classplus | Coaching/tuition platform | Adjacent (coaching), not K-12 fees |
| MyClassboard, Edunext, many regional ERPs | ERP with fee module | Commodity pricing |
| Razorpay (incl. school fee products), other gateways | Payments | Gateway, not a fee-ledger system |
| Jodo, GrayQuest | Fee financing (no-cost EMI) and collection | They pay schools upfront and collect from parents; partner rather than compete |

Indicative ERP pricing found online: ₹5–₹10 per student per month for low-end tools, ₹50–₹600 per student per year
across tiers; small schools pay roughly ₹12K–₹30K a year (vendor/blog figures, unverified).

### 9.3 Pricing fit

BRD §2 prices per active unit or member in tiers (Q-02 open). For schools the natural meter is **active student
(billable account) per year**, which maps to "active units" in the interim mapping. Market anchors suggest ₹100–₹300
per student per year for a fee-and-facilities product, with messaging passed through. Payment MDR stays with the
school's own merchant account (no change).

### 9.4 Recommended wedge

1. **"Fee office in a box" for 500–3,000-student private CBSE/state-board schools and small chains (3–20
   campuses)** that already have an academic ERP but whose fee collection, counter cash/cheque and receipts are weak.
   Lead with: per-campus settlement to the trust's own account, gapless verifiable receipts, cheque lifecycle, daily
   cash handover, WhatsApp reminders, defaulter lists by class, auditor read-only access.
2. **Facilities as the second hook:** auditorium/ground hire to outsiders (new revenue for the school, taxable,
   deposits) and PTM slot booking.
3. **Boarding schools** as a later wedge: rooms, beds, hostel fees and estate compliance map well to the property
   model.
4. **Not a wedge:** micro preschools (price), full-ERP replacement, international schools needing multi-currency
   (no FX in BRD).

Integration posture: sit **beside** the ERP (roster in, standing out). Partner with fee-finance providers rather
than compete.

---

## 10. Open questions for business

1. Is education a target vertical for R1/R2, and which release would carry the School templates? (BRD §3 lists only
   Commercial, Mall, Entertainment for R1.)
2. Interim pilot on the "student as unit" mapping: acceptable as a design-partner configuration, or must the
   dependent-person model (SCH-G03) exist first?
3. Family payments: one payment and receipt across siblings, or one gateway order producing one receipt per child
   (R-2)?
4. Should BR-BIL-01 be reworded to allow several concurrent fee schedules per billable account (R-1)?
5. Which concession types are in the first school release (sibling, staff ward, merit, need, RTE)? Who approves?
6. RTE reimbursement tracking: in scope (third-party payer, SCH-G14) or reporting-only?
7. Are donations and 80G receipts in scope, given they are not fees?
8. Late fees: pull BIL-15 forward for schools, and which variants (per day, slab, cap)?
9. Academic year vs FY: confirm numbering stays on the Indian FY for every school (CA sign-off, LG-05).
10. DPDP: does counsel treat fee billing of a child as requiring verifiable parental consent through the school, and
    which verification basis is acceptable (school's admission KYC vs DigiLocker)? Is PropSquare a processor only?
11. Minimum child data PropSquare may hold: name, admission number, grade/section; is date of birth needed?
12. Should students ever have logins (senior students booking facilities)? At what age, and under whose consent?
13. Which states first? Delhi's 2025 Act and Tamil Nadu's fixed-fee regime imply fee-cap validation (SCH-G24).
14. Visitor management (R2) and an estate compliance register: raise priority for schools?
15. Tally export (R2) and multi-language (R2): are they launch requirements for schools, as accountants and
    state-board parents suggest?
16. Pricing meter: per active student per year? Bundle WhatsApp volume?
17. Fee-finance partners (Jodo, GrayQuest): partnership, or neutral support via an offline "financier" payment mode?
18. Transport: fees only (route slabs) or also route/stop management? (GPS stays out.)

---

## Sources

- DPDP Rules, Fourth Schedule (exemptions incl. educational institutions, crèches, transport): https://www.dpdpa.com/schedule/schedule4.html — "Fourth Schedule"
- DPDP Rules, Rule 10 (verifiable consent for children): https://dpdpa.com/dpdparules/rule10.html — "Rule 10"
- DSCI, FAQs on Children and PwD personal data: https://www.dsci.in/files/content/documents/2025/FAQs-on-Children-and-PwD-personal-data.pdf
- S.S. Rana / Chambers, "Schools, Coaching Centres & Platforms Processing Children's Data: Are You Compliant?": https://chambers.com/articles/schools-coaching-centres-platforms-processing-children-s-data-are-you-compliant
- SCC Online, "Digital Personal Data Protection Rules 2025: key highlights": https://www.scconline.com/blog/post/2025/12/26/digital-personal-data-protection-rules-2025-key-highlights/
- Storyboard18, "DPDP Rules carve out key exemptions for healthcare providers, schools and childcare services": https://www.storyboard18.com/digital/dpdp-rules-carve-out-key-exemptions-for-healthcare-providers-schools-and-childcare-services-processing-childrens-data-84208.htm
- GST Council flyer, "GST Education Services": https://www.gstcouncil.gov.in/sites/default/files/e-version-gst-flyers/GST_Education_Services.pdf
- Notification 12/2017-Central Tax (Rate), GST Council: https://gstcouncil.gov.in/node/4433 ; consolidated text: https://gstcouncil.gov.in/sites/default/files/2024-02/12-exemption_cgst-01.04.2019-revised.pdf
- Karnataka Commercial Taxes, GST update (catering clarification): https://gst.kar.nic.in/latestupdates/gst-update-20012018.pdf
- Telangana AAR Order 43/2022 (renting to schools taxable): https://gstcouncil.gov.in/sites/default/files/AAR/tsaar_order_no.43-2022_bollu_siva_gopala_krishna.pdf
- Disytax, "GST on School Fees, Transport, Hostel & Premises Rental" (secondary): https://disytax.com/gst-for-school-services/
- PIB, Ministry of Education, UDISE+ 2024-25: https://pib.gov.in/PressReleasePage.aspx?PRID=2161543
- UDISE+ 2024-25 booklet: https://dashboard.udiseplus.gov.in/report-new-v.6-demo2025/static/media/UDISE%2B2024_25_Booklet_existing.118ba29d4773e6372f72.pdf
- Education for All in India, UDISE+ 2024-25 analysis (private unaided counts): https://educationforallinindia.com/school-education-in-india-where-do-we-stand-analysis-of-udiseplus-2024-25-data/ ; 2025-26 private share: https://educationforallinindia.com/private-schools-cross-the-40-enrolment-mark-the-government-to-private-shift-in-udise-2025-26/
- Lok Sabha answer on RTE 12(1)(c) reimbursement: https://eparlib.nic.in/bitstream/123456789/650117/1/149337.pdf ; Delhi reimbursement note: https://www.edudel.nic.in/samagrashiksha/content/reimbursement.pdf
- Delhi School Education (Transparency in Fixation and Regulation of Fees) Act, 2025 (PRS): https://prsindia.org/files/bills_acts/acts_states/delhi/2025/Act4of2025DL.pdf ; SCC Online explainer: https://www.scconline.com/blog/post/2025/08/18/delhis-new-school-fees-law-school-education-transparency-in-fixation-and-regulation-of-fees-act/ ; Careers360 on caps: https://news.careers360.com/delhi-private-school-fees-hike-act-bill-notify-15-pc-parents-approval-audit-proof-30-days-protest-capital-expenditure-assembly
- Maharashtra Educational Institutions (Regulation of Fee) Act, 2011 (India Code): https://www.indiacode.nic.in/handle/123456789/15812
- Careers360, "State governments and the battle against fee hikes in private schools": https://news.careers360.com/state-governments-and-battle-against-fee-hikes-in-private-schools
- LiveLaw, Karnataka HC strikes down state power to regulate fees for unaided schools: https://livelaw.in/news-updates/karnataka-high-court-karnataka-education-act-1983-private-unaided-educational-institutions-article-14-219106
- CBSE Affiliation Bye-Laws: https://www.cbse.gov.in/cbsenew/aff-bye-laws.html ; safety conditions: https://www.cbse.gov.in/cbsenew/safety.html ; infrastructure conditions: https://cbse.gov.in/cbsenew/infra.html ; SARAS inspection procedure: https://saras.cbse.gov.in/SARAS/Manuals/CHAPTER_5_OPERATING-PROCEDURES_FOR_THE_INSPECTION_COMMITTEE.pdf
- Ministry of Education, Guidelines on School Safety and Security 2021: https://dsel.education.gov.in/sites/default/files/update/guidelines_sss.pdf ; PIB: https://dsel.education.gov.in/sites/default/files/update/PIB2048042.pdf
- NCPCR Manual on Safety and Security of Children in Schools (Sept 2021): https://ncpcr.gov.in/uploads/165650391762bc3e6d27f93_manual-on-safety-and-security-of-children-in-schools-sep-2021.pdf
- Income Tax Department, Form 10BD/10BE FAQ: https://www.incometax.gov.in/iec/foportal/help/all-topics/statutory-forms/popular-form/form10bd-10be-faq ; Forms 113/114 FAQ (Income-tax Act, 2025): https://www.incometaxindia.gov.in/documents/d/guest/form-113-114-faqs
- YourStory, Entab: https://yourstory.com/2020/12/delhi-school-management-startup-entab
- Inc42, Jodo funding: https://inc42.com/?p=350173 ; Jodo blog: https://www.jodo.in/blog ; GrayQuest (IIFL portfolio): https://www.iifl.com/portfolio/grayquest
- School ERP pricing (secondary, indicative): https://codingclave.com/guides/school-management-software-cost-india-2026 ; https://classmatrix.org/pricing.php ; https://schoolites.com/school-fee-management-software
