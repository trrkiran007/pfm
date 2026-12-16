# Vertical expansion study — Healthcare and Education on PropSquare

**Consolidated report** · 2026-12-13 · branch `i7-communications` · research only

> **Status: descriptive, non-binding.** This study does not create requirements, rulings or decisions. It
> answers one question for the business: *can the existing PropSquare design support hospitals (large
> multi-speciality to doctor's offices) and educational institutions (pre-school to university, coaching and
> student housing), and what would it take?* Everything here is outside BRD v0.0.2 scope (CLAUDE.md
> non-negotiable 1). If the business says Go, the next step is a BRD revision with requirement IDs, followed by
> ADRs. Nothing in this folder may be cited as a requirement until then.
>
> Legal, tax and regulatory statements come from public sources cited in the track reports. Several rest on
> secondary sources and **must be confirmed by counsel and a chartered accountant** before they shape a design
> (see §8).

> **Revision after cross-functional review (same day).** Three boards reviewed this report: business, product
> and compliance (R1); architecture (R2); and security, delivery, QA and operations (R3). See
> [03-cross-functional-review.md](03-cross-functional-review.md). They forced eight material changes, now
> applied below:
>
> - **Wedge order:** adults' housing first; minors only after consent controls; the medical office building
>   becomes a configuration pack.
> - **Sizing:** effort is now in team-iterations, with the critical path named.
> - **Waves:** re-ordered, and W0 builds no code.
> - **BRD §7 conflicts:** now attributed to the correct rules.
> - **Security and privacy:** made first-class.
> - **Money out:** PropSquare never moves money.
> - **Tax and legal:** rows corrected.
> - **Evidence:** claims corrected.
>
> Status of the product is taken from git tags (latest `v0.1.0-i6.1`) and `docs/iterations/I7.md`, not from
> `docs/architecture/README.md`, which is out of date.

---

## Contents

1. [Executive summary](#1-executive-summary)
2. [Method](#2-method)
3. [The boundary principle: estate and money, never clinical or academic](#3-the-boundary-principle)
4. [What already fits (and why)](#4-what-already-fits)
5. [Verdict per vertical](#5-verdict-per-vertical)
6. [Cross-cutting capability themes (deduplicated gaps)](#6-cross-cutting-capability-themes)
7. [Hard-coded assumptions that block expansion](#7-hard-coded-assumptions)
8. [Regulatory and tax landscape](#8-regulatory-and-tax-landscape)
9. [Market, pricing and go-to-market sequence](#9-market-pricing-and-go-to-market)
10. [Phased capability roadmap](#10-phased-capability-roadmap)
11. [Risks against CLAUDE.md non-negotiables](#11-risks-against-non-negotiables)
12. [Decisions the business must make](#12-decisions-the-business-must-make)
13. [Document map](#13-document-map)

---

## 1. Executive summary

**Short answer: yes for the estate, housing and money side of hospitals and schools. No for their clinical
and academic operations, which PropSquare should integrate with and never build.**

PropSquare has two cores that do not depend on the vertical:

- **The financial core.** A ledger-first, append-only receivables engine with gapless numbering under row lock,
  online and offline payments, the cheque lifecycle, cash limits with approval, advance credit, GST receipts
  verifiable by QR, a per-entity payment gateway (money settles to the customer's own account) and audit with
  crypto-shredding.
- **The booking core.** No double booking, proven in the database (exclusion constraint for exclusive spaces,
  lock plus sum for shared capacity), with holds, approvals, deposits, cancellation tiers and the paid-booking
  saga.

A hospital estate office, a school fee counter, a university guest house and a PG operator all need these. The
code does not.

What blocks expansion is the layer **around** those cores. It was written for a residential society and a club:

| Layer | Residential assumption | Breaks for |
|---|---|---|
| People | A member must have their own mobile or email. Occupancy is `owner / tenant_occupant / family / lessee`. There are no relationships between people. | Children, students, guardians, dependents, organisations as tenants |
| Payer | One billable account is exactly one unit or one member. One payment covers one account. | Parent paying for siblings, sponsor, bank loan, RTE reimbursement, TDS-deducting lessee |
| Billing calendar | One cycle per property, anchored on the financial year. One live fee plan per target. Line kinds are only `fixed / per_area / per_unit_type`. | Terms and semesters, instalments, concurrent tuition + transport + hostel streams, revenue share |
| Legal entity | One collecting entity per property at any date | A trust plus a pharmacy company plus a canteen operator on one campus |
| Tax documents | CGST + SGST only. 0% is used for every non-taxable case. | Exempt healthcare and education (bill of supply), inter-state chains (IGST), recipient GSTIN |
| Roles | Seven fixed roles; custom roles are R2 | Registrar, warden, estate officer, chief engineer, biomedical, fee clerk, principal |
| Vocabulary | Template, node, unit and occupancy kinds are closed enums, enforced 3–5 times (DB, domain, contract) | Every new vertical needs a code release, not configuration |
| Estate operations | Helpdesk (R2), assets and PPM (R3), vendors (R2–R3), visitor management (R2), no compliance register | Hospital FM (NABH), school safety, hostel operations |

**Fit by vertical, and the recommended order (revised after review).** TI = team-iteration: one iteration of
the current gated workflow, about 1–2.5 calendar weeks at today's pace. Effort is counted after MVP launch and
excludes adviser lead times. Wedge 1a is from R3 §4.3. The increments for wedges 2–5 are the coordinator's rollup of
the R3 per-theme estimates (±30%).

| Order | Offer | Fit today | Effort to a sellable offer | Recommendation |
|---|---|---|---|---|
| 1a | **Adults' housing**: PG and co-living (18+), worker dormitories, working-women hostels | High: bed = unit with the room as parent unit; the residential core covers billing, receipts, notices, amenities | **≈ 5–7 TI**: bed/container unit kinds, guardian-lite, stay deposit, refund recording, bill of supply + 12A rule, consent basics | **First wedge**, with a commercial floor (about 150 beds or a minimum fee) until self-serve onboarding exists |
| 2 | **Institutional housing**: medical-college and nursing hostels, hospital staff quarters, corporate guest houses | High (reuses 1a) | **+ ≈ 3–4 TI**: multiple collecting entities, nightly stays | **Second wedge**. Larger tickets; opens the CFO and estate office |
| 3 | **Hospital campus estate**: outlets, chambers, quarters, hostels, halls, staff parking | Medium | **+ ≈ 4–6 TI**: revenue share, lease billing schedules, TDS | **Third**, with a named design partner only |
| 4 | **School fee office** beside the school ERP | Medium-low: the money engine fits; the people and calendar model do not | **+ ≈ 8–11 TI**: people and payer model, billing calendar and instalments, concessions, integration | **Fourth** |
| 5 | **University estate and hostels** | Low-medium | **+ ≈ 6–9 TI**: allotment rounds, cohorts, 30k scale, ERP integration | **Fifth**, through an ERP partner. Private and deemed universities only; Samarth is free for public HEIs. |
| 1b | **Minors' hostels** (school boarding, coaching hostels, under-18 first-years) | As 1a | 1a + full consent and children's-data controls (CAP-03) + counsel sign-off | After CAP-03. Not Kota-type hostels as a lead segment. |
| pack | **Medical office building / chamber rental** | High for hourly chambers | R1 recurring bookings + W1 tax items | **Configuration pack on the R1 Commercial Building template**, funded only when 3+ operators confirm willingness to pay |
| line | **Estate operations** (compliance register, helpdesk, PPM, vendors, visitors) for all verticals | Low: the contexts don't exist | **≈ 10–12 TI** | Separate product-line decision, partnered with an integrated-FM vendor. Never claim NABH compliance. |
| ✗ | Patient appointments, OPD queues, IPD billing, bed board, admissions, timetable, exams | — | — | **Do not build. Integrate.** |

Total for all waves: **W0–W4 + W6 ≈ 23–32 TI, W5 ≈ 10–12 TI**, against about 4–6 TI of remaining MVP work. The
critical path is the Receivables stream (≈ 11–16 TI), which runs one step at a time because CLAUDE.md §3 keeps
Receivables as one context with one lock order.

**The investment logic.** Of the 101 vertical gaps:

- **83 (82%)** extend existing contexts (F1/F2);
- **16** need new estate-operations contexts;
- **2** are rejected (patient appointments, settlement to visiting doctors).

The extensions:

- collection routes (multiple collecting entities);
- billing schedules;
- tax-document completeness;
- credit notes, deposits and refunds;
- recurring and multi-resource bookings;
- a person-relationship model;
- the payer model.

They are also needed by the BRD's own R1–R3 roadmap (Commercial Building, Mall, association handover). Building
them **as platform capabilities rather than per-vertical features** keeps non-negotiable 12 ("configuration is
data, never a code branch per organisation type") intact. Each new vertical then becomes mostly a template plus
a thin extension.

**Board verdict:** Conditional Go for research to continue; **no build and no customer commitment before MVP
launch** and before launch gates LG-01, LG-04 and LG-05 close.

**What the business must decide** is listed in §12. The most important are:

- whether to amend BRD scope at all;
- the order of the wedges;
- whether leasing (out of MVP scope today) comes in;
- whether a new "estate operations" product line (helpdesk, assets, compliance) is funded;
- engaging counsel and a CA now, bundled with the open launch gates LG-04 and LG-05.

---

## 2. Method

Divide and conquer, in five parallel research tracks, followed by aggregation and a cross-functional review.

| Track | Scope | Output |
|---|---|---|
| A | Platform extensibility baseline: every seam and every hard-coded assumption, checked against code and migrations | [tracks/A-platform-baseline.md](tracks/A-platform-baseline.md) |
| B | Large multi-speciality hospitals (100–1,500+ beds, chains, medical colleges, trusts, PPP) | [tracks/B-hospitals-large.md](tracks/B-hospitals-large.md) |
| C | Small hospitals, nursing homes, polyclinics, diagnostic centres, doctor's offices, medical office buildings | [tracks/C-clinics-small-hospitals.md](tracks/C-clinics-small-hospitals.md) |
| D | Schools: pre-primary, K-12 day and boarding, chains | [tracks/D-schools-k12.md](tracks/D-schools-k12.md) |
| E | Higher education, coaching, skill centres, student housing (hostels, PG, co-living) | [tracks/E-higher-education.md](tracks/E-higher-education.md) |

Every track used the same fit scale:

| Verdict | Meaning |
|---|---|
| **F0** | Fits as-is |
| **F1** | Configuration or template only (may still need the template-code release described in §7) |
| **F2** | Extension of an existing bounded context (schema and code change inside its boundary) |
| **F3** | Needs a new bounded context |
| **F4** | Out of product scope: integrate with or partner with another system |

Each claim about the product is backed by a file path, migration or requirement ID in the track report. The
tracks raised 101 vertical gaps (B 30, C 20, D 25, E 26), plus 28 hard-coded assumptions in A. §6
deduplicates them into 18 capability themes.

---

## 3. The boundary principle

Every track reached the same line independently. It is the most important recommendation in this study.

> **PropSquare manages places, the people who occupy or use them, and the money that flows from that use.
> It never holds clinical records, patient identity, diagnosis or academic records.**

| PropSquare owns (estate and money) | Integrate, never build (clinical and academic) |
|---|---|
| Campus → block → floor → ward/room → bed **as physical inventory** | Admission, transfer and discharge; live bed status; bed board |
| Doctor chambers, consulting rooms, OT **as rentable space** to visiting consultants | OT scheduling, OPD appointments, tokens and queues |
| Outlet leases: pharmacy, cafeteria, ATM, retail; rent, CAM, revenue share | Pharmacy inventory, dispensing, IPD/OPD patient billing, TPA and insurance |
| Staff quarters, student and nurse hostels, guest houses | HR, payroll, rostering (we only export deductions) |
| Hall, auditorium, lab, seminar room, sports facility booking, including external hire | Academic timetable, attendance, exams, report cards, credits (ABC/APAAR) |
| Student fee demands, receipts, concessions, deposits, refunds | Admissions, enrolment, student academic profile (we keep an **opaque external reference** only) |
| Facility helpdesk, PPM, compliance registers, bio-medical waste log, visitor passes (future) | ABDM, ABHA, HFR/HPR, clinical audit |

Why the boundary holds:

1. **Regulatory exposure.** Holding health data brings sensitive-data handling, clinical-establishment
   obligations and HIS-grade expectations. Track B risk R1 and Track C risk analysis cover this.
2. **Money flow.** A patient consultation fee settles to the doctor or the hospital, not the building's
   collecting entity. Collecting it makes PropSquare a collector of third-party funds (BR-PAY / PAY-08, Q-13
   payment-aggregator gate).
3. **Market.** Practo Ray, Eka Care, HealthPlix (clinics), Samarth (public HEIs, free), and school ERPs such as
   Entab, Fedena and Teachmint are dense, cheap and integrated with government rails. PropSquare would enter a
   price war it cannot win.
4. **Architecture.** Bed status needs seconds-level freshness and 24x7 operation. Our published queries "may
   be stale" (CLAUDE.md §5) and NFR-04 is 99.5%.

**Integration contract style** (all tracks agree): opaque external ids only, never names, UHIDs or Aadhaar.
Inbound roster and cohort sync go through the public API (pulled forward from R3, ADM-09). Outbound changes go
through an `integrations` context that republishes a separate, versioned **integration event contract**.
Internal outbox events stay private (R2-F11). A CI contract test walks every integration payload and
outbound-webhook schema and fails on any key outside an **allowlist** (UUID `*Id`, `*Minor`, `*At`, codes).
Free text is banned. This follows the OQ-341 pattern; a denylist has already been shown to leak.

**Boundary rules added after review** (R1-F25, R3-F08, F09, F13):

- Attendant and visitor passes are never linked to a bed, ward or admission below the building level. The HIS
  issues a count-limited opaque pass token, and attendant accommodation bookings carry no admission reference.
- HIS-sourced tickets carry codes only, never free text.
- Sensitive eligibility attributes (caste category, income, disability or medical priority) are stored only as
  coded flags asserted by the institution, never as documents or reasons.
- The public receipt-verification payload (ADR-0008) is **frozen**: never a beneficiary, payer, child or patient
  name. A tenant may set a neutral verification display name per property (de-addiction centre, IVF clinic,
  girls' hostel).
- No Aadhaar number at rest (masked reference only).
- The boundary principle should become a BRD §7 business rule, so it cannot be traded away in a deal.

---

## 4. What already fits

Mapped against built or in-progress capabilities. Status per git tags (latest `v0.1.0-i6.1`) and `docs/iterations/I7.md`.

| Capability | Built where | Hospital | Clinic / MOB | School | University | Hostel / PG |
|---|---|---|---|---|---|---|
| One tenant, many properties of different types, one login, context switch | I1 (ORG, IAM-06) | Chains, multi-campus | Clinic chains | School chains/trusts | Multi-campus | Multi-property operators |
| Structure up to 6 levels, unlimited nodes, bulk generation | I2 (PRP) | Campus > block > floor > ward > room | Tower > floor > chamber | Campus > block > floor > room | Campus > hostel > floor > room | Property > floor > room |
| Unit types as data; parent unit (room → bed) | I2 | Beds, rooms, outlets | Chambers, shops | Rooms, hostel beds | Beds | **Beds = units**, one primary occupant per unit proven by `0011` exclusion |
| Per-property modules (403 `MODULE_DISABLED`) and terminology relabel | I1 (ORG-03/05) | ✓ | ✓ | ✓ | ✓ | ✓ |
| Charge heads, fee plans, idempotent resumable invoice runs, ad-hoc invoices, pro-rata | I4 (BIL) | Rent, CAM, licence fee | Licence, CAM | Annual and ad-hoc fees | Hostel, mess | Rent, food, utilities |
| Gapless invoice and receipt numbers per collecting entity, cancellations keep numbers | I4–I5 (BR-MNY-05) | ✓ | ✓ | ✓ | ✓ | ✓ |
| Online (Razorpay hosted, per-entity credential), cash with limits, cheque lifecycle, back-dating approval | I5 (PAY) | ✓ | ✓ | **Counter cash and cheque, heavy** | ✓ | ✓ |
| Advance credit, partial payment, offset | I4–I5 | ✓ | ✓ | ✓ | ✓ | ✓ |
| Receipts with QR verification token, PDF in under 60 s | I5 (RCT) | ✓ | ✓ | ✓ | ✓ | ✓ |
| Amenity booking, exclusive and shared, DB-proven, holds, approval, peak pricing, deposits, cancellation tiers, defaulter block | I3, I6 (AMN, BKG) | Halls, auditorium, guest rooms (day use) | **Hourly chambers, equipment slots** | Auditorium, grounds, PTM slots, weekend hire | Seminar halls, courts, labs | Common rooms, laundry slots |
| Parking inventory and seeded auditable draw | I2 (PRK) | Staff parking | MOB parking | Staff parking | Staff parking | Pattern reusable for hostel draw |
| Communications: templates as data, in-app, email, WhatsApp, quiet hours, preferences, metering | I7 (COM) | Staff, vendors, lessees | Tenant doctors | **Parents, WhatsApp-first** | Students | Residents |
| Audit for every write, crypto-shredding, RLS isolation, auditor role | I1 (ADM, ADR-0014) | NABH and statutory audits | ✓ | Trust audits | ✓ | ✓ |

**Usable with no code change today (pilot options), as corrected by R2:**

- **Hostel / PG (adults):** residential template, bed as a unit (`kind = other`) under its room, resident as
  occupant, rent + mess + utilities as charge heads, monthly cycle. It is a **shadow or non-money pilot** at best
  until W1, for four reasons:
  - The exclusion constraint (`0011:56-59`) covers **primary** occupancies only. A non-primary `tenant_occupant`
    or `lessee` row can still overlap on the same bed.
  - Primary occupant means primary billing contact, so occupant and payer cannot differ.
  - The container room is either billed or shows up as a "no plan" exception in every run (`invoice-run.ts:271-279`).
  - Rooms and beds both count toward the plan's `units` limit.

  W1 adds unit-kind capability flags (`billable`, `container`) and an `exclusive_per_unit` occupancy exclusion.
- **Medical office building:** chambers as amenities with hourly pricing; monthly licence and CAM billing. Staff
  can already add a booking to the next invoice (`0104_bookings_booking_payment_staff.sql`, `add_to_invoice`).
  Recurring series are the gap.
- **School fee pilot on "student as unit":** **not allowed with live money** (R1 §5, all boards). Ledger records
  are permanent, receipts would not name the student, plan limits and reports distort, and children's-data
  duties are unmet. Discovery or a shadow run on synthetic data only.

---

## 5. Verdict per vertical

Full fit matrices with evidence are in the track reports. This section gives the verdict, the decisive gaps and
the template each track proposes.

### 5.1 Large multi-speciality hospitals (Track B)

**Verdict: partial fit, estate side only.**

- **Fits with configuration:**
  - the campus tree;
  - beds as inventory units (never patients);
  - outlets, consultant chambers, staff quarters and hostels through `lessee` occupancy;
  - rent and area-based CAM with GST per charge head;
  - hall and auditorium booking, staff parking allotment, receipts, communications, audit.
- **Does not fit FM as hospitals buy it:** NABH Facility Management and Safety evidence, helpdesk, biomedical
  and preventive maintenance, compliance registers and bio-medical waste logs. These need new contexts
  (helpdesk R2, assets R3, compliance: not on the roadmap).
- **Decisive gaps:**
  - multiple collecting entities (HOSL-G06; medical colleges and trusts bill from 2–3 entities);
  - revenue-share and minimum-guarantee billing for outlets (G03);
  - lease aggregate with escalation (G05);
  - TDS deducted by lessees (G07);
  - nightly stays for guest houses and attendant rooms (G08; bookings are capped at one day);
  - custom roles and SSO (G12/G13);
  - 24x7 availability above 99.5% (G25).
- **Template "Hospital Campus":** levels Campus > Block > Floor > Wing/Ward > Room. Unit types: bed
  (non-billable inventory), outlet, chamber, quarter, hostel room. Charge heads (each needs CA sign-off): rent,
  CAM, licence fee, utilities, quarters licence fee, hostel fee, parking permit. Roles: estate officer, chief
  engineer, biomedical engineer, quality/NABH coordinator, warden, vendor technician.
- **Wedge:** "Campus Estate & Housing" for medical-college, trust and chain hospitals. The incumbent is
  spreadsheets plus Tally.

### 5.2 Small hospitals, clinics, doctor's offices, medical office buildings (Track C)

**Verdict: strong fit for the landlord side; facility side only for nursing homes; patient appointments
rejected.**

- Hourly chamber rental is a near-native fit for the amenity engine. The no-double-booking guarantee in
  `0022_bookings.sql` is the differentiator against generic property tools. Clinical tools do not do CAM, rent
  receipts, deposits or a defaulter block.
- **Patient appointments: F4.** Doctors-as-amenities break down on:
  - tokens and queues;
  - settlement to the doctor's entity, not the building's (third-party funds);
  - exempt bills of supply;
  - health data under DPDP;
  - a crowded, cheap market (from free tiers to roughly ₹700–1,300 per month).
- **Decisive gaps:**
  - recurring booking series (CLN-G01, R1 BKG-15);
  - bill-to-account for bookings, billed monthly instead of paid per booking (G02);
  - GST completeness: recipient GSTIN, IGST, bill of supply (G03);
  - composite booking: chamber + equipment, all or nothing (G04);
  - TDS on rent (G05);
  - licence security deposit (G06);
  - organisation as billable party (G07);
  - compliance and permit register (G10).
- **Templates:** "Medical Office Building / Chamber Rental" and "Clinic / Nursing Home (facility side)".
- **Business-model fork:** some clinic-share operators are clinical establishments (they bill patients and pay
  doctors). PropSquare serves only the **landlord** model.
- **Single doctors** are consumers inside their landlord's tenant, not paying tenants.
- **Revised after review (R1-F07):** this is no longer a standalone wedge. It becomes a configuration pack on the
  R1 Commercial Building template. Doctors bear 18% GST on chamber rent that they cannot claim back, which pushes
  operators toward the clinic-share model that PropSquare does not serve.

### 5.3 Schools, pre-primary to K-12, day and boarding (Track D)

**Verdict: conditional fit. The money engine fits as-is; the data model around billing does not.**

- **Fits now:**
  - per-campus settlement to the trust's own account;
  - counter cash with limits and the cheque "subject to realisation" lifecycle;
  - gapless receipts, daily cash handover, reminders;
  - auditorium, ground and PTM booking, including weekend hire.
- **Decisive gaps:**
  - concurrent fee streams per student. A unique index allows one live plan per target, and recurring invoices
    on an account cannot overlap (`0031`, `0033`) (SCH-G01);
  - instalment calendar (G02);
  - a child as a dependent without contact details, with guardian relationships and custody flags (G03);
  - payer ≠ beneficiary and split payers (G04);
  - one family payment across sibling accounts (G05);
  - concessions, scholarships and RTE (G06, G14);
  - academic year decoupled from the financial year (G07);
  - late fees and credit notes (R1);
  - **DPDP children's data**: verifiable parental consent, no tracking of children (G10).
- **Templates:** "School (Day)" and "Boarding School". Member → Student, occupant → Guardian. Roles: principal,
  fee clerk, warden, transport in-charge.
- **Market:** about 14.7 lakh schools (UDISE+ 2024-25), of which about 3.4 lakh are private unaided.
  Competitors: Entab, Fedena, Teachmint and many regional ERPs. Fee-finance players (Jodo, GrayQuest) are
  partners.
- **Wedge:** a fee office for 500–3,000-student private schools and 3–20-campus chains, sitting beside their ERP.

### 5.4 Higher education, coaching, training and student housing (Track E)

**Verdict: good fit for student housing and campus estate; poor fit for tuition-scale fees; academics F4.**

- **Key enabler: bed = unit with the room as parent unit.** The existing one-primary-occupant exclusion
  constraint (`0011_residency.sql:56-59`) then proves in the database that no bed is let twice.
- **Hostel allotment** reuses the seeded, immutable draw pattern of BR-PRK-06. It needs:
  - student-to-bed matching;
  - pools (gender, year, category);
  - merit or preference ordering;
  - roommate groups and a waitlist;
  - offer → accept → lapse states.

  It is a generalisation, not a copy (HED-G05).
- **Decisive gaps:**
  - templates (G01) and bed kind (G02);
  - guardian occupancy and guardian as payer (G03);
  - member attributes: DOB/minor flag, gender, programme, batch, opaque ERP reference (G04);
  - allotment rounds (G05);
  - term calendar (G06) and instalments (G07);
  - cohorts (G08);
  - third-party payers: bank loans, DBT/NSP, NBFC fee finance (G09);
  - refund payouts per UGC withdrawal slabs and coaching 10-day refunds (G11);
  - stay-linked caution deposit (G12);
  - DPDP for under-18 first-years (G21);
  - 30,000-person scale against a tested 5,000 units (G22).
- **Templates:** "University/College Campus", "Student Hostel / PG / Co-living", "Coaching & Training Centre".
- **Tax nuance:** GST exemption for student accommodation up to ₹20,000 per person per month for stays of 90+
  days (entry 12A, per Track E; **CA to confirm**). Coaching is taxable.
- **Wedge:** private PG and co-living operators (50–5,000 beds) and coaching-hub hostels first, then
  private-university hostels and estate offices. Avoid public universities (Samarth is free and used by 5,000+
  HEIs).

---

### 5.5 Adjacent segments the review added (R1-F08)

| Segment | Fit | Priority |
|---|---|---|
| Industrial and worker dormitories (electronics and manufacturing clusters) | High: adults, large bed counts, corporate buyer | Candidate for wedge 1a or 2 |
| Working-women hostels | High: adults | 1a |
| Corporate guest houses and transit hostels | High once nightly stays exist (CAP-12) | 2 |
| Nursing-school hostels (as their own buyer) | High; may include minors | 2 (adults) or 1b |
| Senior living (estate side only; care is F4) | Medium | Later; health-adjacent, counsel first |

---

## 6. Cross-cutting capability themes

The 101 vertical gaps deduplicate into **18 platform capability themes**. Each one is described as a platform
capability with no vertical branching, per non-negotiable 12. The full matrix with per-vertical severity is in
[02-capability-gap-matrix.md](02-capability-gap-matrix.md) (CSV: [02-capability-gap-matrix.csv](02-capability-gap-matrix.csv)).

Columns: **Ctx** = owning context; **Verdict** = worst verdict across tracks; **RM** = existing roadmap overlap.

| ID | Capability theme | Ctx | Verdict | RM | Source gaps |
|---|---|---|---|---|---|
| CAP-01 | **Templates and vocabularies as data.** Template codes, node kinds, unit kinds (`bed`, `chamber`, `outlet`, `classroom`), occupancy kinds, terminology keys become registry rows, not closed enums. `hasUnits` read from the property's own copy. | tenancy, registry, residency | F2 | R1 templates | A:H1,H2,H6,H7,H21; HOSL-G01,G28; CLN-G14; SCH-G18; HED-G01,G02 |
| CAP-02 | **Person model: dependents and relationships.** A member without own contact; guardian/ward, sponsor and employer relationships with visibility and custody flags; attributes (DOB/minor flag, gender, opaque external reference); professional credentials with expiry | residency (+identity) | F2 | MEM-07 | A:H3,H4; SCH-G03; HED-G03,G04; CLN-G08 |
| CAP-03 | **Consent and children's data (DPDP).** Consent ledger per purpose, verifiable parental consent, no tracking or marketing to children, retention per data class | identity, residency, communications, audit | F2 | doc 04 G3/G4, LG-04 | SCH-G10; HED-G21; HOSL-G30; CLN-G18 |
| CAP-04 | **Payer model.** Payer ≠ beneficiary; organisation as billable party; third-party sponsor accounts (RTE, scholarship, bank, NBFC, employer); one family payment across several accounts; earmarked allocation | receivables (+residency query) | F2 | — | A:H5; SCH-G04,G05,G14; HED-G09; CLN-G07; HED-G19 |
| CAP-05 | **Billing calendar.** Several concurrent fee schedules per account; named terms of arbitrary length; academic year decoupled from the FY that drives numbering; instalment schedules; cohort targets (programme × batch × term) | receivables | F2 | BIL-04 | A:H10–H13; SCH-G01,G02,G07,G16,G17; HED-G06,G07,G08 |
| CAP-06 | **Rating bases.** Revenue share and minimum guarantee with turnover declarations; metered utilities; attribute-based lines (route, room type); per-seat/per-bed | receivables | F2 | BIL-18 (R2) | HOSL-G03,G04; CLN-G09; SCH-G17; HED-G14 |
| CAP-07 | **Adjustments.** Concessions and scholarships (rule-based, with approval), late fees, credit notes, waivers, write-offs | receivables | F2 | BIL-15/16/17 (R1) | SCH-G06,G08,G11; HED-G10 |
| CAP-08 | **Deposits, refunds and money-out.** Security and caution deposit as an account-level liability; inspection deductions; credit notes; refunds as an aggregate (reserve at approval, paid only on verified confirmation). PropSquare never moves money: customer-executed bank refunds or in-window gateway refunds only (D13) | receivables | F2 | PAY-13 (R1), BKG-12 | CLN-G06; SCH-G13; HED-G11,G12,G13 |
| CAP-09 | **Tax and document completeness.** Recipient GSTIN, place of supply, IGST, bill of supply / exempt lines, TDS receivable and Form 16A tracking, annual fee certificate, no-dues certificate (80G donations are F4 per R2-F17) | receivables | F2 | LG-05 | A:H14; CLN-G03,G05; HOSL-G07; SCH-G12 |
| CAP-10 | **Multiple collecting entities per property**, chosen by charge head or fee plan, each with its own series and gateway | receivables | F2 | RWA-01 | A:H15; HOSL-G06 |
| CAP-11 | **Lease and licence agreements.** Term, lock-in, escalation, renewal and expiry alerts, linked deposit; publishes schedules to receivables (never posts itself) | new `leasing` context or receivables | F2/F3 | R1 Commercial/Mall | HOSL-G05; HED-G26 |
| CAP-12 | **Booking extensions.** Recurring series; composite multi-resource; nightly stays; capacity above 500 and slots under 15 min; non-member and department bookers; rate groups; bill-to-account; cohort eligibility; multi-step approval | bookings | F2 | BKG-13..16, AMN-10/12 (R1), RWA-04 | A:H18–H20; CLN-G01,G02,G04,G12,G13; HOSL-G08,G09,G29; HED-G17,G18,G20; SCH-G09 |
| CAP-13 | **Allocation engine.** Generalise the seeded parking draw into allotment rounds: applications, preferences, pools, merit or seeded-random ordering, groups, waitlist, offer/accept/lapse; reused for parking, hostels and quarters | registry or new `allocation` context | F2/F3 | BR-PRK-06 | HED-G05; HOSL-G10; A:H9 |
| CAP-14 | **Roles and access.** Custom roles from the permission catalogue; department/cost-centre scope; SSO (Azure AD/Google); vendor technician identities | identity | F2 | IAM-10/11 (R2) | A:H17; HOSL-G12,G13; HED-G15; SCH-G18 |
| CAP-15 | **Integration platform.** Public API with service accounts, outbound webhooks from the outbox, roster/cohort sync, payroll-deduction and Tally export | platform, contracts | F2 | ADM-09 (R3), RPT-11 (R2) | HOSL-G11,G24; SCH-G19,G20; HED-G23 |
| CAP-16 | **Estate operations** (new product line): compliance and permit register; helpdesk with SLA; assets and PPM incl. biomedical; vendors and work permits; visitor and attendant passes; bio-medical waste log; inspections | new contexts | F3 | R2 helpdesk/visitors, R3 assets/vendors | HOSL-G14–G21; CLN-G10,G11,G15; SCH-G15,G22; HED-G13,G16,G25 |
| CAP-17 | **Portfolio and communications scale-out.** Group/region layer between tenant and property; cohort audiences; SMS; regional languages; accreditation reports (NAAC, NABH evidence) | tenancy, communications, reporting | F2 | COM-10..14, RPT | HOSL-G23,G26; SCH-G21,G24; HED-G24 |
| CAP-18 | **Non-functional envelope.** 30,000+ persons per property, 0.5 M messages per cycle, 99.9% 24x7, plan-limit meters (beds, students), self-serve small-tenant onboarding | platform, tenancy | F2 | NFR-01..04, NFR-20 | HOSL-G25,G27; HED-G22; CLN-G20; A:H24 |

### Why themes and not vertical features

- CAP-04, 05, 07, 08, 09, 10, 11 are also needed by the BRD's own R1 Commercial Building and Mall templates,
  and by association handover (RWA). They are not "hospital" or "school" work.
- CAP-01 removes a code release from every future vertical. It is also the cheapest no-regret move.
- CAP-16 is the only true new product line. It should be a separate business decision.

---

## 7. Hard-coded assumptions

Track A §2 lists 28 enumerated assumptions with exact values and file locations. Each one is enforced in several
layers: a DB `CHECK`, a domain union type, sometimes a second domain in another context, and a closed `z.enum`
in the published contract. Adding a value to a **response** enum can break generated clients, so each one is a
contract-version decision (CLAUDE.md §8, oasdiff).

Blockers, ranked by how many verticals they stop:

| # | Assumption | Location | Blocks | Theme |
|---|---|---|---|---|
| H5 | Billable account = one unit **xor** one member | `0030_receivables_ledger.sql:26` | All verticals with a payer ≠ occupant | CAP-04 |
| H4 | Member needs own mobile/email, unique per property | `0011_residency.sql:28,31-34` | Schools, hostels, universities, quarters with families | CAP-02 |
| H3 | Occupancy kinds `owner/tenant_occupant/family/lessee` | `0011`, `occupancy.ts`, `amenity.ts`, 2 contracts | All | CAP-01/02 |
| H12/H13 | One billing cycle per property; periods and numbering both on `financial_year_start_month` | `0029`, `0033`, `periods.ts` | Schools, universities, coaching | CAP-05 |
| H11 | One live fee plan per target | `0033_receivables_plans.sql:124-126` | Schools, universities, hospitals with mixed streams | CAP-05 |
| H15 | One collecting entity per property at a time | `0029_receivables_foundation.sql:43-45` | Hospitals, universities, school trusts with transport/canteen companies | CAP-10 |
| H14 | CGST + SGST only; 0% stands for every non-taxable case | `0031_receivables_invoices.sql:163-176` | Exempt healthcare and education; inter-state chains | CAP-09 |
| H17 | Seven fixed roles | `0005_identity.sql:104`, `roles.ts`, `permissions.ts` | All institutional buyers | CAP-14 |
| H1/H2 | Template codes closed in the domain and request contract only (responses are already strings; there is no `property.type` CHECK); `hasUnits` read from the live template | `template.ts:10-20`, `property.ts:67`, `0004:22`, `queries.ts:47` | Every new vertical (H1 is cheaper than first stated, per R2) | CAP-01 |
| H20 | Booking requires a member (and a unit in unit properties) | `0022_bookings.sql:133-134` | External hire, departments, walk-ins | CAP-12 |

**Candidate defect, independent of any vertical decision:** H2. `hasUnits` is read from the **live template**,
not the property's provisioned copy (`packages/application/tenancy/src/queries.ts:47,55`). BRD §5 says "every
setting stays editable afterwards", so this may be a deviation. A later change to a template would silently
change existing properties. The architecture review **confirmed it and found it broader**:

- `defaultChargeHeads` has the same flaw (`queries.ts:70-73`);
- `PATCH /properties/{id}/settings` accepts any copied key with no type validation (`property.ts:151-162`,
  contract `resources.ts:314`), so `{hasUnits:false}` is stored and then silently ignored.

It is OQC-01 in [artifacts/open-question-candidates.md](artifacts/open-question-candidates.md), for the owner to
triage as a possible MVP defect. It is not a ruling. A second independent candidate, OQC-02, is that
`parent_unit_id` has no cycle guard.

---

## 8. Regulatory and tax landscape

The design impacts below are summarised from the track reports, which carry the citations. **Every row needs
counsel or CA confirmation before it shapes a design.** Several sources disagreed or were secondary.

| Area | Applies to | Design impact | Theme |
|---|---|---|---|
| **DPDP Act 2023 and DPDP Rules 2025**: children's data, verifiable parental consent, no tracking, behavioural monitoring or targeted ads of children; educational-institution exemptions (scope disputed). **Status checked 2026-12-13:** a January 2026 MeitY proposal to compress the timeline to 13 Nov 2026 had not been notified as of late October 2026, so **13 May 2027** stands for most obligations. Verify in the Gazette. The residential MVP already holds minors as `family` members, so this goes into the LG-04 brief now. | Schools, universities (under-18 first-years), hostels (third-party PG operators **not** covered by the educational exemption) | Consent ledger; guardian as consent-giver; minimal child fields; children excluded from marketing and engagement analytics | CAP-02/03 |
| DPDP for health data | Hospitals, clinics | Hard boundary: no patient entity in any context; opaque ids only | §3 |
| **GST, Notification 12/2017-CT(Rate)** and amendments. Healthcare services by clinical establishments exempt; room rent above ₹5,000/day (non-ICU) taxable; education services by educational institutions exempt; services to institutions (transport, catering, security, housekeeping) exempt only for pre-school to higher-secondary; student accommodation (entry 12A: ≤ ₹20,000 per person per month **and** ≥ 90 continuous days; early exit makes the stay retrospectively taxable; bundled meals may form a composite supply; fallback rate 5% without ITC since 22 Sep 2025 under GST 2.0); coaching taxable; rental of commercial space (outlets, chambers) taxable | All | Exempt-line handling (bill of supply), IGST, recipient GSTIN, per-charge-head tax class as data; never hard-code rates (LG-05) | CAP-09 |
| **TDS on rent**: Income-tax Act 2025 s.393, ₹50,000 per month threshold (CA to confirm the row mapping); reaches individual doctor-tenants and corporate bed leases | Hospital outlets, MOB chambers | Receipt for the net amount, TDS receivable, certificate tracking | CAP-09 |
| **80G / 12A**, Form 10BD/10BE | School and hospital trusts receiving donations | **F4** (R2-F17): donations are a fundraising domain; use Tally or donation software | — |
| **State fee regulation** (Delhi, Maharashtra, Karnataka, Tamil Nadu, Gujarat FRC, etc.); **RTE section 12(1)(c)** 25% quota with state reimbursement | Schools | Published fee structure, head whitelist, year-on-year increase report; sponsor account for RTE | CAP-04/07/17 |
| **UGC refund on withdrawal** (latest notice; processing-fee cap 5%, max ₹5,000 per Track E) | Universities and colleges | Refund policy as per-institution configuration (2018 slabs and the 2024-25 variant); slab calculation as a pure domain function | CAP-08 |
| **MoE coaching-centre guidelines 2024**: an **advisory** model framework, binding only in adopting States (e.g. Rajasthan Act 16 of 2025) | Coaching | Refund timelines; compliance register | CAP-08/16 |
| **UGC/AICTE anti-ragging, hostel safety** | Universities, hostels | Undertaking captured per resident per session; counsellor contact on notices | CAP-16 |
| **NABH 5th/6th edition FMS**, Clinical Establishments Act 2010 and state variants, **Bio-Medical Waste Rules 2016**, AERB, PCPNDT, fire NOC (NBC 2016 Part 4), lift licences, PESO, CEIG | Hospitals, clinics | Compliance register, PPM, bio-medical waste log, evidence export | CAP-16 |
| **CBSE affiliation bye-laws 2018** (infrastructure and safety), POCSO-related safety, CCTV, child pickup authorisation | Schools | Compliance register; visitor management with authorised pickup persons | CAP-16 |
| **Government procurement** (GeM, MeitY-empanelled cloud, STQC) | Public and PPP hospitals, public universities | Separate go-to-market decision; do not shape the design | — |
| **Our own subscription GST (18%)** | Exempt buyers: hospitals, schools, colleges, doctor-tenants | Not creditable for them, so the effective price is list × 1.18. Price-test GST-inclusive figures | §9.2 |
| **Aadhaar Act** restrictions; police tenant verification | PG, hostels | No Aadhaar number at rest; store a verification flag or masked reference | template guardrail |
| **Model Tenancy Act 2021** and adopting State laws (deposit caps) | PG, co-living | Counsel to say whether caps apply to PG licences; deposit limits as configuration | CAP-08 |
| **Breach notification** (DPDP Rules; CERT-In 2022 directions: reports within 6 hours, 180 days of logs in India, as recalled by R3; counsel to confirm) | All; already an MVP need | Breach runbook; processor-to-fiduciary terms; log-retention configuration (via LG-04) | security model |
| **Fiduciary vs processor role per offer** | All | The institution is fiduciary and PropSquare a processor. Third-party PG operators lack the educational exemption. PropSquare never markets to guardians or students. | security model |

---

## 9. Market, pricing and go-to-market

### 9.1 Market signals (directional; see track reports for sources)

- **Schools:** about 14.71 lakh schools and 24.69 crore students (UDISE+ 2024-25); about 3.4 lakh private unaided
  schools. Fee-and-facility tools are anchored at roughly ₹100–300 per student per year; ERP prices run from
  ₹5–10 per student per month at the low end (unverified vendor figures).
- **Higher education:** AISHE enrolment about 4.50 crore. Samarth is free for public HEIs. Private institutions
  use ERP suites whose hostel modules are add-ons.
- **Student housing:** PG and co-living chains (Stanza, Zolo) build in-house; SMB operators use apps like RentOk.
  The housing side is the most under-served by "engineered" tools.
- **Hospitals:** the FM market is large but services-led (Sodexo, ISS, JLL, CBRE, Updater, BVG). CAFM tools
  (Facilio, Asset Infinity) are strong on helpdesk and PPM and weak on Indian rent, CAM and GST receipts. Public
  hospitals have government biomedical systems (BMMP, e-Upkaran). For outlet rent and quarters, the incumbent
  is spreadsheets plus Tally.
- **Clinics:** the clinical side is crowded and cheap. Medical coworking (for example Aartas CliniShare) is
  young. The landlord side is under-served.

### 9.2 Pricing meters

| Offer | Natural meter | Fit with current plan limits (Q-02 open) |
|---|---|---|
| Hostel / PG / co-living | Per bed per month | Direct: bed = unit |
| MOB / chamber rental | Per bookable room, or per unit (chamber) | Direct |
| Hospital estate | Per campus, tiered by bed band, plus module add-ons | Needs a plan-limit rule that excludes non-billable inventory units (patient beds) from counts |
| School fee office | Per active student per year | Needs a new plan-limit kind (`billableAccounts` or `students`) |
| University estate | Per facility, flat, plus per hostel bed | Mixed |
| Estate operations add-on | Per sq ft or per asset count | New meter |

**GST on our own price (R1-F06).** Hospitals, schools and doctor-tenants make exempt supplies and cannot take input
credit on PropSquare's 18% GST, so price GST-inclusive for them. Unit economics, channel options and a pricing
skeleton are in [artifacts/discovery-pilot-and-economics.md](artifacts/discovery-pilot-and-economics.md). Every
number in that file is a placeholder to validate in discovery.

In every case MDR stays with the customer's collecting entity. PropSquare never holds funds, which also keeps
the Q-13 payment-aggregator exposure unchanged.

### 9.3 Recommended sequence (revised after review)

| Order | Offer | Waves (§10) | Why this order |
|---|---|---|---|
| 1a | **Adults' housing** (PG/co-living 18+, worker dormitories, working-women hostels) | W1 foundation subset + W2-lite (no minors) | Closest to the residential core; monthly cycle avoids the term calendar; under-served. Only PG and co-living **chains** resemble today's management-company buyers; owner-operated PGs need a commercial floor until self-serve exists. |
| 2 | **Institutional housing** | 1a + CAP-10 collection routes + CAP-12 nightly stays | Larger tickets; reuses 1a; opens the hospital and university estate office |
| 3 | **Hospital campus estate** | W1 + W3a (rating, leasing) | Design partner only; 6–12+ month cycle; CIO veto on data |
| 4 | **School fee office** | W2 + W3b + W4 (CAP-15 roster sync) | Big but commoditised market; needs the deepest model change and children's-data controls |
| 5 | **University estate and hostels** | W3b + W4 (CAP-13 allocation, CAP-15) + W6 | ERP partner; private and deemed universities only |
| 1b | **Minors' hostels** | 1a + CAP-03 complete + counsel | Not before children's-data controls exist |
| pack | **MOB** | R1 Commercial template + CAP-12 + CAP-09 | Only on demonstrated willingness to pay |
| ∞ | **Estate operations** | W5 | Product-line decision; IFM partner |

Before any build: **discovery** (15–20 interviews in 8–10 cities, bottom-up sizing of operators by bed band) and
the **business go/no-go checklist**, both in [artifacts/discovery-pilot-and-economics.md](artifacts/discovery-pilot-and-economics.md).

---

## 10. Phased capability roadmap

Waves are a **research view**. In the BRD revision each theme either joins an existing release (R1, R2 or R3) or
becomes a new tagged requirement, so there is one roadmap, not two (R3-F15). Draft amendments are in
[artifacts/brd-amendment-draft.md](artifacts/brd-amendment-draft.md). Sizes are from R3 §4 (±30%).

| Wave | Name | Contents | Unlocks | TI |
|---|---|---|---|---|
| **W0** | Before MVP launch: **no code** | OQ candidates OQC-01 (H2) and OQC-02 (parent-unit cycle guard), triaged by the owner; if H2 is ruled an MVP defect it is fixed inside I8 **as a defect**. Children's data, breach notification and processor role go into the LG-04 counsel brief. Exempt lines, bill of supply and IGST go into the LG-05 CA brief. Design hygiene: no new closed vocabulary enums in published contracts. ADR drafts stay in this folder. Optional owner decision: open response enums before external consumers exist (OQC-03). | Everything later | 0 (adviser time only) |
| **W1** | Platform foundation | **Receivables foundation programme first:** collection routes, billing-schedule dimension (re-keying OQ-72), account key (party, route), billing profile (recipient GSTIN, place of supply). Then CAP-10 multiple entities, CAP-09 tax documents, CAP-07 adjustments (R1 BIL-15/16/17), CAP-08 deposits, refunds and credit notes. CAP-01 vocabulary registries with capability flags (incl. `billable`/`container` unit kinds, `exclusive_per_unit`). CAP-12 booking extensions (R1 BKG-13..16, AMN-12, nightly stays). CAP-14 role labels; custom roles and SSO only with a wedge-3 partner. | 1a (subset), 2, MOB pack; R1 Commercial/Mall | 7–9.5 |
| **W2** | People, consent and payer | CAP-02 relationships and dependents, CAP-03 consent ledger and children's controls, CAP-04 payer model and grouped gateway orders (amends OQ-102) | 1a guardian-lite, 1b, schools, universities | 4–5.5 |
| **W3a** | Rating and leasing | CAP-06 revenue share, metered, attribute-based lines; CAP-11 `leasing` context publishing schedules | Hospital estate; R1 Commercial/Mall | ≈ 2.5–3.5 |
| **W3b** | Calendars and instalments | CAP-05 stored calendars, instalments, academic year decoupled from FY numbering, cohorts | Schools, universities | ≈ 2–3 |
| **W4** | Integration and allocation | CAP-15 `integrations` context, service accounts, roster sync, PII allowlist; CAP-13 `allocation` context with a pure seeded library | Schools (CAP-15), universities, quarters | 3.5–5 |
| **W5** | Estate operations | CAP-16: `compliance` first (only with a wedge-3 partner), then `maintenance` (helpdesk + PPM + vendor directory), `visitors` | FM, NABH evidence, school safety | 10–12 |
| **W6** | Scale and availability | CAP-17, CAP-18: 30k-person k6 profile, 99.9% measured for a quarter, self-serve onboarding | Universities, 24x7 FM | 3.5–5 |

**Critical path:** MVP launch → BRD revision → adviser rulings (CA, counsel) and owner rulings (BR-BIL-02 / OQ-63 /
OQ-72, BR-RWA-01/03, BR-ACC-02, OQ-102, payout truth) → Receivables stream CAP-10 → 09 → 07 → 08 → 04 → 05 →
06 (≈ 11–16 TI, serial). Bookings, identity, allocation, integration, estate operations and performance run
alongside it.

Dev-ready breakdowns are in [artifacts/](artifacts/): ADR drafts VX-01..18, schema deltas, context map, epics and
stories, backlog CSV, BRD amendment draft, template definitions, security and privacy model, test strategy,
risk register, open-question candidates, and the discovery, pilot and economics plan.

---

## 11. Risks against non-negotiables

Revised with the correct BRD §7 attributions (R2-F01..F04) and the security findings (R3). The full threat model
(T01–T23) is in [artifacts/security-privacy-model.md](artifacts/security-privacy-model.md).

| Risk | Non-negotiable or rule at stake | Mitigation |
|---|---|---|
| Vertical code branches ("if school then…") | NN 12, configuration is data | Template data plus vocabulary registries with **capability flags**. Code branches on flags, never codes; a lint rule bans literal vocabulary comparisons. Bookings treats occupancy kinds as opaque codes (R2-F10). |
| Splitting Receivables | CLAUDE.md §3 | `leasing` publishes schedules; only Receivables posts. The allocation, compliance, maintenance, visitors and integrations contexts never post money. |
| Concurrent fee streams and instalments | **BR-BIL-02** (single-winner plan resolution), **OQ-63** (property cycle authoritative), **OQ-72** (no overlap per account). BR-BIL-01 is satisfied by per-plan keys. | Billing-schedule dimension; resolution per schedule; no-overlap re-keyed to (account, schedule). BRD §7 amendment to BR-BIL-02; owner supersedes OQ-63 and re-scopes OQ-72 (OQC-06). |
| Multiple collecting entities | **BR-RWA-01/03** (singular "the collecting entity") | Collection routes; entity effective on the issue date **for the document's route** (OQC-07) |
| Guardian or sponsor sees a ward's dues | **BR-ACC-02** (financial visibility only with active occupancy) | Amend: "or a payer or guardian relationship with financial visibility" (OQC-08) |
| Family payment | **OQ-102** (one payment and one order per account); BR-PAY-08 | Grouped gateway order fanned out to N payments and N consecutive receipts in one transaction; BR-PAY-08 holds literally (OQC-09) |
| Academic-year billing vs FY numbering | BR-MNY-05/06 | The invoice series year already comes from the posting day (`posting.ts:272`); only the period anchor month is coupled to `financial_year_start_month`. Decouple the anchor (billing schedule) and keep numbering per Indian FY (VX-08; CA to confirm) |
| Refunds and money-out | NN 6, NN 9 | PropSquare never moves money. A refund aggregate reserves funds at approval and is marked paid only by a verified gateway refund webhook or a confirmed bank line. Separation of duties (editor ≠ requester ≠ approver), bank-detail change cooling-off with notice to the previous contact, batch hash, idempotent payout key. **D13 payout-truth ruling (OQC-10).** |
| Children's data | DPDP; ADR-0014 | Institution-created guardian links only (no self-service join for dependents); custody flags return 404; sessions end when a link is revoked; majority transition on a simulated clock; consent per purpose; no tracking (SES open/click off for children, OQ-376); support sessions state their purpose; crypto-shredding subject for a dependent = member id |
| Health inference via estate data | §3 boundary | Passes never below building; codes only from HIS; frozen verification payload |
| SSO, SCIM, service accounts, webhooks | NN 3 tenant isolation; ASVS L2 | An SSO session is scoped to the asserting tenant; switching context needs that tenant's own authentication; link accounts only on verified email; tokens hashed, scoped and rotatable; webhook URLs HTTPS-only with private-range denylist (SSRF) and HMAC signing |
| Vendor technicians across tenants | NN 3 | Grants with expiry; MFA mandatory for multi-tenant users; no cross-tenant inbox or search; platform-level suspend |
| Physical space let twice across contexts | No cross-schema constraint possible | One inventory mode per space (`occupiable` or `bookable`), switch guarded by both contexts (R2-F12) |
| 24x7 FM vs NFR-04 99.5% | NFR-04/05 | Sell FM only after R2's 99.9% has been **measured** for a quarter and on-call exists |
| Scale at 6× NFR-02 | NFR-01..03 | 30k k6 profile; per-route series parallelise numbering; snapshot paging beyond 500 ids; RLS plan checks |
| Distraction from MVP | Gated workflow; NN 1 | No build before launch. W0 is adviser and owner work only. |

---

## 12. Decisions the business must make

Revised after review. "Board" = the combined recommendation of R1–R3.

| # | Decision | Board recommendation |
|---|---|---|
| D1 | Expand beyond residential and club? | **Estate and housing only**, under the boundary principle (§3), written into BRD §7 |
| D2 | Order of wedges | 1a adults' housing → 2 institutional housing → 3 hospital estate (design partner) → 4 school fee office → 5 university; 1b minors after CAP-03; MOB as a configuration pack |
| D3 | When to start building | **After MVP launch and after LG-01, LG-04 and LG-05 close.** W0 (no code) now. |
| D4 | Leasing in scope? | Lease **billing schedules** in (a `leasing` context that never posts); leasing CRM stays out |
| D5 | Estate-operations product line | Partner-led; the compliance register only once a wedge-3 design partner is signed |
| D6 | Patient appointments | **Do not build** |
| D7 | Tuition fees for universities and coaching | Only with an ERP partner |
| D8 | Pull the public API (R3) and custom roles (R2) forward | Only when wedge 3 has a signed design partner; wedges 1–2 use role labels |
| D9 | Pricing meters | Decide with Q-02; start pricing research now in discovery |
| D10 | Counsel and CA | **Engage now**, bundled with LG-04 and LG-05 (DPDP children and breach duties; 12A, bill of supply, TDS, IGST) |
| D11 | Public and PPP institutions | No for now |
| D12 | H2 `hasUnits` behaviour | Triage now as OQC-01 (possible MVP defect) |
| D13 | **Payout truth**: what confirms a refund paid under NN 9 | A verified gateway refund webhook or a confirmed bank line; until then "payout requested" |
| D14 | Channel model per wedge | PG aggregators and CA firms (1a), IFM vendors (hospital), ERP vendors (university), fee-finance partners (school) |
| D15 | Commercial floor | About 150 beds or a minimum monthly fee until self-serve exists |
| D16 | Adults first (1a) vs minors (1b) | Adults first |
| D17 | Design-partner and paid-pilot terms | Paid pilot with written exit criteria (see the pilot plan) |
| D18 | Brand and positioning | Sub-brand or not; decide before any marketing |
| D19 | Support hours | Hostels expect evening and weekend support; price it in |

---

## 13. Document map

| Path | What it is |
|---|---|
| [README.md](README.md) | Index and reading order |
| [01-consolidated-report.md](01-consolidated-report.md) | This report (revised after review) |
| [02-capability-gap-matrix.md](02-capability-gap-matrix.md) / [.csv](02-capability-gap-matrix.csv) | Themes × verticals; every track gap mapped to a theme |
| [03-cross-functional-review.md](03-cross-functional-review.md) | Disposition of every review finding and the changes they forced |
| [reviews/](reviews/) | R1 business, product and compliance · R2 architecture · R3 security, delivery, QA and operations |
| [tracks/](tracks/) | Five detailed track reports (A–E) with evidence and citations |
| [artifacts/](artifacts/) | Dev-ready drafts (see [artifacts/README.md](artifacts/README.md)) |
