# Track B — Large multi-speciality hospitals

> **Status: descriptive research, non-binding. Dated 2026-12-13.** This track decides nothing. It does not
> change the BRD, any ADR, `CLAUDE.md` or `docs/OPEN_QUESTIONS.md`. Every proposal here is a candidate for an
> owner ruling. Regulatory statements come from public secondary sources found on the dates of research. Counsel
> and a chartered accountant must confirm them before any design depends on them (see LG-04, LG-05, Q-07).

**Question.** Can PropSquare's existing design support large multi-speciality hospitals (100 to 1,500+ beds;
corporate chains with several campuses, medical-college hospitals, trust or charitable hospitals, government-PPP)
and their facilities?

**Short answer.** Yes, for the **estate and commercial side** of a hospital campus. That covers the campus tree,
leased outlets, doctor chambers, staff housing and hostels, parking, rentable non-clinical spaces, recurring
fees, gapless receipts, communications and audit. These map onto the existing contexts at **F1/F2**. No, for
**hospital FM as hospital buyers define it**. NABH FMS evidence, biomedical-equipment maintenance, helpdesk,
housekeeping, statutory registers and BMW logs depend on modules that are R2/R3 on the roadmap (helpdesk,
vendors, assets and PM) and do not exist yet. Clinical systems (patient registration, ADT and live bed status,
OT scheduling, IPD billing, pharmacy, TPA, ABDM) are **F4: integrate, never build**. Patient health data must
never enter PropSquare's database.

Evidence labels: file paths are relative to the repository root. Requirement IDs are from
`docs/brd/PropSquare-BRD-v0.0.2.extracted.txt`.

---

## 1. Segment definition

### 1.1 Definition

The segment is a hospital with 100 or more licensed beds and several specialities. It usually has more than one
building, runs 24x7 and is regulated as a clinical establishment. It also usually has significant non-clinical
real estate: outlets, residences, hostels, parking and convention or teaching space.

### 1.2 Sub-types

| Sub-type | Typical shape | Facility traits that matter to PropSquare |
|---|---|---|
| Corporate chain, several campuses (e.g. groups with 10–80 hospitals) | Group HQ with regional clusters; each campus 150–1,000 beds | One tenant with many properties: this is exactly PropSquare's tenancy model. Central procurement, standard SOPs, group dashboards |
| Single large standalone multi-speciality (300–1,500 beds) | Several towers, a medical-office block, staff quarters | Large structure trees; leased outlets; doctor chambers |
| Medical-college hospital (private or deemed university) | Hospital + college + hostels + faculty housing on one campus, often a trust | Hostel and quarters rent, auditorium and skills-lab booking, student and resident-doctor populations, several legal entities (trust, college, hospital) on one campus |
| Trust or charitable hospital | Registered trust or Section 8 company; subsidised beds | Donor and CSR communications; rent from outlets; strict audit expectations; price sensitivity |
| Government or PPP hospital (AIIMS-type institutes, district hospitals on PPP, state medical colleges) | Government owner, private O&M or FM concessionaire | Procurement through GeM or tenders; FM concessionaire is often the real software buyer; Hindi or state language needed |
| Speciality anchor campus (cancer, cardiac, eye, mother-and-child), 100–300 beds | Single block plus OPD | Smaller estate; attendant accommodation (dharamshala) is common for cancer centres |

### 1.3 Size bands (proposed for pricing and sizing)

| Band | Beds | Built-up area (indicative) | Rentable non-clinical units | Staff |
|---|---|---|---|---|
| L1 | 100–300 | 0.15–0.5 M sq ft | 5–30 outlets/chambers, 0–200 quarters | 400–1,500 |
| L2 | 300–750 | 0.5–1.2 M sq ft | 20–80 outlets/chambers, 100–600 quarters/hostel beds | 1,500–4,000 |
| L3 | 750–1,500+ | 1–3 M sq ft | 50–200 outlets/chambers, 500–3,000 hostel beds | 4,000–10,000+ |
| Chain | Sum of campuses | — | — | — |

These figures are planning assumptions from general industry ratios, not sourced data. Validate them with pilots.

### 1.4 Buyers, users, decision makers

| Role in the hospital | Function | Relation to PropSquare |
|---|---|---|
| Group COO, VP Projects/Engineering, Head of Facilities | Economic buyer for FM software | Main decision maker for the FM wedge |
| Unit head / Medical Superintendent / Hospital Administrator | Owns NABH readiness and the campus | Sponsor; signs off FMS evidence |
| CFO / Finance controller | Rent, CAM, outlet revenue share, GST | Decision maker for the receivables wedge (leasing) |
| Quality / NABH coordinator | Collects FMS and PSQ evidence | Heavy user of registers and reports |
| Chief Engineer, Biomedical Engineering head | Utilities, PPM, equipment | Users (need R3 assets/PM) |
| Housekeeping, Security, Estate/Hostel warden, Front office | Daily operations | Front-desk-type users |
| Outsourced IFM vendor (Sodexo, ISS, Updater, BVG, Apollo Sindoori, etc.) | Often operates the CAFM on the hospital's behalf | Channel partner or competitor |
| Lessees (pharmacy, cafeteria, ATM, retail), visiting consultants, staff residents, students | Pay rent, fees, bookings | `CONSUMER` role |
| IT head / CIO | HIS owner; integration gate | Veto on data boundary and SSO |

---

## 2. Jobs-to-be-done and facility processes

The list groups processes into the estate/commercial jobs PropSquare can do, the FM operations jobs, and
clinical jobs that are out of domain. Column "Today" gives readiness in PropSquare: **Y** built or in MVP,
**R1/R2/R3** on the roadmap, **N** not in the BRD.

### A. Campus and space

| # | Job | Today |
|---|---|---|
| A1 | Model the campus: site → block/tower → floor → wing/zone → department/ward → room → bed/bay | Y (structure tree ≤6 levels + units; PRP-*) |
| A2 | Space inventory with area, function and department (cost-centre) tagging | Partial (area yes, department/cost-centre tag no) |
| A3 | Room/space status for non-clinical reasons: under renovation, infection-control closure, blocked | Y for units (`occupied`/`vacant`/`blocked`), Y for amenities (`under_maintenance`) |
| A4 | Bed as a physical asset (bed number, type, ward), not as a patient stay | Y as a unit (F1); live occupancy is HIS (F4) |
| A5 | Space charge-back to departments (internal cost allocation) | N |
| A6 | Construction and renovation zones with ICRA (infection-control risk assessment) | N |

### B. Leasing and commercial (on-campus outlets and chambers)

| # | Job | Today |
|---|---|---|
| B1 | Lease pharmacy, cafeteria/food court, ATM, retail, florist, optical, bank counters | Y as units + `lessee` occupancy + fee plans (F1); lease contract terms (escalation, lock-in, deposit) N |
| B2 | Bill rent and CAM by area, monthly or quarterly | Y (`per_area` fee-plan line, `cycle` monthly/quarterly/half-yearly/yearly) |
| B3 | Bill revenue share or minimum guarantee plus revenue share on outlet turnover | N (fee-plan line kinds are `fixed`, `per_area`, `per_unit_type` only: `infra/db/migrations/0033_receivables_plans.sql`) |
| B4 | Sub-metered electricity, water and gas for outlets | R2 (BIL-18 metered charges) |
| B5 | Security deposit for leases (refundable) | Partial (booking deposits exist, I6; lease deposits N) |
| B6 | Rent escalation every N years, lease renewal and expiry alerts | N |
| B7 | Doctor chamber/consulting-room rental to visiting consultants: fixed monthly, per session, or per hour | Partial: monthly via fee plan (F1); per-session via paid booking (I6, F1); recurring sessions R1 (recurring bookings) |
| B8 | Kiosk, hoarding and advertising space rental; event stalls | Y as units or amenities |
| B9 | Late fees, credit notes, refunds | R1 (BIL-15, BIL-16, gateway refunds) |

### C. Residential (staff quarters, hostels, attendant accommodation)

| # | Job | Today |
|---|---|---|
| C1 | Staff quarters allotment by grade and eligibility; waiting list | Partial (units + occupancy; eligibility rules and waitlist N) |
| C2 | Licence fee/rent deducted from payroll, or paid directly | Paid directly Y; payroll-deduction export N |
| C3 | Hostel beds for nurses, residents and students: bed-level allotment, mess charges, termly fees | Partial (bed as unit; per-member billing exists for clubs; mess billing as charge head) |
| C4 | Guest house / transit rooms for visiting faculty and consultants: nightly stays | Gap: slot grid is within one day (`slot_minutes` 15–1440, `infra/db/migrations/0022_bookings.sql`); no multi-night stay |
| C5 | Attendant / dharamshala accommodation with nightly or weekly charges | Same gap as C4 |
| C6 | Move-in/move-out inspection, keys, damages | N (R2 helpdesk/documents) |

### D. Bookable non-clinical spaces

| # | Job | Today |
|---|---|---|
| D1 | Auditorium, seminar halls, conference rooms, skills/simulation labs, CME events | Y (amenities, exclusive mode, staff approval, paid booking I6) |
| D2 | Internal staff booking with no money, by department | Y (free booking) |
| D3 | External hire of auditorium with GST invoice | Y (paid booking I6; charge head carries tax) |
| D4 | Recurring weekly bookings (teaching schedules) | R1 |
| D5 | Sports, gym, crèche for staff | Y (Clubhouse/Gym-like) |
| D6 | OT, cath-lab, procedure-room scheduling | **Out of domain (F4).** These are clinical schedules tied to patients and surgeons |

### E. Parking and access

| # | Job | Today |
|---|---|---|
| E1 | Staff parking inventory, entitlement by grade, allotment draw | Y (PRK-01..08, BR-PRK-*) |
| E2 | Paid parking for patients/visitors (pay-and-park by hour; often an outsourced operator) | N (ticketing; would be F3 or integrate with the operator) |
| E3 | Ambulance bays, doctor-reserved bays, EV charging | Y as tagged spaces (F1) |
| E4 | Visitor and attendant passes (limited attendants per in-patient, time-bound) | R2 visitor management; attendant pass needs patient-stay info from HIS (F4 boundary) |
| E5 | Access-control and boom-barrier integration | R3 |

### F. FM operations

| # | Job | Today |
|---|---|---|
| F1 | Facility helpdesk: complaint tickets (AC, plumbing, electrical, housekeeping), SLA by priority, escalations | R2 (helpdesk and complaints) |
| F2 | Housekeeping schedules, room turnaround after discharge, deep cleaning, checklists | N |
| F3 | Preventive maintenance calendars for HVAC/AHU, chillers, DG sets, UPS, lifts, STP/ETP, RO, medical gas plant | R3 (assets and PM) |
| F4 | Biomedical equipment inventory, PPM, calibration, breakdown, uptime, equipment history sheet | R3 (assets) + domain extension |
| F5 | AMC/CMC vendor contracts, warranty, renewal alerts, vendor performance | R3 (vendor contracts); R2 vendor directory |
| F6 | Utility metering and consumption (electricity, water, diesel, medical oxygen) | R2 (metered charges) for billing only; consumption analytics N |
| F7 | Statutory registers and licence expiry: fire NOC, lift licences, DG/CEIG approvals, boiler, PESO (oxygen/LPG storage), AERB licences, BMW authorisation, pollution consent (CTE/CTO), drug licences for outlets | N |
| F8 | Fire and disaster drills, mock codes (code red etc.), training attendance | N |
| F9 | Bio-medical waste logs: daily segregation weights by category, handover to CBWTF, bar-code tags, annual report | N |
| F10 | Pest control, water-quality testing, laundry/linen | N |
| F11 | Security guard deployment, patrol logs | N |
| F12 | Staff attendance for outsourced FM workers | R2 (staff attendance) |
| F13 | Inventory of consumables for FM (spares, chemicals) | N (ERP side) |
| F14 | NABH FMS/PSQ evidence pack: plans, rounds, audits, KPIs (e.g. equipment downtime, incidents) | N |

### G. Communications and governance

| # | Job | Today |
|---|---|---|
| G1 | Notices to staff residents, hostellers, lessees, consultants (water shutdown, fire drill, rent due) | Y (I7 communications, announcements) |
| G2 | Vendor/contractor notices and work permits (hot work, height work) | N |
| G3 | Audit trail of every change, 8-year retention | Y (audit module, NFR-12) |
| G4 | Group-level dashboards across campuses | I8 (RPT-*) |

### H. Clinical (for completeness, all F4)

Patient registration and UHID, ADT and live bed board, OPD/IPD, EMR, OT scheduling, IPD billing and packages,
pharmacy and stores, lab and radiology (LIS/RIS/PACS), TPA and insurance, ABHA linking and ABDM HIP/HIU flows,
diet orders, nurse rostering, blood bank, clinical quality indicators.

---

## 3. Fit matrix

Verdict scale: **F0** fits as-is · **F1** configuration or template only · **F2** extend an existing context ·
**F3** new bounded context · **F4** out of scope, integrate.

| Capability | Hospital need | Verdict | Evidence | Rationale |
|---|---|---|---|---|
| Tenancy and templates | Chain = tenant, campus = property; Hospital Campus template | **F1** (template) + small **F2** | `tenancy.property_template` (`infra/db/migrations/0004_tenancy.sql`, seed in `0006_tenancy_reference_data.sql`); ORG-01..08; template settings: modules, structureLevels, unitTypes, defaultChargeHeads, amenityCategories, terminology, notificationTypes, defaultRoles | The template is data (non-negotiable 12). A new `HOSPITAL_CAMPUS` row is a migration with reference data. Small F2: group/region layer between tenant and property for chain dashboards (properties have no grouping today) |
| Structure | Site → block → floor → wing → ward/department → room; beds as units | **F1**, with an F2 caveat | `property_registry.structure_level` / `structure_node`: level 1–6 (`infra/db/migrations/0009_property_registry.sql`); PRP-*; bulk generator | Six levels are enough for Campus › Block › Floor › Wing › Ward › Room, with beds as units. Deeper trees (multi-campus sub-sites) would hit the limit. F2: add a department/cost-centre tag and functional classification (clinical, support, commercial, residential) on nodes/units |
| Units | Outlets, chambers, quarters, hostel beds, beds, kiosks | **F1** | `property_registry.unit` with `area_x100`, `area_uom`, unit types; status `occupied`/`vacant`/`blocked` | Unit types are template data. Patient beds as units are fine only as **physical inventory**. Occupancy of a patient bed must not be modelled as residency (see section 8) |
| Parking | Staff allotment, reserved bays; patient/visitor paid parking | **F0** staff; **F3/F4** pay-and-park | PRK-01..08, BR-PRK-01/03/06; `parking_space` machine; PRK-12 visitor parking R2 | Staff allotment and entitlement is a direct fit. Hourly pay-and-park with tickets/ANPR is a different product (high volume, anonymous payers). Integrate with the parking operator; import revenue, don't build |
| Members and occupancy | Lessees, consultants, staff residents, hostellers | **F1** + **F2** | `residency.occupancy.type IN ('owner','tenant_occupant','family','lessee')` (`infra/db/migrations/0011_residency.sql`); MEM-*; member-only properties (OQ-46) | `lessee` and `tenant_occupant` cover outlets and quarters. F2: eligibility attributes (staff grade, employee id as opaque reference, course year) and waitlists for quarters/hostels. **Patients and attendants must never be members** |
| Amenities and booking | Auditorium, halls, skills labs, guest house, chambers per session | **F0** for halls; **F2** for nightly stays and sessional chambers | `bookings.amenity`: capacity 1–500, `exclusive`/`shared`, `slot_minutes` 15–1440, approval mode (`0022_bookings.sql`); exclusion constraint BR-BKG-01; paid booking I6 (`0092`–`0112`) | Halls fit as-is. Guest house/attendant rooms need a nightly-stay mode (check-in/check-out across dates, per-night price). Recurring consultant sessions are R1 (recurring bookings). OT/cath-lab scheduling is F4 |
| Receivables and billing | Rent, CAM, licence fee, mess, utilities, revenue share, MG, escalation, lease deposits | **F1** for rent/CAM; **F2** for revenue share, metered, escalation, deposits | `fee_plan_line.kind IN ('fixed','per_area','per_unit_type')`; `charge_head.tax_rate_bp`, `hsn_sac` (`0033_receivables_plans.sql`); BIL-01..14; BIL-15/16 R1; BIL-18 R2; `property_billing.cycle` (`0029`) | Fixed and area-based rent works today with per-head GST. Missing: turnover-declared revenue share and minimum guarantee, metered lines (R2), scheduled escalation, lease security deposit ledger. All belong inside Receivables (single ACID context, section 3 of CLAUDE.md) |
| Collecting entity | Hospital company, trust, college, FM company on one campus | **F2** | `collecting_entity` exclusion constraint: one entity per property per date range (`0029_receivables_foundation.sql`); RWA-01 | A medical-college campus often bills from 2–3 legal entities (trust/college for hostels, hospital company for outlets). Today: one entity per property at a time. Workaround: split into several properties (hurts one-campus reporting). Proper fix: entity per charge head or per fee plan. This touches BR-MNY-05 series keying (property × entity × series × FY already includes entity, which helps) |
| Payments and receipts | Online, cheque, NEFT from lessees; gapless receipts; consultant payouts? | **F0** collections; **F4** payouts | PAY-01..11, RCT-01..07, BR-PAY-*, BR-MNY-05; `0050`–`0089` | Collections from lessees, residents and hostellers fit as-is (Razorpay hosted checkout, cheque lifecycle, TDS not modelled). **TDS** is a real gap: corporate lessees deduct TDS on rent (s.194-I, Income-tax Act), so receipts must allow a TDS-deducted part with certificate tracking (F2). Payouts to consultants are payroll/ERP (F4) |
| Communications | Staff, residents, lessees, vendors; shutdown/drill notices; dues reminders | **F0/F1** | I7 communications: templates, rules, preferences, delivery (`0113`–`0125`), COM-01..09, COM-15 | Fits. Add notification types (lease expiry, licence expiry, drill notice) as template data. Vendor recipients need a vendor directory (R2). Never send clinical content |
| Reporting | Occupancy of quarters, outlet revenue, collections, ageing; NABH FMS KPIs; group roll-up | **F0** finance; **F2/F3** FM KPIs | RPT-01..08 (I8), `rpt_*` views | Finance reports fit. FM KPIs (equipment uptime, PM compliance, ticket SLA) depend on the R2/R3 contexts |
| Audit | Immutable, 8-year retention; NABH and statutory evidence | **F0** | `audit` schema (`0003_audit.sql`, `0008`), ADM-01/02, NFR-12 | Fits. Statutory registers (BMW 5 years for some records, fire) sit within 8 years. Evidence attachments need the R2 document store |
| IAM and roles | Chief Engineer, Biomedical engineer, Quality coordinator, Warden, Estate officer, Vendor technician, Lessee, Consultant; SSO | **F2** | Fixed roles `TENANT_ADMIN`…`CONSUMER` (`packages/domain/shared-kernel/src/access/roles.ts`, `permissions.ts`); IAM-10 SSO R2; IAM-11 custom roles R2 | Six fixed roles are too few for a hospital. Pull IAM-11 (custom roles) and IAM-10 (SSO with Microsoft/Google; hospitals also use AD) forward. Vendor-technician persona needs a scoped, time-boxed role |
| API | Integration with HIS, ERP, BMS | **F2** | API-01..08; public API and outbound webhooks R3; OpenAPI in `packages/contracts` | Inbound integrations need outbound webhooks/event subscriptions (R3) and machine credentials (service accounts). Neither exists |
| Helpdesk and complaints | Core of hospital FM | **F3** (planned R2) | BRD "Later modules": helpdesk R2 | New bounded context. Needed before any FM sale |
| Assets and PM, biomedical equipment | Core of NABH FMS | **F3** (planned R3) | BRD R3: asset and preventive maintenance, vendor contracts | New bounded context; needs a biomedical profile (calibration, AERB link, uptime) |
| Compliance registers (licences, drills, BMW logs) | NABH FMS, statutory | **F3** | None | New context ("compliance" or part of assets); time-driven reminders reuse Communications |
| Visitor/attendant passes | Attendant pass per admitted patient | **F3** (R2 visitor mgmt) + **F4** boundary | BRD R2 visitor management | Visitor management is R2. Attendant passes require only an HIS-issued opaque admission token, never diagnosis |
| Clinical (ADT, EMR, OT, IPD billing, pharmacy, TPA, ABDM) | — | **F4** | Out of BRD scope | Integrate only |

---

## 4. Gap register

Severity: **blocker** (cannot sell to the segment), **major** (required by most buyers), **minor**.
Effort: S (< 1 iteration slice), M (1 iteration), L (2–3 iterations), XL (> 3 iterations or a new context with UI).

| ID | Gap | Class | Severity | Effort | Roadmap overlap | Dependencies |
|---|---|---|---|---|---|---|
| HOSL-G01 | `HOSPITAL_CAMPUS` template (modules, levels, unit types, charge heads, terminology, roles, notifications) | F1 | major | S | Like R1 templates (Commercial, Mall) | G02, G12 for roles; LG-05 for tax defaults |
| HOSL-G02 | Department / cost-centre and functional class (clinical, support, commercial, residential) on structure nodes and units | F2 | major | M | None | Property registry migration; reporting views |
| HOSL-G03 | Revenue share and minimum-guarantee fee-plan lines with periodic turnover declaration (and audit of declarations) | F2 | major (outlets) | L | None (BRD has CAM only) | Receivables domain (pure function); Money; BR-MNY-02 rounding |
| HOSL-G04 | Metered utility charges for outlets and quarters | F2 | major | M | BIL-18 (R2) | Meter-reading import; G18 for IoT |
| HOSL-G05 | Lease contract aggregate: term, lock-in, escalation schedule, renewal/expiry alerts, deposit | F2 (Receivables) or F3 ("leasing") | major | L | Commercial/Mall templates (R1) need it too | Owner ruling on context placement; Communications rules |
| HOSL-G06 | More than one collecting entity per property (by charge head or fee plan) | F2 | major (medical colleges, trusts) | L | RWA-01 | BR-MNY-05 series keying; ADR-0015 posting gate; reconciliation |
| HOSL-G07 | TDS deducted by lessees: receipt for net amount, TDS receivable, certificate (Form 16A) tracking | F2 | major | M | None | Allocation domain; ledger entry types; CA ruling |
| HOSL-G08 | Nightly-stay booking mode (guest house, attendant rooms, transit hostel) | F2 | major | M | R1 waitlists/recurring bookings (adjacent) | Exclusion constraint over date ranges; GST accommodation thresholds (G-TAX) |
| HOSL-G09 | Recurring sessional booking for consultant chambers, billed monthly in arrears | F2 | minor | M | R1 recurring bookings | G08 not needed |
| HOSL-G10 | Quarters/hostel eligibility rules (grade, role, course year) and waitlist with allotment order | F2 (Residency; reuse seeded-draw idea from PRK) | major (medical colleges) | M | R1 waitlists (for bookings only) | Opaque employee/student reference, not HR data |
| HOSL-G11 | Payroll-deduction export of licence fees (file to HRMS/ERP) and ERP/Tally export | F2 | major | M | RPT-11 Tally/Zoho (R2) | G16 |
| HOSL-G12 | Custom roles + hospital personas (Chief Engineer, Biomedical, Quality, Warden, Estate officer, Vendor technician) | F2 | blocker for FM; minor for leasing only | L | IAM-11 (R2) | Permission catalogue extension per new context |
| HOSL-G13 | SSO with Azure AD / Google; SCIM-style staff provisioning | F2 | major | M | IAM-10 (R2) | Identity context |
| HOSL-G14 | Facility helpdesk (tickets, SLA, escalation, technician app, QR on room/asset) | F3 | blocker for FM | XL | Helpdesk (R2) | G12, G15, Communications, mobile app (R1) |
| HOSL-G15 | Assets and PPM (incl. biomedical profile: calibration, PPM, breakdown, uptime, history sheet, AMC/CMC) | F3 | blocker for FM | XL | Assets and PM, vendor contracts (R3) | Vendor directory (R2); document store (R2) |
| HOSL-G16 | Vendor directory, contracts, work permits | F3 | major | L | R2 vendor directory, R3 vendor contracts | G14, G15 |
| HOSL-G17 | Compliance register: licences/NOCs with expiry (fire, lifts, CEIG/DG, PESO, AERB, BMW authorisation, CTE/CTO), drills, rounds, inspection checklists | F3 | major (NABH) | L | None | Document store (R2); Communications reminders (simulated clock) |
| HOSL-G18 | BMS/IoT ingestion (energy meters, DG run-hours, chiller alarms) | F2/F3 | minor | L | R3 IoT | Event ingestion; not MVP |
| HOSL-G19 | Bio-medical waste log (daily weight by colour category, CBWTF handover, bar codes, monthly/annual summary) | F3 (compliance) | major (NABH, SPCB) | M | None | G17 |
| HOSL-G20 | Housekeeping schedules and post-discharge room turnaround, triggered by HIS "bed vacated" event | F3 (with helpdesk) | major | L | None | G14; G24 integration |
| HOSL-G21 | Visitor and attendant passes (time-bound, count-limited per admission, opaque admission token from HIS) | F3 | major | L | Visitor management (R2), access control (R3) | G24; DPDP (no clinical data) |
| HOSL-G22 | Pay-and-park integration (operator revenue import, not ticketing) | F4 + F2 import | minor | S | PRK-12 visitor parking (R2) | Settlement import pattern (PAY-11) |
| HOSL-G23 | Group/region layer between tenant and property; cross-campus dashboards | F2 | major (chains) | M | RPT-* (I8) | Tenancy; reporting views |
| HOSL-G24 | Integration platform: outbound webhooks, inbound events, service accounts, HIS adapter | F2 | major | L | Public API and webhooks (R3) | Outbox already exists (ADR-0006) |
| HOSL-G25 | 24x7 availability target (99.9%+) with no 06:00–23:00 maintenance window assumption | F2 (NFR) | major for FM; minor for leasing | L | NFR-04: 99.9% from R2 | Infra track (PI-01..16), DR (NFR-05) |
| HOSL-G26 | Hindi and regional-language UI (government/PPP) | F2 | minor (major for PPP) | M | NFR-15 (R2 languages) | — |
| HOSL-G27 | Government procurement readiness (GeM listing, tenders, MeitY-empanelled cloud, STQC audit) | — (commercial) | blocker for govt/PPP only | L | None | Infra choices (ADR-0009) |
| HOSL-G28 | Structure depth above 6 levels for very large campuses | F2 | minor | S | None | `CHECK (level BETWEEN 1 AND 6)` in `0009` |
| HOSL-G29 | Amenity capacity above 500 (large auditoriums, convention halls) | F2 | minor | S | None | `capacity BETWEEN 1 AND 500` in `0022` |
| HOSL-G30 | DPDP consent record and children's data handling (student hostellers under 18, staff children in quarters) | F2 | major | M | 04 doc G3/G4; LG-04 | Legal review |

---

## 5. Regulatory and compliance impacts on design

### 5.1 Data classes

| Class | Example | Allowed in PropSquare? | Design rule |
|---|---|---|---|
| Patient health data (diagnosis, treatment, admission reason, UHID with clinical context) | ADT, EMR | **No** | Never stored, logged or sent. Integrations carry opaque tokens only (bed id, admission token without clinical meaning) |
| Patient identity in a non-clinical role (attendant pass holder name and mobile) | Visitor management | Only if visitor module is built; minimise | Personal data under DPDP; short retention; never linked to diagnosis |
| Staff personal data (name, mobile, quarters, grade) | Quarters, hostel | Yes | Existing member model; crypto-shredding (ADR-0014) |
| Student data, possibly minors | Medical-college hostel | Yes, with care | Verifiable parental consent may apply (DPDP Rules 2025); educational-institution exemptions are narrow |
| Lessee business data (GSTIN, PAN, turnover declarations) | Outlets | Yes | Turnover declarations are commercially sensitive; restrict by role |
| Equipment and facility data (asset ids, AERB licence numbers, waste weights) | FM | Yes (not personal) | Normal tenant data |

### 5.2 Laws and standards

| Instrument | What it requires (summary) | Design impact | Source |
|---|---|---|---|
| NABH Hospital Accreditation Standards, 6th edition (Jan 2025), chapter 8 Facility Management and Safety (FMS 1–7) | Safe facility, utilities and engineering programme, fire and non-fire emergencies, hazardous materials, medical equipment management, documented maintenance and plans | Drives G14–G17, G19, G20; FMS evidence pack (rounds, PM records, drill logs, KPI reports). Most buyers ask "will it help our NABH surveys?" | [NABH 6th edition standard PDF (portal.nabh.co)](https://portal.nabh.co/images/Standards/NABH%20Hospital%20Accreditation%20Standard%206th%20Edition%20January%202025.pdf); [FMS chapter training outline (BCMCH)](https://sites.google.com/view/bcmchtraining/accreditation/nabh-6th-edition/08-fms-chapter) |
| Clinical Establishments (Registration and Regulation) Act 2010 and state equivalents | Registration and minimum standards. Applies only in states that adopted it (official site lists UP, Uttarakhand, Rajasthan, Bihar, Jharkhand, Assam, Haryana; ministry figures cite 11 states and UTs). Other states have their own acts (e.g. Karnataka KPME, West Bengal, Kerala) | Registration number and validity belong in the compliance register (G17). Configuration per state, never a code branch (non-negotiable 12) | [CEA portal, About](https://clinicalestablishments.mohfw.gov.in/en/about-us); [India Code: CEA 2010](https://www.indiacode.nic.in/handle/123456789/2048?locale=hi); [Business Standard: 11 states adopted (2018)](https://business-standard.com/article/pti-stories/11-states-all-uts-except-delhi-have-adopted-clinical-establishment-act-govt-118122800466_1.html) |
| Bio-Medical Waste Management Rules 2016 (amended 2018, 2019) | Segregation by colour category, bar-coded bags, CBWTF handover, annual report (Form IV) to the SPCB, accident reporting (Form I), bedded HCFs publish the annual report on their website; operating records kept (5 years cited for treatment records) | G19 BMW log: daily weights by category, bar-code references, monthly/annual summary export; retention at least 5 years (within the 8-year audit default) | [Tamil Nadu PCB: BMW Rules 2016 text](https://tnpcb.gov.in/PDF/Waste_Mngt/Biomedical/BMWRules16318.pdf); [NHSRC: BMW amended 2019](https://qps.nhsrcindia.org/sites/default/files/2022-01/BMW_Amended_19.02.2019.pdf); [Punjab PCB: Form IV](https://ppcb.punjab.gov.in/media/documents/Form_IV_BMW.pdf); [Puducherry: bar code guidelines](https://dste.py.gov.in/ppcc/pdf/Guidelines/Guidelines_for_Bar_Code_System_for_HCFs_and_CBWTFs.pdf) |
| AERB licensing via eLORA (Atomic Energy (Radiation Protection) Rules 2004) | Licence/registration for every X-ray, CT, cath lab, radiotherapy and nuclear-medicine unit; procurement permission; RSO approval | Asset profile (G15) holds AERB licence number, validity, RSO, QA test dates; expiry alerts (G17). PropSquare never files with AERB | [AERB eLORA page](https://www.aerb.gov.in/english/elora); [AERB eLORA diagnostic radiology guidelines](https://aerb.gov.in/images/PDF/DiagnosticRadiology/e-LORA-Diagnostic-Radiology-Guidelines.pdf); [AERB consenting process](https://aerb.gov.in/english/consenting-process-in-radiation-facilities) |
| National Building Code 2016 Part 4 (Fire and Life Safety); state fire NOC | Fire prevention, life safety and protection provisions for institutional buildings; sprinkler, detection, AMC records, fire-safety audits; periodic NOC renewal under state fire acts | Compliance register entries (NOC validity, AMC, drill logs, audit findings); asset classes for fire systems in PM (G15, G17) | [NBC 2016 Part IV (Nagpur Municipal Corporation copy)](https://nmcnagpur.gov.in/assets/300/2025/03/mediafiles/NBC2016-Part-IV.pdf); [DGCD fire safety audit checklist for hospitals (Maharashtra Fire Services)](https://mahafireservice.gov.in/firestation/Fire%20Safety%20Audit%20Checklist%20for%20Hoospital%20issued%20by%20DGCD.pdf); [BIS: National Building Code](https://bis.gov.in/others/national-building-code/) |
| Digital Personal Data Protection Act 2023 and DPDP Rules 2025 (notified November 2025, phased commencement to May 2027) | Notice, consent records, erasure, breach notification; verifiable parental consent for children's data; Fourth Schedule exempts clinical establishments only for specific purposes and to the extent necessary | PropSquare as processor for the hospital (data fiduciary). Must not become a processor of health data. Consent table (04 doc G3) and minors handling (G30) become more urgent with hostels | [DSCI insight brief on DPDP Rules](https://www.dsci.in/files/content/knowledge-centre/2025/Insight-Brief-on-DPDP-Rules.pdf); [India Briefing: DPDP Rules 2025 notified](https://www.india-briefing.com/news/dpdp-rules-2025-india-data-protection-law-compliance-40769.html); [Storyboard18: healthcare and school exemptions for children's data](https://www.storyboard18.com/digital/dpdp-rules-carve-out-key-exemptions-for-healthcare-providers-schools-and-childcare-services-processing-childrens-data-84208.htm) |
| ABDM Health Facility Registry (HFR) | Facility identifier for hospitals in the ABDM ecosystem (5.36 lakh facilities registered as of July 2026 per PIB) | Store the HFR id as an optional property attribute for matching with HIS. Never act as HIP/HIU | [ABDM Health Facility Registry](https://facility.abdm.gov.in); [ABDM HFR SOP for verifiers](https://abdm.gov.in/strapicms/uploads/HFR_SOP_for_verifiers_2697480f8a_2_fc7c967615_4_51f1289d5c.pdf); [PIB release](https://pib.gov.in/PressReleasePage.aspx?PRID=2288848) |

### 5.3 GST per charge type (for the template defaults; the customer's CA confirms, Q-07, LG-05)

| Charge | Likely GST treatment | Note | Source |
|---|---|---|---|
| Health care services by a clinical establishment (treatment, ICU, room ≤ Rs 5,000/day) | Exempt (Notification 12/2017-CT(Rate), entry 74) | **Never billed by PropSquare** (clinical, F4) | [TaxGuru: GST on health care services](https://taxguru.in/goods-and-service-tax/gst-health-care-services.html); [GST Council: Circular 32/2018 on hospitals](https://gstcouncil.gov.in/sites/default/files/2024-06/circularno-32-cgst.pdf) |
| Non-ICU room rent > Rs 5,000/day | 5% without ITC (Notification 03/2022-CT(Rate), from 18 July 2022); reported unchanged after GST 2.0 (22 Sep 2025) | IPD billing, HIS side (F4). Listed only so the template does not try to bill it | [GST Council: Notification 03/2022-CTR](https://gstcouncil.gov.in/sites/default/files/2024-05/03_2022-ctr-eng_1.pdf); [Grant Thornton: non-ICU rooms carved out](https://www.grantthornton.in/en/insights/blogs/non-icu-rooms-to-be-carved-out-from-healthcare-services-under-gst); [Dealplexus: GST 2.0 category impact](https://www.dealplexus.com/blog/gst-2-0-rate-rationalization) |
| Rent / licence fee of commercial space (pharmacy, cafeteria, ATM, retail, kiosks), CAM | Taxable, 18% (SAC 9972); healthcare exemption does not cover renting | Default charge head 1800 bp; hospital is often exempt on its outward clinical supplies, so ITC is restricted. CA confirms | [Karnataka AAAR, Tathagat Heart Care (rent paid by hospital is taxable)](https://www.patronaccounting.com/case-laws/aaar/tathagat-heart-care-centre-llp-kar-aaar-appeal-01-2018-dated-05-09-2018); [ClearTax: GST on rent](https://cleartax.in/s/impact-gst-on-rent) |
| Doctor chamber rent to visiting consultants | Taxable as renting of commercial space, 18% | Distinguish from revenue-sharing arrangements, which are a clinical/contractual matter (F4) | as above; CA to confirm |
| Staff quarters (residential dwelling used as residence) | Renting of residential dwelling for residence: generally exempt (Notification 12/2017 entry 12, with RCM changes from July 2022 for registered tenants) | Licence fee recovered from employees may also be treated as a perquisite; CA to confirm | [ClearTax: GST on rent](https://cleartax.in/s/impact-gst-on-rent) |
| Hostel / long-stay accommodation | Exempt up to Rs 20,000 per person per month with ≥ 90 continuous days (Notification 04/2024-CT(Rate), from 15 July 2024); otherwise taxable | G08 nightly-stay mode needs a stay-length and per-person-month value test: a **pure domain function**, threshold stored as configuration | [Maharashtra GST: Notification 04/2024 (State Tax copy)](https://www.mahagst.gov.in/public/uploads/mvatservices/1768826785Notn.%20No.%2004.2024%20STR.pdf); [Taxscan: no GST under Rs 20,000/month for 90 days](https://www.taxscan.in/no-gst-for-accommodation-services-less-than-rs-20000-month-for-90-day-periods-cbic-notifies/418399) |
| Guest house short stays | Accommodation service, taxable by tariff band | Rate set by CA in the charge head | — |
| Mess / canteen charges to hostellers | Depends on supplier and structure; hospital food to in-patients is part of healthcare, outsourced catering is taxable | Charge head with CA-set rate | [GST Council: Circular 32/2018](https://gstcouncil.gov.in/sites/default/files/2024-06/circularno-32-cgst.pdf) |
| Auditorium/hall hire to outsiders, parking fees | Taxable, 18% typical | Paid booking (I6) already applies the charge head rate | — |
| Electricity recovered from lessees | Treatment varies (pure agent vs composite with rent); reported cases tax it with rent | Metered line (G04) must allow a per-head rate | [Hindustan Times via Magzter: commercial tenants to pay 18% GST on electricity bills](https://www.magzter.com/en/stories/newspaper/Hindustan-Times/COMMERCIAL-PROPERTY-TENANTS-TO-PAY-18-GST-ON-ELECTRICITY-BILLS) |
| Security deposit (refundable) | Not a supply while refundable; taxable if adjusted against rent | Deposit ledger must not post as revenue (G05) | — |

Design consequences: tax rate per charge head (already `tax_rate_bp`) is sufficient. Threshold-based tax (hostel
Rs 20,000/90 days) is a new pure domain rule with stored thresholds. Since healthcare supplies are exempt,
the hospital's ITC is restricted. That affects its books, not PropSquare's computation.

### 5.4 Receipts, audit and retention

- Gapless receipts (BR-MNY-05) and UUID-only identifiers (ADR-0008) are an advantage with auditors of trusts and
  government bodies. No change is needed.
- Audit retention: the 8-year default (NFR-12) covers GST record retention (generally 72 months after the annual
  return due date), BMW treatment records (5 years cited) and NABH cycles. Fire and AERB documents need a
  document store (R2) with the same retention control.
- Trusts and government entities may ask for TDS on rent (G07) and for receipts showing the PAN of the
  collecting entity. Check the receipt template (OQ-100).

---

## 6. Proposed org-type template "Hospital Campus"

Proposed as template data (`tenancy.property_template`), version 1. Items marked † need gaps closed first.

| Setting | Proposed value |
|---|---|
| `code` / `name` | `HOSPITAL_CAMPUS` / "Hospital Campus" |
| `release` | Post-R1 (needs Commercial-template work: leasing, CAM) |
| `modules` | `structure`, `parking`, `members`, `amenities`, `booking`, `billing`, `communications`, `reports`; later `helpdesk`† (R2), `visitors`† (R2), `assets`† (R3), `compliance`† (new) |
| `hasUnits` | true |
| `billingBasis` | `per_unit` (rent, licence fee) and `per_area` (CAM) |
| `structureLevels` | Block, Floor, Wing, Department/Ward, Room (5; leaves one level spare, max 6) |
| `unitTypes` | Outlet, Kiosk, Consulting Chamber, Office, Staff Quarter, Hostel Room, Hostel Bed, Guest Room, Attendant Room, Patient Bed (inventory only), Parking |
| `defaultChargeHeads` (tax rate defaults; CA edits; HSN/SAC left to CA as in the MVP seeds) | Rent – commercial 1800; CAM 1800; Chamber licence fee 1800; Electricity recovery 1800 (CA to confirm); Water recovery 0 (CA); Quarters licence fee 0; Hostel fee 0 (exemption test, G-08 threshold); Mess charges (CA); Guest house tariff (CA); Hall hire 1800; Parking 1800; Security deposit (non-revenue, †G05); Revenue share 1800 †G03 |
| `amenityCategories` | Auditorium, Seminar hall, Conference room, Skills/simulation lab, Guest house†(G08), Sports/Gym, Crèche, Prayer room |
| `terminology` | unit → "Space"; units → "Spaces"; member → "Occupant"; members → "Occupants"; maintenance → "Rent & charges"; `structure.tower` → "Block"; `structure.floor` → "Floor"; amenity → "Facility"; lessee → "Licensee" |
| `notificationTypes` | Existing MVP set (invitation, invoice_posted, payment_received, payment_failed, booking_confirmed, booking_reminder, booking_cancelled, approval_needed, dues_reminder, announcement) plus lease_expiry†, escalation_due†, licence_expiry†, drill_notice (announcement category), utility_shutdown (announcement category), ticket_update† |
| `defaultRoles` | MVP roles plus (needs IAM-11, G12): `ESTATE_OFFICER` (leases, quarters; PM-like on leasing), `FACILITY_MANAGER` (helpdesk, PM, compliance), `BIOMEDICAL_ENGINEER` (assets of biomedical class), `QUALITY_COORDINATOR` (read all FM, export evidence), `HOSTEL_WARDEN` (front-desk-like on hostel nodes), `VENDOR_TECHNICIAN` (assigned tickets only, time-boxed), `SECURITY_SUPERVISOR` (visitors) |

**Default notification rules (proposed):** rent invoice on posting; dues reminder at due date + 3 days and
+10 days (configurable); lease expiry at 90/60/30 days†; licence/NOC expiry at 90/30/7 days to the Facility
Manager and Quality Coordinator†; booking reminders as MVP; utility-shutdown announcements to affected blocks
(audience by structure node). All quiet hours as configured (migration `0114`), with critical safety notices
exempt only if the owner rules so.

**Interim configuration without any new code (pilot, leasing only):** Commercial-type template clone with
existing charge heads, `lessee` occupancy, `per_area` CAM, and amenities for halls. This could run on MVP code
for a pilot of outlet and quarters billing. TDS, revenue share and multi-entity would be handled offline.

---

## 7. Integration map

| System | Typical Indian products (illustrative) | Direction | Data exchanged | Suggested contract | Boundary rule |
|---|---|---|---|---|---|
| HIS / HMIS (ADT) | Large-hospital HIS suites (in-house builds at chains, domestic HIS vendors, SAP/Oracle-based) | HIS → PropSquare | `bed.vacated`, `bed.cleaning_requested`, `bed.blocked_for_maintenance` with **bed id only**; admission token (opaque) and attendant count for passes | Inbound webhook to a signed endpoint (pattern of `/webhooks/...`, HMAC per integration credential), persisted raw, idempotent inbox | No patient name, UHID, diagnosis or ward-speciality semantics. Bed id ↔ unit id mapping table in property-registry |
| PropSquare → HIS | — | PropSquare → HIS | `room.out_of_service`, `room.returned_to_service`, `housekeeping.completed` | Outbound webhooks fed by the outbox (R3, G24) | HIS remains the owner of bed availability |
| ABDM (HFR, ABHA, HIP/HIU) | NHA | None directly | HFR id stored as a property attribute | None | PropSquare is never an HIP/HIU |
| ERP / accounting (Tally, SAP, Oracle, Zoho Books) | — | PropSquare → ERP | Invoices, receipts, ledger summaries, GST registers, TDS receivable | File export first (RPT-11, R2); later API | Ledger in PropSquare stays authoritative for what it billed (non-negotiable 6) |
| HRMS / payroll | — | Both | Employee reference (opaque), grade (for eligibility); licence-fee deduction file out | Batch file import/export with dry-run (like unit CSV import) | No salary data in PropSquare |
| BMS / IoT (chillers, DG, energy meters) | Building management systems | BMS → PropSquare | Meter readings, run-hours, alarms → tickets | Batch reading import (BIL-18); later event ingestion (R3) | Alarms are not life-safety signalling; PropSquare never replaces fire-alarm panels |
| Access control, boom barriers, visitor kiosks | Various | Both | Pass issued/revoked; entry events | Outbound webhooks; inbound events | R3 |
| Biometric attendance (outsourced FM staff) | Various | Device → PropSquare | Attendance punches (ids only) | Batch import | Biometric templates never leave the device (DPDP sensitivity) |
| Pay-and-park operator | Parking operators | Operator → PropSquare | Daily revenue and settlement | File import like settlement import (PAY-11) | No vehicle-number tracking in MVP |
| CBWTF / SPCB portals | State portals | PropSquare → user | BMW monthly/annual summary export | File export (CSV/PDF) | No direct filing |
| Payment gateway | Razorpay (existing) | Existing | — | Existing (ADR-0011) | Unchanged |

All inbound integrations follow the existing rules: signature verification, raw persistence, fast acknowledge,
idempotent processing, RLS context from the integration credential's tenant, isolation tests.

---

## 8. Design-breaking risks and mitigations

| # | Risk | Conflicts with | Mitigation |
|---|---|---|---|
| R1 | **Health data in our database.** Modelling patients as members, admissions as occupancies, or storing attendant passes with diagnosis would make PropSquare a health-data processor. That brings DPDP sensitivity, clinical-establishment obligations and HIS-grade security expectations | DPDP posture (NFR-10, LG-04), section 10 "no PII in logs", residency data model | Hard rule: no patient entity in any context. Beds are inventory units. Integrations carry opaque ids. Add a contract test that integration payload schemas reject name/UHID fields |
| R2 | **Real-time bed status.** A live bed board needs seconds-level freshness, 24x7, and is a clinical workflow | API-04, Published queries "may be stale" (section 5), NFR-04 | Bed status stays in HIS. PropSquare stores only facility status (out of service, cleaning) and pushes changes by outbox webhooks. Do not offer a bed board |
| R3 | **24x7 operations vs NFR-04** (99.5%, maintenance outside 06:00–23:00 IST). Hospitals have no quiet hours; a helpdesk outage at 02:00 affects patient areas | NFR-04, NFR-05 | Leasing/billing tolerates NFR-04. Before selling FM, R2 99.9% target and zero-downtime deploys (NFR-18) must be proven. Mobile offline capture for technicians (R1 app) |
| R4 | **One collecting entity per property** vs multi-entity campuses | Receivables exclusion constraint (`0029`), BR-MNY-05 series keying, ADR-0015 posting gate | G06 needs an ADR before design. Workaround: one property per legal entity, grouped by G23 |
| R5 | **Splitting Receivables** to add leasing | CLAUDE.md section 3 ("do not split it") | Lease terms may live in a new "leasing" context that **publishes** schedules. Receivables stays the only place that posts invoices, deposits and ledger entries |
| R6 | **Code branches per organisation type** ("if hospital then…") | Non-negotiable 12 | Everything hospital-specific is template data, charge-head configuration, role definitions (IAM-11) and module flags |
| R7 | **Revenue share needs lessee turnover**, which is self-declared and disputable; adjustments after posting | Non-negotiable 6 (append-only) | Turnover declaration as its own aggregate, invoice posted from an approved declaration; corrections via credit note (R1, BIL-16) |
| R8 | **Scale per property.** An L3 campus with 3,000 hostel beds + 1,500 patient beds + rooms is within the 100k-unit MVP target, but structure generator and run sizes should be tested. NFR-02 covers 5,000 units per run | NFR-01/02 | Add a hospital-sized seed to the k6 and invoice-run harness |
| R9 | **Clinical OT/procedure room "booking"** pulled into bookings | Scope; exclusion constraint semantics | Explicitly F4. Bookings serve non-clinical spaces only |
| R10 | **Government/PPP procurement** demands (on-prem, STQC, MeitY-empanelled cloud) | ADR-0009 cloud choice | Treat as a separate go-to-market decision; do not let it shape MVP |
| R11 | **Vendor technician access** to many tenants (outsourced FM firm serves several hospitals) | Tenant isolation (non-negotiable 3) | Global `identity.user` already supports roles in several tenants with context switch (IAM-06). Keep per-tenant RLS; no cross-tenant vendor view |
| R12 | **Children's data** in medical-college hostels | DPDP Rules 2025 verifiable parental consent | G30; legal review |

None of the risks requires breaking a non-negotiable if the boundary in R1/R2/R9 is held.

---

## 9. Market and commercial notes

### 9.1 Competitors and alternatives

| Category | Examples (from public sources) | Overlap with PropSquare |
|---|---|---|
| Integrated FM vendors with own tools | Sodexo (including a healthcare technology management facility in Kolkata, Feb 2025), ISS, JLL, CBRE, Updater Services, BVG, Quess, Apollo Sindoori | Sell services and bundle software; they are both channel and competitor |
| CAFM/CMMS products | Facilio, MRI Software, Asset Infinity, CAFM Explorer, Collabit, international CMMS (e.g. hospital-focused tools listed on Capterra India) | Strong on helpdesk, PM, assets; weak on Indian rent/CAM billing, gapless receipts, GST per head |
| Government biomedical maintenance | MoHFW Biomedical Equipment Management and Maintenance Program (BMMP); state systems such as e-Upkaran (Rajasthan) | Public hospitals already have equipment tracking; PropSquare unlikely to win here |
| HIS vendors with "facility" add-ons | Domestic HIS/HMIS vendors | Usually limited to bed board and housekeeping; little leasing or receivables |
| Real-estate/lease management | Yardi, MRI, SAP RE-FX (large chains), Excel | Leasing and CAM; heavy and expensive for hospital estates |
| Spreadsheets + Tally | Most hospitals for outlet rent and quarters | The real incumbent for the leasing wedge |

Market size: India FM market estimates vary widely between analysts (e.g. Mordor Intelligence USD 159.6 bn in
2025; Technavio projects +USD 13.1 bn over 2025–2030). No sourced hospital-only India FM figure was found.
Indian HIS spend is estimated at about USD 4.1 bn in 2024 (Ken Research). Treat all as directional.

Sources: [Mordor Intelligence: India FM market](https://www.mordorintelligence.com/industry-reports/india-facility-management-market);
[Mordor: India FM companies](https://www.mordorintelligence.com/industry-reports/india-facility-management-market/companies);
[Technavio: India FM services](https://www.technavio.com/report/facility-management-services-market-industry-in-india-analysis);
[MarketsandMarkets: healthcare FM market](https://marketsandmarkets.com/Market-Reports/healthcare-facilities-management-market-55227377.html);
[Facilio: healthcare CMMS](https://facilio.com/blog/healthcare-cmms/);
[MRI Software: FM software for healthcare](https://www.mrisoftware.com/blog/facility-management-software-improving-hospital-operations-safety/);
[Asset Infinity: hospital](https://assetinfinity.com/solutions/hospital);
[Capterra India: Smart Hospital Maintenance](https://www.capterra.in/software/1058929/smart-hospital-maintenance);
[MoHFW BMMP technical manual](https://mohfw.gov.in/sites/default/files/BMMP%20Technical%20Manual.pdf);
[PMC: e-Upkaran study](https://pmc.ncbi.nlm.nih.gov/articles/PMC9681657);
[Nirmitee: preventive maintenance for NABH](https://nirmitee.io/blog/preventive-maintenance-hospitals-nabh-guide/);
[Ken Research: HMS vendors in India](https://www.kenresearch.com/articles/clinical-digitisation-barrier-hms-vendors-india).

### 9.2 Pricing model fit

| Model | Fit | Comment |
|---|---|---|
| Per bed | Natural for hospital buyers (they budget per bed) | Clashes with PropSquare's plan limits (units, members, staff users: ORG plan limits), which count units. A patient bed modelled as a unit would inflate counts |
| Per billable unit/space (outlets, quarters, hostel beds) | Fits the leasing wedge and existing limits | Exclude patient-bed inventory units from billable counts (plan-limit rule as data) |
| Per sq ft managed | Common for IFM contracts | Good for the FM wedge later |
| Per campus (property) flat + per module | Simple for chains | Matches tenancy/plan design |
| Transaction share on collections | Hospitals dislike it; MDR is borne by the collecting entity already | Not recommended |

Proposed (non-binding): per-campus platform fee tiered by bed band (L1/L2/L3) plus per-module add-ons (leasing,
housing, FM helpdesk, assets/compliance), with messaging metered as BR-COM-06 already does.

### 9.3 Go-to-market wedge

1. **Campus Estate & Housing (leasing wedge), first.** Outlet rent and CAM, consulting-chamber licences, staff
   quarters and hostel fees, hall bookings, staff parking allotment, gapless GST receipts, reminders. Buyer: CFO
   and Estate office. This uses what is built (MVP + I6 paid booking + I7 communications) plus G01, G03, G05,
   G07 and G08. It competes mainly with spreadsheets and Tally. Strongest early fit: medical-college campuses and
   trust hospitals with large hostels and quarters, and chain hospitals with many outlets.
2. **FM helpdesk + compliance register, second (after R2).** NABH FMS evidence, licence and NOC expiry, drills,
   BMW log, ticketing. Partner with an IFM vendor as channel.
3. **Assets/biomedical PPM, third (R3).** Compete with CMMS specialists only once the platform already sits on
   the campus.

---

## 10. Open questions for business

| # | Question | Why it matters |
|---|---|---|
| HOSL-Q01 | Is the hospital segment a target before or after the R1 Commercial/Mall templates? The leasing gaps (G03, G05, G07) are shared with Commercial and Mall | Sequencing; shared investment |
| HOSL-Q02 | Do we ever store patient-adjacent personal data (attendant passes)? Or do we require HIS to issue passes and only sync opaque tokens? | DPDP exposure, R1 |
| HOSL-Q03 | Where do lease contracts live: Receivables extension or a new leasing context publishing to Receivables? | CLAUDE.md section 3; ADR needed |
| HOSL-Q04 | Multiple collecting entities per property (G06): build, or require one property per entity? | Medical colleges and trusts |
| HOSL-Q05 | Is TDS on rent in scope for the leasing wedge (G07)? CA to rule on treatment in receipts and ledger | Most corporate lessees deduct TDS |
| HOSL-Q06 | Pull helpdesk (R2) forward for hospitals, or sell leasing only until R2? | FM buyers expect helpdesk first |
| HOSL-Q07 | Is a 99.9% / 24x7 SLA commercially required for the first hospital customer? | NFR-04, infra cost (NFR-20) |
| HOSL-Q08 | Pricing unit: per bed band, per billable space, or per sq ft? Should patient-bed inventory count against plan limits? | Plan limit design |
| HOSL-Q09 | Government/PPP: pursue (needs GeM, language, MeitY cloud) or exclude for now? | G26, G27 |
| HOSL-Q10 | Channel: partner with an IFM vendor (who may run many hospitals) or sell directly to hospital groups? | Product (multi-tenant vendor users, R11) and GTM |
| HOSL-Q11 | Which campus personas need mobile first (technician, warden, security)? | R1 Expo app priorities |
| HOSL-Q12 | Should the template include patient beds as units at all, or only non-clinical spaces until HIS integration exists? | Risk R1/R2; plan limits |
| HOSL-Q13 | Is there a design partner (chain or medical college) to validate sizes (section 1.3) and the template (section 6)? | Pilot evidence |
| HOSL-Q14 | Confirm GST defaults per charge head (section 5.3) with a CA, including hostel exemption thresholds and electricity recovery | LG-05, Q-07 |
