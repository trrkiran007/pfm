# Track C — Small hospitals, clinics, doctor's offices and medical office buildings

> **Status: descriptive research, non-binding. Dated 2026-12-13.** This track decides nothing. Nothing here
> changes the BRD, an ADR, `CLAUDE.md` or `docs/OPEN_QUESTIONS.md`. Where a finding needs an owner decision it
> is listed in section 10. Regulatory statements are summaries of public sources (cited inline). They are not
> legal or tax advice, and counsel or a CA must confirm each one before it shapes a requirement.
>
> Evidence base: `CLAUDE.md`; `docs/brd/PropSquare-BRD-v0.0.2.extracted.txt` (sections 2–7, 13);
> `docs/architecture/02-actors-entities-and-modules.md`; `docs/architecture/04-bigger-picture-readiness-and-gaps.md`;
> code spot checks in `packages/domain/bookings/src`, `packages/domain/receivables/src` and `infra/db/migrations`
> on branch `i7-communications` (I0–I6 built, I7 in progress).

**Bottom line.** PropSquare fits the **landlord side** of medical real estate well: medical office buildings
(MOBs), polyclinic landlords and "clinic-share" chamber operators. Their core loop is renting consulting chambers by
session, hour or month, plus CAM, utilities, deposits, receipts and reminders. That loop maps onto the existing
amenity/booking engine and Receivables with mostly template work (F1). Five extensions are needed (F2): recurring
bookings, session licences billed through invoices, sub-15-minute slots for equipment, GST document types (bill of
supply, recipient GSTIN, IGST) and TDS on rent. For small hospitals and nursing homes, PropSquare can serve
the **facility** side (staff quarters, parking, compliance registers, maintenance, vendor contracts), but most of that
is R2/R3 or a new context. **Patient appointments** run on the booking engine only if its semantics are bent:
the doctor becomes an "amenity", the patient a "member", and the fee settles to the wrong collecting entity. That path
leads into practice management, health data and payment aggregation. The recommendation is **F4: integrate,
do not build.**

---

## 1. Segment definition, sub-types, size bands, buyers and users

### 1.1 Sub-types

| Code | Sub-type | What it is | Physical shape | Who owns the building |
|---|---|---|---|---|
| C1 | **Medical office building (MOB) / medical tower** | A commercial building whose units are let to doctors, labs, pharmacies, diagnostics | Tower or block; chambers of 80–400 sq ft; shared waiting lounges; parking | Developer, landlord family, REIT-like owner, or a hospital |
| C2 | **Clinic-share / chamber-rental operator** | An operator that leases a floor, fits it out and rents fitted chambers by hour, session or month, often with a receptionist and shared equipment (examples: Aartas CliniShare, Delhi; NextGen Polyclinic, Noida) | 6–30 chambers per centre, often multi-centre | Operator leases from a landlord |
| C3 | **Polyclinic / multi-speciality day clinic** | One clinical establishment with several visiting consultants on a timetable | 5–20 rooms, procedure room, small lab | The polyclinic (a clinical establishment) |
| C4 | **Day-care / diagnostic centre** | Imaging (USG, X-ray, CT), pathology collection, day-care procedures | Equipment rooms, recovery bays | Owner-operator; may sit inside C1 |
| C5 | **Single-speciality clinic** (dental, eye, IVF, dermatology, physio) | Chair- or equipment-centric practice | 2–10 chairs or rooms | Owner-doctor or a chain |
| C6 | **Doctor's office (single practice)** | One doctor, one or two rooms, a receptionist | Often rented in C1 or C2 | Doctor as tenant |
| C7 | **Nursing home / small hospital** | In-patient facility of 10–50 beds (the NABH SHCO band, ≤ 50 beds) | Wards, OT, ICU-lite, pharmacy, staff quarters, parking | Owner-doctor family, trust, small chain |
| C8 | **Clinic chain** | Many C3/C5 branches under one brand (dental, eye, IVF, diagnostics) | Many small sites | One company: maps onto one PropSquare tenant with many properties |

### 1.2 Size bands (working assumptions, to validate)

| Band | Typical example | Properties per tenant | Billable "units" per property | Fit to PropSquare's commercial model (per-unit tiers, BRD section 2 "Business model") |
|---|---|---|---|---|
| Micro | C6 single doctor | 1 | 1–2 rooms, 0 tenants | Poor: nothing to bill, no property to manage |
| Small | C3/C5 clinic, C2 single centre | 1 | 6–30 chambers | Fair for C2 (it rents chambers), poor for C3/C5 (it rents nothing) |
| Mid | C1 MOB, C2 multi-centre, C7 nursing home | 1–10 | 30–300 chambers/offices; C7 has 10–50 beds (not billed by PropSquare) | **Good for C1/C2**; C7 only for facility modules |
| Large | C8 chain, hospital-owned MOB | 10–200 | varies | Good for multi-property operations, but they mostly need practice management (out of scope) |

### 1.3 Buyers and users

| Role | C1/C2 (landlord side) | C7 (facility side) | PropSquare role today |
|---|---|---|---|
| Economic buyer | Building owner, operator founder | Owner-doctor / administrator | `TENANT_ADMIN` |
| Daily operator | Facility / centre manager | Hospital administrator, maintenance in-charge | `PROPERTY_MANAGER` |
| Finance | Accountant (often a part-time CA firm) | Accounts | `ACCOUNTANT` |
| Front office | Chamber reception desk | Front office / security | `FRONT_DESK` |
| Paying consumer | **Visiting doctor / clinic-tenant / lab / pharmacy** | Staff in quarters, vendors (no consumer role) | `CONSUMER` (occupancy `lessee`) |
| Read-only | Owner's auditor, investor | Owner, NABH assessor (evidence) | `AUDITOR` |
| **Patient** | Not a PropSquare user in the recommended scope | Not a PropSquare user | — (see 3.3) |

---

## 2. Jobs-to-be-done and processes, by sub-type

### 2.1 C1 MOB and C2 chamber-rental operator (landlord jobs)

| # | Job | Today (typical) | PropSquare capability |
|---|---|---|---|
| J1 | Publish chambers with photos, equipment list, hours, rates per hour/session/month | WhatsApp photos, phone | AMN-01, AMN-03, AMN-04 |
| J2 | A doctor books a chamber for a session (e.g., Mon/Wed/Fri 17:00–20:00) for the coming months | Paper register, Excel | BKG-01..05 + **BKG-15 recurring (R1)** |
| J3 | Block double booking of a chamber, buffer for cleaning between sessions | Receptionist memory | BR-BKG-01 exclusion constraint (`infra/db/migrations/0022_bookings.sql`, `booking_exclusive_no_overlap`) |
| J4 | Book shared equipment (USG, ECG, X-ray, dental chair, procedure room) by slot alongside the chamber | Ad hoc | Separate exclusive amenities; **multi-resource booking missing** (AMN-12 is R1 and covers N identical resources, not room + equipment) |
| J5 | Monthly licence fee for permanent chambers, by area or fixed | Excel, manual invoices | BIL-01..05 fee plans, area rate (BR-BIL-03) |
| J6 | Bill session usage monthly ("add to next invoice") instead of per-booking online payment | Manual tally | BKG-06 "add to next invoice" exists for staff bookings; a monthly **usage roll-up** of consumer session bookings is not specified |
| J7 | CAM, electricity and water recovery from doctor-tenants | Sub-meter readings in Excel | Area-based CAM (BIL-02) F0; **metered charges BIL-18 is R2** |
| J8 | Security deposit on chamber licence, refundable at exit | Cheque | Booking deposit BKG-12 (per booking); **licence-level deposit** is not a booking deposit (gap) |
| J9 | Collect by UPI/cards, cash, cheque; issue receipts | Paper receipts | PAY-01..08, RCT-01..06 F0 |
| J10 | GST-correct invoices to doctors (rent taxable at 18% even though medical services are exempt) and **TDS deduction by corporate tenants** | CA does it | Charge heads with rate/SAC F0; **recipient GSTIN, IGST, TDS receivable: gaps** |
| J11 | Defaulter control: a doctor with unpaid dues cannot book new sessions | Rarely enforced | BR-BKG-06 defaulter block via `AccountStanding` F0 |
| J12 | Notices: water shutdown, lift maintenance, fire drill | WhatsApp group | COM-15 WhatsApp, announcements F0 |
| J13 | Parking for doctors and patients (visitor parking) | Attendant | PRK module F0 for allotted parking; visitor parking (R2 visitor management) |
| J14 | Front desk patient direction ("Dr X is in chamber 4 today") | Whiteboard | Booking calendar per amenity (BKG-09); a **public "who is where today" display** is new (F2, small) |
| J15 | Building compliance: fire NOC, lift licence, DG, STP, BMW collection contract for the building | Files in cupboard | **No compliance register** (F3) |

### 2.2 C3 polyclinic, C4 diagnostic, C5 speciality clinic (clinical-operator jobs)

| # | Job | PropSquare relevance |
|---|---|---|
| K1 | Consultant timetable (which doctor uses which room when) | Fits as internal room booking by staff (BKG-06) F1 |
| K2 | Patient appointments, tokens, walk-in queue, no-shows | **Practice-management domain.** See 3.3; recommended F4 |
| K3 | Consultation fee collection and receipts; revenue share with visiting doctors | Patient billing is clinical billing (exempt, bill of supply), revenue share is payables → **F4** (practice management / accounting) |
| K4 | Equipment usage per slot (USG, X-ray) and PCPNDT/AERB registers | Equipment slot booking F1; statutory registers contain **patient data** → F4 |
| K5 | Rent, maintenance, AMC of equipment | Paying side (payables) — out of BRD scope ("expense management" excluded, BRD section 3) |

### 2.3 C7 nursing home / small hospital (facility jobs)

| # | Job | PropSquare relevance |
|---|---|---|
| H1 | Staff quarters and hostel rooms: allotment, rent deduction or invoice, maintenance | Units + occupancy + fee plans F1 |
| H2 | Staff and visitor parking | PRK F0; visitor R2 |
| H3 | Rooms and beds as spaces for housekeeping and maintenance | Structure + units F1 for **spaces**; **bed management/ADT is HIS** → F4 |
| H4 | Maintenance requests, PPM and AMC for lifts, DG, HVAC, medical gas, biomedical equipment | Helpdesk R2, asset/PPM R3 (BRD section 3 roadmap) → F3 when built |
| H5 | Compliance registers and renewals: CEA registration, fire NOC, BMW authorisation and annual report, PCPNDT registration, AERB licence, lift licence, pollution consents, NABH SHCO evidence | **New context** (F3); no patient data needed for the register itself |
| H6 | Vendor contracts and vendor payments | Vendor directory R2, contracts R3; payments are payables (out of scope) |
| H7 | Notices to staff | Communications F0 (staff as members) |
| H8 | Canteen, pharmacy and shop sub-leases inside the hospital | Units + fee plans F0/F1 (this is the C1 pattern again) |

### 2.4 C8 chains and C6 single doctors

- **Chains** need one login across branches (G-1, ORG multi-property: F0), consistent templates, consolidated
  reporting (RPT, I8). Their pain is clinical (EMR, appointment funnel, inventory), which is out of scope.
- **Single doctors** need onboarding in minutes, WhatsApp-first patient messaging and appointment booking. Every
  one of those is a practice-management job. As **renters** in C1/C2 buildings, they are PropSquare **consumers**:
  they book chambers, pay dues and get receipts in the PWA. That is the right place for them.

---

## 3. Fit matrix

Legend: **F0** fits as-is · **F1** config/template only · **F2** extend an existing context · **F3** new bounded
context · **F4** out of scope, integrate.

### 3.1 Capability fit (all sub-types)

| # | PropSquare capability | Evidence | C1/C2 landlord | C7 facility | C3–C6 clinical | Rationale |
|---|---|---|---|---|---|---|
| 1 | Multi-property tenant, one login | ORG-01..04; `tenancy` schema; G-1 | F0 | F0 | F0 | Chains and multi-centre operators map one-to-one |
| 2 | Org-type templates | `infra/db/migrations/0006_tenancy_reference_data.sql` (2 MVP templates as JSON settings) | F1 | F1 | F1 | New template rows: modules, levels, unit types, heads, categories, terminology (section 6) |
| 3 | Structure 0–6 levels, node kinds | PRP-09..14; `0009_property_registry.sql` kind CHECK (`basement`, `podium`, `residential_floor`, `amenity_floor`, `refuge_floor`, `terrace`, `other`) | F1 | F1/F2 | F1 | `other` works; clinical floor kinds (OPD, OT, ward) would need a CHECK change (F2, small, migration) |
| 4 | Unit types | `unit_type.kind IN ('flat','parking','other')` | F1 | F1 | — | Chamber, office, shop, lab, pharmacy, staff quarter as `other` + name; area, custom attributes (≤10 keys) for equipment notes |
| 5 | Members, occupancy, primary billing contact | MEM-01..09; `0011_residency.sql` occupancy types `owner`, `tenant_occupant`, `family`, `lessee` | F1 | F1 | F4 (patients) | Doctor-tenant = member with `lessee` occupancy; a **firm** (LLP, Pvt Ltd) as the billed party is not modelled: a member is a person (gap CLN-G07) |
| 6 | Amenity catalogue (exclusive/shared, capacity 1–500, status, photos, location node) | AMN-01..03, AMN-13; `packages/domain/bookings/src/amenity.ts` | **F0** | F1 | F1 | Chamber = exclusive amenity; shared waiting lounge rarely needs booking |
| 7 | Slot schedule: weekly windows (≤6 per weekday), slot 15–1440 min step 5, buffer 0–240 | `schedule.ts`, `amenity.ts` l.141–144; `0022_bookings.sql` l.25–26 | F0 | F0 | F2 | Morning/evening sessions fit. 5–10-minute patient slots do not (min 15) |
| 8 | Pricing: free / per slot / per hour / per head; peak and weekend rates; charge head per rule | AMN-04; `pricing.ts`; OQ-208 | **F0** | F0 | F1 | Hourly chamber rates and evening peak premiums fit exactly |
| 9 | Booking deposit (untaxed line, release/deduct with reason) | BKG-12; `deposit.ts`; OQ-11, OQ-220 | F0 per booking; **F2** per licence | — | — | Licence-level security deposits (months of rent) are a Receivables liability, not a booking deposit |
| 10 | Eligibility, limits, defaulter block | AMN-05/06, BR-BKG-06; `Eligibility`, `BookingLimits` in `amenity.ts` | **F0** | — | — | "Only licensed doctors of this building may book", "max 20 h/week", "block if overdue > N days" |
| 11 | Approval mode, cancellation tiers, maintenance closure | AMN-07..09; `policy.ts` | F0 | F0 | F0 | Manager approval for a new doctor's first sessions; tiered refunds |
| 12 | Paid booking saga (hold → order → verified webhook → confirm; else advance credit) | BKG-04, BR-BKG-03, ADR-0006; `paid-hold.ts`, `payment-arrival.ts` | F0 | — | **F4** (wrong payee, 3.3) | Correct for chamber fees paid to the operator |
| 13 | Booking states incl. check-in, no-show, completed | `CLAUDE.md` section 12; `booking-state.ts` | F0 | F0 | F1 | No-show on a chamber session lets the operator still charge (policy) |
| 14 | Reminders 24 h / 2 h configurable | BKG-10; `settings.ts` | F0 | — | F1 | — |
| 15 | Recurring bookings | **BKG-15 R1** | **F2 (pull forward)** | — | — | Session chambers are recurring by nature; without it C2 is not viable |
| 16 | Waitlist, reschedule, QR check-in | BKG-13 (R1), BKG-14 (R1), BKG-16 (R1) | F2 (R1) | — | F2 | Waitlist for popular evening slots |
| 17 | Multi-resource amenities | AMN-12 R1 (N identical resources) | F2 | — | F2 | Covers "4 identical chambers"; does **not** cover a booking that needs room + USG together (CLN-G04) |
| 18 | Charge heads with rate (0–100%) and HSN/SAC | BIL-01; `charge-head.ts` (0 allowed for exempt/nil, OQ-70) | F0 | F0 | F1 | Rent 18% SAC 997212; staff quarter rent may be exempt (residential) |
| 19 | Fee plans: fixed, per area, per unit type; assignment by node/type/unit | BIL-02/03, BR-BIL-02/03 | **F0** | F0 | — | Monthly chamber licence and CAM |
| 20 | Invoice runs, pro-rata, ad-hoc, opening balances, advance credit | BIL-04..14 | F0 | F0 | — | — |
| 21 | Tax on invoices: CGST+SGST split only | `0031_receivables_invoices.sql` l.163–176 (`tax_minor = cgst_minor + sgst_minor`); no recipient GSTIN or place-of-supply column found | **F2** | F2 | — | Corporate tenants (labs, pharmacy chains) need their GSTIN on the invoice; inter-state cases need IGST |
| 22 | Bill of supply for exempt supplies | Not modelled; invoices are tax invoices | F2 | F2 | F4 | Needed if an operator bills exempt items (e.g., residential staff quarters) |
| 23 | TDS deducted by tenant on rent | Not modelled (allocation assumes cash equals settlement) | **F2** | — | — | Corporate tenants deduct TDS on rent and pay net; the invoice must settle with a TDS receivable |
| 24 | Online/offline payments, cheque lifecycle, reversal, receipts, verification token | PAY-01..08, RCT-01..08, ADR-0008 | **F0** | F0 | — | — |
| 25 | Late fee, credit notes, refund to source, auto-debit | BIL-15/16, PAY-13 (R1); PAY-14 (R2) | F2 (R1) | — | — | UPI AutoPay for monthly licences is valued |
| 26 | Metered utilities | BIL-18 R2 | F2 (R2) | F2 | — | Electricity sub-metering is standard in MOBs |
| 27 | Parking inventory and allotment | PRK-01..10 | F0 | F0 | — | Doctor parking allotted per chamber licence |
| 28 | Communications: in-app, email, WhatsApp (Touchbaze) templates, announcements | COM-01..09, COM-15 (I7 in progress) | **F0** | F0 | F4 for patient messaging | Patient messaging moves health-adjacent data; keep out |
| 29 | Reports | RPT-01..08 (I8) | F0 | F0 | — | Occupancy/utilisation of chambers = "amenity utilisation" success metric |
| 30 | Audit log, RLS isolation, crypto-shredding | ADM-01, NFR-08, ADR-0014 | F0 | F0 | — | Health-sector buyers ask for this; it is a selling point |
| 31 | Helpdesk / complaints, visitor management, staff and vendor directory, document store | R2 roadmap (BRD section 3) | F2 (R2) | F2 (R2) | — | Pull visitor management forward for MOBs with patient footfall? (section 10) |
| 32 | Asset & preventive maintenance, vendor contracts | R3 roadmap | F3 (R3) | **F3 (R3)** | — | Biomedical equipment AMC and calibration due dates are key for C7 |
| 33 | Compliance & permit register with renewal reminders | Not in BRD | F3 | **F3** | — | See CLN-G10 |
| 34 | Vendor payments / payables | Excluded ("expense management", BRD section 3) | F4 | F4 | F4 | Tally integration (R2) is the route |
| 35 | Bed management (ADT), EMR, e-prescription, pharmacy, lab LIS, insurance/TPA, ABDM | Not in BRD | F4 | F4 | F4 | HIS/EMR domain |
| 36 | Patient appointments, tokens, OPD queue | Not in BRD | — | F4 | **F4 (recommended)** | See 3.3 |

### 3.2 Deep-dive A — chamber rental on the amenity/booking model

Model: **one exclusive amenity per bookable chamber** (and per piece of bookable shared equipment). The
doctor is a **member** with `lessee` occupancy (permanent chamber holders also have a **unit** for the monthly
licence). Session fees post to Receivables via the booking's charge head (OQ-208).

| Field / mechanism | Where | Chamber rental use | Verdict |
|---|---|---|---|
| `mode = exclusive`, `capacity = 1` | `amenity.ts`; DB `CHECK (mode = 'shared' OR capacity = 1)` | One doctor per chamber per slot | F0 |
| `mode = shared`, capacity 1–500 | same | Shared waiting lounge, shared doctors' lounge or hot desks (rarely booked) | F0 |
| `category` (free text ≤60) | `0022_bookings.sql` l.17 | "Consulting chamber", "Procedure room", "Imaging", "Dental chair", "Meeting room" | F1 |
| `structureNodeId` | AMN-13 | "Chamber 4, 2nd floor, Tower A" | F0 |
| Weekly windows (≤6/day) | `schedule.ts` | Morning OPD 09:00–13:00, evening 17:00–21:00 | F0 |
| `slotMinutes` 15–1440, step 5 | `amenity.ts` l.142 | 60-min hourly; 180/240-min sessions; full day 720 | F0 |
| `bufferMinutes` 0–240 | l.144 | Cleaning between doctors (15 min) | F0 |
| Consecutive slot selection | BKG-01 | Doctor books 3 consecutive hours | F0 |
| Exclusion constraint on `blocked_during` incl. buffers, statuses held/pending/confirmed/checked_in | `0022_bookings.sql` l.175–177; `0026` | No double booking of a chamber under concurrency (BR-BKG-01, E2E-07) | **F0**: the strongest fit |
| Price basis `per_hour` / `per_slot`; peak (weekday window); weekend rate | `pricing.ts` | Evening peak, Sunday rate | F0 |
| `per_head` | same | Not used | — |
| Charge head on price rule (`chargeHeadId`) | OQ-208 | "Chamber usage" head, 18%, SAC 997212 (to confirm with CA) | F0 + CA sign-off |
| Deposit per booking (untaxed) | BKG-12, `deposit.ts` | Small damage deposit for one-off procedure-room use | F0 |
| Licence security deposit (months of rent) | — | Permanent chamber licensee | **F2** (CLN-G06) |
| Eligibility (`occupancyTypes`, `memberOnly`, `blockDefaulters`, `defaulterDays`) | `amenity.ts` `Eligibility` | Only verified doctor-members; defaulters blocked | F0 |
| "Verified doctor" credential (registration no., expiry) | — | Operators must verify an RMP registration before letting a chamber for practice | **F2** (CLN-G08): member attribute + expiry reminder; HPR lookup optional (F4) |
| Limits: advance window, min notice, max active per member, max h/week | `BookingLimits` | Fair-share of evening peaks | F0 |
| Approval mode | AMN-07 | First bookings of a new doctor need manager approval | F0 |
| Cancellation tiers | AMN-08, `policy.ts` | 100% ≥ 24 h, 50% ≥ 4 h, 0% after | F0 |
| Maintenance closure | AMN-09 | Chamber deep-clean or AC repair; affected bookings refunded | F0 |
| Hold (1–60 min) + paid saga | BKG-04, ADR-0006 | Doctor pays online when booking ad hoc | F0 |
| Staff booking with "add to next invoice" | BKG-06; `booking-staff-payment.ts` | Reception books for a doctor on the phone | F0 |
| **Consumer booking billed monthly (credit terms)** | — | Regular doctors are not asked to pay per session; usage is invoiced monthly | **F2** (CLN-G02): a per-amenity or per-member "bill to account" payment option, rolled up by the invoice run |
| Recurring series ("every Mon/Wed/Fri 17–20 for 3 months") | BKG-15 **R1** | The defining C2 pattern | **F2, pull forward** (CLN-G01) |
| Waitlist | BKG-14 R1 | Popular evening slots | F2 (R1) |
| Reschedule with price difference | BKG-13 R1 | Doctor moves a session | F2 (R1) |
| Check-in / no-show / completed | BKG-11 | Reception marks attendance; no-show still billed per policy | F0 |
| Room + equipment together (chamber + USG 30 min) | — (AMN-12 is N identical resources) | Composite booking, all-or-nothing | **F2** (CLN-G04): a booking group that inserts N bookings atomically in one Bookings transaction (allowed: same context) |
| Daily "who is where" board for the front desk and lobby screen | BKG-09 staff calendar | Patients find their doctor | F2 small (CLN-G12): public read of today's bookings showing only the display name the doctor consents to |

**Assessment.** Chamber rental is a **strong fit**. The non-negotiables hold: integer paise, the database exclusion
constraint, gateway truth, gapless receipts. Two R1 items, recurring bookings and waitlist, and one new
payment option, monthly bill-to-account, turn the fit from "demo" into "operable".

### 3.3 Deep-dive B — patient appointments on the same engine

Hypothetical mapping: doctor's OPD = amenity; patient = member; appointment = booking; fee = paid booking.

| Need | Engine today | Mapping quality | Notes |
|---|---|---|---|
| Doctor as the scheduled resource | An amenity is a **place/facility** (`Amenity` has location, photos, structure node) | Poor (semantic abuse) | Provider-as-resource and room assignment are separate concepts. A doctor works in different rooms on different days |
| Slot capacity (N patients per 30-min block) | `shared` mode with capacity | Works | Over-capacity prevented by per-amenity lock + sum check (BR-BKG-02) |
| 5–10-min slots | min 15 min | Gap | F2 to relax; harmless |
| Tokens and live queue (walk-ins, priority, "now serving 14") | None | Missing | A queue is a different aggregate: ordered, intra-day, mutable position. F3 if ever built |
| Walk-in registration in seconds | Member creation needs invitation or join request with approval (MEM, IAM OTP) | Poor | Patients are not "members of a property" |
| No-show tracking | `no_show` state | Works | — |
| Consultation fee pre-payment via Razorpay | Paid saga; **payee = the property's collecting entity** (PAY-08, RWA-01: one per property, changes take effect next day) | **Breaks in C1/C2** | In an MOB the fee belongs to the **doctor**, not the building. Settling it to the operator and passing it on makes the operator (or PropSquare) a collector of third-party funds. That touches payment-aggregator rules (BRD Q-13 launch gate) and the "never hold customer funds" promise (BRD section 2) |
| Fee receipt | RCT gapless receipt per property series, GST fields | Wrong document | Consultations are exempt health care (Notification 12/2017-CT(Rate), entry 74); a **bill of supply** and the doctor's own series are needed, not the building's tax-invoice series |
| Cancellation/refund tiers | Works | Works | — |
| Reminders | Works | Works, but the content is health-adjacent ("your appointment with Dr X, Gynaecology") | Under DPDP this is personal data whose disclosure reveals health context (section 5) |
| Clinical notes, vitals, prescriptions | None, and must stay none | — | Hard line: clinical data must never enter PropSquare schemas |
| ABHA scan-and-share token at the OPD counter | None | — | Done by ABDM-integrated HMIS/practice systems (section 7) |
| Doctor's own patient list, follow-ups, referral | None | — | Practice management |

**Assessment.** Basic "book a slot with a doctor" could be demoed with configuration. A real product would
need a provider resource, queue tokens, walk-in identities without membership, a per-doctor collecting entity,
bills of supply and health-data consent. That is a new product, practice management, competing with well-funded
incumbents (section 9). **Recommendation: F4.** Expose chamber bookings through the public API (R3 public API and
webhooks) so a doctor's practice-management system can read "my sessions this week". Keep patients out of
PropSquare.

If the owner still wants a minimal **"facility visit slot"** feature (e.g., a diagnostic centre selling
"USG slot 10:30"), treat it as **F3 "Visits" context** behind a flag, with these guardrails: no clinical fields;
visit purpose taken from a configured list, never free text; payee is the clinical establishment as its own
collecting entity, in its own **property**; bill of supply; DPDP notice and consent record (gap G3 in doc 04).

---

## 4. Gap register

Severity: **H** blocks the wedge · **M** needed for a credible pilot · **L** nice to have.
Effort: S ≤ 1 slice · M 2–3 slices · L an iteration · XL more than one iteration.

| ID | Gap | Verdict | Sev | Effort | Overlap R1–R3 | Dependencies |
|---|---|---|---|---|---|---|
| CLN-G01 | **Recurring booking series** (weekly pattern, end date or count, per-occurrence conflict report, series cancel) | F2 Bookings | H | M | BKG-15 (R1) | Exclusion constraint per occurrence; cancellation tiers per occurrence |
| CLN-G02 | **Bill-to-account payment option** for consumer bookings (credit terms; usage rolled into the next invoice run; defaulter block as the credit control) | F2 Bookings + Receivables | H | M | Extends BKG-06 | Outbox event `booking.confirmed` → Receivables usage line; BR-BIL-01 idempotency per booking |
| CLN-G03 | **GST document completeness**: recipient GSTIN and legal name on invoice, place of supply, IGST split, bill of supply / invoice-cum-bill of supply for exempt lines | F2 Receivables | H | M | none (LG-05 tax sign-off) | Migration on `invoice_line` CHECK (`tax_minor = cgst + sgst`) → expand with `igst_minor`; CA sign-off |
| CLN-G04 | **Composite booking** (chamber + equipment, all-or-nothing) | F2 Bookings | M | M | AMN-12 (R1) adjacent, not identical | Single Bookings transaction; lock order across amenities (ascending id) |
| CLN-G05 | **TDS on rent**: allocate a payment plus a TDS-deducted amount against an invoice; track TDS receivable until the certificate (Form 16A) is received | F2 Receivables | M | M | none | Ledger entry type; reconciliation BR-MNY-04 must include TDS; CA input on current threshold (verify under the Income-tax Act 2025 that replaced the 1961 Act) |
| CLN-G06 | **Licence security deposit** at account level (receive, hold as liability, adjust or refund at exit) | F2 Receivables | M | M | Credit notes / refunds (R1) | Distinct from BKG-12 booking deposit and from advance credit (must not auto-apply to invoices, BR-BIL-05) |
| CLN-G07 | **Organisation as billable party** (LLP / Pvt Ltd clinic, lab, pharmacy chain) with authorised members | F2 Residency + Receivables | M | M | Commercial Building template (R1) needs the same | Billable account kinds; DPDP minimisation |
| CLN-G08 | **Professional credential on member** (medical council registration number, council, validity) with expiry reminder; optional HPR verification | F2 Residency (+ F4 HPR) | M | S | none | Communications rule; no clinical data |
| CLN-G09 | **Metered utilities** (sub-meter readings import, slab or flat rate) | F2 Receivables | M | L | BIL-18 (R2) | Reading import with idempotency |
| CLN-G10 | **Compliance & permit register**: permit type, authority, number, issue/expiry, document, renewal workflow, reminders, evidence export (CEA, fire NOC, BMW authorisation + Form IV annual report due, PCPNDT registration, AERB licence, lift licence, pollution consents, NABH SHCO) | F3 new context ("compliance") | H for C7, L for C1 | L | Document store (R2), asset/PPM (R3) | Communications (reminders), audit; likely shared with other tracks (schools, large hospitals) |
| CLN-G11 | **Asset & PPM** incl. biomedical equipment AMC/CMC, calibration, QA (AERB) due dates | F3 (R3 context) | M for C7 | XL | R3 asset and preventive maintenance | Helpdesk (R2) |
| CLN-G12 | **Today board**: read-only public or lobby display of "Dr X — Chamber 4 — 17:00–20:00" with per-doctor opt-in | F2 Bookings (+ presentation) | L | S | QR check-in (R1) | DPDP: doctor's consent to public display; no patient data |
| CLN-G13 | **Slot granularity below 15 min** (5/10 min) for equipment slots | F2 Bookings (migration on CHECK) | L | S | — | Availability grid performance |
| CLN-G14 | **Node kinds for clinical spaces** (OPD, OT, ward, ICU, lab, pharmacy, imaging) or kind registry as data | F2 Registry (CHECK change) | L | S | — | Config-as-data principle (`CLAUDE.md` §1.12) suggests a data table instead of a CHECK list |
| CLN-G15 | **Visitor / patient-footfall management** for MOB lobbies (count, pass, parking) without storing health context | F2/F3 | L | L | R2 visitor management | DPDP |
| CLN-G16 | **Vendor contracts and payables** (BMW collector, housekeeping, security, AMC) | F4 → Tally/Zoho (R2) | M for C7 | — | R2 export, R3 vendor contracts | — |
| CLN-G17 | **Patient appointments, tokens, queue** | F4 (or F3 "Visits" if the owner insists, with the 3.3 guardrails) | — | XL | none | Per-doctor collecting entity, bill of supply, DPDP consent |
| CLN-G18 | **Consent record** entity (DPDP) | F2 Identity/Residency | M | M | Doc 04 gap G3 | LG-04 legal review |
| CLN-G19 | **Revenue share / settlement to visiting doctors** (operator collects patient fees, pays doctors) | F4 | — | — | — | Payables and payment-aggregation regulation; never build in Receivables |
| CLN-G20 | **Small-tenant onboarding** (self-serve signup, a 1-property plan, template-driven wizard in minutes) | F2 Tenancy | M | M | R2 tenant subscription billing | Plan limits (`tenancy.plan`); Q-02 pricing |

---

## 5. Regulatory and compliance impacts on design

| Regime | What it says (summary) | Design impact for PropSquare | Source |
|---|---|---|---|
| **GST: health care exemption** | Health care services by a clinical establishment, an authorised medical practitioner or para-medics are exempt (Notification 12/2017-Central Tax (Rate), Sl. 74, SAC 9993). A clinical establishment includes hospitals, nursing homes, clinics and similar institutions | Patient-fee billing is exempt and needs a bill of supply, not a tax invoice. Another reason patient billing stays out (CLN-G17). Exempt clinics also cannot take input tax credit on rent, so they will not push hard for GSTIN on invoices. Labs and pharmacies (taxable) will (CLN-G03) | [GST Council — 12/2017-Central Tax (Rate)](https://gstcouncil.gov.in/node/4433); [Consolidated 12/2017 exemption text](https://gstcouncil.gov.in/sites/default/files/2024-02/12-exemption_cgst-01.04.2019-revised.pdf); [TaxGuru — GST applicability on healthcare services](https://taxguru.in/goods-and-service-tax/gst-applicability-healthcare-services.html) |
| **GST: renting to doctors** | Renting commercial premises is taxable (18% under the real-estate services entry) even when the tenant's own services are exempt. Only residential renting is exempt (12/2017 Sl. 12). An advance ruling (Karnataka, Tathagat Heart Care Centre) held renting to a medical tenant taxable | Chamber licence and session fees use an 18% charge head by default (accountant editable, Q-07). Staff quarters let for residence may be exempt (0% head, bill of supply). Template defaults need CA sign-off (LG-05) | [Karnataka AAR order — Tathagat Heart Care Centre](https://gstcouncil.gov.in/sites/default/files/AAR/04-tathagat_heartcare_centre-aar-order.pdf); [Karnataka AAAR appeal 01/2018](https://www.patronaccounting.com/case-laws/aaar/tathagat-heart-care-centre-llp-kar-aaar-appeal-01-2018-dated-05-09-2018); [CBIC Circular 32/06/2018-GST](https://gstcouncil.gov.in/sites/default/files/2024-06/circularno-32-cgst.pdf) |
| **Clinical Establishments (Registration and Regulation) Act 2010** and the Central Rules 2012 | Registration of clinical establishments in adopting States/UTs (the MoHFW portal lists 19 States/UTs; others have their own Acts, e.g., Karnataka, Maharashtra, Delhi nursing-home law). Section 22 provides for renewal. Rule 9 requires displaying rates for services and maintaining EMR/EHR as specified | The **clinic** (doctor-tenant) holds the registration, not the MOB landlord. A landlord may want to record a tenant's registration and expiry before letting (CLN-G08, CLN-G10). PropSquare must not become the clinic's EMR. A rate display for the clinic's services is the clinic's job | [MoHFW — Clinical Establishments Act portal](https://clinicalestablishments.mohfw.gov.in/en/about-us); [India Code — Act 23 of 2010](https://www.indiacode.nic.in/handle/123456789/2048); [Clinical Establishments (Central Government) Rules 2012](https://www.latestlaws.com/mobile/app/bare-acts/65367); [NCCE 16th meeting minutes (rate-display and pricing debate)](https://clinicalestablishments.mohfw.gov.in/sites/default/files/2025-12/Minutes_of_16th_meeting%20%281%29.pdf) |
| **Bio-Medical Waste Management Rules 2016** (amended 2018–19) | Every occupier generating BMW needs authorisation from the State PCB regardless of quantity. Annual report in Form IV (state boards cite 30 June). Accident reporting in Form I. Records kept for five years | Compliance register entries with due dates (CLN-G10). The MOB landlord typically runs the building's common collection contract with a CBWTF (a vendor, CLN-G16). Tenant clinics hold their own authorisation | [CPCB — Bio-medical waste](https://cpcb.nic.in/bio-medical/); [Odisha SPCB — BMW annual report format](https://ospcboard.odisha.gov.in/wp-content/uploads/2017/03/Annual-Report-Format-BMW.pdf); [Punjab PCB — Form IV](https://ppcb.punjab.gov.in/media/documents/Form_IV_BMW.pdf) |
| **PCPNDT Act 1994** | Ultrasound machines and the premises using them must be registered. Form F for every pregnant patient, kept on site (guidance cites two years) | **Shared USG as a bookable amenity is risky.** Registration attaches to the premises and the machine. A visiting sonologist using the operator's USG must be on that registration. PropSquare may book the room and machine, but must never hold Form F or patient data. The register (registration number, validity, authorised operators) fits CLN-G10. **Configuration guard:** amenities tagged `pcpndt_regulated` would need eligibility restricted to listed operators (CLN-G08) | [Thieme — PCPNDT guidance (Indian J Radiol Imaging)](https://thieme-connect.com/products/ejournals/pdf/10.4103/0971-3026.101102.pdf); [LawBhoomi — records under PCPNDT](https://lawbhoomi.com/what-records-must-an-ultrasound-clinic-maintain-under-the-pcpndt-act/); [Delhi PCPNDT circulars](https://pcpndt.delhi.gov.in/orders-and-circulars) |
| **AERB (Atomic Energy (Radiation Protection) Rules 2004)** | Diagnostic X-ray users must hold an operating licence/registration through eLORA, declare equipment, and keep QA current | X-ray rooms as bookable amenities only with a licensed institution as the operator. Licence and QA due dates belong in CLN-G10/G11 | [AERB — e-LORA diagnostic radiology guidelines](https://aerb.gov.in/images/PDF/DiagnosticRadiology/e-LORA-Diagnostic-Radiology-Guidelines.pdf); [AERB — diagnostic radiology guide](https://aerb.gov.in/images/PDF/DiagnosticRadiology/drg2021.pdf) |
| **NABH SHCO / Entry-level** | SHCO programme for hospitals, nursing homes and day-care centres with ≤ 50 sanctioned beds. Entry-level standards are about a quarter of the full set and focus on patient safety. Facility management and safety (fire, utilities, equipment maintenance) are part of the standards | A credible **evidence pack** for the FMS chapter: PPM logs, fire drills, licence register, equipment maintenance. A natural export from CLN-G10/G11. Not a PropSquare certification claim | [NABH — SHCO accreditation programme](https://nabh.co/programmes/small-healthcare-organisation-shco-accreditation-programme/); [NABH — Entry-level SHCO](https://portal.nabh.co/SHCO-EntryLevel.aspx); [NABH SHCO Standards 3rd Edition (PDF)](https://testing.nabh.co/wp-content/uploads/2025/07/SHCO-Standards-3rd-Edition.pdf) |
| **DPDP Act 2023 and DPDP Rules 2025** | Rules notified 13/14 Nov 2025, phased: consent-manager registration after one year (14 Nov 2026), most obligations (notice, security, breach, children) after 18 months (~13–14 May 2027). The Rules exempt clinical establishments and healthcare professionals from the verifiable-parental-consent and children-processing restrictions, but only to the extent necessary to provide health services | (1) In the recommended scope PropSquare processes **doctor-tenants' and staff** data only, with no health data. The existing posture (crypto-shredding, minimised documents) holds. (2) If patient appointments were built, PropSquare would be a **processor** for each clinic, and the **operator** might be a fiduciary. The healthcare child exemption belongs to the clinical establishment, not to an MOB landlord. Notices, consent records (CLN-G18) and breach procedure (doc 04 §2) become launch blockers. (3) Appointment reminders and a "today board" can reveal health context: minimise | [PIB backgrounder — DPDP Rules 2025](https://pib.gov.in/PressReleasePage.aspx?PRID=2190655); [YourStory — DPDP Rules rollout over 18 months](https://yourstory.com/2025/11/digital-personal-data-protection-dpdp-rules-2025-rollout-over-18-months); [Storyboard18 — DPDP exemptions for healthcare and childcare](https://www.storyboard18.com/digital/dpdp-rules-carve-out-key-exemptions-for-healthcare-providers-schools-and-childcare-services-processing-childrens-data-84208.htm); [DSCI — Insight brief on DPDP Rules](https://www.dsci.in/files/content/knowledge-centre/2025/Insight-Brief-on-DPDP-Rules.pdf) |
| **ABDM (ABHA, HFR, HPR, Scan & Share)** | Scan-and-share: the patient scans the facility QR, shares the ABHA profile and gets an OPD token (launched Oct 2022; thousands of facilities). HFR and HPR are national registries of facilities and professionals | Strengthens the F4 call: OPD queues are being standardised on ABDM-integrated HMIS. PropSquare could optionally store a tenant clinic's **HFR id** and a doctor's **HPR id** as credentials (CLN-G08), with no ABDM integration in scope | [ABDM — Scan and Share onboarding manual](https://abdm.gov.in/strapicms/uploads/ABDM_Scan_and_Share_Onboarding_Manual_18_01_2023_1_0600fe7747.pdf); [PIB — Scan & Share token milestones](https://www.pib.gov.in/PressReleasePage.aspx?PRID=2040877); [MoHFW — ABHA-based scans in OPDs](https://mohfw.gov.in/press-info/7554) |
| **Telemedicine Practice Guidelines 2020** (boundary only) | Issued 25 Mar 2020 by the Board of Governors (superseding MCI), applying to registered medical practitioners; later folded into NMC conduct rules | Boundary: no consultation, video or prescription features. Booking a teleconsult room (a physical chamber) is fine | [MoHFW — Telemedicine Practice Guidelines (PDF)](https://covid19dashboard.mohfw.gov.in/pdf/Telemedicine.pdf) |
| **Income tax: TDS on rent** (to verify) | Corporate tenants deduct TDS on rent above a threshold and remit it; the landlord gets a certificate. Thresholds and section numbers changed in 2025–26 (the Income-tax Act 2025 replaced the 1961 Act from 1 April 2026) | CLN-G05. The ledger must let an invoice be fully settled by cash + TDS receivable, and reconciliation (BR-MNY-04) must account for it | Not web-verified in this track; CA to confirm |

---

## 6. Proposed org-type templates

Shape follows `infra/db/migrations/0006_tenancy_reference_data.sql`. Tax rates are **defaults the accountant
edits** (Q-07, LG-05). SAC codes are suggestions for CA review. Rows marked † depend on a gap in section 4.

### 6.1 `MEDICAL_OFFICE_BUILDING` — "Medical Office Building / Chamber Rental"

| Setting | Value |
|---|---|
| Release | Proposed after R1 (needs CLN-G01, G02, G03; the Commercial Building template is R1) |
| `modules` | `structure`, `parking`, `members`, `amenities`, `booking`, `billing`, `communications`, `reports` (+ `compliance`† CLN-G10) |
| `hasUnits` / `billingBasis` | `true` / `per_unit` (monthly licensees) **and** per-member booking charges (session users) |
| `structureLevels` | `["Block", "Floor"]` (e.g., Block A, floors B2–8) |
| Node kinds | `basement`, `podium`, `other` today; `opd_floor`, `diagnostic_floor`, `retail_floor`† (CLN-G14) |
| `unitTypes` | `Chamber`, `Clinic suite`, `Lab`, `Pharmacy`, `Retail`, `Parking` (kind `other` / `parking`) |
| `defaultChargeHeads` | `Chamber licence fee` 18% (SAC 997212); `Session usage` 18% (997212); `CAM` 18%; `Electricity` (CA to rule: pass-through at actuals vs bundled); `Water` 0%/18% per CA; `Parking` 18%; `Equipment usage` 18%; `Security deposit`† (liability, not revenue, CLN-G06); `Late fee`† (R1) |
| `amenityCategories` | `Consulting chamber`, `Procedure room`, `Imaging (USG/X-ray)`, `Dental chair`, `Physio bay`, `Meeting/CME room`, `Doctors' lounge` |
| Booking defaults | Chamber: exclusive, slot 60, buffer 15, windows 08:00–13:00 and 16:00–22:00, `per_hour`, peak 17:00–21:00, approval `staff_approval` for first booking (setting), cancellation 100% ≥ 24 h / 50% ≥ 4 h / 0%, `blockDefaulters = true` (7 days), `memberOnly = true`, occupancy `lessee` |
| `terminology` | unit → "Chamber", units → "Chambers", member → "Doctor", members → "Doctors & tenants", resident → "Licensee", amenity → "Bookable room", maintenance → "Licence fee", `structure.tower` → "Block" |
| Roles | Standard six; front desk = "Chamber reception" |
| `notificationTypes` | MVP list + `booking_series_created`†, `credential_expiring`† (CLN-G08), `permit_expiring`† (CLN-G10) |
| Explicitly **off** | Patient appointments, patient messaging, revenue share, clinical fields |

### 6.2 `CLINIC_NURSING_HOME` — "Clinic / Nursing Home (facility)"

| Setting | Value |
|---|---|
| Release | Facility-only template; valuable once R2 helpdesk/vendor directory and the compliance context exist |
| `modules` | `structure`, `parking`, `members`, `amenities`, `booking`, `billing`, `communications`, `reports`, `compliance`†, `helpdesk` (R2), `assets` (R3) |
| `hasUnits` / `billingBasis` | `true` / `per_unit` (staff quarters, sub-leased shops: pharmacy, canteen, ATM) |
| `structureLevels` | `["Block", "Floor", "Wing"]` |
| `unitTypes` | `Staff quarter`, `Hostel room`, `Retail (pharmacy/canteen)`, `Parking`. **Not** beds or wards (those are spaces for maintenance location only, kind `other`, never billed) |
| `defaultChargeHeads` | `Quarter licence fee` 0% (residential, exempt; bill of supply† CLN-G03); `Quarter utilities` per CA; `Shop rent` 18%; `CAM` 18%; `Parking` 18% |
| `amenityCategories` | `Conference / CME hall`, `Seminar room`, `Doctors' lounge`, `Guest room (attendant stay)`, `Vehicle (ambulance garage slot)` (internal staff bookings) |
| `terminology` | member → "Staff / Licensee", unit → "Quarter", amenity → "Facility", maintenance → "Licence fee" |
| Roles | Standard six; property manager = "Administrator"; an "Facility in-charge" maps to `PROPERTY_MANAGER` until custom roles (R2) |
| Compliance register seed† | Clinical establishment registration (state Act); fire NOC; BMW authorisation + Form IV annual report (30 June, per state board); PCPNDT registration (if USG); AERB licence per X-ray unit + QA; lift licence; DG/pollution consent (CTE/CTO); pharmacy drug licence (tenant); NABH SHCO (if pursued) |
| Explicitly **off** | ADT/beds, patient billing, pharmacy stock, EMR |

---

## 7. Integration map

| System | Direction | What crosses | Mechanism | When |
|---|---|---|---|---|
| Practice management / EMR (Practo Ray, Docon, Eka Care, HealthPlix, HealthRay, etc.) | PropSquare → PMS (read) | A doctor's chamber sessions (room, start, end) so the PMS can open appointment slots; never patient data back | Public API + webhooks (R3); today: the doctor's iCal-style feed would be a new read endpoint (S) | After R1 recurring bookings |
| ABDM (HFR/HPR) | PropSquare ← registry (optional) | Verify a doctor's HPR id or a clinic's HFR id at onboarding | Adapter in Residency infrastructure; no ABHA, no health records | Optional, later |
| Razorpay | Existing | Chamber fees to the **operator's** collecting entity (PAY-08) | Built (I5–I6) | Now |
| Tally / Zoho Books | PropSquare → accounting | Invoices, receipts, TDS receivable, deposits | R2 accounting export | R2 |
| WhatsApp (Touchbaze, COM-15) | PropSquare → doctors | Invoices, receipts, session reminders, building notices; never patient messages | Built/in progress (I7) | Now |
| CBWTF / pollution board portals | Manual | Authorisation and annual report dates | Compliance register reminders (CLN-G10) | With the compliance context |
| Access control / lobby displays | PropSquare → device | "Today board", door access per session | R3 access-control/IoT | R3 |

---

## 8. Design-breaking risks versus `CLAUDE.md` non-negotiables

| # | Risk | Non-negotiable at stake | Mitigation |
|---|---|---|---|
| R-C1 | Patient fees collected through the MOB's collecting entity on behalf of doctors | §1.9 payment truth / BRD "never holds customer funds" (section 2), PAY-08, Q-13 | Never route third-party patient fees. If "Visits" (F3) is ever built, each clinic is its **own property and collecting entity** with its own merchant account |
| R-C2 | Clinical data creeping into amenity `rulesText`, booking notes or custom attributes ("patient name, complaint") | §10 "No PII in logs", DPDP, BRD scope | No free-text booking purpose for clinical categories; a configured purpose list; content guidance in the template; DPDP review |
| R-C3 | Bill of supply / IGST added by special-casing one org type | §1.12 configuration is data; §1.7 gapless numbering | Document type is a **property of the charge head/series**, chosen by data; bills of supply get their own `number_series` code under the same row-lock rule (BR-MNY-05) |
| R-C4 | Recurring series inserted outside the exclusion constraint (pre-checking in code only) | §1.10 no double bookings proven in the database | Each occurrence is a normal booking row; the series insert runs in one transaction and reports per-occurrence conflicts (409 `BOOKING_SLOT_TAKEN` details) |
| R-C5 | Composite room + equipment booking implemented as a cross-context call | §5 one schema per transaction | Both resources are Bookings amenities, so one Bookings transaction; lock amenities in ascending id order |
| R-C6 | Bill-to-account usage leaking into Receivables as a dual write | §1.11 no dual writes | `bookings.booking.confirmed.v<n>` outbox event; Receivables consumer creates the usage line idempotently (inbox) |
| R-C7 | TDS settled by editing an invoice amount | §1.6 append-only ledger, BR-MNY-04 | TDS as its own allocation and ledger entry kind; reconciliation includes it |
| R-C8 | Per-org code branches for "medical" (e.g., `if template == MOB`) | §1.12 | Every behaviour behind settings or flags; the template only seeds data |
| R-C9 | Sequential receipt numbers shown on a lobby board or in patient-facing flows | §1.8 identifier rule | Today board shows display name, chamber and time only |
| R-C10 | Scope creep from MOB into practice management | §1.1 BRD-driven, out-of-scope rule | Record CLN-G17 as out of scope; integrate through the API |
| R-C11 | Regulated equipment (USG/X-ray) booked by an ineligible user | Not a CLAUDE.md rule; a legal risk (PCPNDT/AERB) for the operator | Eligibility list per amenity (CLN-G08); operator retains responsibility; terms of use |

None of the chamber-rental gaps breaks a non-negotiable. Patient appointments do, through R-C1 and R-C2,
unless they are built as a separate context with separate payees.

---

## 9. Market and commercial notes

- **Segment reality.** Medical coworking exists in India but is still young. Aartas CliniShare (Delhi) rents
  consultation rooms by the hour with a shared waiting lounge and support staff. Noida operators advertise fitted
  OPD chambers on flexible terms. Classified listings for chambers in medical markets are common. No public
  per-hour benchmark was found; generic coworking rooms list from about INR 450/hour (Regus). Sources:
  [YourStory — Aartas CliniShare](https://yourstory.com/2021/08/delhi-based-medical-coworking-startup-aartas-clinishare-doctors/amp);
  [MobiHealthNews — Aartas medical co-working space](https://www.mobihealthnews.com/news/apac/mobile-health-platform-aartas-opens-medical-co-working-space-new-delhi);
  [NextGen Polyclinic (Noida)](https://cliniconrentnoida.odoo.com/);
  [Habilite Clinics — chamber for rent, Lajpat Nagar](https://www.habiliteclinics.com/post/chamber-for-rent-in-lajpat-nagar-south-delhi);
  [Regus India meeting rooms](https://www.regus.com/en-us/india/meeting-rooms).
- **Business-model fork the owner must know about.** Some "clinic-share" operators are **clinical
  establishments themselves**: they bill patients and pay doctors a share, so their revenue is exempt. Others are
  **landlords** that bill doctors a taxable fee. PropSquare serves the second model only.
- **Competition on the clinical side is dense and cheap.** Practo Ray (queue management), Eka Care, HealthPlix,
  Docon, HealthRay and many small tools offer appointments, tokens and WhatsApp prescriptions, from free tiers to
  roughly INR 700–1,300/month (Salesmask), with Connect2Clinic listed from INR 6,000. Sources:
  [Techjockey — Practo Ray](https://www.techjockey.com/detail/practo-ray);
  [Techjockey — Connect2Clinic](https://www.techjockey.com/detail/connect2clinic);
  [SoftwareSuggest — Salesmask Clinic](https://www.softwaresuggest.com/salesmask-clinic);
  [HealthRay pricing](https://healthray.com/pricing/);
  [Capterra — MedPrax OPD](https://www.capterra.in/software/1327366/MedPrax-OPD).
  Competing there means a price war against funded incumbents with ABDM integration. Do not enter.
- **The landlord side is under-served.** Clinical tools do not do CAM, gapless rent receipts, deposits, defaulter
  blocks, parking allotment or building notices. Generic property tools do not do hourly chamber booking with a
  database-proven no-double-booking guarantee. That intersection is PropSquare's.
- **Pricing fit.** The per-unit tier model (BRD Business model, Q-02) suits MOBs: chambers = units. For C2
  session-based operators, a **per-bookable-room** metric is fairer (30 rooms × many doctors). Messaging metering
  (BR-COM-06) fits. Single doctors (C6) are not a paying tenant segment. They are **consumers** inside their
  landlord's tenant, which costs nothing to onboard.
- **Recommended wedge.** (1) **C2 chamber-rental operators and C1 MOBs** in metros, with the
  `MEDICAL_OFFICE_BUILDING` template, after R1 recurring bookings plus CLN-G02 and CLN-G03. Pitch: "Hourly chamber
  booking with zero double bookings, monthly licence and CAM billing, UPI collection, instant receipts on
  WhatsApp." (2) **Hospital-owned MOBs and nursing homes with sub-let pharmacy, canteen and staff quarters**, as
  a second step once the compliance register exists. (3) Patient appointments: **no**, integrate instead.

---

## 10. Open questions for business

| # | Question | Why it matters |
|---|---|---|
| CQ-1 | Is the medical vertical a landlord-only play (C1/C2, C7 facility), or does the owner want any patient-facing feature? | Decides F4 vs F3 for CLN-G17 and the whole DPDP posture |
| CQ-2 | Should **recurring bookings (BKG-15)** and **waitlist (BKG-14)** move from R1 into the first medical release, ahead of native mobile? | C2 is not operable without them |
| CQ-3 | Session users: pay per booking online, or monthly on account (CLN-G02)? What credit limit and defaulter policy? | Payment option and credit control design |
| CQ-4 | Which tax treatments must the template ship with (chamber rent 18%, electricity pass-through, residential staff quarters exempt, bills of supply)? CA to sign off (LG-05) | CLN-G03 scope |
| CQ-5 | Are corporate tenants (labs, pharmacy chains) expected in the pilot? If yes: recipient GSTIN, IGST and TDS (CLN-G03, G05, G07) are pilot blockers | Order of gap work |
| CQ-6 | Does the operator need to verify doctors' medical-council registration before letting a chamber? Record HPR id? | CLN-G08 |
| CQ-7 | Should shared regulated equipment (USG, X-ray) be bookable by visiting doctors at all, given PCPNDT/AERB registration attaches to premises and operators? | Legal exposure of the customer; eligibility design |
| CQ-8 | Is a **compliance & permit register** a cross-vertical platform context (schools, hospitals, malls)? If so, which track owns its definition? | CLN-G10 is likely shared with tracks A, B, D |
| CQ-9 | Will a lobby "today board" be offered, and do doctors consent to being shown? | CLN-G12, DPDP |
| CQ-10 | Pricing metric for C2 (per room vs per unit vs per active doctor)? Is a 1-property self-serve plan wanted (CLN-G20)? | Q-02 |
| CQ-11 | Target geography for the pilot (which State's clinical-establishment law applies)? | Seed of the compliance register |
| CQ-12 | Should hospital **beds and wards** appear in Structure at all (as maintenance locations only), or stay entirely in the hospital's HIS? | Avoid confusing units (billable) with beds |
