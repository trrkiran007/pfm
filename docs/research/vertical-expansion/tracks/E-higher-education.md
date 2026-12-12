# Track E — Higher education, coaching, training and student housing

> **Status: descriptive research, non-binding. Dated 2026-12-13.**
> Nothing here changes the BRD, an ADR, `CLAUDE.md` or `docs/OPEN_QUESTIONS.md`. Every "verdict" is an
> analyst's reading of fit, not a decision. Where this document disagrees with a binding source, the
> binding source wins. Regulatory statements come from web research on the date above. Sources marked
> *(secondary)* were not confirmed against the primary text and need legal review before anyone relies on them.

Repository evidence was read on branch `i7-communications` (I0–I6 built, I7 in progress). Evidence
paths are relative to the repo root.

---

## 0. Verdict in one paragraph

PropSquare's core fits **student housing and the estate side of a campus** better than it fits
"education" as a whole.

- **Fits:** inventory, allotment by seeded draw, gapless receipts, a ledger-first account per student,
  slot booking with database-proven non-overlap, and multi-property tenants with several collecting
  entities. Each maps directly onto hostels, PGs, guest houses, halls and sports facilities.
- **Does not fit:**
  - Tuition-scale **student fee collection**, because it needs academic cohorts, semester calendars,
    instalments, third-party payers (banks, scholarship DBT) and money-out refunds.
  - **Academic administration** (admissions, timetables, exams, credits), which belongs to ERP/SIS,
    LMS or Samarth and should be integrated, not built.
- **Recommended wedge:** a **"Student Hostel / PG / Co-living" template**, sold first to private
  PG/co-living operators and Kota-style coaching hostels, then to university hostel and estate offices.
  The key enabler is modelling **each bed as a unit** with the room as its parent unit. That reuses
  occupancy, billing, receipts and the draw machinery with modest extensions.

---

## 1. Segment definition, sub-types, size bands, buyers and users

### 1.1 Scale of the segment (India)

| Fact | Figure | Source |
|---|---|---|
| Higher-education enrolment, AISHE 2023-24 (released July 2026) | 4.50 crore students, GER 30; 64,756 HEIs registered, 59,533 responded | Careers360, "AISHE 2023-24 higher education enrolment reaches 4.50 crore" — https://news.careers360.com/aishe-2023-24-higher-education-enrolment-reaches-4-50-crore-female-enrolment-rises-42-percentage-since-2014-15 |
| AISHE 2021-22 institution mix | 1,168 universities, 45,473 colleges, 12,002 standalone institutions | PIB PRID 1999713 — https://pib.gov.in/PressReleasePage.aspx?PRID=1999713 |
| Student-housing demand | About 12 million beds needed; about 2.5 million viable for managed operators; organised share under 1% (about 1.25 lakh beds) *(secondary)* | Business Standard, "India's student housing market expected to expand as demand rises" — https://www.business-standard.com/industry/news/india-s-student-housing-market-expected-to-expand-as-demand-rises-125020500544_1.html |
| Co-living outlook | About 1 million beds by 2030 (Colliers via GRI); market about US$1.5 bn in 2025 *(secondary)* | GRI — https://news.griinstitute.org/en/real-estate/india-co-living-managed-rental-market-institutional-capital-growth-2030 |
| Coaching industry | Estimates range from about Rs 30,000 crore (derived from GST, FY24) to Rs 50–58,000 crore; no authoritative figure *(secondary)* | Invezz — https://invezz.com/news/2025/07/10/inside-indias-coaching-industry-and-the-struggles-of-government-job-aspirants/ |

### 1.2 Sub-types

| Sub-type | Examples | Size band (students / beds) | Economic buyer | Day-to-day users | Relevance to PropSquare |
|---|---|---|---|---|---|
| Central and state universities | Central universities, state universities, IITs/NITs (INIs) | 5,000–40,000 students; 2,000–15,000 hostel beds; several campuses | Registrar, Finance Officer, Estate Officer, Chief Warden (often by tender or GeM) | Hostel office, estate office, guest-house desk, students and parents | Medium. Many already run **Samarth** (free, MoE) for hostel and estate. Procurement is slow. |
| Private and deemed universities | Private multi-campus groups | 5,000–30,000+ students per campus; 30,000+ in large groups | Pro-VC (admin), CFO, Director Estates | Hostel and mess office, facilities, event office | **High.** They own campuses, hostels, guest houses, convention centres, incubators and retail. They buy SaaS. |
| Affiliated colleges (arts, science, commerce) | Colleges under a state university | 500–5,000 students; small or no hostel | Principal, management trust | Office superintendent | Low. Hostels are small, and fees are driven by the university and the state. |
| Professional institutes (engineering, medical, management, law) | AICTE/NMC-approved colleges, B-schools | 1,000–8,000 students; residential is common | Trust, Director, Administrative Officer | Warden, accounts, transport | Medium–high. Residential campuses with mess and hostel fees billed per semester. |
| Polytechnics and ITIs | Government and private polytechnics and ITIs | 300–3,000 students | Principal, state directorate | Office staff | Low. Price-sensitive and state-run. |
| Coaching and test-prep centres | Kota, Sikar, Hyderabad and Delhi hubs; national chains | 200–1,00,000 students across centres; high churn | Founder or CFO of the chain; centre heads | Counsellors, centre admins, hostel partners | Medium. Fee collection with EMI and finance partners is a core job, and most of it sits in their CRM or LMS. Hostels around them are a strong fit. |
| Skill and training centres | NSDC partners, corporate academies | 100–2,000 trainees; batch-based | Centre head, programme owner | Batch coordinators | Low–medium. Seat and room booking plus fee collection, often grant-funded. |
| On-campus hostels (as a unit of operation) | Halls of residence inside HEIs | 200–2,000 beds per hall | Chief Warden, Dean of Students | Wardens, caretakers, mess committee | **High fit** for allotment, occupancy, mess billing and caution deposits. |
| Off-campus PG and co-living operators | Stanza Living (50–70k beds *(secondary)*), Zolo, Your-Space, The Settl, thousands of small PGs | 20 beds (single PG) to 70,000 beds (chain) | Owner (small) or COO/CFO (chain) | Property managers, residents and parents | **Highest fit.** The business is essentially residential rent, food and deposits. |

### 1.3 Personas mapped to existing roles

| Education persona | Nearest existing role (`packages/domain/shared-kernel/src/access/permissions.ts`) | Fit |
|---|---|---|
| Registrar or management trust (portfolio owner) | `TENANT_ADMIN` | Fits |
| Estate officer, campus facilities head | `PROPERTY_MANAGER` | Fits |
| Finance officer, fee section | `ACCOUNTANT` | Fits |
| Hostel office clerk, guest-house desk, mess desk | `FRONT_DESK` | Fits |
| Internal audit, IQAC, NAAC data cell | `AUDITOR` | Fits |
| Chief warden, warden, proctor, caretaker | None. They need hostel-scoped approval of allotments and leave, and disciplinary notes. | Gap (custom roles are R2, IAM-11) |
| Student | `CONSUMER` | Fits, with minor-consent caveats (section 5) |
| Parent or guardian (often the payer and notice recipient) | `CONSUMER` with occupancy type `family` | Partial. A `family` occupant cannot be the primary billing contact (`packages/domain/residency/src/occupancy.ts:60`), yet in a hostel the parent pays. |
| Bank (education loan), scholarship authority (DBT) | None. They are third-party payers. | Gap |

---

## 2. Jobs-to-be-done and processes, by sub-type

### 2.1 Student housing (on-campus hostel, PG, co-living)

1. **Inventory.** Model hall or building → block/wing → floor → room → bed. Room types are single,
   2-, 3- or 4-seater, AC or non-AC, with or without attached bath. Some blocks are gender-designated.
   Accessible rooms exist.
2. **Application and allotment.** A student applies with preferences: room type, block, roommate.
   Allotment then follows one of several rules:
   - merit rank, distance from home, year of study, category or reservation, or first-come;
   - a **random draw** when a pool is oversubscribed;
   - freshers in a separate block (AICTE expects this, section 5).
3. **Acceptance and payment.** The student accepts an offer within a deadline and pays hostel fee,
   mess advance and caution deposit. An unpaid offer lapses and passes to the waitlist.
4. **Check-in.** Inspect the room and record its inventory (furniture and keys). Collect the
   anti-ragging undertaking (UGC 2009, Annexure I), ID verification, and the parent and local-guardian
   contact. The police verification that some state PG rules require is also done here.
5. **Mid-term changes.** Room swaps, transfers, vacating with a pro-rata refund, temporary leave and
   vacation retention, and summer-term occupancy.
6. **Mess billing.** A fixed monthly or semester mess charge, or per-meal / per-day charges with
   rebates for leave of 3 days or more. Extras are billed too. In a dining hall each student may have
   their own account.
7. **Check-out.** Inspect the room, assess damages, deduct from the caution deposit and refund the
   rest, usually by bank transfer at course end. Refunds can be bulk, at year end.
8. **Operations.** Complaints (R2 helpdesk), visitor log (R2), gate pass and leave, night attendance,
   notices to residents and parents, emergency broadcast (COM-12, R1).
9. **Compliance.** CCTV and records (BBMP PG rules), anti-hanging fan devices (Kota), counsellor
   availability (Supreme Court 2025 guidelines), and fire NOC.

### 2.2 University or college campus (estate and finance office)

1. **Portfolio.** Run multiple campuses, faculties, guest houses, staff quarters, convention centre,
   sports complex, incubator with leased start-up space, food courts and retail kiosks.
2. **Staff quarters.** Allot quarters by entitlement (pay level and seniority, as GPRA-style rules do).
   Recover licence fee and utilities through payroll or invoice.
3. **Space booking.** Book seminar halls, auditoriums, labs and exam halls internally, across
   departments. Hire them out externally, which is taxable and needs a deposit. Recurring weekly
   bookings are common.
4. **Guest house.** Book rooms by the night, at internal (department-paid) and external rates.
5. **Student fees.** Tuition, exam, development, library and lab fees per semester or year, with
   instalments, late fees, scholarships (DBT, freeship, institutional), education-loan disbursements,
   and refunds on withdrawal under the UGC slabs.
6. **Incubator and retail leases.** Monthly rent or CAM for start-ups, kiosks and canteens. This is the
   R1 Commercial Building / Mall templates; leasing CRM is out of scope.
7. **Accreditation evidence.** NAAC Criterion 4 asks for maintenance spend and infrastructure-use
   reports. NIRF Financial Resources and Utilisation (FRU) needs capex and opex per student.

### 2.3 Coaching and test-prep centres

1. **Batch enrolment.** Enrol students into batches by course (JEE/NEET/UPSC), duration, centre and
   timing. Churn is high in the first weeks.
2. **Fees.** Course fees in instalments or EMI through a fee-finance (NBFC) partner who pays the
   institute upfront. GST is 18%.
3. **Mid-course refunds.** Pro-rata for unused classes, **including hostel and mess fees**, within 10
   days (MoE guidelines 2024 *(secondary)*; Rajasthan Act 16 of 2025).
4. **Classrooms.** Plan rooms and capacity per centre against the 1 sq m per student norm.
5. **Hostels.** Partner or owned hostels with mess, under the Kota district safety orders.
6. **Parent communication.** Attendance and test scores live in the LMS. Payment reminders and notices
   are PropSquare territory.

### 2.4 Skill and training centres

Run batch-based programmes, often grant-funded (the payer is a scheme). Book rooms and labs. Run
short-stay trainee hostels and the canteen.

---

## 3. Fit matrix

Legend:
- **F0** fits as-is.
- **F1** needs configuration or a template only.
- **F2** extends an existing context.
- **F3** needs a new bounded context.
- **F4** is out of scope: integrate with another system.

| # | PropSquare capability (BRD IDs) | Higher-ed / housing use | Verdict | Evidence and reasoning |
|---|---|---|---|---|
| 1 | One tenant, many properties (ORG-*) | University group, multiple campuses, chain of PGs or coaching centres | **F0** | BRD §5; RLS per tenant and property (`CLAUDE.md` §6) |
| 2 | Organisation-type templates (§5, ORG-03) | Campus, hostel and coaching templates | **F1/F2** | Template settings are data, but `TemplateCodes` is a closed enum in code (`packages/domain/tenancy/src/template.ts:10-16`). A new template needs a code release plus seed data, so it is small F2. |
| 3 | Modules as feature flags (ORG-04) | Switch off parking or booking per property | **F0** | `packages/domain/tenancy/src/modules.ts` |
| 4 | Terminology labels | Hall, Block, Room, Bed, Resident, Hostel fee | **F0/F1** | Per-property dictionary (BRD §5) |
| 5 | Structure 0–6 levels, bulk generation (PRP-01, 09–12) | Campus → Hall → Block → Floor → Room | **F0** | `structure_level.level BETWEEN 1 AND 6` (`infra/db/migrations/0009_property_registry.sql:19`). Node `kind` values are residential-flavoured (`basement` … `other`, line 38); hostel floors use `residential_floor`/`other`. |
| 6 | Units with type, area, status, 10 custom attributes, parent unit (PRP-02, PRP-13) | **Bed as unit, room as parent unit**; gender, AC and bath as custom attributes | **F1** with caveats | `unit.parent_unit_id`, `custom_attributes` with at most 10 keys (`0009_property_registry.sql:10-12, 80-81`). `unit_type.kind IN ('flat','parking','other')`, so beds use `other`. Room capacity is implicit (the count of child beds). |
| 7 | Unit status occupied / vacant / blocked | Bed vacancy, blocked for repair | **F0** | Same table |
| 8 | Members, occupancy, one primary per unit (MEM-01..06) | Student occupies a bed; one primary per bed | **F1** if bed = unit | `occupancy_one_primary_per_unit` exclusion constraint over a daterange (`0011_residency.sql:56-59`) proves no double-letting of a bed per period, the counterpart of BR-BKG-01 for beds |
| 9 | Occupancy types owner / tenant_occupant / family / lessee | Resident student, guardian | **F2** | Closed list (`packages/domain/residency/src/occupancy.ts:5`). Lacks `resident`/`student`, `guardian` and `local_guardian`. A guardian cannot be the payer (line 60). |
| 10 | Member attributes | DOB (minor?), gender, programme, batch, semester, enrolment no., APAAR id | **F2** | Member has name, mobile, email, language, prefs, memberNo, status only (`residency/src/member.ts:36-48`). No member custom fields in the BRD (PRP-08 covers units, R1). |
| 11 | Parking allotment run with seeded draw (PRK-07, BR-PRK-06) | **Hostel room/bed allotment by draw, merit or preference** | **F2** (new allotment kind in property-registry or residency) | See deep-dive 3.1. The engine pattern (snapshot, rules, seed, preview, confirm, immutable run) transfers; the matching rules do not. |
| 12 | Imported allotment (PRK-06) | University runs merit allotment in its ERP and uploads it | **F1/F2** | Same validation-import pattern; the target is member→bed, not space→flat |
| 13 | Swaps, transfers, releases with reason (PRK-08) | Room change, vacate | **F2** | `swapAllotments` (`property-registry/src/allotment.ts:89-110`) is space↔flat. For beds, a room change is an occupancy end plus a new occupancy, which MEM-06 already supports manually. |
| 14 | Charge heads with HSN/SAC and tax rate (BIL-01) | Hostel fee (exempt or 12A), mess (exempt or 5%), tuition (exempt), hall hire (18%) | **F0** | Rate in basis points per head (`template.ts:25-30`). Exemption logic is the customer accountant's configuration (Q-07, LG-05). |
| 15 | Fee plans: fixed / per area / per unit type (BIL-02) | Room-type rent, fixed mess | **F0** for hostels | `PlanLineInput` (`receivables/src/fee-plan.ts:12-25`) |
| 16 | Assignment by type / node / individual (BIL-03, BR-BIL-02) | Plan per room type or block; individual override (scholar, staff ward) | **F0** | Resolution order individual → node → unit type |
| 17 | Billing cycle monthly / quarterly / half-yearly / yearly, anchored on FY start (BIL-04) | **Semesters (Jul–Dec, Jan–Jun), academic year (Jul–Jun), course-length batches** | **F2** | `CYCLES` (`receivables/src/billing-settings.ts:5`); periods anchored on the financial-year start month (`periods.ts:32-52`), so half-yearly gives Apr–Sep / Oct–Mar. One cycle per property, and the plan cycle must equal it (`fee-plan.ts:213`). |
| 18 | Invoice run, idempotent per account × plan × period (BIL-05, BR-BIL-01, NFR-02) | Semester invoice run for 30,000 students | **F0** logic, **F2** scale | NFR-02 target is 5,000 units in under 10 minutes; batch size at most 1,000 (`invoice-run.ts:47-48`). 30k needs a perf proof (section 8). |
| 19 | Pro-rata on mid-cycle move-in (BIL-14, BR-BIL-07) | Late joiners, mid-semester vacate | **F0/F2** | `proRataEnabled` (`billing-settings.ts:24`). Pro-rata **refund** on move-out is not built: credit notes are R1 (BIL-16). |
| 20 | Ad-hoc invoice (BIL-08) | Damage charge, fine, lost key | **F0** | — |
| 21 | Advance credit, oldest-first application (BIL-12, BR-BIL-05) | Mess advance, scholarship arriving late | **F0** | — |
| 22 | Late fee (BIL-15, R1) | Hostel and tuition late fines | **R1** | — |
| 23 | Credit notes (BIL-16, R1) | Scholarship concession after invoicing, UGC refund | **R1, required** | — |
| 24 | Metered charges (BIL-18, R2) | Electricity per room (PG/co-living), mess per meal | **R2, F2** | Mess per-meal is a metered usage feed (deep-dive 3.3) |
| 25 | Instalments / EMI on a single fee demand | Semester fee in 2–3 instalments; coaching EMI | **F2** | Not in BRD. It can be faked as separate invoices per instalment period, but that collides with BR-BIL-01 (one recurring invoice per period). |
| 26 | Online payments, own merchant per collecting entity (PAY-01, 03, 08) | Hostel, trust and society are separate legal entities | **F0** | `collecting_entity` effective-dated exclusion (`0029_receivables_foundation.sql:44`). One entity per property at a time. |
| 27 | Offline payments, cheque/DD lifecycle (PAY-04, 05) | DD from parents, NEFT from banks | **F0** | — |
| 28 | Third-party payer (bank loan, DBT scholarship, NBFC fee-finance, sponsor company) | Bank pays the fee demand letter directly | **F2** | A payment can be recorded against the student's account (offline bank transfer), but the receipt has no "received from" distinct from the billable party (RCT-03 lists payer name and unit). No payer entity, no split-payer invoice, no sponsor statement. |
| 29 | Allocation oldest-first, charge-head priority (PAY-06, BR-PAY-04) | Scholarship must settle tuition head only | **F2** | Payer-restricted allocation (earmarked funds) does not exist |
| 30 | Refund to source / money-out (PAY-13, R1) | Caution-deposit refund, UGC withdrawal refund, coaching pro-rata | **R1 + F2** | MVP books refunds as account credit or offline refund (BRD note under PAY-15). No refund payout or bulk refund batch. |
| 31 | Gapless receipts, public verification (RCT-01..08, BR-MNY-05) | Fee receipts for loan and visa paperwork; verification QR useful to banks | **F0** | A strong differentiator |
| 32 | Amenity catalogue, exclusive/shared modes, slots, blackouts (AMN-01..09) | Seminar halls, labs, courts, gym, reading room | **F0/F1** | `BookingMode` (`bookings/src/amenity.ts:4`). Eligibility uses residential occupancy types (line 7), so students vs staff vs department is F2. |
| 33 | Paid booking with hold → gateway → confirm (BKG-04, ADR-0006) | External hall hire, guest-house nights | **F0** | — |
| 34 | Multi-day / nightly booking (guest house) | Guest-house rooms for 1–5 nights | **F2** | Slot model with weekly opening hours (AMN-03). Overnight check-in/check-out ranges are not a first-class booking shape. |
| 35 | Recurring bookings (BKG-15, R1), multi-resource (AMN-12, R1) | Weekly lab slots; 12 identical classrooms | **R1, required for campus** | — |
| 36 | Department / cost-centre booking with internal charge-back | Department books auditorium; cost transferred internally | **F2/F4** | Billable party is a unit or member; a department is neither. The ERP owns internal transfers. |
| 37 | Deposits on bookings, release with deductions (BKG-12) | Hall-hire security deposit | **F0** | `deposit-release.ts` |
| 38 | Caution deposit tied to a stay (not a booking) | Hostel caution deposit refundable at course end | **F2** | Booking deposits attach to a booking invoice line (`deposit-release.ts:8-21`). An occupancy-linked refundable liability and its refund at check-out are missing. |
| 39 | Defaulter block (BR-BKG-06) | Block hostel facility booking for fee defaulters | **F0** | — |
| 40 | Communications: in-app, email, WhatsApp, reminders, announcements targeted by node, unit type or occupancy (COM-01..09, 15) | Hostel notices by block; parent fee reminders | **F0/F1** | Targeting by programme or batch is F2 (no cohort attribute). Emergency broadcast is R1 (COM-12). |
| 41 | Reports: dues ageing, collection register, booking utilisation (RPT-*) | Hostel occupancy %, collection %, NAAC 4.x evidence | **F1/F2** | Occupancy-rate and bed-vacancy reports are missing; utilisation exists for amenities |
| 42 | Audit log, DPDP crypto-shredding (ADM-01, ADM-08) | Student records, minors | **F0** mechanism, **F2** consent | No consent record (`docs/architecture/04-bigger-picture-readiness-and-gaps.md` §3b, G3, G4) |
| 43 | Admissions, academics, timetable, exams, ABC/APAAR, attendance, LMS | — | **F4** | ERP/SIS/LMS/Samarth |
| 44 | Payroll recovery of staff-quarter licence fee | — | **F4** | Payroll is out of scope (BRD §3) |
| 45 | Leasing CRM, rent agreements (PG/co-living leads, agreements) | — | **F4** (BRD §3 out of scope) | Billing the rent is in scope; the lease document is not |
| 46 | Biometric / access control (gate, hostel entry) | — | **F4** (R3 integration) | BRD §3, R3 |
| 47 | Visitor management, complaints, gate pass, leave | — | **R2** (visitor, helpdesk); gate pass and leave are **F3** if pursued | — |

### 3.1 Deep-dive: hostel allotment vs parking allotment draw (field by field)

Parking draw: `packages/domain/property-registry/src/draw.ts`, schema in
`infra/db/migrations/0009_property_registry.sql:141-180`.

| Parking draw element | Code | Hostel allotment equivalent | Reuse? |
|---|---|---|---|
| `DRAW_ALGORITHM_VERSION = 'draw-v1'`, stored with the run | `draw.ts:5`, `parking_allotment_run.algorithm` | Versioned policy (`hostel-draw-v1`), required for transparency in public universities | **Pattern reuse** |
| `seed` (uint32), `mulberry32` in the domain | `random.ts`, `seed bigint CHECK 0..4294967295` | Same. The seed should be published or witnessed (committee) for fairness. | **Direct reuse** |
| `DrawSnapshot { towerIds, flats, spaces }` stored as JSON with the run | `draw.ts:36-40`, `snapshot jsonb` | `{ pools, applicants, beds }`. 30,000 applicants × JSON is a size concern (section 8). | Pattern reuse; storage needs a review |
| `DrawFlat { unitId, towerId, required, requiresAccessible, requiresEv }` | `draw.ts:8-16` | `Applicant { memberId, gender, yearOfStudy, programme, category, meritRank?, distanceKm?, accessible, preferences[] (ranked room types/blocks), roommateGroupId? }` | **No.** The subject is a **member**, not a unit, and has many more attributes. |
| `required` (number of spaces per flat) | — | Always 1 bed per student; group applications (roommates) need k beds in one room | Different |
| `DrawSpace { status, accessible, ev, tandem, tandemPairKey, locationNodeId, servingTowerIds }` | `draw.ts:18-28` | `Bed { status, roomId, roomCapacity, block, genderDesignation, roomType, accessible, freshersOnly }` | Partial. `tandemPairKey` is the analogue of a room's bed group (keep roommates together). |
| Serving tags: space serves towers (BR-PRK-03) | `parking_serving_tag` | **Eligibility pools**: block X serves gender F, year 1, programme set P | Concept reuse. The predicate is richer (multi-attribute). |
| Entitlement per unit type / flat (PRK-04) | `parking_entitlement` | Entitlement per category: PG scholars get singles, freshers get 3-seaters | Concept reuse |
| Ordering: accessible → EV → two-space → others, random within group (BR-PRK-04) | `orderFlats`, `draw.ts:174-186` | **Configurable ordering**: priority groups (accessible, reserved category, final-year), then **merit rank** (deterministic) or random. Preference rounds are like serial dictatorship: walk applicants in priority order, give each the highest-ranked preference still free. | **Must generalise.** The ordering is hard-coded today. |
| `excludedUnitIds` (staff exclusions) | `draw.ts:43-46` | Excluded applicants (fee defaulters, disciplinary) | Reuse |
| Shortfall per tower blocks confirmation (BR-PRK-05) | `TowerOutcome.canConfirm` | Oversubscription is **normal**. Unmatched applicants go to a **waitlist**, and confirmation must not be blocked. | **Rule inverts** |
| `leftoverSpaces` | `draw.ts:80` | Vacant beds after the round, offered in round 2 | Reuse |
| Preview → confirm; confirmed run immutable (BR-PRK-07 trigger) | `0009:252-259` | Same, plus **offer → accept by deadline → lapse → next waitlisted** | Offer and acceptance states are **new** |
| `parking_allotment (space_unit_id, unit_id, source, released_at)`; one active per space via partial unique index | `0009:160-180` | Bed allotment = **occupancy (member → bed unit, start/end date)**. Non-overlap is already proven by `occupancy_one_primary_per_unit` (`0011_residency.sql:56-59`). | Better reused through **residency occupancy** than through `parking_allotment` |
| Sources: manual / draw / import / swap / transfer | `allotment.ts:5` | manual / draw / merit / preference / import / swap / transfer / waitlist | Extend |
| Validation of an imported lottery against the same rules (PRK-06) | `allotment-import.ts` | Import merit list from ERP and validate gender, pool and capacity | Reuse the pattern |

**Context placement (an observation, not a decision).** The draw lives in property-registry because a
parking space links a unit to a unit. A hostel allotment links a **member** to a **unit**, which is
residency's aggregate. Two options:

1. Generalise the draw into a pure `allocation` module in the shared domain, called by residency.
2. Add a residency `allotment_round` aggregate.

Either way, property-registry would publish bed facts (`getUnitFacts` already exists) and residency
would publish applicant facts. Cross-context joins are forbidden (`CLAUDE.md` §5), so the snapshot
must be assembled through published queries, as the invoice run already does.

### 3.2 Deep-dive: bed-level occupancy vs unit occupancy

| Concern | Today (unit = flat) | Option A: bed = unit, room = parent unit | Option B: room = unit, beds as capacity |
|---|---|---|---|
| Inventory | One unit per flat | Room R-101 (type "Room", kind `other`) plus child beds R-101-A/B/C (type "Bed - 3 seater") through `parent_unit_id` (PRP-13) | Room unit with `custom_attributes.capacity = 3` |
| Who is billed | Primary occupant of the unit | Primary occupant of each **bed** (one student). Fits MEM-03 exactly. | Three students share one unit with one primary. **Breaks** individual billing (BR-MNY-04 per billable account). |
| Double-occupancy proof | Exclusion constraint on primary per unit | Same constraint per bed, so no double-letting **by the database** | Needs a new count ≤ capacity check (shared-amenity style lock, BR-BKG-02 pattern) |
| Bulk generation | PRP-12 pattern `A-{floor}{nn}` | Needs two-level generation (rooms, then beds per room); PRP-12 makes one level | — |
| Unit counts vs plan limits and pricing | Units = flats | Units = beds; 30,000 beds = 30,000 units, so plan tiers and NFR-02 apply per bed | Units = rooms |
| Room-level facts (gender, AC, bath) | — | Held on the room, inherited by beds. Today custom attributes do not inherit, so copy or query the parent. | Natural |
| Vacancy and occupancy reports | Unit status | Bed status; room status derived | Derived |
| Parking-style allotment draws | Space → flat | Bed → member through occupancy | Room → member with capacity |

**Reading:** Option A fits the existing invariants (one primary per unit, billable account per unit,
idempotent run per account) with **no new constraint**. The costs:

- Two-level bulk generation (a PRP-12 extension).
- Room → bed attribute inheritance.
- A unit-type `kind` value such as `bed`, so registry defaults stop treating beds as flats or `other`.
- Plan and pricing tiers counted per bed (commercial point, section 9).

### 3.3 Deep-dive: mess billing vs invoice lines

| Mess billing variant | Existing mechanism | Fit |
|---|---|---|
| Fixed monthly or semester mess charge per resident | Fee plan `fixed` line on head "Mess charges" assigned per bed type or node | **F0** |
| Mess advance collected upfront, consumed monthly | Advance credit lots applied oldest-first at posting (BR-BIL-05) | **F0** |
| Rebate for leave of N or more days (per day × days) | Needs a negative adjustment. Credit notes are R1 (BIL-16). An invoice line cannot be negative in plan lines ("amount or rate is above zero", `fee-plan.ts:9`). | **R1 + F2** (a rebate rule computed from leave days) |
| Per-meal / per-day (dining-hall accounts, coaching mess) | Metered charges from imported readings (BIL-18, R2) | **R2, F2.** Model "meals" as a metered quantity per head with a rate. Import from the mess POS or biometric counter. |
| Extras (special dinner, guest meal) | Ad-hoc invoice (BIL-08) or services catalogue (AMN-11, R1) | F0 / R1 |
| Outsourced caterer bills students directly | Separate collecting entity for the mess property, or out of scope | F1 |
| GST (exempt if the institution itself supplies students; 5% if an outsourced caterer, Circular 85/04/2019 and 86/05/2019) | Tax per charge head (BIL-01) | **F0.** Configuration by the customer's CA. |

### 3.4 Deep-dive: semester fees vs fee plans and invoice runs

| Requirement | Existing | Gap |
|---|---|---|
| Academic year July–June, two semesters | Periods anchored on FY start (April) in blocks of 1/3/6/12 months (`periods.ts`). Moving `financialYearStartMonth` to July would also move invoice and receipt series years (BR-MNY-05 FY). | **F2.** A *billing calendar* separate from the financial year, with named terms of arbitrary dates (e.g., 2026-07-15 → 2026-12-05). |
| Billing groups = programme × batch × semester × category | Assignment by unit type, structure node or individual (BIL-03). Member-only properties bill members with fixed lines only (`fee-plan.ts:48`). | **F2.** Cohort or group membership as an assignment target (resolution order extended: individual → cohort → node → type). Cohorts mastered in ERP. |
| Instalment schedule (40/30/30), with late fee per instalment | One invoice per account × plan × period (BR-BIL-01) | **F2.** An instalment schedule on a demand: either a *fee demand* with child instalment invoices, or a plan with multiple due-dated lines. BR-BIL-01 needs an amendment so that "period" means term + instalment number. |
| Scholarship / concession / waiver | Individual plan override; credit notes R1 | **F2.** A concession rule (percentage or amount per head, category-based) applied at run time as a discount line, plus a later scholarship credit with payer = government. |
| Bank / DBT / NBFC payer | Payment recorded on the student account | **F2.** Payer party on the payment and receipt, a sponsor statement, and earmarked allocation |
| UGC refund slabs on withdrawal (100% less a processing fee of at most 5% capped Rs 5,000; 90/80/50/0%) | Booking cancellation tiers by hours before start (AMN-08, BR-BKG-05) are the closest pure-function analogue | **F2.** Refund policy by days relative to the last admission date, applied to paid fee heads, and a refund payout (PAY-13 R1, or recorded offline). |
| 30,000 students per run | NFR-02: 5,000 units in under 10 min | **Scale proof** (section 8) |
| Tuition GST exempt; hostel exempt (institution) or 12A ≤ Rs 20,000/month | Tax per head | **F0** configuration |

**Recommendation (non-binding).** Do **not** chase tuition billing in the first wedge. ERP/SIS
systems (Samarth, Camu, MasterSoft and others) own the academic fee structure, and PropSquare would
compete head-on with less data. Hostel and mess fees per term are the right scope. They need only the
billing-calendar and instalment extensions.

### 3.5 Deep-dive: space booking at scale vs amenities

| Need | Existing | Fit |
|---|---|---|
| Classroom, lab, seminar hall, exam-hall booking, exclusive | Exclusive amenity with btree_gist exclusion including buffers (BR-BKG-01, `0022_bookings.sql`) | **F0.** The database-proven no-double-booking is a real differentiator over spreadsheet-based room booking. |
| Shared reading room / gym with capacity | Shared amenity with per-amenity lock and sum check (BR-BKG-02) | **F0** |
| Hundreds of rooms of the same kind (12 identical classrooms) | Multi-resource amenities (AMN-12, R1) | **R1** |
| Weekly recurring (every Tuesday 10–12 for 16 weeks) | BKG-15 (R1) | **R1, essential** |
| Timetable-driven allocation of classes to rooms | — | **F4.** The timetable engine belongs to ERP/SIS. PropSquare could ingest a timetable as blocking bookings. |
| Department as booker, approval chain (HoD → estate) | Approval mode per amenity (single approval) | **F2.** Multi-step approvals, booker = department. |
| External hire with GST 18% and deposit | Paid booking with price rules, charge head, deposit | **F0** |
| Guest-house nights | Slot model | **F2** (overnight ranges) |
| Event with multiple spaces plus services (AV, catering) | Add-ons (AMN-10, R1) | R1, partial |
| Exam-hall seating plans | — | **F4** (exam module) |

---

## 4. Gap register

Severity: **H** blocks the wedge, **M** limits the segment, **L** is nice-to-have. Effort: S (days),
M (1–2 weeks), L (3–6 weeks), XL (more than 6 weeks).

| ID | Gap | Class | Sev | Effort | Overlap with R1–R3 | Dependencies |
|---|---|---|---|---|---|---|
| HED-G01 | New templates: University/College Campus, Student Hostel/PG/Co-living, Coaching & Training Centre (`TemplateCodes` is a closed enum) | F1/F2 | H | S | R1 adds 3 templates the same way | Owner scope decision (non-negotiable 1: outside BRD) |
| HED-G02 | Bed-as-unit: unit-type kind `bed`, two-level bulk generation (rooms → beds), room → bed attribute inheritance, bed vacancy rollup | F2 | H | M | PRP-08 custom fields (R1) | property-registry migration |
| HED-G03 | Occupancy types `resident`/`student`, `guardian`, `local_guardian`; allow a guardian as payer without being occupant-primary | F2 | H | S–M | — | residency; BR-ACC-02 review (guardian visibility of a ward's dues) |
| HED-G04 | Member profile attributes: DOB/minor flag, gender, enrolment no., programme, batch, external id (ERP/APAAR reference only) | F2 | H | M | MEM-12 docs (R2) | DPDP review; never store Aadhaar |
| HED-G05 | Hostel allotment rounds: applications with ranked preferences, pools (gender/year/category), ordering by merit or seeded random, roommate groups, waitlist, offer/accept/lapse states, immutable confirmed run | F2 (residency) or F3 (an "allocation" context) | H | L | BKG-14 waitlist (R1) concept only | HED-G02, G04; architect ruling on context placement |
| HED-G06 | Billing calendar: named terms with arbitrary start/end, decoupled from the FY start month that drives number series | F2 | H (campus), M (PG) | M | — | receivables periods; BR-MNY-05 unchanged |
| HED-G07 | Instalment schedules on a term demand (per-instalment due dates and late fees) | F2 | M | L | BIL-15 late fee (R1), BIL-17 discounts (R1) | Needs a BR-BIL-01 interpretation ruling |
| HED-G08 | Cohort / billing-group assignment target (programme × batch × term × category) synced from ERP | F2 | M | M | — | HED-G04, integration G13 |
| HED-G09 | Third-party payer: payer party on payment and receipt ("received from Bank X on behalf of student"), sponsor statements, earmarked allocation to specific heads | F2 | M | L | — | RCT-03 receipt content; ADR needed |
| HED-G10 | Concessions and scholarships: rule-based discount lines at run time; scholarship credit after posting | F2 | M | M | BIL-16 credit notes (R1), BIL-17 | — |
| HED-G11 | Refund payouts: caution-deposit refund at check-out, pro-rata hostel/mess refund (coaching: within 10 days), UGC withdrawal slabs; bulk refund batch with bank-transfer file | F2 | H | L | PAY-13 refund to source (R1), BIL-16 | Money-out is new for receivables; approval and SoD |
| HED-G12 | Caution / security deposit as a stay-linked liability (not a booking deposit), with damage deductions at inspection | F2 | H | M | BKG-12 (built for bookings) | HED-G11 |
| HED-G13 | Check-in/check-out inspection with room inventory checklist and photos; damage charge | F2 (or F3 with R2 helpdesk/assets) | M | M | R3 assets; MEM-12 documents (R2) | Signed uploads (API-07) |
| HED-G14 | Mess rebates and per-meal metering | F2 | M | M | BIL-18 metered (R2), BIL-16 | Import feed from mess POS or biometric |
| HED-G15 | Warden / chief warden / proctor / registrar / finance officer roles with hostel-scoped permissions | F2 | M | M | IAM-11 custom roles (R2) | identity; permission matrix |
| HED-G16 | Gate pass, leave and night attendance | F3 (residential operations) | L–M | L | R2 visitor management | Access-control integration R3 |
| HED-G17 | Overnight / multi-day booking for guest houses | F2 | M | M | — | bookings exclusion constraint already uses tstzrange |
| HED-G18 | Recurring and multi-resource booking for academic space | — | M | — | BKG-15, AMN-12 (R1) | Just build R1 |
| HED-G19 | Department / cost-centre as booker and internal charge-back (no GST, no gateway) | F2 | L | M | — | Billable-party model extension |
| HED-G20 | Multi-step approvals (HoD → estate → registrar) | F2 | L | M | RWA-04 approval policy (R1) reuse | — |
| HED-G21 | DPDP: consent record, verifiable parental consent for under-18 first-years, guardian linkage, Fourth Schedule exemption scoping | F2 | **H** | M | — | Existing gaps G3/G4 in doc 04; LG-04 |
| HED-G22 | Scale: 30,000+ beds/students per property; run, draw snapshot, reminders and RLS query plans at 6× NFR-02 | F2 (perf) | H (large universities) | M | NFR-01..03 | Perf harness (k6) |
| HED-G23 | Integrations: ERP/SIS student and cohort sync, fee-demand export, Samarth co-existence, bank/NBFC disbursement intake, biometric/mess counters | F4 (contracts) | M | L | ADM-09 public API/webhooks (R3), RPT-11 Tally (R2) | Public API pulled earlier |
| HED-G24 | Occupancy and accreditation reports (bed occupancy %, maintenance spend per NAAC 4.4.1, facility utilisation) | F2 (reporting views) | L | S–M | RPT-* | Reporting `rpt_*` views |
| HED-G25 | Compliance registers: anti-ragging undertaking captured per resident per session; police verification flag; counsellor contact on notices | F2 (document + checklist) | M | M | MEM-12 (R2) | HED-G13 |
| HED-G26 | Leasing/rent agreements for PG/co-living (agreement, lock-in, notice period) | F4 (BRD out of scope) | M for PG chains | — | Leasing CRM out of scope | Owner ruling |

---

## 5. Regulatory and compliance impacts on design

| Regulation | What it requires | Design impact | Source |
|---|---|---|---|
| **UGC fee refund on withdrawal.** 2024-25 policy (approved 15 May 2024) remains in force until revised. The 2018 notification governs otherwise. | 2024-25: full refund on withdrawal by 30 Sep; processing fee of at most Rs 1,000 in October. 2018 slabs: 100% less a processing fee of at most 5% capped at Rs 5,000 if 15+ days before the last admission date; 90% if under 15 days before; 80% within 15 days after; 50% 15–30 days after; 0% beyond 30 days. Refund within 15 days. No retention of original certificates. | Refund policy as **configuration data** (date-relative tiers per academic year; non-negotiable 12). Refund payout and SLA tracking (HED-G11). Never model certificate custody. | PIB PRID 1549293 — https://pib.gov.in/PressReleasePage.aspx?PRID=1549293 ; Careers360, "UGC asks colleges, universities to refund students' fee" — https://news.careers360.com/ugc-asks-colleges-universities-refund-students-fee-comply-policy-2024-25-admissions *(secondary for 2024-25)* ; Business Standard, "Now original docs not mandatory for admission in colleges" — https://www.business-standard.com/article/news-ani/now-original-docs-not-mandatory-for-admission-in-colleges-118101001298_1.html |
| **UGC Regulations on Curbing the Menace of Ragging in HEIs, 2009** (and amendments) | Every student and parent files an undertaking. Hostel applicants file an additional undertaking (Annexure I) with the hostel application. Wardens are involved. | Hostel application cannot complete without an undertaking reference (HED-G25). The register is an audit record. | UGC regulations (IIT Guwahati copy) — https://iitg.ac.in/acad/admission/fresher/UGC-regulations-2009.pdf ; UGC Second Amendment — https://www.ugc.gov.in/pdfnews/8091137_gazette-antiragging-Second-Amendment.pdf |
| **AICTE (Prevention and Prohibition of Ragging) Regulations 2009** | Freshers lodged in a separate hostel block; hostel affidavit; surprise visits by wardens | **Allotment pools by year of study** (HED-G05 must support "freshers only" blocks) | AICTE — https://aicte.gov.in/node/491 *(secondary on block separation)* |
| **Supreme Court interim guidelines on student mental health** (25 Jul 2025) | Apply to colleges, universities, coaching centres and hostels. A counsellor is required for 100+ students. Extra safeguards apply in coaching hubs. | Display counsellor and helpline in resident notices and the consumer home. Quiet-hours bypass for safety broadcasts (COM-12, R1). | Careers360, "Supreme Court issues pan-India guidelines to prevent student suicides" — https://news.careers360.com/supreme-court-student-suicides-pan-india-15-guidelines-mental-health-neet-jee-upsc-kota-coaching-schools-colleges-cbi *(secondary)* |
| **MoE Guidelines for Registration and Regulation of Coaching Centre 2024** (16 Jan 2024, advisory to States) | Registration. No students under 16. No misleading promises. 1 sq m per student. Pro-rata refund for the remaining period within 10 days, **including hostel and mess fees**. | Pro-rata refund engine over term invoices including hostel and mess heads (HED-G11). Classroom capacity configurable per amenity (AMN-01 capacity). Age gate on enrolment belongs to the CRM, but a DOB is needed for minors (HED-G04). | PIB PRID 2003661 — https://pib.gov.in/PressReleasePage.aspx?PRID=2003661 ; MoE PDF — https://education.gov.in/sites/upload_files/mhrd/files/document-reports/Guideliens_Coaching_Centres_en.pdf *(not fetched, 403)* |
| **Rajasthan Coaching Centres (Control and Regulation) Act 2025** (Act 16 of 2025) | No fee increase during a course. Pro-rata refund of unused classes including hostel and mess. Penalties. | Fee plan "locked for the course" (plans already change only for invoices created afterwards; make the lock explicit). Refunds as above. | PRS, Act text — https://prsindia.org/files/bills_acts/acts_states/rajasthan/2025/Act16of2025RJ.pdf ; PRS brief — https://prsindia.org/bills/states/the-rajasthan-coaching-centres-control-and-regulation-bill-2025 |
| **Kota district hostel orders** (Aug 2023) | Spring-loaded anti-hanging devices on ceiling fans; hostels sealed for non-compliance | A per-room compliance checklist at inspection (HED-G13). Not a software control. | Business Standard, "Kota hostels to have device on ceiling fans" — https://www.business-standard.com/india-news/kota-hostels-to-have-device-on-ceiling-fans-to-stop-student-suicides-123081800470_1.html |
| **BBMP PG guidelines** (Aug 2024) and Bengaluru police rules (Jan 2024) | CCTV at entries with 30-day backup; about 70 sq ft per person; fire NOC; resident ID records; staff police verification; inspections every 6 months | Resident document records (MEM-12, R2) with **expiry reminders**. A bed-count cap per room by area (validation on bed generation). CCTV is out of scope (R3 integrations). | The News Minute, "After brutal murder, BBMP tightens rules for paying guest accommodations" — https://thenewsminute.com/karnataka/bengaluru-after-brutal-murder-bbmp-tightens-rules-for-paying-guest-accommodations *(secondary)* ; Bar & Bench, "Karnataka HC issues safety guidelines for Bengaluru PGs" — https://www.barandbench.com/news/litigation/overcrowding-to-fire-safety-karnataka-hc-issues-safety-guidelines-for-bengaluru-pgs |
| **DPDP Act 2023, s.9**, and **DPDP Rules 2025** (G.S.R. 846(E), notified Nov 2025; most obligations including verifiable parental consent from about May 2027) | Verifiable parental consent for under-18s. No tracking, behavioural monitoring or targeted ads at children. The Fourth Schedule exempts educational institutions **only to the extent necessary** for educational activities or the safety of enrolled children. | Many first-year students are 17. A minor flag (DOB) and guardian linkage are needed (HED-G04, G21). The consent record is missing today (doc 04, G3/G4). The exemption does **not** cover a third-party PG operator or analytics, so PG/co-living must obtain parental consent. Exclude minors from promotional announcements. Engagement analytics (R3 AI) must exclude minors. | PIB PRID 2190655 — https://pib.gov.in/PressReleasePage.aspx?PRID=2190655 *(not fetched)* ; YourStory, "DPDP Rules 2025 rollout over 18 months" — https://yourstory.com/2025/11/digital-personal-data-protection-dpdp-rules-2025-rollout-over-18-months ; Fourth Schedule text — https://www.dpdpa.com/schedule/schedule4.html ; Storyboard18 — https://www.storyboard18.com/digital/dpdp-rules-carve-out-key-exemptions-for-healthcare-providers-schools-and-childcare-services-processing-childrens-data-84208.htm |
| **APAAR / Academic Bank of Credits** | 12-digit student ID under NEP 2020, linked to ABC and DigiLocker; parental consent for minors | **Do not build.** At most store an opaque external reference supplied by the institution, with purpose limitation. ABC credits are F4. | APAAR portal — https://apaar.education.gov.in/ ; NCERT CIET APAAR brochure — https://ciet.ncert.gov.in/storage/app/public/files/19/Brochure/APAAR_Brochure_English.pdf |
| **GST: Notification 12/2017-CT(Rate), Sl. 66** | Services by an educational institution to its students, faculty and staff are NIL. "Educational institution" means education leading to a recognised qualification. Coaching and unrecognised courses are taxable at 18% (AARs). | Charge heads per template carry the right default tax code, but the **customer's CA decides** (Q-07, LG-05). Coaching template default is 18%. | GST Council flyer on education — https://www.gstcouncil.gov.in/sites/default/files/e-version-gst-flyers/GST_Education_Services.pdf |
| **GST: Circular 28/02/2018** (hostel fee by institution exempt); **Circulars 85/04/2019 and 86/05/2019** (food by institution to students exempt; outsourced caterer 5%) | — | Mess head exempt when the institution supplies; 5% when the caterer is a separate collecting entity | Circular 28 — https://gstcouncil.gov.in/sites/default/files/2024-06/circularno-28-gst.pdf ; Circular 85 — https://gstcouncil.gov.in/sites/default/files/2024-06/circular-cgst-85.pdf |
| **GST: Notification 04/2024-CT(Rate), entry 12A** (effective 15 Jul 2024); **Circular 228/22/2024** | Accommodation (heading 9963) exempt up to **Rs 20,000 per person per month** for a continuous 90 days. Covers private hostels and PGs. | PG/co-living template: rent head "exempt (12A)" with a **threshold check**. Above Rs 20,000/month or a stay under 90 days becomes taxable, so tax applicability depends on the stay. That is a pure domain rule needing a per-occupancy attribute (stay start, monthly value). It is new logic (F2) and the CA must confirm. | Maharashtra GST copy of the notification — https://www.mahagst.gov.in/public/uploads/mvatservices/1768826785Notn.%20No.%2004.2024%20STR.pdf ; CBIC Circular 228 — https://cbic-gst.gov.in/pdf/circular-services-228-22-2024-GST.pdf |
| **Hall / space hire by HEIs** | Likely taxable at 18% (general rate) *(not confirmed by a specific notification)* | Hall-hire head 18% default, CA to confirm | — (unverified) |
| **NAAC Criterion 4** (metrics 4.1.4 infrastructure augmentation, 4.4.1 maintenance spend as a share of non-salary expenditure, 5-year average, Finance Officer certified); binary + MBGL reform pending | Evidence of maintenance spend and facility use | Reporting views for **facility utilisation and maintenance-related collections**. Expense management is out of scope (BRD §3), so PropSquare provides utilisation evidence, not spend. | JUIT AQAR 4.1.4 & 4.4.1 — https://juit.ac.in/AQAR2022-23/AQAR2022-23FILES/4/4.1.4%20%26%204.4.1.pdf ; Lok Sabha AU1249 — https://eparlib.sansad.in/bitstream/123456789/3016945/1/AU1249_69kzSR.pdf |
| **NIRF** (TLR includes Financial Resources and Utilisation; OI includes facilities for physically challenged students) | Accessible facilities and capex/opex per student | Accessible-room flag in allotment (the parking draw already prioritises accessibility; keep that ordering). Accessible amenities flagged. | NIRF parameters — https://nirfindia.org/Parameter ; NIRF 2025 Colleges framework — https://www.nirfindia.org/nirfpdfcdn/2025/framework/Colleges.pdf |
| **Scholarship DBT flows** | Maharashtra MahaDBT: tuition and fees credited to the college account; maintenance to the student. Telangana: from 2026-27 the whole scholarship goes to the student's account (G.O. Ms. 8/9). | Two payer patterns. (1) Institution receives scholarship money: third-party payer + earmarked allocation (HED-G09). (2) Student receives the money, then pays: the normal flow. Both need configuration per state. | CAG audit report (MahaDBT) — https://cag.gov.in/uploads/download_audit_report/2023/7-Chapter-2-064cce016ba75a2.78190105.pdf ; Telangana Today — https://telanganatoday.com/telangana-congress-govt-drops-bombshell-on-students |
| **PM-Vidyalaxmi education loans** (Cabinet 6 Nov 2024) | Collateral-free loans to students at quality HEIs; banks typically disburse to the institution against fee demand letters *(practice unverified)* | Fee demand letter (a PDF of open invoices with verification QR, already like RCT-08) and bank-payer receipts (HED-G09) | PIB PRID 2071134 — https://www.pib.gov.in/PressReleasePage.aspx?PRID=2071134 |

Statements marked *(secondary)* or "unverified" need confirmation by counsel or a CA before they
shape any requirement.

---

## 6. Proposed org-type templates (descriptive sketches; settings are data per ORG-03)

### 6.1 "University / College Campus"

| Setting | Proposal |
|---|---|
| Modules | structure, members, amenities, booking, billing, communications, reports; parking optional (staff vehicle stickers) |
| Has units | Yes (staff quarters, guest-house rooms, incubator suites, kiosks). Students are billed as members only for facility fees, or as bed occupants on hostel properties. |
| Billing basis | `per_unit` for quarters and leases; `per_booking` for halls |
| Portfolio pattern | One **tenant** = university or trust. Separate **properties** per campus, per hostel hall (or hostel complex), guest house, convention centre and sports complex, because each can have its own collecting entity, GSTIN and series. |
| Structure levels | Campus → Zone/Faculty → Building → Floor |
| Unit types | Staff quarter (Type I–VI), Guest room, Incubator suite, Kiosk, Shop |
| Charge heads (GST default; CA to confirm) | Licence fee – staff quarters (exempt under Sl. 66 to staff *or* taxable; CA); Electricity recovery; Hall/auditorium hire – internal (no tax) / external (18%, SAC 9972/9997); Guest-house accommodation (short stays fall outside entry 12A's 90-day condition, so hotel-accommodation rates apply; the old Rs 1,000/day exemption is understood to have been withdrawn in 2022, unverified here; CA to confirm); Incubator rent (18%); Sports facility fee (students exempt / outsiders 18%); Security deposit (no tax) |
| Amenity categories | Auditorium, Seminar hall, Conference room, Lab (bookable), Exam hall, Sports court, Swimming pool, Gym, Guest-house room, Convention centre |
| Terminology | Property → "Campus/Facility", Unit → "Quarter/Room", Member → "Staff/Student", Booking → "Reservation", Maintenance → "Licence fee" |
| Roles | Tenant admin = Registrar's office; Property manager = Estate Officer; Accountant = Finance Officer / Accounts; Front desk = Estate desk / Guest-house desk; Auditor = Internal audit / IQAC. Needs (R2 custom roles): HoD booking approver, Dean (approval). |
| Notification rules | Booking confirmations and reminders (24 h / 2 h); approval-needed to approvers; dues reminders for quarters monthly; event announcements targeted by building |

### 6.2 "Student Hostel / PG / Co-living"

| Setting | Proposal |
|---|---|
| Modules | structure, members, billing, communications, reports, amenities, booking (laundry, study room, gym); parking optional (two-wheeler) |
| Has units | Yes, with **bed = unit**, room = parent unit (Option A, section 3.2) |
| Billing basis | `per_unit` (per bed); cycle monthly (PG) or per term (campus hostel, needs HED-G06) |
| Structure levels | Hall/Building → Block/Wing → Floor (Room is the parent unit, not a structure level, so beds stay units) |
| Unit types (kind `bed` proposed) | Single, Twin-sharing bed, Triple-sharing bed, Quad-sharing bed; AC/non-AC and attached bath as room custom attributes; Room (container) |
| Charge heads (GST default; CA to confirm) | Hostel/room rent: institution → exempt (Circular 28/2018); private PG → exempt under 12A when ≤ Rs 20,000/person/month for 90+ days, else taxable at the applicable accommodation rate (rate not verified after the 2025 GST rate changes). Mess/food: institution-supplied → exempt; caterer → 5%. Caution deposit (refundable, no tax). Electricity (metered, R2). Laundry, Damage charges, Late fee (R1). |
| Amenity categories | Study room, Laundry slot, Gym, Common room, Guest room (parents), Sports |
| Terminology | Property → "Hostel/Residence", Unit → "Bed", Parent unit → "Room", Member → "Resident", Primary billing contact → "Fee payer", Maintenance → "Hostel fee", Family → "Guardian" |
| Roles | Tenant admin = operator HQ / Dean of Students; Property manager = **Chief Warden / Residence Manager**; Front desk = **Warden / Caretaker**; Accountant = Hostel accounts; Auditor = Mess committee / internal audit. Wanted (HED-G15): Warden with approve-room-change and leave; Proctor (read-only conduct). |
| Notification rules | Fee reminders to resident **and guardian**; room-allotment offer with acceptance deadline; check-in/out reminders; mess menu or closure announcements by block; emergency broadcast (R1); counsellor and helpline in the welcome notice |

### 6.3 "Coaching & Training Centre"

| Setting | Proposal |
|---|---|
| Modules | members, amenities, booking (classrooms, test halls, library seats), billing, communications, reports; structure optional; hostel run as a separate property on 6.2 |
| Has units | No (member-billed, like Clubhouse/Gym) |
| Billing basis | `per_member`; course fee as instalments (HED-G07); EMI partner as third-party payer (HED-G09) |
| Structure levels | Centre → Floor |
| Charge heads | Course fee (18%, SAC 9992); Study material (books may differ by HSN; CA); Test series (18%); Library/self-study seat (18%); Hostel and mess, via the hostel property (12A / 5%) |
| Amenity categories | Classroom (capacity at 1 sq m per student), Test hall, Library seat (shared), Doubt-clearing room |
| Terminology | Member → "Student", Membership → "Enrolment/Batch", Invoice → "Fee demand", Maintenance → "Course fee" |
| Roles | Tenant admin = HQ; Property manager = Centre head; Accountant = Fee desk; Front desk = Counsellor/Reception |
| Notification rules | Instalment reminders (3 days before, on the day, +3, +7); parent copy for minors; refund confirmation (mid-course leaving, within 10 days); quiet hours enforced (late-night study hubs) |

**Caution.** Every template beyond Residential and Clubhouse/Gym is outside the BRD
(non-negotiable 1). These sketches are inputs for an owner scope decision, not specifications.

---

## 7. Integration map

| System | Direction | What flows | Contract style (fits `CLAUDE.md` §8–9) | Notes |
|---|---|---|---|---|
| ERP / SIS (Camu, MasterSoft, Academia/Serosoft, Fedena, in-house, Ellucian/Oracle in large private groups) | In: students, programme/batch/semester, hostel eligibility, merit lists. Out: hostel fee dues, receipts, allotments. | Master data in; financial facts out | Inbound **CSV import with dry-run** (existing PRP-04 / MEM-05 pattern) first; later REST public API + outbound webhooks (ADM-09, R3, which would need pulling forward). Idempotent on external id. | Vendor names other than Fedena and Samarth are *unverified* for module scope |
| **Samarth eGov** (MoE; Hostel Management, Residence Allocation, Estate Management modules; 5,000+ HEIs onboarded) | Co-exist or replace | Student master; possibly hostel allotment | CSV exchange; no known public API | Samarth is free to public HEIs and overlaps hostel and estate. A **direct competitor in public universities**; private HEIs are the better target. Source: Samarth product guide — https://samarth.edu.in/product-guide/ |
| NSP / state DBT portals (MahaDBT, ePASS) | In: scholarship credits received by the institution | Payer = government scheme; earmarked heads | Bank-statement import (PAY-15, R2) or a manual offline payment with payer party (HED-G09) | No API integration; reconciliation by statement |
| Banks (education loans), NBFC fee-finance partners (coaching EMI) | Out: fee demand letter with verification QR. In: disbursement credit. | Demand PDF, payment with payer = bank | Signed-link PDFs (API-07); offline bank transfer entry; settlement import | Receipt must say "received from Bank X towards student Y" (HED-G09) |
| Payment gateway (Razorpay) | Existing | — | Existing per-collecting-entity credentials and webhooks | Fits as-is |
| Biometric / access control (hostel gates, mess counters) | In: meal counts, entry logs | Metered meal usage; attendance (not stored beyond need) | Batch file or webhook into a metered-usage import (BIL-18, R2); access control is R3 | Attendance and behavioural monitoring of minors raises DPDP s.9(3) issues outside the education exemption for third parties |
| LMS (Moodle, Google Classroom, coaching apps) | None needed | — | Out of scope | Academic data stays out |
| DigiLocker / APAAR / ABC | None (store opaque external reference only if supplied) | — | — | F4 |
| Accounting (Tally, Zoho Books) | Out | Vouchers | RPT-11 (R2) | Institutions use Tally heavily |
| Payroll (staff-quarter licence-fee recovery) | Out | Recovery file | CSV export | F4 |

**Principles that already hold.** The import-with-dry-run pattern, outbox events for outbound
webhooks (non-negotiable 11), UUIDs as identifiers, and external ids as opaque attributes. Never use
the student's enrolment number or document numbers as keys (ADR-0008 spirit).

---

## 8. Design-breaking risks vs `CLAUDE.md` non-negotiables, and mitigations

| # | Risk | Non-negotiable touched | Why it matters | Mitigation (non-binding) |
|---|---|---|---|---|
| R1 | **Scope creep into ERP/SIS** (admissions, tuition structures, exams) | §1.1 BRD-driven scope | Builds a weak ERP and dilutes the core | Hard line: hostel, estate and space only. Tuition fees only as an *optional* billing use of the same engine, after cohorts and instalments exist. Academic functions are F4. |
| R2 | **Templates and education-specific code branches** | §1.12 configuration is data, no per-org-type branches | Temptation to write `if (template === 'HOSTEL')` for bed logic, mess rebates or the 12A threshold | Express every rule as a stored setting or a generic concept: `unit kind = bed`, a "metered usage" line, a "tax threshold per occupancy" rule on the charge head. Templates only seed data. |
| R3 | **BR-BIL-01 "one recurring invoice per account × plan × period" vs instalments** | §1.6 ledger-first; BR-BIL-01 | Instalments mean several invoices for one term | Treat each instalment as its own period key (term + instalment number) under an explicit ruling, or a single invoice with due-dated instalment lines plus `is_overdue` per instalment. Needs an ADR and OQ entry, never a silent choice. |
| R4 | **Financial year vs academic calendar** | §1.7 gapless numbering per FY | Moving the FY start to July to get semesters would split number series wrongly (GST FY is April–March) | Decouple a billing calendar (terms) from `financialYearStartMonth`; series stay April–March per BR-MNY-05 |
| R5 | **Refund payouts (money out)** | §1.6 append-only; §1.9 gateway truth | Caution deposits and UGC/coaching refunds are money leaving; there is no payout aggregate today | Model refund as its own append-only document with ledger entries, approval and SoD (like PAY-07), with payout through the gateway refund API (PAY-13) or recorded bank transfer. Never edit an invoice. |
| R6 | **Third-party payers on receipts** | §1.8 identifiers; RCT-03 content; DPDP minimisation | Receipt must name both the payer (bank) and the beneficiary student | Payer party as a display field; no bank account numbers stored (PAY-08 rule extends) |
| R7 | **Scale: 30,000 beds or students in one property** | §1.10 DB-proven invariants; NFR-02 (5,000 units in under 10 min) | 6× the tested batch; draw snapshot as one JSONB of 30k applicants; reminder fan-out on the first of the month; RLS policy cost on large tables | Split large campuses into several properties (one per hall or complex), which also matches collecting entities. Perf proof with k6 at 30k. Store draw snapshots in a child table or compressed object store with a hash on the run. Keep batch size at most 1,000 (`invoice-run.ts:48`). |
| R8 | **Peak concurrency on hostel opening day** (thousands of students paying and accepting offers in minutes) | §1.10, §1.9 webhook idempotency | Payment and hold storms | Existing holds, idempotency keys and webhook idempotency apply. Add queueing for allotment acceptances. k6 scenario at 5,000 concurrent (NFR headline). |
| R9 | **Minors' data** | §1.14 no PII; DPDP s.9 | First-year students and coaching students (16+) are minors; PG operators are not exempt | Minor flag; guardian consent record before processing beyond the exemption; exclude minors from promotional messaging; no behavioural analytics. Close doc 04 gaps G3/G4 first. |
| R10 | **Allotment fairness disputes** (RTI in public universities) | §4 deterministic domain; BR-PRK-06 reproducibility | A draw must be reproducible and explainable | Reuse the seed + snapshot + versioned algorithm + immutable confirmed run. Publish the seed and algorithm version. Merit ordering is deterministic. |
| R11 | **Context boundaries for allotment** | §1.4, §5 | Tempting to join registry beds with residency applicants in SQL | Snapshot through published queries (`PropertyRegistryQueries.getUnitFacts`, a new `ResidencyQueries.applicants`), exactly like the invoice-run snapshot (`CLAUDE.md` §5 named flows) |
| R12 | **Guardian visibility of a ward's account** | §1.3 tenant isolation; BR-ACC-02 | A parent who pays must see dues but is not an occupant-primary | Explicit `guardian` occupancy type with read and pay rights, recorded consent, and time-bound end date |
| R13 | **Plan limits counted per unit** | Commercial | Bed-as-unit makes a 2,000-bed hostel a "2,000-unit" customer | Price per bed is market-normal (co-living tools price per bed); align plan tiers (Q-02) |

None of these risks requires breaking a non-negotiable. All are reachable with extensions plus
explicit ADRs.

---

## 9. Market and commercial notes, pricing fit, recommended wedge

**Competitive landscape** (vendor capabilities beyond those cited are *unverified*):

| Segment | Incumbents | PropSquare angle |
|---|---|---|
| Public universities | **Samarth** (free MoE platform; hostel, residence allocation and estate modules; 5,000+ HEIs) — https://samarth.edu.in/product-guide/ | Hard to displace on price. Win only on guest-house, convention and sports hire (external revenue) or not at all. |
| Private universities and professional colleges | ERP suites (Camu, MasterSoft, Academia/Serosoft, Fedena — hostel module: https://www.fedena.com/feature-tour/hostel-management-system; Ellucian/Oracle at the top end) | Their hostel and space modules are add-ons inside the ERP. PropSquare offers a **better-engineered estate and hostel layer**: DB-proven no double-booking, seeded auditable draw, gapless receipts with QR verification, multi-entity GST, WhatsApp. It integrates with, not replaces, the ERP. |
| PG / co-living operators | In-house stacks at big chains (Stanza, Zolo); SMB apps such as RentOk (PG, hostel and flat manager: rent collection, tenants, maintenance — https://www.capterra.com/p/10006521/RentOk/) | **Strongest fit.** The residential core already covers rent-like recurring billing, deposits (with G12), receipts, notices and amenities. Chains need multi-property, multi-entity: built. |
| Coaching chains | CRM/LMS-led stacks with fee modules | PropSquare fits the **hostel and space** side; course-fee EMI is a secondary fit |

**Pricing fit.**
- Market-normal units are **per bed per month** for housing and per campus or facility for estate.
- The existing model (Q-02: subscription per active units or members, in tiers) maps directly if bed = unit.
- Campus estate (halls, guest house) suits a flat per-facility fee.
- Payment gateway MDR stays with the collecting entity (no platform float), which also avoids
  payment-aggregator exposure (Q-13 gate).

**Recommended wedge.**
1. **Student Hostel / PG / Co-living template** for **private PG and co-living operators (50–5,000
   beds)** and **coaching-hub hostels** (Kota, Sikar, Hyderabad). Build first:
   - G01 template;
   - G02 bed-as-unit;
   - G03 guardian;
   - G04 minimal member attributes;
   - G12 caution deposit;
   - G11 refunds;
   - G21 DPDP consent.

   Monthly cycles avoid G06 at first. GST 12A threshold handling is the main tax nuance.
2. **Campus hostels and estate in private universities.** Add G05 allotment rounds (generalised draw),
   G06 term calendar, G15 warden roles and G17 guest-house nights, plus R1 recurring and
   multi-resource booking.
3. **Optional later: fee collection for coaching and colleges** (G07 instalments, G08 cohorts, G09
   third-party payers, G10 concessions). Pursue only with an ERP partner.

---

## 10. Open questions for business

1. Is education or student housing in scope at all for R1–R3, or a post-R3 vertical? The BRD names
   no education template (non-negotiable 1).
2. Wedge choice: private PG/co-living operators first, or university hostels first? They differ on
   cycle (monthly vs term), procurement (SaaS card vs tender/GeM) and the need for allotment rounds.
3. Is **bed = unit** acceptable commercially (pricing per bed) and technically (an architect ruling on
   the `bed` unit kind and two-level generation)?
4. Where should hostel allotment live: a generalised draw in the shared domain used by residency, an
   extension of property-registry, or a new allocation context?
5. Is PG/co-living **rent** billing acceptable inside the existing "no rent agreements" exclusion
   (billing yes, agreement documents no)?
6. Will PropSquare pay out refunds (caution deposits, UGC/coaching pro-rata) through the gateway
   refund API, or only record bank transfers made outside? This depends on PAY-13 timing and the Q-13
   payment-aggregator gate.
7. How should BR-BIL-01 be interpreted for instalments and terms (ADR needed)?
8. Guardian as payer and reader: which rights, which consent evidence, and what happens when the
   student turns 18 mid-course?
9. DPDP: does PropSquare, as processor for a third-party PG operator, need a parental-consent flow
   before the May 2027 Rules commencement? Counsel to confirm the Fourth Schedule scope for
   non-institution hostels.
10. GST: confirm the 12A threshold logic (Rs 20,000/person/month, 90 days), mess exemption vs 5%, and
    hall-hire rates with the CA (extends LG-05).
11. Samarth co-existence: target public HEIs at all, or private only?
12. Is 30,000+ beds in one property a real requirement, or will large campuses be split into
    properties per hall? This decides whether NFR-02 must be raised.
13. Which ERP/SIS vendors to partner with first, and is pulling the public API and webhooks (ADM-09,
    R3) earlier acceptable?
14. Do compliance registers (anti-ragging undertakings, police verification, inspection checklists)
    belong in PropSquare or in the institution's ERP?
15. Coaching course fees: is PropSquare willing to bill tuition-like fees at all, or only hostel and
    space for coaching chains?
