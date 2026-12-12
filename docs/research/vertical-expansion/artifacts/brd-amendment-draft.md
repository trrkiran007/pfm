# BRD amendment draft — estate-and-money expansion (hospitals, education, housing)

2026-12-13 · research artifact

> **DRAFT · NON-BINDING · NOT A REQUIREMENT.** This is a proposal for the BRD revision that the owner would approve
> only at Go. It changes nothing in `docs/brd/PropSquare-BRD-v0.0.2.extracted.txt`, which stays the single source of
> truth. No commit, test, ADR or changelog may cite an ID below until the owner approves a BRD revision containing it
> (CLAUDE.md non-negotiable 1). IDs are proposals and may be renumbered. Legal and tax statements need written
> counsel and CA opinions first (OQC-11, OQC-12; bundled with LG-04 and LG-05).

**Built from:** [03-cross-functional-review.md](../03-cross-functional-review.md) (accepted decisions C1–C8),
[01-consolidated-report.md](../01-consolidated-report.md), [epics-and-stories.md](epics-and-stories.md) (story IDs
`VX-*` in the last column of each table), [template-definitions.yaml](template-definitions.yaml),
[open-question-candidates.md](open-question-candidates.md), [adr-drafts/](adr-drafts/README.md), reviews
[R1](../reviews/R1-business-product-compliance.md), [R2](../reviews/R2-architecture.md),
[R3](../reviews/R3-security-delivery-qa.md). Style follows BRD v0.0.2 §5–7, §9 and §12.

---

## 1. Preconditions for approving this revision

All of these come from R1 §7 and R3 §4.4. The revision is not presented for approval until they hold.

| # | Precondition | Owner |
|---|---|---|
| 1 | MVP launched; LG-01 (Q-13), LG-04 (DPDP), LG-05 (CA) closed | Owner |
| 2 | DPDP commencement status confirmed from the Gazette (03 §4) | Counsel |
| 3 | Written CA opinion: entry 12A (both conditions, early exit, bundled food), bill of supply, fallback rate, IGST, TDS s.393, numbering FY | CA |
| 4 | Written counsel opinion: Fourth Schedule scope for PG operators, children's data, Aadhaar handling, deposit caps, breach notification, processor role | Counsel |
| 5 | Wedge 1a discovery: bottom-up SAM, 15–20 interviews, at least 3 design-partner LOIs (1 paying) | GTM |
| 6 | Pricing (Q-02) incl. per-bed meter, minimum fee and the GST-inclusive view for exempt buyers | CFO |
| 7 | Owner decisions D13 (payout truth), D14 (channel), D15 (commercial floor), D16 (adults first), D17 (pilot terms), D18 (brand), D19 (support hours) | Owner |

---

## 2. Changes to §3 Scope and release roadmap

### 2.1 Scope statement (add)

> **Boundary.** PropSquare manages places, the people who occupy or use them, and the money that flows from that use.
> It never holds clinical records, patient identity, diagnosis or academic records. It integrates with hospital,
> school and university systems through opaque identifiers. (Business rule BR-SCP-01, §4 below.)

| Change | Current BRD | Proposed |
|---|---|---|
| In scope | Residential communities and clubs | **Add:** adult housing (PG, co-living, worker dormitories, working-women hostels); institutional housing (staff quarters, medical-college and nursing hostels, guest houses); hospital campus estate (outlets, chambers, quarters, halls); school fee office; university estate and hostels; minors' hostels only after the children's-data capability and counsel sign-off |
| In scope | — | **Add:** lease and licence **billing schedules** (term, lock-in, escalation, renewal alerts) |
| Out of scope (stays) | "Property sales, leasing CRM, rent agreements" | Becomes "Property sales, leasing CRM (pipeline, brokerage, marketing)". Rent agreements move in as billing schedules only (D4) |
| Out of scope (add) | — | Patient appointments, tokens and queues; admission/transfer/discharge, bed board; OPD/IPD billing; pharmacy stock; timetable, attendance, exams, report cards, credits; tuition-scale fee collection for universities and coaching except through an ERP partner (D6, D7); collecting money for any legal entity that is not a collecting entity with its own gateway credential; payout rails (PropSquare never moves money, D13); 80G donation receipting (F4, R2-F17) |

### 2.2 Wave → release mapping (one roadmap)

Waves W0–W6 are a research view only (R3-F15). The revision folds them into the existing releases:

| Wave | Proposed release | Joins existing BRD items | TI (R3 §4, re-cut in epics §0.3) |
|---|---|---|---|
| W0 | none (pre-launch, no code) | OQC-01..05 triage only | 0 |
| W1 Receivables foundation, CAP-01/07/08/09/10/12, CAP-14 (gated) | **R1 (0.2.0)** | BIL-15, BIL-16, BIL-17, PAY-13, BKG-14, BKG-15, AMN-12, IAM-10/11 (pulled from R2 only with a wedge-3 design partner) | ≈ 10–11.5 |
| W2 CAP-02/03/04 | **R1 (0.2.0)** | MEM-07 | ≈ 5 |
| W3a CAP-06/11 | **R2 (0.3.0)** | BIL-18 | ≈ 2.7 |
| W3b CAP-05 | **R2 (0.3.0)** | PAY-14 | ≈ 2.5 |
| W4 CAP-13/15 | **R2 (0.3.0)** | ADM-09 pulled from R3, RPT-11 | ≈ 4 |
| W5 CAP-16 | **R2** (compliance, helpdesk, visitors) and **R3** (assets/PPM, vendor contracts, BMS/IoT) | Helpdesk (R2), visitor management (R2), assets and PM (R3), vendor contracts (R3), PRK-12 | ≈ 11 |
| W6 CAP-17/18 | **R2** (99.9%, languages) and **R3** (30k scale, region layer) | NFR-04, NFR-15, COM-14 | ≈ 4.7 |

**Consequence the owner must accept:** R1 grows by about 15–16 TI (W1 + W2). The revision either accepts a longer R1
or splits it into R1a (native apps, memberships, the BRD's own R1 items, the Receivables foundation) and R1b (the rest
of W1 and W2). Wedge 1a needs about 5–7 TI after launch plus counsel (R3 §4.3); wedge 2 needs W1 complete.

### 2.3 Release table text (proposed replacement cells)

| Release | Add to "What ships" |
|---|---|
| R1 (0.2.0) | Collection routes and multiple collecting entities; billing schedules; billing profile; GST document completeness (bill of supply, IGST, TDS); deposits and refunds recording; credit notes, late fees, concessions; nightly stays, composite bookings; vocabularies as data; person relationships, dependents and consent; payer model and family payments. Templates: Adult Housing, Institutional Housing, Student Hostel (Minors) behind a capability gate; MOB pack on Commercial Building |
| R2 (0.3.0) | Revenue share and metered charges; lease billing schedules; academic calendars and instalments; allocation rounds; integration platform (service accounts, webhooks, roster sync); compliance register; helpdesk; visitors and passes. Templates: Hospital Campus Estate, School (Day), Boarding School, University Campus Estate, Coaching Centre |
| R3 (0.4.0) | Assets and PPM incl. biomedical profile; vendor contracts and work permits; BMS/IoT ingestion; 30,000-person scale envelope; region layer |

---

## 3. Changes to §5 Tenancy and organisation model

### 3.1 Definitions (add or amend)

| Term | Proposed definition |
|---|---|
| Unit (amend) | The billable **or assignable** thing. Each unit has a **unit kind** with capability flags: `billable`, `container`, `draw_eligible`, `is_parking`. A bed is a billable unit inside a room, which is a non-billable container. A patient bed is non-billable inventory with no person attached. |
| Member (amend) | A person **or organisation** known to the property. A member may be a **dependent** without own mobile or email, reachable only through guardians. |
| Relationship (new) | A dated link between two members of a property (guardian/ward, local guardian, sponsor, employer, authorised person) with flags `is_payer`, `views_financials`, `receives_notices`, `consent_giver`, `custody_restricted`. Created only by the institution. |
| Billable party (amend) | What an invoice is raised against: a unit or a member (the **beneficiary**). The **payer** may be a different member or organisation. |
| Collection route (new) | A named stream of a property's billing ("Hostel", "Transport", "Outlets") with its own effective-dated collecting entity, number series and gateway credential. Every property has at least one route. |
| Billing schedule (new) | A calendar that a fee plan belongs to: computed (monthly … yearly) or stored (named terms, instalments). A property has a default schedule. |
| Inventory mode (new) | Whether a physical space is occupiable (stays through residency) or bookable (nightly or slot bookings). One mode at a time. |
| Consent record (new) | An append-only record of a person's consent per purpose and notice version, with giver and method. |

### 3.2 Organisation-type templates (rows to add to the §5 table)

Full machine-readable definitions: [template-definitions.yaml](template-definitions.yaml). All values are defaults,
editable after provisioning (ORG-03). Every default charge head carries `ca_confirmation_required: true`.

| Template | Release | Units | Billing basis | Default modules | Terminology |
|---|---|---|---|---|---|
| Adult Housing / PG / Co-living | R1 | Rooms (container), beds | Per bed, monthly | Units, members, billing, communications, amenities, booking, reports | Resident, Bed, Room, Rent |
| Institutional Housing (staff quarters, nursing and medical-college hostels, guest house) | R1 | Quarters, rooms, beds, guest rooms (bookable) | Per unit or bed, monthly; per night for guest rooms; two collection routes | Units, members, billing, booking, communications, reports | Occupant, Quarter/Bed, Licence fee |
| Medical Office Building pack (on Commercial Building) | R1 | Chambers, suites | Per unit by area (CAM) and per booking | As Commercial Building + recurring and composite bookings | Licensee, Chamber, Licence fee |
| Student Hostel (Minors) — gated | R1 (behind the children's-data capability) | Rooms (container), beds | Per bed; guardian payer | As Adult Housing + consent | Resident, Guardian, Bed, Hostel fee |
| Hospital Campus Estate | R2 | Outlets, chambers, quarters, hostel beds, guest rooms, patient beds (non-billable inventory) | Per unit; area CAM; revenue share | Units, members, amenities, booking, billing, communications, reports (+compliance, helpdesk, visitors later) | Occupant/Licensee, Space, Rent & charges |
| School (Day) | R2 | None billed; rooms as structure | Per student (dependent member, guardian payer), instalments | Members, amenities, booking, billing, communications, reports | Student, Parent, Fee demand, Instalment |
| Boarding School | R2 | Rooms (container), beds | As School (Day) + hostel plan by room type | As School (Day) + units | + House, Warden |
| University Campus Estate | R2 | Quarters, guest rooms, kiosks, hostel beds | Per unit or bed; per booking for halls | Units, members, amenities, booking, billing, communications, reports | Staff/Student, Quarter/Room, Reservation |
| Coaching Centre (estate and hostel side) | R2 | None (hostel runs as a separate Adult Housing or Minors property) | Per member for facility fees | Members, amenities, booking, billing, communications, reports | Student, Centre, Fee demand |

### 3.3 Provisioning rules (add)

- A template also sets: **unit kinds and their capability flags**, **collection routes** (codes only; entities are
  set by the accountant), **billing schedules**, **relationship kinds enabled**, **retention classes**, and
  **guardrails** (for example `store_aadhaar_number: false`, `child_tracking: off`).
- Live behaviour reads the property's own copy of settings, never the template (clarifies ORG-03; see OQC-01).
- **Configuration packs** may be applied to an existing property of a compatible template; a pack changes only the
  settings it lists, and applying it twice changes nothing.
- Templates are data with an availability flag; a new template needs no code release.
- **Plan limits** (amend): units are counted by **billable** unit kinds only; new limit kinds `billableAccounts`
  (students) and `beds` may be enabled per plan (Q-02).

---

## 4. Proposed changes to §7 Business rules

Each amendment needs the owner's approval; rules marked **New** need an automated test named after the rule ID.
Owner rulings that change too: **OQ-63** superseded, **OQ-72** re-scoped per schedule, **OQ-102** amended (OQC-06,
OQC-09).

| # | Rule | Current text (BRD v0.0.2) | Proposed text | Why | Stories |
|---|---|---|---|---|---|
| A-1 | **BR-BIL-02** (amend) | Fee plan resolution order: individual assignment, then structure node (nearest ancestor), then unit type default. A unit with no plan is listed as an exception in the run preview and is not invoiced. | Fee plan resolution runs **per billing schedule**. Within a schedule the order is: individual assignment, then cohort (if any), then structure node (nearest ancestor), then unit type default. A **billable** unit or member with no plan on a schedule that applies to it is listed as an exception. Container and non-billable units are never invoiced and never exceptions. | Concurrent tuition, transport and hostel streams; containers (OQC-06, R2-F01, R2-F09) | VX-RCV-04, CAL-03/04, TPL-03 |
| A-2 | **BR-RWA-01, BR-RWA-03** (amend) | Every invoice and receipt carries the collecting entity effective on its issue date… / Online payments use the gateway account of the collecting entity effective at the time of payment. | Every invoice and receipt carries the collecting entity effective on its issue date **for the document's collection route**. Changing the entity never alters documents already issued. Online payments use the gateway account of the collecting entity effective at the time of payment **for the route of the invoices being paid**; one gateway order never spans two routes. | Trust + company + canteen operator on one campus (OQC-07, R2-F02) | VX-RCV-01, RCV-06 |
| A-2b | **BR-RWA-02** (clarify) | A change of collecting entity starts new invoice and receipt number series from the effective date. | A change of collecting entity **on a route** starts new series for that route from the effective date. | Same | VX-RCV-01 |
| A-3 | **BR-ACC-02** (amend) | A consumer sees financial data of a unit only while holding an active occupancy on it, plus their own past payments and receipts. | A consumer sees financial data of a unit or member account only while holding an active occupancy on it **or an active relationship with `views_financials` and no custody restriction**, plus their own past payments and receipts. A payer sees only the share and receipts they pay. Restricted records answer 404. | Guardians, sponsors, split payers (OQC-08, R2-F03, R3 T02) | VX-PPL-02/03, PYR-01/02 |
| A-4 | **BR-PAY-02, BR-PAY-08** (clarify; with OQ-102) | Webhook handling is idempotent on the gateway payment ID… / Exactly one receipt exists per successful payment… | Unchanged wording, plus: **a payment group** may own one gateway order for several accounts of one route; idempotency is on the group's gateway payment ID; one verified capture posts one payment and one receipt per account in a single transaction. | Family payment (OQC-09, R2 design b) | VX-PYR-03 |
| A-5 | **BR-MNY-04** (amend) | For every billable account: balance = opening balance + posted invoices − allocated payments − credit notes… | …balance = opening balance + posted invoices − allocated payments − credit notes **− TDS settled**. **Deposit liability and TDS receivable are separate ledgered balances on the account**; each stored balance must equal the value recomputed from the ledger. A deposit is never applied automatically. | Deposits and TDS (VX-DEP-01, TAX-05) | VX-DEP-01, TAX-05 |
| A-6 | **BR-MNY-05** (clarify) | …per property, per series, per financial year (default April to March). Numbers are assigned at posting inside the same transaction. | …per **collecting entity**, per series **kind** (invoice, bill of supply, credit note, refund, receipt), per financial year (default April to March). **The financial year is that of the posting day in the property's timezone, never of the billing period.** | Academic year ≠ FY; new document kinds (CA to confirm) | VX-RCV-05, TAX-02, ADJ-01, DEP-03 |
| A-7 | **BR-PAY-10** (new) — payout truth | — | PropSquare never moves money. A refund or payout is **requested**, then **approved** by a user other than its requester and other than whoever last changed the payee's bank details; approval **reserves** the amount so it cannot be applied elsewhere. It becomes **paid** only on a signature-verified gateway refund webhook or a confirmed bank line recorded with reference and evidence; a failure releases the reservation. Payee bank details are encrypted, write-only, and a change starts a cooling-off period with notice to the previous contact. | Money-out fraud (D13, OQC-10, R3-F02, R1-F15) | VX-DEP-03/04/05 |
| A-8 | **BR-SCP-01** (new) — boundary | — | No record in any context holds patient identity, clinical information, diagnosis, admission details or academic records. Integration payloads carry only identifiers, amounts, timestamps and codes from an allowlist; no free text. Attendant and visitor passes are never linked below building level. Bookings for attendant accommodation carry no admission reference. | Boundary principle as a rule so it cannot be traded away in a deal (R1 §4, R3-F04, F08, R1-F25) | VX-INT-04/08, MNT-09, VIS-02 |
| A-9 | **BR-COM-01** (amend) | A notification is sent only on channels that are enabled for the property, allowed by the plan, and opted in by the recipient, in that order of checks. | …enabled for the property, allowed by the plan, opted in by the recipient, **and covered by a recorded consent for its purpose where one is required**, in that order of checks. The check happens at send time. | Consent ledger enforced at send (R2-F13) | VX-CNS-03 |
| A-10 | **BR-CHD-01..05** (new) — children's data | — | **01** A minor's personal data is processed beyond the purpose counsel permits only after verifiable consent from a guardian with `consent_giver`. **02** Guardian relationships and pickup authorisations are created only by the institution (staff or an authenticated roster), never by self-service. **03** No promotional message, engagement tracking (open/click), profiling or child-level analytics for a dependent or minor. **04** At the age of majority (property timezone, 00:00 on the birthday) guardian visibility ends unless the student consents. **05** Platform support sees child records only in a support session whose stated purpose includes them. | Children's threat model (R3-F01, T01–T05) | VX-CNS-02/03, PPL-05, VIS-03, CNS-05, TPL-13 |
| A-11 | **BR-ALC-01, 02** (new) — allotment | — | **01** An allotment round is reproducible: seed, rule set and eligible snapshot are stored, and re-running them gives the same result. A confirmed round is immutable; later changes are individual actions with a reason. **02** An accepted offer creates the occupancy through Residency; if the space was taken, the offer is `conflicted` and the next waitlisted applicant is offered. | Hostel and quarters rounds (BR-PRK-06 pattern) | VX-ALC-02/04/05 |
| A-12 | **BR-ACC-04** (extend) | Records are soft-deleted. Members with financial history cannot be deleted, only archived. | …unchanged, plus: **personal data is kept per data-class retention (configurable) and then shredded**; financial records are kept with identity minimised. | Retention per class (R3-F07) | VX-CNS-04 |

Unchanged and explicitly re-affirmed: BR-MNY-01/02/03/06, **BR-BIL-01** (one recurring invoice per account, fee plan
and period: satisfied per schedule), BR-BIL-03..08, BR-PAY-01/03..07/09, BR-BKG-01..09, BR-COM-02..06, BR-ACC-01/03,
BR-PRK-01..09 (parking stays in the registry; allotment rules for beds are BR-ALC), BR-RWA-02 apart from A-2b.

---

## 5. Proposed §6 functional requirements

Columns follow BRD §6. **Release** applies the mapping in §2.2. Priority is within that release (P0 must, P1 should,
P2 could), following the Q-12 rule that P1 items are separate, flagged slices that never block a P0 item.

### 5.1 New modules

#### Housing stays (HSG)

| ID | Requirement | Priority | Release | Story |
|---|---|---|---|---|
| HSG-01 | Beds are units under a room container; a resident occupancy is exclusive per bed, proven by a database constraint whether or not the occupant is the bill-to contact. | P0 | R1 | VX-TPL-03/04 |
| HSG-02 | Check-out inspection with a coded checklist and photos; deductions post as an ad-hoc invoice settled from the released deposit. | P0 | R1 | VX-DEP-02 |
| HSG-03 | Notice-period and refund policies (incl. UGC variants and State coaching rules) as configuration, with SLA timers and alerts at 70% of the window. | P1 | R1 | VX-DEP-06 |
| HSG-04 | The student-accommodation exemption test (value per person per month and minimum stay, as settings) with a draft supplementary tax document on early exit. | P0 | R1 | VX-TAX-04 |

#### Consent and children's data (CNS)

| ID | Requirement | Priority | Release | Story |
|---|---|---|---|---|
| CNS-01 | Append-only consent ledger per subject, purpose and notice version, with giver, method and evidence. | P0 | R1 | VX-CNS-01 |
| CNS-02 | Verifiable guardian consent before processing a minor beyond the permitted purpose; pending backlog alerts. | P0 | R1 | VX-CNS-02 |
| CNS-03 | Privacy notice acknowledgement and optional consents at onboarding; re-acknowledge on a new notice version. | P0 | R1 | VX-CNS-06 |
| CNS-04 | Support sessions show child records only with a stated purpose; child and guardian list exports are permissioned, async and watermarked. | P1 | R1 | VX-CNS-05 |
| CNS-05 | Each person's personal data is sealed under their own key (dependents by member id; beneficiary and payer names on documents); erasing one person never erases another. | P0 | R1 | VX-PPL-08 |

#### Leasing (LSE)

| ID | Requirement | Priority | Release | Story |
|---|---|---|---|---|
| LSE-01 | Lease and licence agreements with term, lock-in, notice period and renewal; states draft, active, notice served, ended, renewed. | P0 | R2 | VX-LSE-01 |
| LSE-02 | Escalation schedules change the effective-dated plan in billing automatically; leasing never posts invoices. | P0 | R2 | VX-LSE-02 |
| LSE-03 | An agreement's deposit creates the deposit demand in billing. | P1 | R2 | VX-LSE-03 |
| LSE-04 | Reminders before expiry and escalation (default 90/60/30 days). | P0 | R2 | VX-LSE-04 |
| LSE-05 | Deposit-cap warning per State where counsel confirms a cap applies. | P2 | R2 | VX-LSE-05 |

#### Allocation (ALC)

| ID | Requirement | Priority | Release | Story |
|---|---|---|---|---|
| ALC-01 | Allotment rounds with an application window, ranked preferences and eligibility pools from coded flags. | P0 | R2 | VX-ALC-01 |
| ALC-02 | Ordering by merit or seeded random, reproducible from the stored seed, rules and snapshot. | P0 | R2 | VX-ALC-02 |
| ALC-03 | Roommate groups placed together or not at all. | P2 | R2 | VX-ALC-03 |
| ALC-04 | Offers with a deadline: accept, lapse or conflict; automatic waitlist promotion. | P0 | R2 | VX-ALC-04 |
| ALC-05 | A confirmed round is immutable; later swaps are individual actions with a reason. | P0 | R2 | VX-ALC-05 |
| ALC-06 | Staff-quarter eligibility by grade code and a waitlist ordered by a configured rule. | P1 | R2 | VX-ALC-06 |

#### Integrations (INT)

| ID | Requirement | Priority | Release | Story |
|---|---|---|---|---|
| INT-01 | Roster and cohort sync (students, guardians, promotions, withdrawals) by opaque external reference; idempotent; no automatic deletion. | P0 | R2 | VX-INT-02 |
| INT-02 | Integration events separate from internal events, delivered to tenant webhooks with HMAC signatures, retries, replay and auto-disable; HTTPS only; private and metadata addresses refused. | P0 | R2 | VX-INT-03 |
| INT-03 | Every integration and event schema passes an allowlist check on field names; free text is refused. | P0 | R2 | VX-INT-04 |
| INT-04 | Monthly payroll-deduction file for quarters licence fees, and import of recovery confirmations as offline payments. | P1 | R2 | VX-INT-05 |
| INT-05 | No-dues query for partner systems. | P1 | R2 | VX-INT-07 |
| INT-06 | HIS adapter accepting only opaque tokens and coded events. | P2 | R2 | VX-INT-08 |

#### Compliance register (CMP)

| ID | Requirement | Priority | Release | Story |
|---|---|---|---|---|
| CMP-01 | Register of permits, licences and certificates with type code, authority, number, validity and evidence. | P0 | R2 | VX-CMP-01 |
| CMP-02 | Expiry reminders (default −90/−60/−30/−7 days). | P0 | R2 | VX-CMP-02 |
| CMP-03 | Renewal workflow: due, in renewal, renewed, lapsed. | P1 | R2 | VX-CMP-03 |
| CMP-04 | Inspection checklists, rounds and drills with coded results and follow-up tasks. | P1 | R2 | VX-CMP-04 |
| CMP-05 | Bio-medical waste log by colour category with handovers and monthly and annual summaries. | P1 | R2 | VX-CMP-05 |
| CMP-06 | Resident undertakings per session and a police-verification flag. | P1 | R2 | VX-CMP-06 |
| CMP-07 | Evidence export pack for a date range. | P2 | R2 | VX-CMP-07 |

#### Maintenance (MNT)

| ID | Requirement | Priority | Release | Story |
|---|---|---|---|---|
| MNT-01 | Facility tickets with categories, priorities, SLA and escalation. | P0 | R2 | VX-MNT-01 |
| MNT-02 | QR code on a room or asset to raise a ticket. | P1 | R2 | VX-MNT-02 |
| MNT-03 | Assignment to in-house or vendor technicians; vendor access expires. | P0 | R2 | VX-MNT-03 |
| MNT-04 | Asset register with a biomedical profile (calibration, QA, AMC/CMC). | P0 | R3 | VX-MNT-04 |
| MNT-05 | Preventive maintenance schedules that generate work orders. | P0 | R3 | VX-MNT-05 |
| MNT-06 | Breakdown, downtime and uptime history per asset. | P1 | R3 | VX-MNT-06 |
| MNT-07 | Vendor directory, AMC contracts and work permits. | P1 | R3 | VX-MNT-07 |
| MNT-08 | A rechargeable ticket raises a draft damage invoice in billing. | P1 | R2 | VX-MNT-08 |
| MNT-09 | Housekeeping turnaround tasks from coded HIS events. | P2 | R3 | VX-MNT-09 |
| MNT-10 | Building-system meter and alarm ingestion. | P2 | R3 | VX-MNT-10 |

#### Visitors (VIS)

| ID | Requirement | Priority | Release | Story |
|---|---|---|---|---|
| VIS-01 | Time-bound visitor passes linked to a host by reference; short retention. | P0 | R2 | VX-VIS-01 |
| VIS-02 | Attendant passes limited by an opaque admission token; never linked below building level. | P0 | R2 | VX-VIS-02 |
| VIS-03 | Child-pickup authorisation maintained by the institution. | P0 | R2 | VX-VIS-03 |
| VIS-04 | Hostel gate passes, leave and night roll-call; guardians of minors informed. | P1 | R2 | VX-VIS-04 |
| VIS-05 | Pay-and-park operator revenue imported as a turnover declaration. | P2 | R2 | VX-VIS-05 |

### 5.2 Extensions of existing modules

#### ORG

| ID | Requirement | Priority | Release | Story |
|---|---|---|---|---|
| ORG-03 (clarify) | …Template settings are copied, not linked; **live behaviour reads the property's copy; settings edits are validated by type**. | P0 | MVP (if OQC-01 is ruled a defect) | VX-TPL-01 |
| ORG-11 | Templates are data with an availability flag; a new template needs no code release. | P0 | R1 | VX-TPL-02 |
| ORG-12 | Configuration packs applied to compatible properties (first pack: Medical Office Building on Commercial Building). | P1 | R1 | VX-TPL-09 |
| ORG-13 | Terminology keys for housing, education and estate (bed, room, guardian, payer, fee demand, instalment, department) and role labels per property. | P0 | R1 | VX-TPL-06 |
| ORG-14 | Region layer between tenant and property with region-scoped admins and dashboards. | P1 | R3 | VX-PRT-01 |
| ORG-15 | Plan limits count billable units only; optional `billableAccounts` and `beds` meters. | P1 | R1 (beds) / R2 (billable accounts) | VX-TPL-03, SCL-04 |
| ORG-09 (re-tag) | Self-serve signup: build only if the commercial floor (D15) is rejected. | P2 | R1 | VX-SCL-05 |

#### IAM

| ID | Requirement | Priority | Release | Story |
|---|---|---|---|---|
| IAM-10 (re-tag) | Single sign-on for staff, **scoped to the tenant whose identity provider asserted it**; switching tenant needs that tenant's authentication. | P1 | R1 if a wedge-3 design partner is signed, else R2 | VX-IAM-03 |
| IAM-11 (re-tag) | Custom roles composed from the permission list; a creator cannot grant a permission they lack. | P0 | R1 if a wedge-3 design partner is signed, else R2 | VX-IAM-01 |
| IAM-12 | Role scope limited to a structure-node subtree. | P1 | as IAM-11 | VX-IAM-02 |
| IAM-13 | SCIM provisioning and deprovisioning; tokens hashed, scoped and shown once; revocation within 5 minutes. | P2 | as IAM-11 | VX-IAM-04 |
| IAM-14 | Grants with an expiry for vendor staff; MFA mandatory for users with grants in two or more tenants; platform-level suspend. | P1 | as IAM-11 | VX-IAM-05 |
| IAM-15 | Service accounts with hashed, scoped, rotatable tokens. | P0 | R2 | VX-INT-01 |

#### PRP

| ID | Requirement | Priority | Release | Story |
|---|---|---|---|---|
| PRP-15 | Unit kinds as platform data with capability flags (billable, container, draw-eligible, parking), including bed and room. | P0 | R1 | VX-TPL-03 |
| PRP-16 | Node kinds as platform data; department and functional-class codes on nodes and units; structure depth limit as a platform setting. | P1 | R1 | VX-TPL-05 |
| PRP-17 | A parent-unit chain has no cycles and is at most two levels deep. | P1 | R1 (or MVP via OQC-02) | VX-TPL-05 |
| PRP-18 | Each space has an inventory mode (occupiable or bookable); a switch is refused while future commitments exist. | P0 | R1 | VX-BKG-03 |

#### MEM

| ID | Requirement | Priority | Release | Story |
|---|---|---|---|---|
| MEM-01 (amend) | …Mobile or email is required **unless the member is a dependent reachable through a guardian**. | P0 | R1 | VX-PPL-01 |
| MEM-13 | Occupancy kinds as platform data with `can_be_primary` and `exclusive_per_unit`. | P0 | R1 | VX-TPL-04 |
| MEM-14 | Relationships between members with visibility and payer flags, created only by staff or an authenticated roster. | P0 | R1 | VX-PPL-02 |
| MEM-15 | Custody restriction: immediate effect, sessions revoked, restricted records answer 404. | P0 | R1 | VX-PPL-03 |
| MEM-16 | Minimal attributes: sealed birth date, derived minor flag, coded gender, opaque external reference; no Aadhaar number stored. | P0 | R1 | VX-PPL-04 |
| MEM-17 | Majority transition on the 18th birthday. | P0 | R1 | VX-PPL-05 |
| MEM-18 | Organisation as member with authorised persons. | P0 | R1 | VX-PPL-06 |
| MEM-19 | Professional credential with validity and expiry reminder. | P2 | R1 | VX-PPL-07 |

#### AMN and BKG

| ID | Requirement | Priority | Release | Story |
|---|---|---|---|---|
| AMN-14 | Nightly time model: check-in and check-out times, per-night prices with weekend and peak rules, limits in nights. | P0 | R1 | VX-BKG-02 |
| AMN-15 | Capacity and slot-length limits held as platform settings. | P2 | R1 | VX-BKG-07 |
| AMN-16 | Rate groups (member, non-member, staff, student, external). | P1 | R1 | VX-BKG-05 |
| BKG-15 (extend) | Recurring bookings with a per-occurrence conflict report and series cancel. | P0 | R1 | VX-BKG-01 |
| BKG-17 | Composite bookings across resources, all or nothing. | P1 | R1 | VX-BKG-04 |
| BKG-18 | Non-member and department bookers. | P1 | R1 | VX-BKG-05 |
| BKG-19 | Bill-to-account for consumers with credit terms. | P1 | R1 | VX-BKG-06 |
| BKG-20 | Multi-step approval chains. | P2 | R1 | VX-BKG-08 |
| BKG-21 | Lobby today board with per-person opt-in. | P2 | R1 | VX-BKG-09 |
| BKG-22 | Booking eligibility by cohort. | P2 | R2 | VX-BKG-10 |

#### BIL and RWA (collecting entity)

| ID | Requirement | Priority | Release | Story |
|---|---|---|---|---|
| RWA-08 | Collection routes per property, each with its own effective-dated collecting entity. | P0 | R1 | VX-RCV-01 |
| RWA-09 | Fee plans and charge heads routed to a collection route; per-entity number series and gateway credentials. | P0 | R1 | VX-RCV-06 |
| BIL-19 | A billable account per party and collection route; advance and allocation never cross routes. | P0 | R1 | VX-RCV-02 |
| BIL-20 | Billing profile on the account: recipient legal name, GSTIN and state. | P0 | R1 | VX-RCV-03 |
| BIL-21 | Billing schedules; every fee plan belongs to one; a default schedule reproduces BIL-04. | P0 | R1 | VX-RCV-04 |
| BIL-22 | Stored calendars: named terms per academic year. | P0 | R2 | VX-CAL-01 |
| BIL-23 | Instalment schedules with shares that sum to 100% and their own issue and due dates. | P0 | R2 | VX-CAL-02 |
| BIL-24 | Several concurrent schedules per account. | P0 | R2 | VX-CAL-03 |
| BIL-25 | Cohort as an assignment target. | P1 | R2 | VX-CAL-04 |
| BIL-26 | Joiner and leaver policy per charge head. | P1 | R2 | VX-CAL-05 |
| BIL-27 | Tax treatment per charge head and line (taxable, exempt, nil, non-GST, outside scope). | P0 | R1 | VX-TAX-01 |
| BIL-28 | Document kinds: tax invoice, bill of supply, invoice-cum-bill of supply. | P0 | R1 | VX-TAX-02 |
| BIL-29 | IGST and place of supply from the billing profile. | P0 | R1 | VX-TAX-03 |
| BIL-15 (extend) | Late fee: per day, per month or per-instalment slab, grace, cap, waiver with approval. | P0 | R1 | VX-ADJ-02 |
| BIL-16 (extend) | Credit notes with approval by a second user and their own gapless series. | P0 | R1 | VX-ADJ-01 |
| BIL-17 (extend, re-prioritise P2→P1) | Discounts plus rule-based concessions and scholarships with approval and a register. | P1 | R1 | VX-ADJ-03 |
| BIL-30 | Write-off with approval and separation of duties. | P1 | R1 | VX-ADJ-04 |
| BIL-31 | Security and caution deposits as an account-level liability. | P0 | R1 | VX-DEP-01 |
| BIL-32 | Payer separate from beneficiary. | P0 | R1 | VX-PYR-01 |
| BIL-33 | Split payers by charge head or percentage. | P0 | R1 | VX-PYR-02 |
| BIL-34 | Sponsor accounts with cohort claims and earmarked allocation. | P1 | R1 | VX-PYR-04 |
| BIL-35 | Internal charge-back for departments. | P2 | R1 | VX-PYR-06 |
| BIL-36 | Consolidated statement across routes; fee-schedule view across schedules. | P1 | R1 / R2 | VX-RCV-07, CAL-06 |
| BIL-18 (re-tag R2, extend) | Metered charges from imported readings with slab or flat rates. | P1 | R2 | VX-RAT-02 |
| BIL-37 | Revenue share and minimum guarantee from turnover declarations. | P0 | R2 | VX-RAT-01 |
| BIL-38 | Attribute-based plan lines (room type, route slab, per bed or seat); mess rebates. | P1 | R2 | VX-RAT-03/04 |

#### PAY and RCT

| ID | Requirement | Priority | Release | Story |
|---|---|---|---|---|
| PAY-13 (extend) | Refund to the original payment method through the gateway **for any refund inside the gateway window**, not only booking cancellations. | P0 | R1 | VX-DEP-04 |
| PAY-16 | Refunds as requests with approval by another user, reserved funds and a gapless refund series; paid only on verified confirmation. | P0 | R1 | VX-DEP-03 |
| PAY-17 | Recording of customer-executed bank refunds with encrypted write-only payee details, cooling-off on change, separation of duties and a batch file hash. | P0 | R1 | VX-DEP-05 |
| PAY-18 | One checkout for several accounts of a route (family payment) producing one receipt per account. | P0 | R1 | VX-PYR-03 |
| PAY-19 | Payment net of TDS with a TDS receivable closed by certificate. | P0 | R1 | VX-TAX-05 |
| PAY-20 | Receipts label the payer as verified or payer-declared; payment links are short-lived, single-account and show first name and amount only. | P0 | R1 | VX-PYR-05 |
| PAY-14 (extend) | Auto-debit mandates plus fee-finance partner lump-sum settlement. | P2 | R2 | VX-PYR-07 |
| RCT-10 | Annual fee certificate (tuition component) and no-dues certificate. | P0 | R2 | VX-TAX-07 |
| RCT-11 | Annual rent statement for residents' HRA claims. | P1 | R1 | VX-TAX-06 |
| RCT-08 (re-affirm) | The public verification page shows only number, date, amount, property (or its neutral verification display name) and validity; never payer, beneficiary, child or patient names. | P1 | R1 | (security model) |

#### COM, RPT, ADM

| ID | Requirement | Priority | Release | Story |
|---|---|---|---|---|
| COM-16 | Consent check at send time; withdrawal cancels queued non-transactional messages; no tracking or promotion to minors. | P0 | R1 | VX-CNS-03 |
| COM-17 | Announcement audiences by cohort. | P1 | R3 | VX-PRT-02 |
| COM-14 (extend) | Multi-language templates; Hindi and Telugu first. | P1 | R2 | VX-PRT-03 |
| RPT-11 (extend) | Tally and Zoho Books export with head-wise ledgers and distinct voucher types for bills of supply. | P1 | R2 | VX-INT-06 |
| RPT-12 | Occupancy, utilisation and maintenance-spend reports for accreditation. | P2 | R3 | VX-PRT-04 |
| RPT-13 | Fee-regulation profiles per State with a year-on-year increase report per head. | P1 | R3 | VX-PRT-05 |
| ADM-09 (re-tag R3→R2) | Public REST API keys and outbound webhooks for tenants (delivered as IAM-15, INT-02). | P0 | R2 | VX-INT-01/03 |
| ADM-10 | Retention per data class as configuration, applied by a per-tenant sweeper. | P0 | R1 | VX-CNS-04 |

---

## 6. Proposed §12 E2E journeys

Existing E2E-01..10 and OPS-01..05 stay. The R3 §6 journeys are renumbered here; each runs on synthetic seed data
(R3 §5 seed table) with a second tenant for isolation.

| Proposed ID | R3 ID | Journey | Release |
|---|---|---|---|
| E2E-11 | E2E-V01 | Hostel onboarding: template → rooms → beds (bulk) → guardian linked by staff → consent recorded → check-in; no bed let twice | R1 |
| E2E-12 | E2E-V02 | Hostel month and exit: rent + food run → payment → check-out inspection → deduction → refund requested, approved by a second user, confirmed | R1 |
| E2E-13 | E2E-V03 | MOB chamber: weekly series (one conflict reported) → bill-to-account → monthly invoice with IGST and recipient GSTIN → payment net of TDS → TDS receivable | R1 |
| E2E-14 | E2E-V04 | Hospital multi-entity: turnover declaration → revenue-share invoice (entity A) and quarters licence fee (entity B), separate gapless series and gateways | R2 |
| E2E-15 | E2E-V05 | Guest-house nightly stay: 50 parallel clients, multi-night ranges across midnight, one winner, holds expire | R1 |
| E2E-16 | E2E-V06 | School term: instalments for siblings → one family payment → one receipt per child → late fee on the simulated clock → concession credit note with approval | R2 |
| E2E-17 | E2E-V07 | Separated parents: split payer by head, each sees only their share; custody restriction → 404 and sessions end | R1 |
| E2E-18 | E2E-V08 | Child lifecycle: consent withdrawal stops non-transactional messages → 18th birthday transition (simulated clock) → erasure shreds the child's key only | R1 |
| E2E-19 | E2E-V09 | Hostel allotment round: applications, pools, seeded order, offer → accept / lapse → waitlist; seed reproduces the result | R2 |
| E2E-20 | E2E-V10 | ERP integration: service account syncs the roster → signed ids-only webhook → PII allowlist check green | R2 |
| E2E-21 | E2E-V11 | SSO and SCIM: sign-in scoped to tenant A; switching to B needs B's authentication; deprovision ends sessions within 5 minutes | R1/R2 (with IAM-10) |
| E2E-22 | E2E-V12 | Vendor technician in two hospital tenants: tickets, inbox and search never cross; grant expiry ends access | R2 |
| E2E-23 | E2E-V13 | Compliance register: fire NOC expiry → reminders at −60/−30/−7 days (simulated clock) → renewal evidence via signed URL | R2 |
| E2E-24 | E2E-V14 | University scale (k6): 30,000-account run, 30,000-recipient fan-out, allotment of 10,000 | R3 |
| E2E-25 | E2E-V15 | Sponsor payer: sponsor pays a cohort claim through its service account → receipts "received from sponsor on behalf of" → sponsor statement scoped | R2 |

Exit criteria additions for §13 (by release): R1 needs E2E-11, 12, 13, 15, 17, 18; R2 needs E2E-14, 16, 19, 20, 22,
23, 25; R3 needs E2E-24.

---

## 7. Proposed §9 non-functional requirements

| ID | Area | Requirement | Release |
|---|---|---|---|
| NFR-04 (amend) | Availability | 99.5% monthly for MVP; 99.9% from R2 **with no fixed maintenance window, measured for one full quarter before any facility-management offer is sold**. | R2 |
| NFR-21 | Scale | A property with 30,000 persons, 12,000 beds and 4 collecting entities: an invoice or instalment run for 30,000 accounts completes in under 45 minutes, resumes after failure without duplicates, and every series stays gapless. | R3 |
| NFR-22 | Batch | Announcement fan-out to 30,000 recipients resumes after a crash with no duplicates. | R3 |
| NFR-23 | Batch | An allotment round of 10,000 applicants completes in under 5 minutes and is reproducible. | R2 |
| NFR-24 | Peak | 2,000 concurrent payers for 30 minutes at a term start within NFR-01 p95; receipts still within 60 s (RCT-01). | R2 |
| NFR-25 | Security | Deprovisioning (SCIM or a guardian restriction) revokes sessions within 5 minutes of the triggering event. | R1/R2 |
| NFR-26 | Privacy | No non-transactional message is sent after a consent withdrawal commits. | R1 |
| NFR-27 | Privacy | Personal data retention per data class as configuration (child profile, consent, passes, undertakings, booking history); a per-tenant sweeper shreds rather than deletes where financial retention applies. | R1 |
| NFR-28 | Privacy | Integration and event payloads pass an allowlist of field names; PII-guard rejections are measured with a target of zero. | R2 |
| NFR-29 | Money-out | Refund SLAs are tracked per policy and alerted at 70% of the window. | R1 |
| NFR-30 | Observability | NFR-13 alerts extended: payout failure rate and confirmation lag; bank-detail change anomalies; self-approval refusals; consent backlog age; majority-transition failures; retention sweeper failures; PII-guard rejections; webhook disablements; SSRF blocks; SCIM deprovision lag; stuck allotment rounds; compliance-reminder misses; cross-tenant attempts per multi-tenant user. | R1–R3 |
| NFR-31 | Recovery | RTO of 1 hour considered for facility-management tenants; RPO unchanged. | R3 |
| NFR-10 (note) | Privacy | Breach notification and log retention are **MVP** needs routed through LG-04 (OQC-05), not this revision. | MVP |

---

## 8. Open items this draft does not decide

- Whether cohort sits above or below structure node in BR-BIL-02 resolution (A-1 proposes above).
- Whether bills of supply need their own series (A-6; CA).
- The financial year for numbering (A-6; CA to confirm April–March per posting day).
- Retention periods per data class (NFR-27; owner and counsel fill in).
- Release split of R1 into R1a/R1b (§2.2).
- Whether IAM-10/11 move to R1 (only with a signed wedge-3 design partner, D8 as amended).
