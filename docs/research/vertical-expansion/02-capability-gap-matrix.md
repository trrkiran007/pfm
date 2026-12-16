# Capability gap matrix

2026-12-13 · descriptive, non-binding · generated from the gap registers in `tracks/B`–`E`. The same rows are in
[02-capability-gap-matrix.csv](02-capability-gap-matrix.csv) for import into a backlog tool.

**How to read it.** Every one of the 101 vertical gaps is mapped to one platform capability theme
(CAP-01..18, defined in [01-consolidated-report.md §6](01-consolidated-report.md#6-cross-cutting-capability-themes)).
A cell shows the highest normalised severity for that vertical and the gaps behind it.

**Normalisation.** The tracks used different scales. Severity is normalised to High (blocker / critical / H),
Medium (major / high-but-workaround / M) and Low; the raw value is kept. Effort is **not** normalised:
Track B and C measure in slices and iterations, D and E in weeks. Re-estimate at backlog refinement. Track A's
hard-coded assumptions (H1–H28) are mapped to themes in the consolidated report §7, not repeated here.

Note on D's "High" (blocks mid-size schools): normalised as High. D's "Critical" is also High.

## Pivot: themes × verticals

| Theme | Name | Hospital (large) | Clinic / MOB | School K-12 | Higher ed / hostel | Gaps |
|---|---|---|---|---|---|---|
| CAP-01 | Templates and vocabularies as data | Medium (HOSL-G01, HOSL-G02, HOSL-G28) | Low (CLN-G14) | — | High (HED-G01, HED-G02) | 6 |
| CAP-02 | Person model: dependents and relationships | — | Medium (CLN-G08) | High (SCH-G03) | High (HED-G03, HED-G04) | 4 |
| CAP-03 | Consent and children's data (DPDP) | Medium (HOSL-G30) | Medium (CLN-G18) | High (SCH-G10) | High (HED-G21) | 4 |
| CAP-04 | Payer model | — | Medium (CLN-G07) | High (SCH-G04, SCH-G05, SCH-G14, SCH-G25) | Medium (HED-G09, HED-G19) | 7 |
| CAP-05 | Billing calendar | — | — | High (SCH-G01, SCH-G02, SCH-G07, SCH-G16, SCH-G23) | High (HED-G06, HED-G07, HED-G08) | 8 |
| CAP-06 | Rating bases | Medium (HOSL-G03, HOSL-G04) | Medium (CLN-G09) | Medium (SCH-G17) | Medium (HED-G14) | 5 |
| CAP-07 | Adjustments | — | — | High (SCH-G06, SCH-G08, SCH-G11) | Medium (HED-G10) | 4 |
| CAP-08 | Deposits, refunds and money-out | — | Medium (CLN-G06) | Medium (SCH-G13) | High (HED-G11, HED-G12, HED-G13) | 5 |
| CAP-09 | Tax and document completeness | Medium (HOSL-G07) | High (CLN-G03, CLN-G05) | Medium (SCH-G12) | — | 4 |
| CAP-10 | Multiple collecting entities | Medium (HOSL-G06) | — | — | — | 1 |
| CAP-11 | Lease and licence agreements | Medium (HOSL-G05) | — | — | Medium (HED-G26) | 2 |
| CAP-12 | Booking extensions | Medium (HOSL-G08, HOSL-G09, HOSL-G29) | High (CLN-G01, CLN-G02, CLN-G04, CLN-G12, CLN-G13) | Medium (SCH-G09) | Medium (HED-G17, HED-G18, HED-G20) | 12 |
| CAP-13 | Allocation engine | Medium (HOSL-G10) | — | — | High (HED-G05) | 2 |
| CAP-14 | Roles and access | High (HOSL-G12, HOSL-G13) | — | Low (SCH-G18) | Medium (HED-G15) | 4 |
| CAP-15 | Integration platform | Medium (HOSL-G11, HOSL-G24) | Medium (CLN-G16) | High (SCH-G19, SCH-G20) | Medium (HED-G23) | 6 |
| CAP-16 | Estate operations (new product line) | High (HOSL-G14, HOSL-G15, HOSL-G16, HOSL-G17, HOSL-G18, HOSL-G19, HOSL-G20, HOSL-G21, HOSL-G22) | High (CLN-G10, CLN-G11, CLN-G15) | Medium (SCH-G15, SCH-G22) | Medium (HED-G16, HED-G25) | 16 |
| CAP-17 | Portfolio and communications scale-out | Medium (HOSL-G23, HOSL-G26) | — | High (SCH-G21, SCH-G24) | Low (HED-G24) | 5 |
| CAP-18 | Non-functional envelope | High (HOSL-G25, HOSL-G27) | Medium (CLN-G20) | — | High (HED-G22) | 4 |
| OUT-OF-SCOPE | Rejected: integrate, do not build | — | — (CLN-G17, CLN-G19) | — | — | 2 |

## Every gap

| Theme | Gap | Vertical | Gap description | Verdict | Severity (normalised / raw) | Effort (track scale) | Roadmap overlap |
|---|---|---|---|---|---|---|---|
| CAP-01 | [CLN-G14](tracks/C-clinics-small-hospitals.md) | Clinic/MOB/small hospital | Node kinds for clinical spaces (OPD, OT, ward, ICU, lab, pharmacy, imaging) or kind registry as data | F2 Registry (CHECK change) | Low / L | S | — |
| CAP-01 | [HED-G01](tracks/E-higher-education.md) | Higher ed/hostel/coaching | New templates: University/College Campus, Student Hostel/PG/Co-living, Coaching & Training Centre (`TemplateCodes` is a closed enum) | F1/F2 | High / H | S | R1 adds 3 templates the same way |
| CAP-01 | [HED-G02](tracks/E-higher-education.md) | Higher ed/hostel/coaching | Bed-as-unit: unit-type kind `bed`, two-level bulk generation (rooms → beds), room → bed attribute inheritance, bed vacancy rollup | F2 | High / H | M | PRP-08 custom fields (R1) |
| CAP-01 | [HOSL-G01](tracks/B-hospitals-large.md) | Hospital (large) | `HOSPITAL_CAMPUS` template (modules, levels, unit types, charge heads, terminology, roles, notifications) | F1 | Medium / major | S | Like R1 templates (Commercial, Mall) |
| CAP-01 | [HOSL-G02](tracks/B-hospitals-large.md) | Hospital (large) | Department / cost-centre and functional class (clinical, support, commercial, residential) on structure nodes and units | F2 | Medium / major | M | None |
| CAP-01 | [HOSL-G28](tracks/B-hospitals-large.md) | Hospital (large) | Structure depth above 6 levels for very large campuses | F2 | Medium / minor | S | None |
| CAP-02 | [CLN-G08](tracks/C-clinics-small-hospitals.md) | Clinic/MOB/small hospital | Professional credential on member (medical council registration number, council, validity) with expiry reminder; optional HPR verification | F2 Residency (+ F4 HPR) | Medium / M | S | none |
| CAP-02 | [HED-G03](tracks/E-higher-education.md) | Higher ed/hostel/coaching | Occupancy types `resident`/`student`, `guardian`, `local_guardian`; allow a guardian as payer without being occupant-primary | F2 | High / H | S–M | — |
| CAP-02 | [HED-G04](tracks/E-higher-education.md) | Higher ed/hostel/coaching | Member profile attributes: DOB/minor flag, gender, enrolment no., programme, batch, external id (ERP/APAAR reference only) | F2 | High / H | M | MEM-12 docs (R2) |
| CAP-02 | [SCH-G03](tracks/D-schools-k12.md) | School K-12 | Dependent person (child) without contact details, with guardian relationships, custody/visibility flags | F2 Residency (+ Identity none: no login) | High / Critical | L | MEM-07 family invites |
| CAP-03 | [CLN-G18](tracks/C-clinics-small-hospitals.md) | Clinic/MOB/small hospital | Consent record entity (DPDP) | F2 Identity/Residency | Medium / M | M | Doc 04 gap G3 |
| CAP-03 | [HED-G21](tracks/E-higher-education.md) | Higher ed/hostel/coaching | DPDP: consent record, verifiable parental consent for under-18 first-years, guardian linkage, Fourth Schedule exemption scoping | F2 | High / **H** | M | — |
| CAP-03 | [HOSL-G30](tracks/B-hospitals-large.md) | Hospital (large) | DPDP consent record and children's data handling (student hostellers under 18, staff children in quarters) | F2 | Medium / major | M | 04 doc G3/G4; LG-04 |
| CAP-03 | [SCH-G10](tracks/D-schools-k12.md) | School K-12 | Children's data: guardian-as-consent-giver, consent record per purpose, no child-directed tracking or marketing, minimal child fields, retention | F2 Residency, Communications, Audit | High / Critical (legal) | M | DPDP gaps G3/G4 in doc 04 |
| CAP-04 | [CLN-G07](tracks/C-clinics-small-hospitals.md) | Clinic/MOB/small hospital | Organisation as billable party (LLP / Pvt Ltd clinic, lab, pharmacy chain) with authorised members | F2 Residency + Receivables | Medium / M | M | Commercial Building template (R1) needs the same |
| CAP-04 | [HED-G09](tracks/E-higher-education.md) | Higher ed/hostel/coaching | Third-party payer: payer party on payment and receipt ("received from Bank X on behalf of student"), sponsor statements, earmarked allocation to specific heads | F2 | Medium / M | L | — |
| CAP-04 | [HED-G19](tracks/E-higher-education.md) | Higher ed/hostel/coaching | Department / cost-centre as booker and internal charge-back (no GST, no gateway) | F2 | Low / L | M | — |
| CAP-04 | [SCH-G04](tracks/D-schools-k12.md) | School K-12 | Payer ≠ beneficiary: guardian payer on documents; split payers by head or percentage | F2 Receivables + Residency query | High / High | L | — |
| CAP-04 | [SCH-G05](tracks/D-schools-k12.md) | School K-12 | Family payment across sibling accounts in one gateway order and one receipt (or one payment with multi-account allocation) | F2 Receivables | High / High | L | — |
| CAP-04 | [SCH-G14](tracks/D-schools-k12.md) | School K-12 | Third-party sponsor account (RTE state reimbursement, corporate/NGO scholarship) with cohort claim invoices | F2 Receivables | Medium / Medium (High in RTE-heavy states) | M | — |
| CAP-04 | [SCH-G25](tracks/D-schools-k12.md) | School K-12 | Auto-debit e-mandate and fee-finance partner settlement (EMI providers pay school in lump sum) | R2 + F2 | Medium / Medium | M | **PAY-14 (R2)** |
| CAP-05 | [HED-G06](tracks/E-higher-education.md) | Higher ed/hostel/coaching | Billing calendar: named terms with arbitrary start/end, decoupled from the FY start month that drives number series | F2 | High / H (campus), M (PG) | M | — |
| CAP-05 | [HED-G07](tracks/E-higher-education.md) | Higher ed/hostel/coaching | Instalment schedules on a term demand (per-instalment due dates and late fees) | F2 | Medium / M | L | BIL-15 late fee (R1), BIL-17 discounts (R1) |
| CAP-05 | [HED-G08](tracks/E-higher-education.md) | Higher ed/hostel/coaching | Cohort / billing-group assignment target (programme × batch × term × category) synced from ERP | F2 | Medium / M | M | — |
| CAP-05 | [SCH-G01](tracks/D-schools-k12.md) | School K-12 | Several concurrent recurring fee schedules per student (per-line or per-plan schedule; relax one-plan-per-target and re-key the recurring-invoice uniqueness and gist exclusion by schedule) | F2 Receivables | High / Critical | L | None (OQ-63 would need revisiting) |
| CAP-05 | [SCH-G02](tracks/D-schools-k12.md) | School K-12 | Instalment calendar: named instalments, due dates, unequal percentages, per-academic-year | F2 Receivables | High / Critical | M | BIL-04 cycles only |
| CAP-05 | [SCH-G07](tracks/D-schools-k12.md) | School K-12 | Academic year decoupled from financial year: billing calendar per academic year, numbering per Indian FY | F2 Receivables | High / High | M | — |
| CAP-05 | [SCH-G16](tracks/D-schools-k12.md) | School K-12 | Mid-year joiner and leaver policy per head (period-granular pro-rata, full-instalment rules) | F2 Receivables | Medium / Medium | S | BIL-14 |
| CAP-05 | [SCH-G23](tracks/D-schools-k12.md) | School K-12 | Physical and academic structure in one property (rooms vs grades) | F2 Property registry (second tree or "cohort" outside the tree) | Medium / Medium | M | — |
| CAP-06 | [CLN-G09](tracks/C-clinics-small-hospitals.md) | Clinic/MOB/small hospital | Metered utilities (sub-meter readings import, slab or flat rate) | F2 Receivables | Medium / M | L | BIL-18 (R2) |
| CAP-06 | [HED-G14](tracks/E-higher-education.md) | Higher ed/hostel/coaching | Mess rebates and per-meal metering | F2 | Medium / M | M | BIL-18 metered (R2), BIL-16 |
| CAP-06 | [HOSL-G03](tracks/B-hospitals-large.md) | Hospital (large) | Revenue share and minimum-guarantee fee-plan lines with periodic turnover declaration (and audit of declarations) | F2 | Medium / major (outlets) | L | None (BRD has CAM only) |
| CAP-06 | [HOSL-G04](tracks/B-hospitals-large.md) | Hospital (large) | Metered utility charges for outlets and quarters | F2 | Medium / major | M | BIL-18 (R2) |
| CAP-06 | [SCH-G17](tracks/D-schools-k12.md) | School K-12 | Transport fee by route/stop slab; hostel fee by room type; attribute-based plan lines | F2 Receivables (+ registry attributes) | Medium / Medium | M | — |
| CAP-07 | [HED-G10](tracks/E-higher-education.md) | Higher ed/hostel/coaching | Concessions and scholarships: rule-based discount lines at run time; scholarship credit after posting | F2 | Medium / M | M | BIL-16 credit notes (R1), BIL-17 |
| CAP-07 | [SCH-G06](tracks/D-schools-k12.md) | School K-12 | Concession and scholarship rules (sibling, staff ward, merit, need, RTE), approval, register | F2 Receivables | High / Critical | M | BIL-17 discounts (R1, P2) |
| CAP-07 | [SCH-G08](tracks/D-schools-k12.md) | School K-12 | Late fee variants: per day, per instalment slab, cap, waiver with approval | F2 Receivables | High / High | M | **BIL-15 (R1)** |
| CAP-07 | [SCH-G11](tracks/D-schools-k12.md) | School K-12 | Credit notes and waivers against posted fee demands | F2 Receivables | High / High | M | **BIL-16 (R1)** |
| CAP-08 | [CLN-G06](tracks/C-clinics-small-hospitals.md) | Clinic/MOB/small hospital | Licence security deposit at account level (receive, hold as liability, adjust or refund at exit) | F2 Receivables | Medium / M | M | Credit notes / refunds (R1) |
| CAP-08 | [HED-G11](tracks/E-higher-education.md) | Higher ed/hostel/coaching | Refund payouts: caution-deposit refund at check-out, pro-rata hostel/mess refund (coaching: within 10 days), UGC withdrawal slabs; bulk refund batch with bank-transfer file | F2 | High / H | L | PAY-13 refund to source (R1), BIL-16 |
| CAP-08 | [HED-G12](tracks/E-higher-education.md) | Higher ed/hostel/coaching | Caution / security deposit as a stay-linked liability (not a booking deposit), with damage deductions at inspection | F2 | High / H | M | BKG-12 (built for bookings) |
| CAP-08 | [HED-G13](tracks/E-higher-education.md) | Higher ed/hostel/coaching | Check-in/check-out inspection with room inventory checklist and photos; damage charge | F2 (or F3 with R2 helpdesk/assets) | Medium / M | M | R3 assets; MEM-12 documents (R2) |
| CAP-08 | [SCH-G13](tracks/D-schools-k12.md) | School K-12 | Caution deposit as a liability with refund at exit; refund to source | F2 Receivables | Medium / Medium | M | **PAY-13 (R1)** |
| CAP-09 | [CLN-G03](tracks/C-clinics-small-hospitals.md) | Clinic/MOB/small hospital | GST document completeness: recipient GSTIN and legal name on invoice, place of supply, IGST split, bill of supply / invoice-cum-bill of supply for exempt lines | F2 Receivables | High / H | M | none (LG-05 tax sign-off) |
| CAP-09 | [CLN-G05](tracks/C-clinics-small-hospitals.md) | Clinic/MOB/small hospital | TDS on rent: allocate a payment plus a TDS-deducted amount against an invoice; track TDS receivable until the certificate (Form 16A) is received | F2 Receivables | Medium / M | M | none |
| CAP-09 | [HOSL-G07](tracks/B-hospitals-large.md) | Hospital (large) | TDS deducted by lessees: receipt for net amount, TDS receivable, certificate (Form 16A) tracking | F2 | Medium / major | M | None |
| CAP-09 | [SCH-G12](tracks/D-schools-k12.md) | School K-12 | Document classes: 80G donation receipt (Form 10BD/10BE data), annual fee certificate (tuition component), no-dues certificate; entity fields (PAN, 80G/12A, UDISE, affiliation no.) | F2 Receivables | Medium / Medium | M | RCT templates |
| CAP-10 | [HOSL-G06](tracks/B-hospitals-large.md) | Hospital (large) | More than one collecting entity per property (by charge head or fee plan) | F2 | Medium / major (medical colleges, trusts) | L | RWA-01 |
| CAP-11 | [HED-G26](tracks/E-higher-education.md) | Higher ed/hostel/coaching | Leasing/rent agreements for PG/co-living (agreement, lock-in, notice period) | F4 (BRD out of scope) | Medium / M for PG chains | — | Leasing CRM out of scope |
| CAP-11 | [HOSL-G05](tracks/B-hospitals-large.md) | Hospital (large) | Lease contract aggregate: term, lock-in, escalation schedule, renewal/expiry alerts, deposit | F2 (Receivables) or F3 ("leasing") | Medium / major | L | Commercial/Mall templates (R1) need it too |
| CAP-12 | [CLN-G01](tracks/C-clinics-small-hospitals.md) | Clinic/MOB/small hospital | Recurring booking series (weekly pattern, end date or count, per-occurrence conflict report, series cancel) | F2 Bookings | High / H | M | BKG-15 (R1) |
| CAP-12 | [CLN-G02](tracks/C-clinics-small-hospitals.md) | Clinic/MOB/small hospital | Bill-to-account payment option for consumer bookings (credit terms; usage rolled into the next invoice run; defaulter block as the credit control) | F2 Bookings + Receivables | High / H | M | Extends BKG-06 |
| CAP-12 | [CLN-G04](tracks/C-clinics-small-hospitals.md) | Clinic/MOB/small hospital | Composite booking (chamber + equipment, all-or-nothing) | F2 Bookings | Medium / M | M | AMN-12 (R1) adjacent, not identical |
| CAP-12 | [CLN-G12](tracks/C-clinics-small-hospitals.md) | Clinic/MOB/small hospital | Today board: read-only public or lobby display of "Dr X — Chamber 4 — 17:00–20:00" with per-doctor opt-in | F2 Bookings (+ presentation) | Low / L | S | QR check-in (R1) |
| CAP-12 | [CLN-G13](tracks/C-clinics-small-hospitals.md) | Clinic/MOB/small hospital | Slot granularity below 15 min (5/10 min) for equipment slots | F2 Bookings (migration on CHECK) | Low / L | S | — |
| CAP-12 | [HED-G17](tracks/E-higher-education.md) | Higher ed/hostel/coaching | Overnight / multi-day booking for guest houses | F2 | Medium / M | M | — |
| CAP-12 | [HED-G18](tracks/E-higher-education.md) | Higher ed/hostel/coaching | Recurring and multi-resource booking for academic space | — | Medium / M | — | BKG-15, AMN-12 (R1) |
| CAP-12 | [HED-G20](tracks/E-higher-education.md) | Higher ed/hostel/coaching | Multi-step approvals (HoD → estate → registrar) | F2 | Low / L | M | RWA-04 approval policy (R1) reuse |
| CAP-12 | [HOSL-G08](tracks/B-hospitals-large.md) | Hospital (large) | Nightly-stay booking mode (guest house, attendant rooms, transit hostel) | F2 | Medium / major | M | R1 waitlists/recurring bookings (adjacent) |
| CAP-12 | [HOSL-G09](tracks/B-hospitals-large.md) | Hospital (large) | Recurring sessional booking for consultant chambers, billed monthly in arrears | F2 | Medium / minor | M | R1 recurring bookings |
| CAP-12 | [HOSL-G29](tracks/B-hospitals-large.md) | Hospital (large) | Amenity capacity above 500 (large auditoriums, convention halls) | F2 | Medium / minor | S | None |
| CAP-12 | [SCH-G09](tracks/D-schools-k12.md) | School K-12 | Booking and announcement eligibility/targeting by cohort attributes (grade, section, house, route, boarder) | F2 Bookings, Communications | Medium / Medium | M | COM-04 targeting |
| CAP-13 | [HED-G05](tracks/E-higher-education.md) | Higher ed/hostel/coaching | Hostel allotment rounds: applications with ranked preferences, pools (gender/year/category), ordering by merit or seeded random, roommate groups, waitlist, offer/accept/lapse states, immutable confirmed run | F2 (residency) or F3 (an "allocation" context) | High / H | L | BKG-14 waitlist (R1) concept only |
| CAP-13 | [HOSL-G10](tracks/B-hospitals-large.md) | Hospital (large) | Quarters/hostel eligibility rules (grade, role, course year) and waitlist with allotment order | F2 (Residency; reuse seeded-draw idea from PRK) | Medium / major (medical colleges) | M | R1 waitlists (for bookings only) |
| CAP-14 | [HED-G15](tracks/E-higher-education.md) | Higher ed/hostel/coaching | Warden / chief warden / proctor / registrar / finance officer roles with hostel-scoped permissions | F2 | Medium / M | M | IAM-11 custom roles (R2) |
| CAP-14 | [HOSL-G12](tracks/B-hospitals-large.md) | Hospital (large) | Custom roles + hospital personas (Chief Engineer, Biomedical, Quality, Warden, Estate officer, Vendor technician) | F2 | High / blocker for FM; minor for leasing only | L | IAM-11 (R2) |
| CAP-14 | [HOSL-G13](tracks/B-hospitals-large.md) | Hospital (large) | SSO with Azure AD / Google; SCIM-style staff provisioning | F2 | Medium / major | M | IAM-10 (R2) |
| CAP-14 | [SCH-G18](tracks/D-schools-k12.md) | School K-12 | Roles: Principal, Fee clerk, Warden, Transport in-charge as labels on existing roles; custom roles later | F1 now, R2 for custom | Low / Low | S | IAM-11 (R2) |
| CAP-15 | [CLN-G16](tracks/C-clinics-small-hospitals.md) | Clinic/MOB/small hospital | Vendor contracts and payables (BMW collector, housekeeping, security, AMC) | F4 → Tally/Zoho (R2) | Medium / M for C7 | — | R2 export, R3 vendor contracts |
| CAP-15 | [HED-G23](tracks/E-higher-education.md) | Higher ed/hostel/coaching | Integrations: ERP/SIS student and cohort sync, fee-demand export, Samarth co-existence, bank/NBFC disbursement intake, biometric/mess counters | F4 (contracts) | Medium / M | L | ADM-09 public API/webhooks (R3), RPT-11 Tally (R2) |
| CAP-15 | [HOSL-G11](tracks/B-hospitals-large.md) | Hospital (large) | Payroll-deduction export of licence fees (file to HRMS/ERP) and ERP/Tally export | F2 | Medium / major | M | RPT-11 Tally/Zoho (R2) |
| CAP-15 | [HOSL-G24](tracks/B-hospitals-large.md) | Hospital (large) | Integration platform: outbound webhooks, inbound events, service accounts, HIS adapter | F2 | Medium / major | L | Public API and webhooks (R3) |
| CAP-15 | [SCH-G19](tracks/D-schools-k12.md) | School K-12 | SIS/ERP integration: student roster and guardian sync, promotions, withdrawals, no-dues query (inbound API + outbound events) | F2 (public API) | High / High | L | **Public API and webhooks (R3)** |
| CAP-15 | [SCH-G20](tracks/D-schools-k12.md) | School K-12 | Tally export with head-wise ledgers | R2 | High / High for mid/large | M | **RPT-11 (R2)** |
| CAP-16 | [CLN-G10](tracks/C-clinics-small-hospitals.md) | Clinic/MOB/small hospital | Compliance & permit register: permit type, authority, number, issue/expiry, document, renewal workflow, reminders, evidence export (CEA, fire NOC, BMW authorisation + Form IV annual report due, PCPNDT registration, AERB licence, lift licence, pollution consents, NABH SHCO) | F3 new context ("compliance") | High / H for C7, L for C1 | L | Document store (R2), asset/PPM (R3) |
| CAP-16 | [CLN-G11](tracks/C-clinics-small-hospitals.md) | Clinic/MOB/small hospital | Asset & PPM incl. biomedical equipment AMC/CMC, calibration, QA (AERB) due dates | F3 (R3 context) | Medium / M for C7 | XL | R3 asset and preventive maintenance |
| CAP-16 | [CLN-G15](tracks/C-clinics-small-hospitals.md) | Clinic/MOB/small hospital | Visitor / patient-footfall management for MOB lobbies (count, pass, parking) without storing health context | F2/F3 | Low / L | L | R2 visitor management |
| CAP-16 | [HED-G16](tracks/E-higher-education.md) | Higher ed/hostel/coaching | Gate pass, leave and night attendance | F3 (residential operations) | Low / L–M | L | R2 visitor management |
| CAP-16 | [HED-G25](tracks/E-higher-education.md) | Higher ed/hostel/coaching | Compliance registers: anti-ragging undertaking captured per resident per session; police verification flag; counsellor contact on notices | F2 (document + checklist) | Medium / M | M | MEM-12 (R2) |
| CAP-16 | [HOSL-G14](tracks/B-hospitals-large.md) | Hospital (large) | Facility helpdesk (tickets, SLA, escalation, technician app, QR on room/asset) | F3 | High / blocker for FM | XL | Helpdesk (R2) |
| CAP-16 | [HOSL-G15](tracks/B-hospitals-large.md) | Hospital (large) | Assets and PPM (incl. biomedical profile: calibration, PPM, breakdown, uptime, history sheet, AMC/CMC) | F3 | High / blocker for FM | XL | Assets and PM, vendor contracts (R3) |
| CAP-16 | [HOSL-G16](tracks/B-hospitals-large.md) | Hospital (large) | Vendor directory, contracts, work permits | F3 | Medium / major | L | R2 vendor directory, R3 vendor contracts |
| CAP-16 | [HOSL-G17](tracks/B-hospitals-large.md) | Hospital (large) | Compliance register: licences/NOCs with expiry (fire, lifts, CEIG/DG, PESO, AERB, BMW authorisation, CTE/CTO), drills, rounds, inspection checklists | F3 | Medium / major (NABH) | L | None |
| CAP-16 | [HOSL-G18](tracks/B-hospitals-large.md) | Hospital (large) | BMS/IoT ingestion (energy meters, DG run-hours, chiller alarms) | F2/F3 | Medium / minor | L | R3 IoT |
| CAP-16 | [HOSL-G19](tracks/B-hospitals-large.md) | Hospital (large) | Bio-medical waste log (daily weight by colour category, CBWTF handover, bar codes, monthly/annual summary) | F3 (compliance) | Medium / major (NABH, SPCB) | M | None |
| CAP-16 | [HOSL-G20](tracks/B-hospitals-large.md) | Hospital (large) | Housekeeping schedules and post-discharge room turnaround, triggered by HIS "bed vacated" event | F3 (with helpdesk) | Medium / major | L | None |
| CAP-16 | [HOSL-G21](tracks/B-hospitals-large.md) | Hospital (large) | Visitor and attendant passes (time-bound, count-limited per admission, opaque admission token from HIS) | F3 | Medium / major | L | Visitor management (R2), access control (R3) |
| CAP-16 | [HOSL-G22](tracks/B-hospitals-large.md) | Hospital (large) | Pay-and-park integration (operator revenue import, not ticketing) | F4 + F2 import | Medium / minor | S | PRK-12 visitor parking (R2) |
| CAP-16 | [SCH-G15](tracks/D-schools-k12.md) | School K-12 | Estate compliance register: certificates with issuer, validity, expiry reminders, evidence upload (fire NOC, building safety, sanitation, water, bus fitness, lift) | F3 "estate-compliance" or early slice of R3 assets | Medium / Medium | M | MEM-12 (R2), R3 assets |
| CAP-16 | [SCH-G22](tracks/D-schools-k12.md) | School K-12 | Visitor management with child-pickup authorisation | R2 module | Medium / Medium | L | **Visitor management (R2)** |
| CAP-17 | [HED-G24](tracks/E-higher-education.md) | Higher ed/hostel/coaching | Occupancy and accreditation reports (bed occupancy %, maintenance spend per NAAC 4.4.1, facility utilisation) | F2 (reporting views) | Low / L | S–M | RPT-* |
| CAP-17 | [HOSL-G23](tracks/B-hospitals-large.md) | Hospital (large) | Group/region layer between tenant and property; cross-campus dashboards | F2 | Medium / major (chains) | M | RPT-* (I8) |
| CAP-17 | [HOSL-G26](tracks/B-hospitals-large.md) | Hospital (large) | Hindi and regional-language UI (government/PPP) | F2 | Medium / minor (major for PPP) | M | NFR-15 (R2 languages) |
| CAP-17 | [SCH-G21](tracks/D-schools-k12.md) | School K-12 | Regional-language circulars and templates | R2 | High / High for state-board | M | **COM-14 (R2)** |
| CAP-17 | [SCH-G24](tracks/D-schools-k12.md) | School K-12 | Fee-regulation compliance aids: published fee structure, year-on-year increase report per head vs cap, head whitelist per state | F1 (reports) + F2 (validation) | Medium / Medium (High in Delhi) | M | Reports (RPT) |
| CAP-18 | [CLN-G20](tracks/C-clinics-small-hospitals.md) | Clinic/MOB/small hospital | Small-tenant onboarding (self-serve signup, a 1-property plan, template-driven wizard in minutes) | F2 Tenancy | Medium / M | M | R2 tenant subscription billing |
| CAP-18 | [HED-G22](tracks/E-higher-education.md) | Higher ed/hostel/coaching | Scale: 30,000+ beds/students per property; run, draw snapshot, reminders and RLS query plans at 6× NFR-02 | F2 (perf) | High / H (large universities) | M | NFR-01..03 |
| CAP-18 | [HOSL-G25](tracks/B-hospitals-large.md) | Hospital (large) | 24x7 availability target (99.9%+) with no 06:00–23:00 maintenance window assumption | F2 (NFR) | Medium / major for FM; minor for leasing | L | NFR-04: 99.9% from R2 |
| CAP-18 | [HOSL-G27](tracks/B-hospitals-large.md) | Hospital (large) | Government procurement readiness (GeM listing, tenders, MeitY-empanelled cloud, STQC audit) | — (commercial) | High / blocker for govt/PPP only | L | None |
| OUT-OF-SCOPE | [CLN-G17](tracks/C-clinics-small-hospitals.md) | Clinic/MOB/small hospital | Patient appointments, tokens, queue | F4 (or F3 "Visits" if the owner insists, with the 3.3 guardrails) | — / — | XL | none |
| OUT-OF-SCOPE | [CLN-G19](tracks/C-clinics-small-hospitals.md) | Clinic/MOB/small hospital | Revenue share / settlement to visiting doctors (operator collects patient fees, pays doctors) | F4 | — / — | — | — |
