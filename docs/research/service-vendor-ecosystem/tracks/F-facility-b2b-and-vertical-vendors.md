# Track F — Facility-side (B2B) and vertical-specific vendors

- Date: 2026-12-13
- Status: **Research, descriptive, non-binding.** BRD section 7, accepted ADRs and `docs/OPEN_QUESTIONS.md` win on
  any conflict. No requirement, ADR or open question is created by this document. Candidate items are labelled for
  later triage.
- Scope: vendors that the **management company, association (RWA/CHS/apartment owners' association) or institution
  estate office** contracts and pays to run the facility, plus vertical-specific vendor ecosystems (commercial/mall,
  hospital campus estate, schools, hostels/PG, universities, clubs). Other tracks cover consumer-facing doorstep,
  utilities, in-unit repair and food/education/lifestyle services.
- Method: read of `CLAUDE.md`, the BRD (`docs/brd/PropSquare-BRD-v0.0.2.extracted.txt`), the vertical-expansion study
  (`docs/research/vertical-expansion/`), spot-checks of code and migrations, and web research (citations inline and in
  §11). Statutory points come mostly from official texts or reputable commentary; **every legal statement needs
  counsel or CA confirmation before it shapes a requirement.**
- Fit scale (same as the vertical-expansion study, `01-consolidated-report.md` §4): **F0** fits as-is, **F1**
  configuration/template only, **F2** extension of an existing context, **F3** needs a new context, **F4** out of
  product scope (integrate or partner).

> **Correction notice (2026-12-13).** Some recommendations here were checked against the code later and
> corrected. Where this file and the [corrections table](../artifacts/README.md#corrections-found-while-writing-the-artifacts) disagree, the corrections table wins:
>
> - **R2-F03:** `maintenance` and `compliance` are merged into **`estate-ops`**; `procurement` is a module of **`vendors`**.

## 0. Summary

**Verdict.** PropSquare today has almost nothing for facility-side vendors, and that is by design: the BRD defers
"staff and vendor directory" and helpdesk to R2, "asset and preventive maintenance, vendor contracts" to R3, and puts
"full double-entry accounting, expense management, payroll" out of scope (BRD p.7). The earlier study already
proposed a `maintenance` context with a vendor directory and a `compliance` register (VX-15, wave W5). This track
finds that the **highest-value, lowest-risk slice is not work orders but the vendor compliance file**: a vendor master
with statutory documents and expiry (PSARA licence, lift-maintenance licence, fire licensed-agency licence, CBWTF
agreement, EPF/ESI codes, GSTIN, PAN), contracts/AMCs with SLA and renewal dates, and a monthly **principal-employer
compliance checklist** (wage, EPF/ESI challans of the contractor) — because the society, RWA or institution carries
legal liability for these, and today they keep them on paper and WhatsApp.

**Boundary recommendation.** PropSquare should **record and approve** money out to vendors (quote → committee
approval → PO/work order → vendor bill captured → approved → marked paid with an external reference) and **export to
Tally/Zoho Books**, but **never execute payment, never compute payroll, never be the books of account**. This is
consistent with BRD out-of-scope items, with RPT-11 (accounting export, R2) and with the vertical study's "PropSquare
never moves money" posture (03 C6, VX-10 D13).

**Recommended wedge.** "Vendor & compliance register" for associations and estate offices (W5 first slice, inside the
proposed `compliance` context plus a thin vendor master), sold with or through an IFM / security-agency channel. Work
orders, PPM and contract-staff attendance follow in the `maintenance` context. Procurement marketplace: no.

## 1. Taxonomy

Legend for the "Basis" column: **L** = mandatory by law (the activity or the vendor's licence is regulated), **R** =
operationally required in practice for the facility type, **O** = optional / amenity-dependent. "Who pays": M =
management company (recharged through CAM/maintenance fee), A = association from its funds, I = institution budget,
D = developer during defect-liability / pre-handover. Recurring = AMC or monthly contract; ad-hoc = per job.

### 1.1 Core facility vendors (all residential and most non-residential types)

| # | Type | Sub-types | Basis | Facility types | Who contracts / pays | Recurring vs ad-hoc | Statutory documents / licences to hold on file |
|---|---|---|---|---|---|---|---|
| V01 | Security agency | Static guards, supervisors, armed guards, bouncers (clubs/malls), lady guards (hostels, schools), dog squad | L (agency licence); R everywhere | All | M/A/I | Recurring monthly, man-month billing | **PSARA licence** per state of operation (psara.gov.in), guard training and police verification, EPF/ESI codes, contract-labour licence if ≥ threshold, GSTIN (note RCM if non-body-corporate), PAN, insurance; arms licence for armed guards |
| V02 | Housekeeping / soft services | Common-area cleaning, deep cleaning, washroom attendants, pantry | R | All | M/A/I | Recurring | EPF/ESI codes, contract-labour licence, GSTIN, PAN, minimum-wage compliance evidence, chemicals MSDS |
| V03 | Integrated FM (IFM) | Bundled hard + soft services with on-site facility manager | R (commercial, hospital, campus); O (residential) | Commercial, mall, hospital, university, large gated communities | M/I | Recurring, often cost-plus or fixed-fee with SLA/KPI deductions | All of V01/V02 plus sub-contractor list, technician certificates, insurance, ISO certs |
| V04 | Lift / escalator AMC | Comprehensive vs non-comprehensive AMC, OEM vs third-party, rescue call-out | L (state Lift Acts: licence to operate, periodic inspection, licensed maintainer) | Any building with lifts | M/A/I | Recurring quarterly/annual + breakdown | **Licence to work/operate per lift** from the state inspectorate; maintainer licence (e.g. Maharashtra 2017 Act / 2026 Rules, Chief Electrical Inspector); periodic test certificates; insurance |
| V05 | DG set O&M | Operator, AMC, fuel supply, emission and noise compliance | L (CEIG approval of DG installation; CPCB noise/emission norms); R | Most high-rise, hospitals, malls | M/A/I | Recurring + fuel ad-hoc | CEIG/electrical inspector approval, diesel storage (PESO if above limits), SPCB consent where applicable |
| V06 | HVAC / chiller | Chiller plant O&M, AHU, VRF AMC, cooling-tower treatment | R (commercial, hospital); O (residential clubhouse) | Commercial, mall, hospital, university | M/I | Recurring | Technician certifications; refrigerant handling; Legionella/water-treatment records (hospital) |
| V07 | Fire-fighting and alarm AMC | Extinguisher refilling/HPT, hydrant/sprinkler, fire alarm, pumps, fire audit | **L** (state fire acts; e.g. Maharashtra Form B twice a year by a licensed agency; IS 2190 for extinguishers) | All above height/occupancy thresholds | M/A/I | Recurring + statutory half-yearly certificates | Licensed-agency licence (e.g. Maharashtra Form M), Form B certificates, fire NOC (owner's document), PESO approval for HPT/recharge where relevant |
| V08 | STP / WTP / ETP operator | STP operator (24×7 shifts), WTP, RO, water softener, lab testing | **L** where SPCB consent applies (CTO conditions, online monitoring, treated-water standards) | Gated communities, commercial, hospitals, campuses | M/A/I | Recurring; monthly NABL lab tests | SPCB **Consent to Operate** (owner's), operator qualifications, NABL lab reports, log books |
| V09 | Pest control (common areas) | General, termite, rodent, mosquito/fogging | R | All | M/A/I | Recurring quarterly/monthly | State agriculture-department pesticide licence for the operator, MSDS |
| V10 | Landscaping / horticulture | Gardeners, lawn, tree pruning (tree-authority permission) | R/O | Gated, campus, commercial | M/A/I | Recurring | Tree-cutting permissions (owner's, municipal), contract labour docs |
| V11 | Swimming pool | Pool maintenance, chemical dosing, **lifeguards** | R where a pool exists; lifeguard often required by local rules/insurance | Residential with clubhouse, clubs, hotels, universities | M/A/I | Recurring (seasonal) | Lifeguard certification (e.g. RLSS-type), water-quality logs, insurance |
| V12 | Gym equipment AMC | Treadmills, multi-gym; trainer services (overlaps Track lifestyle) | O | Residential clubhouse, clubs, campuses | M/A | Recurring | OEM warranty/AMC |
| V13 | CCTV / access control / boom barrier / ANPR integrator | CCTV AMC, access control, boom barrier, RFID tags, visitor kiosks | R | All | M/A/I | Recurring + projects | Data-processing terms (CCTV footage is personal data under DPDP), warranty |
| V14 | Intercom / EPABX | Intercom, VoIP | O/R | Residential | M/A | Recurring | — |
| V15 | Solar O&M | Rooftop solar cleaning, inverter AMC, net-metering | O | Residential, campus, commercial | M/A/I | Recurring | DISCOM net-metering agreement (owner's), CEIG for larger plants |
| V16 | Electrical contractor | LT panels, substation O&M, earthing tests | **L** (licensed electrical contractor; CEIG periodic inspection of HT installations) | All | M/A/I | Recurring + ad-hoc | Electrical contractor licence, supervisor/wireman permits, earthing test reports |
| V17 | Plumbing contractor | Pumps, overhead tanks, tank cleaning | R | All | M/A/I | Ad-hoc + tank cleaning recurring | Tank-cleaning certificates (water-quality) |
| V18 | Waste collector / composting | Dry/wet segregation, OWC/composter O&M, e-waste, hazardous | **L** (Solid Waste Management Rules: bulk waste generators must segregate and process on site or hand to authorised agencies) | Large societies, campuses, malls, hospitals | M/A/I | Recurring | Authorisation of the agency by the urban local body; e-waste recycler authorisation |
| V19 | Facade cleaning / rope access | Glass cleaning, BMU operation | R (high-rise commercial) | Commercial, hospital, high-rise residential | M/A/I | Periodic | Work-at-height permits, insurance, worker certification |
| V20 | Waterproofing / civil repairs | Terrace, basement, sealant | Ad-hoc | All | A/M | Ad-hoc, tender above bye-law threshold | Warranty bond, contractor registration |
| V21 | Painting of common areas | Repainting cycles (5–7 years) | Ad-hoc | All | A | Ad-hoc, tendered | Warranty |
| V22 | Structural audit firm | Periodic structural audit (e.g. buildings > 15/30 years under municipal rules) | **L** in several cities (e.g. Mumbai/Maharashtra for old buildings) | Older residential, commercial | A/M | Periodic (3–5 years) | Registered structural engineer licence |
| V23 | Legal / CA / statutory auditor | Society statutory audit (co-op law), tax filings, legal counsel | **L** (statutory audit for co-op societies; GST/TDS filings if registered) | Associations, institutions | A/I | Annual + ad-hoc | Auditor on state panel (co-op), ICAI membership |
| V24 | Insurance broker / insurer | Building, fire, public liability, D&O for committee, lift third-party, employee compensation | R | All | A/M/I | Annual renewal | IRDAI broker licence, policies with expiry |
| V25 | Staffing / payroll agency for society staff | Manager, accountant, plumber, electrician supplied as manpower | R (associations without in-house HR) | Residential | A | Recurring | EPF/ESI codes, contract-labour licence, wage registers, minimum-wage compliance |
| V26 | Uniform / consumables supplier | Housekeeping consumables, uniforms, stationery, bulbs | R | All | M/A/I | Recurring purchase orders | GSTIN, PAN |
| V27 | IT / software AMC | Wi-Fi, servers, society software itself, biometric devices | O | All | M/A/I | Recurring | Data-processing agreement |
| V28 | Tank / water-tanker supplier | Tanker water in shortage cities | R in water-stressed cities | Residential | A | Ad-hoc, high frequency | Tanker licence/registration where required; water quality |

### 1.2 Vertical-specific vendor ecosystems

| # | Vertical | Vendor type | Basis | Contracts / pays | Recurring | Statutory documents / notes |
|---|---|---|---|---|---|---|
| VC1 | Commercial / mall | Cafeteria / food-court operators | R | Developer/M (licence-fee or revenue-share *in*, not cost) | Recurring | FSSAI licence, fire NOC for kitchens. **Note: money flows in** (licence fee, revenue share): this is a Receivables problem (Track B §3 rows on revenue share) not a payables one |
| VC2 | Commercial / mall | Employee shuttle operator | R (tech parks) | M/occupier | Recurring | Contract-carriage permits, vehicle fitness, driver verification |
| VC3 | Commercial / mall | Mailroom / reception / front office | O | M | Recurring | Contract labour |
| VC4 | Commercial / mall | Parking operator (pay-and-park, valet) | R | M/developer (revenue share or fixed fee) | Recurring | Often collects money from public: revenue-share reconciliation; GST |
| VC5 | Commercial / mall | Signage, mall marketing / events agency | O | M/developer, partly recharged to retailers as marketing fund | Ad-hoc/recurring | Municipal advertisement permissions |
| VH1 | Hospital campus estate | Biomedical equipment AMC/CMC | L/R (AERB for radiology; NABH FMS expects maintenance records) | Hospital | Recurring | Asset-linked; AERB licence per unit (Track B §5.2). **Equipment is an estate asset; usage is clinical and out of scope** |
| VH2 | Hospital campus estate | Linen and laundry (CSSD-adjacent) | R | Hospital | Recurring, per kg | SPCB consent for laundries, infection-control SOPs |
| VH3 | Hospital campus estate | Dietary / F&B for staff and attendants | R | Hospital | Recurring | FSSAI. Patient diets are clinical: **boundary principle**, facility side only |
| VH4 | Hospital campus estate | Bio-medical waste transporter / CBWTF | **L** (BMWM Rules 2016: occupier must hand over to CBWTF; barcode, GPS; annual report Form IV by 30 June) | Hospital | Recurring | CBWTF agreement with expiry, SPCB authorisation; manifests (quantities by category, no patient data) |
| VH5 | Hospital campus estate | Medical gas pipeline / cylinders | L (PESO for storage; licensed supplier) | Hospital | Recurring | PESO licence, cylinder test certificates |
| VH6 | Hospital campus estate | Ambulance service (outsourced fleet) | R | Hospital | Recurring | Vehicle permits. Operations/dispatch are F4 |
| VH7 | Hospital campus estate | Patient-attendant / ward-boy manpower | R | Hospital | Recurring | Contract labour; **only manpower contract and attendance are facility-side; patient assignment is clinical (F4)** |
| VS1 | Schools | Transport operator / bus contractor | **L** (state school-bus safety rules, Supreme Court school-bus guidelines, Motor Vehicles permits) | School (often recharged as transport fee) | Recurring | Vehicle fitness, permits, driver licence and police verification, lady attendant, GPS/CCTV. Track D: route fees F2, operations/GPS F4 |
| VS2 | Schools | Uniform and book vendors | O (often a nominated vendor; regulatory sensitivity in some states on forcing purchase) | Parents pay vendor directly; school nominates | Seasonal | Consumer-side purchase; school only lists vendors |
| VS3 | Schools | Canteen operator | O | Licence fee *in* | Recurring | FSSAI, school-canteen food rules (no HFSS foods) |
| VS4 | Schools | Security, housekeeping (lady staff) | R | School | Recurring | As V01/V02 plus POCSO-driven police verification of all staff |
| VP1 | Hostels / PG | Mess caterer | R | Operator (sometimes students pay caterer directly) | Recurring, per head per day | FSSAI; meal attendance drives the invoice (per-head counts) |
| VP2 | Hostels / PG | Laundry | O/R | Operator or student direct | Recurring | — |
| VP3 | Hostels / PG | Security (often lady guards for women's hostels) | R | Operator | Recurring | As V01 |
| VU1 | Universities | Campus FM (IFM) | R | University | Recurring | As V03 |
| VU2 | Universities | Guest-house operator | O | University (revenue share or management fee) | Recurring | FSSAI, hotel/lodging licence |
| VU3 | Universities | Sports facility manager | O | University | Recurring | Coaching contracts |
| VK1 | Clubs | F&B concessionaire | R | Club (licence fee / revenue share in) | Recurring | FSSAI, bar licence (club's own) |
| VK2 | Clubs | Coaches (tennis, swimming, fitness) | O | Club (revenue share) or members direct | Recurring | Contracts; overlaps lifestyle track |

**Two patterns worth naming.**
1. **Cost vendors** (most of §1.1): money flows out from M/A/I. Payables question.
2. **Concessionaires** (VC1, VC4, VS3, VK1, VU2): money flows *in* as licence fee / revenue share / minimum guarantee.
   This is a **Receivables** question (vendor billed as an account), already analysed by Track B (revenue share, MG
   are F2 in Receivables). This track only notes that the same vendor may be both a payee and a payer.

## 2. Jobs-to-be-done by actor

| Actor | Jobs | Current tools | Pain |
|---|---|---|---|
| Property manager / facility manager (management company) | Keep vendors on site and in SLA; raise work orders; check attendance of guards and housekeepers; verify monthly vendor bills against attendance and SLA deductions; renew AMCs; answer resident complaints about vendors | Excel, WhatsApp, vendor's own registers, sometimes a CAFM | Bills cannot be reconciled with attendance; expiry of licences missed; no evidence trail when an inspector or committee asks |
| Association committee (secretary, chair) | Approve vendor selection (quotations, tender above bye-law limit, general-body approval for major repairs); sign contracts; review performance; renew insurance | Paper minutes, email | Disputes over vendor selection, allegations of favouritism; no record of quotes compared |
| Treasurer | Approve bills, sign cheques / approve bank transfers, TDS deduction, GST RCM on security services, budget vs actual | Tally / accountant; bank portal | Paying a bill twice, paying before work verified, missing TDS/RCM, cash-flow surprises |
| Accountant (society accountant or management-company accountant) | Book vendor bills and payments, TDS returns, GST returns incl. RCM, reconcile bank | Tally Prime, Zoho Books | Re-keying from paper bills; missing PO references; vendor master inconsistent with books |
| Statutory / internal auditor | Verify approvals, quotes, contracts, TDS/GST compliance, principal-employer compliance evidence | Paper files | Evidence scattered; no audit trail of approvals |
| Institution estate office (hospital, school, university) | Contract management across many vendors, KPI reviews, NABH/affiliation evidence, compliance register | ERP (SAP/Oracle) purchase, CAFM, Excel | Fragmented; compliance evidence (fire, lift, BMW) not tied to vendor and asset |
| Vendor firm (agency owner, AMC company, IFM) | Get paid on time; submit invoices with attendance/SLA proof; keep licences and challans uploaded once for many clients; see work orders | Own ERP/HRMS, email | Each client demands the same documents in a different way; payment delays |
| Vendor supervisor / technician | Receive work orders, check in at site, close jobs with photos, log PPM checklists, request materials | Phone calls, WhatsApp, paper checklists | No single queue across sites; no proof of visit |
| Residents / occupants (as complainants) | Report guard behaviour, cleanliness, lift breakdown; see status | WhatsApp groups, helpdesk app | No feedback loop to vendor performance |

## 3. Engagement models and the recommended boundary

### 3.1 Lifecycle

```mermaid
flowchart LR
  A[Vendor master<br/>+ onboarding] --> B[Documents & licences<br/>with expiry]
  B --> C[Quotes / tender<br/>committee approval]
  C --> D[Contract / AMC / SLA<br/>or PO]
  D --> E[Work orders<br/>helpdesk / PPM]
  D --> F[Contract-staff<br/>deployment & attendance]
  E --> G[Vendor bill captured<br/>matched to PO, attendance, SLA]
  F --> G
  G --> H[Approve<br/>maker-checker / committee]
  H --> I[Mark paid<br/>external ref, TDS, RCM flags]
  I --> J[Export to Tally / Zoho]
  D --> K[Monthly principal-employer<br/>compliance checklist]
  E --> L[Scorecard]
  F --> L
  K --> L
```

### 3.2 Components

1. **Vendor master and onboarding.** Legal name, PAN, GSTIN (with constitution: body corporate or not, which drives
   RCM on security services), state licences, EPF/ESI codes, bank details (for export only, encrypted, write-only like
   gateway credentials), service categories, sites served. Documents carry type code, issuer, number, `valid`
   daterange, evidence file (UUID key, signed URL) and verification status (`unverified → verified | rejected`,
   verifier, method: manual check against the state PSARA list, portal lookup, physical copy).
2. **Contracts / AMC / SLA.** Scope, sites/assets covered, period, rate model (lump sum, per man-month by role and
   shift, per visit, per kg, per call-out), SLA metrics (response/restoration time, attendance %, PPM completion %),
   penalty rules, renewal notice period, escalation clause. Contract documents and versions.
3. **Quotes and committee approval.** Purchase request → at least *n* quotes (configurable; three is common practice,
   bye-law thresholds vary — e.g. Maharashtra model bye-laws require tenders and general-body approval above a limit)
   → comparison → approval by role/committee quorum with recorded votes → PO or contract award. Approval thresholds
   are **data** (non-negotiable 12).
4. **Work orders.** From helpdesk tickets (resident complaints) and PPM schedules; assigned to a vendor; technician
   check-in/out, photos, checklist, closure with resident confirmation; SLA timers on an injected clock.
5. **Attendance of contract staff.** Daily headcount per post/shift (guard posts, housekeeping zones), from guard app,
   QR or biometric device (hardware integrations are out of MVP scope, BRD p.7). Feeds bill verification and SLA.
6. **Vendor invoices and payables.** Vendor uploads or staff capture the bill; three-way match (PO/contract,
   attendance or work-order completion, bill); deductions for SLA; approval; payment recorded with external reference
   (UTR/cheque); TDS and GST RCM flags; export.
7. **Statutory compliance tracking (principal employer).** Monthly checklist per contractor: wage register, wage
   payment proof, EPF/ESI challans (ECR), contract-labour licence validity, minimum-wage rate applied, attendance; with
   alerts. Under the Codes the principal employer can be liable for unpaid wages and, depending on facts, contributions
   (§6).
8. **Scorecards.** SLA adherence, attendance, complaints per month, repeat breakdowns per asset, document lapses,
   audit findings.

### 3.3 Boundary options for payables

| Option | Description | Pros | Cons | Fit with BRD / CLAUDE.md |
|---|---|---|---|---|
| P0. None | Vendor directory only (BRD R2 literal reading) | Smallest | Little value to associations; competitors (MyGate, ADDA) already go further | Fits |
| **P1. Approve & record, export** | Bills captured, matched, approved; payment *recorded* after it happens in the bank; TDS/RCM flags; Tally/Zoho export (RPT-11) | Solves committee/treasurer pain; audit trail; no money movement; no books of account | Needs a payables register (a new aggregate) and a boundary against "expense management" in BRD out-of-scope | Needs a BRD amendment: "expense management" is out of MVP scope; R2/R3 vendor contracts are in roadmap. Treat as R3 vendor contracts extension, owner ruling |
| P2. Approve, record and pay | Initiate bank payouts (bank API / payout partner) | Full automation | Moves money; payout truth problem; payment-aggregator exposure (Q-13); credentials | Conflicts with "never moves money" posture (03 C6, VX-10 D13) |
| P3. Full AP and accounting | Vendor ledger, GL postings, GST returns | Replace Tally | BRD explicitly excludes full double-entry accounting | Out of scope |

**Recommendation: P1.** The payables register lives **outside Receivables**. Receivables' ledger is a member/account
receivable ledger with strict gapless numbering and BR-MNY rules; mixing AP would break the "Receivables is one
context because of its ACID needs" reasoning without benefit. A vendor bill is not a PropSquare-issued document and
carries the **vendor's** number, so no `number_series` is involved and the sequential-number rule (non-negotiable 8)
applies only in the sense that vendor bill numbers are display fields, never keys. Payment status `recorded_paid` is
set by a human with an external reference; there is no gateway truth involved, so it must be clearly labelled
"recorded" (not "paid by PropSquare").

**Recharge loop.** Where a vendor cost is recharged to residents/occupants (e.g. a one-off repair levy, mall
marketing fund, metered DG charges), the payables context emits an event and **Receivables drafts** an invoice for
staff to post, the same pattern as VX-15's `recharge_requested` (never posts from outside Receivables).

## 4. Fit matrix

Evidence notes refer to the BRD, CLAUDE.md, the vertical-expansion study, and code/migrations in this repo.

| Capability | Needed by | Verdict | Evidence | Notes |
|---|---|---|---|---|
| Vendor directory (names, categories, contacts) | All | **F3** (R2 roadmap) | BRD p.7 R2 "staff and vendor directory"; BRD §6 "Later modules" lists "staff attendance and vendor directory (R2)"; `packages/domain/tenancy/src/modules.ts` has no vendor/maintenance module code; no `vendor` in `packages/domain/*` | Earlier study puts it in the proposed `maintenance` context (VX-15 option C) |
| Vendor documents with expiry and reminders | All | **F3**, reuses patterns | MEM-12 (R2) is member/unit documents only; signed-upload plumbing exists in platform/receivables (`@aws-sdk/s3-presigned-post`, receivables tests); outbox → communications reminders exist (ADR-0018) | Best placed in `compliance` (VX-15) as register items whose subject is a vendor id |
| Compliance register (fire NOC, lift licence, SPCB CTO, BMW agreement) | Associations, hospitals, schools | **F3** | VX-15 `compliance` context; Track D SCH-G15; Track B HOSL-G14..G21 | Same register serves owner documents and vendor documents |
| Contracts / AMC / SLA | All | **F3** (R3 roadmap "vendor contracts") | BRD p.7 R3 | VX-15 says `vendors` extracted from `maintenance` only when contracts/AMC arrive |
| Quotes, PR/PO, committee approval | Associations | **F3** + owner scope ruling | Not in BRD; "expense management" out of scope (BRD p.7) | Approval engine also needed by VX-10 (refund approvals) and PAY-07 reversal approval: a shared maker-checker pattern |
| Work orders from helpdesk/PPM | All | **F3** (R2 helpdesk, R3 PPM) | BRD p.7; VX-15 `maintenance` ticket state machine | |
| Contract-staff attendance | Security/housekeeping | **F3** + **F4** for devices | BRD p.7 "Hardware integrations (… biometric devices)" out of MVP; R2 "staff attendance" | Accept attendance via API/CSV from the agency's system or guard app; no device drivers |
| Vendor bills, match, approve, record paid | Associations, estate offices | **F3** + BRD amendment | BRD p.7 "expense management" out of scope | Option P1 |
| TDS / GST RCM flags on vendor bills | Treasurer, accountant | **F3** (flags and export only) | `charge_head.ledger_code` exists for **receivables** (`infra/db/migrations/0033_receivables_plans.sql:18`) — pattern for ledger mapping | Computation of TDS stays in Tally; PropSquare carries section/rate code and amounts entered or defaulted from vendor master |
| Accounting export (Tally/Zoho) | Accountant | **F2** extension of RPT-11 (R2) | BRD RPT-11 P1 R2; BRD integrations table "Tally, Zoho Books: File export first, API later" | Add purchase vouchers / bills to the export scope |
| Vendor technician identity across tenants | IFM, AMC firms | **F2** in identity | VX-17 (grant expiry, MFA for 2+ tenants, no cross-tenant inbox); security model T17 | Role catalogue is fixed today (`grants.ts` uses `PROPERTY_MANAGER`, `FRONT_DESK`, …); custom roles IAM-11 R2 |
| Vendor-facing portal (upload bills, documents once) | Vendor firms | **F3** + identity F2 | None today | Vendor org as a global party with per-tenant links; see §9 risk on isolation |
| Concessionaire billing (licence fee, revenue share, MG) | Malls, clubs, schools, universities | **F1** fixed fee / **F2** revenue share | Track B §3 receivables row (`fee_plan_line.kind IN ('fixed','per_area','per_unit_type')`); Track D row "Canteen vendor … rent/licence fee invoice to vendor as member" | Receivables, not payables |
| Recharge of vendor cost to residents | All | **F2** | BIL-08 ad-hoc invoices; VX-15 `recharge_requested` pattern | Drafts only |
| Scorecards | All | **F3** then reporting `rpt_*` views | Reporting reads only `<schema>.rpt_*` (CLAUDE.md §5) | |
| BMW manifests (hospital) | Hospitals | **F3** (compliance) | VX-15 BMW log, quantities by category, no patient data | |
| Bus contractor compliance (school) | Schools | **F3** (compliance) / **F4** (routing, GPS) | Track D rows on transport | |
| Mess per-head counts to caterer bill (hostel) | Hostels | **F3** (payables) + **F2** (bookings or residency attendance) | Track hostels in vertical study | Data minimisation: counts only |
| Vendor payment execution | — | **F4** (by policy) | 03 C6; VX-10 D13 | Bank/Tally does it |
| Payroll of society staff | Associations | **F4** | BRD p.7 "payroll" out of scope | Partner with payroll providers; PropSquare holds only headcount/attendance |
| Procurement marketplace | — | **F4** | BRD p.7 "Marketplace for third-party home services" out of scope (consumer-side; B2B marketplace not mentioned) | See §8 |

## 5. Gap register

Severity: blocker / major / minor for the facility-vendor use case. Effort: S (< 1 TI), M (1–2 TI), L (2–4 TI), XL
(> 4 TI), where TI is the iteration unit used in the vertical study. Roadmap overlap uses BRD release tags.

| ID | Description | Verdict | Severity | Effort | Roadmap overlap | Dependencies |
|---|---|---|---|---|---|---|
| VRT-G01 | **Vendor master** as a tenant-scoped party: legal name, PAN, GSTIN + constitution (body corporate flag), categories, sites served, contacts (minimal PII), bank details encrypted write-only for export | F3 | blocker | M | R2 vendor directory | VX-15 (`maintenance` or a `vendors` context), module code |
| VRT-G02 | **Vendor document register** with type codes (PSARA, lift maintainer, fire licensed agency, electrical contractor, pest-control licence, CBWTF agreement, insurance, EPF/ESI registration, contract-labour licence), validity daterange, verification status and method, expiry reminders | F3 | blocker | M | MEM-12 pattern (R2) | `compliance` context (VX-15), communications templates |
| VRT-G03 | **Owner-side compliance register** linking statutory items (fire NOC, Form B certificates, lift licences per lift, SPCB CTO, structural audit) to the vendor that services them | F3 | major | M | none in BRD; VX-15 | G02, assets (R3) |
| VRT-G04 | **Contracts/AMC** with rate models (lump sum, man-month by role × shift, per visit, per kg, per call-out), SLA metrics and penalty rules as data, renewal notice | F3 | major | L | R3 vendor contracts | G01 |
| VRT-G05 | **Purchase request → quotes → approval → PO/award**, configurable minimum quotes and value thresholds, committee quorum approval with recorded votes and conflict-of-interest declaration | F3 | major (associations) | L | not in BRD; owner ruling on "expense management" | shared approval engine (also VX-10, PAY-07) |
| VRT-G06 | **Work orders** from helpdesk and PPM assigned to vendors, technician check-in/out, photos, checklists, SLA timers | F3 | major | L | R2 helpdesk, R3 PPM | VX-15 `maintenance`, VX-17 grants |
| VRT-G07 | **Contract-staff deployment and attendance** per post/shift, ingested via API/CSV from agency systems or a guard app; no hardware drivers | F3 | major (security, housekeeping) | M | R2 staff attendance | G04; hardware out of MVP |
| VRT-G08 | **Vendor bill capture and three-way match** (contract/PO, attendance or completed work orders, bill), SLA deductions, maker-checker approval, `recorded_paid` with external reference | F3 + BRD amendment | major | L | conflicts with "expense management" out of scope | G04, G05, G07 |
| VRT-G09 | **Tax flags on vendor bills**: TDS section code (s.393 IT Act 2025 table entry / legacy 194C), rate, threshold tracking per vendor per FY; GST RCM flag (security services from non-body-corporate) | F3 | major | M | — | G01 constitution flag; counsel/CA |
| VRT-G10 | **Tally / Zoho Books export of purchase vouchers and vendor masters** (file first, API later) | F2 | major | M | RPT-11 (R2) | G08 |
| VRT-G11 | **Monthly principal-employer checklist** per contractor (wage proof, EPF ECR/ESI challans, licence validity, minimum-wage rate per state notification as data) with alerts and evidence | F3 | major | M | — | G02, G07 |
| VRT-G12 | **Vendor technician identities** across tenants with expiring grants, MFA, platform suspend | F2 | blocker for G06 | M | IAM-08, IAM-11 (R2) | VX-17 |
| VRT-G13 | **Vendor portal** (vendor org uploads documents once, sees its work orders and bill status per tenant separately) | F3 | minor (MVP of the line), major for IFM channel | L | — | G12; isolation design §9 |
| VRT-G14 | **Scorecards** and `rpt_*` views (SLA, attendance, complaints, lapses) | F3 | minor | M | R2 reports | G04, G06, G07 |
| VRT-G15 | **Recharge** of vendor costs to accounts (repair levy, marketing fund, DG units) via Receivables drafts | F2 | minor | S | BIL-08 | outbox event |
| VRT-G16 | **Concessionaire revenue share / minimum guarantee** billing (malls, clubs, canteens) | F2 | major for mall/club | M | Track B gap (revenue share) | Receivables |
| VRT-G17 | **BMW manifest log** with CBWTF agreement link (quantities by category, barcode refs, no patient data) and Form IV data export | F3 | major (hospital wedge only) | S | VX-15 | G02 |
| VRT-G18 | **School transport contractor compliance** (vehicle fitness, permits, driver verification status, attendant) | F3 | major (school wedge) | S | Track D SCH-G15 | G02; GPS F4 |
| VRT-G19 | **Mess per-head counts** feeding caterer bill verification (hostel/PG) | F3 | minor | S | — | G08; data minimisation |
| VRT-G20 | **Shared approval engine** (maker-checker, thresholds as data, quorum) used by refunds (VX-10), payment reversal (PAY-07), payables | F2/F3 | major (cross-cutting) | M | PAY-07 (I5, exists for reversals) | ADR needed |
| VRT-G21 | **Licence look-up integrations** (PSARA public list, state lift/fire licensed-agency lists, GSTIN validation, PAN-name match) | F4 → adapter | minor | S each | — | §7; manual verification first |
| VRT-G22 | **GST e-invoice IRN / QR validation** of inward vendor invoices (verify signed QR offline; IRN status via GSP where licensed) | F4 → adapter | minor | M | — | GSP partner |
| R-VRT-01 (rejected) | Executing vendor payments / payouts | F4 | — | — | — | 03 C6, VX-10 D13 |
| R-VRT-02 (rejected) | Payroll for society staff | F4 | — | — | — | BRD out of scope |
| R-VRT-03 (rejected for now) | B2B procurement marketplace with commission | F4 | — | — | — | §8 |

## 6. Regulatory impacts on design

| Topic | What the law says (summary; verify) | Design impact | Citation |
|---|---|---|---|
| **PSARA 2005** | A private security agency needs a licence from the Controlling Authority of each state where it operates; a central licensing portal with public "Know your Agency" listing and police antecedent verification exists | Document type `psara_licence` per state with validity; verification method "checked against psara.gov.in public list" recorded with date and verifier; alert on expiry; block new deployments (warning, not hard block) if lapsed | [PSARA portal](https://psara.gov.in/); [Private Security Agencies (Regulation) Act 2005, India Code](https://www.indiacode.nic.in/bitstream/123456789/2024/1/A2005-29.pdf); [Goa Home Department note on PSARA portal registration](https://www.goa.gov.in/wp-content/uploads/2025/02/DEPARTMENT-OF-HOME.pdf); [West Bengal PSA licensing portal](https://home.wb.gov.in/psa) |
| **OSH Code 2020 (contract labour)** | In force 21 Nov 2025; contract-labour provisions apply at 50+ contract workers (up from 20 under CLRA 1970); principal employer must provide welfare facilities and is liable for unpaid wages, recovering from the contractor; registration thresholds per secondary sources (verify) | Principal-employer checklist (G11); headcount per contractor per establishment to know when thresholds bite; evidence store | [OSH Code 2020 text (PRS)](https://PRSINDIA.org/files/bills_acts/bills_parliament/2020/Occupational%20Safety,%20Health%20And%20Working%20Conditions%20Code,%202020.pdf); [India Briefing: contract labour under the OSH Code](https://www.india-briefing.com/news/india-contract-labour-laws-osh-code-47641.html/); [LKS: OSH Code](https://employmentlaw.lkslaw.com/labour-codes/osh); [TaxGuru: Contract labour under OSH Rules 2026](https://taxguru.in/?p=1072788) |
| **Code on Wages 2019** | In force 21 Nov 2025; minimum wages apply to all employees; state minimum-wage notifications remain the baseline; floor-wage status reported inconsistently | Minimum-wage rates per state/category/zone as **data with effective dates**, never constants; compare contract man-month rate against rate × days for a "below minimum wage" warning | [PIB backgrounder on Labour Codes](https://pib.gov.in/PressReleasePage.aspx?PRID=2198662); [PRS: Code on Wages (Central) Rules 2026](https://prsindia.org/billtrack/code-on-wages-central-rules-2026); [Taxmann: Code on Wages guide](https://www.taxmann.com/post/blog/analysis-the-code-on-wages/) |
| **EPF / ESI via Social Security Code 2020** | Principal employer can be exposed for contractor's default on contributions, especially where the contractor lacks its own code or the PE supervises; recovery from contractor bills or deposit | Store contractor EPF/ESI establishment codes; monthly ECR/challan upload per contract; holdback rule (data) on bill approval if evidence missing — a warning, not an accounting entry | [Khaitan & Co ERGO, Feb 2021](https://khaitanco.com/sites/default/files/2021-02/Ergo_05022021_0.pdf); [Corporate Professionals: contractor and PE duties under labour codes](https://www.corporateprofessionals.com/articles/contractor-principal-employer-duties-obligations-and-vicarious-liabilities-under-labour-codes/); [Cyril Amarchand: Social Security Code](https://www.cyrilshroff.com/wp-content/uploads/2025/11/The-Social-Security-Code.pdf) |
| **TDS on contractor payments** | From 1 Apr 2026, s.393(1) table of the Income-tax Act 2025 replaces s.194C for payments to contractors (1%/2%, single and aggregate thresholds per commentary) | Vendor bill carries TDS code (new and legacy section by payment date), rate, base; per-vendor FY aggregate for threshold warning; **computation authority remains the accountant/Tally**; codes and rates are data | [Income Tax Dept: section 393](https://www.incometaxindia.gov.in/w/section-393-6); [Taxmann: section 393 TDS](https://www.taxmann.com/post/blog/section-393-income-tax-act-2025-tds); [India Briefing: section 393](https://www.india-briefing.com/news/section-393-income-tax-act-2025-tds-rules-rates-compliance-guide-44450.html) |
| **GST RCM on security services** | Notification 29/2018-CT(Rate), w.e.f. 1 Jan 2019: a registered recipient pays GST under reverse charge on security services supplied by any person other than a body corporate | Vendor master `constitution` (body corporate or not); RCM flag on bills when recipient (association/collecting entity) is GST-registered; export carries RCM marker. Many RWAs are unregistered: flag only matters if registered | [GST Council: 29/2018-Central Tax (Rate)](https://gstcouncil.gov.in/node/4500); [TaxGuru: security services under RCM](https://taxguru.in/goods-and-service-tax/security-services-reverse-charge-mechanism-gst.html) |
| **GST e-invoicing (inward)** | Suppliers with AATO > ₹5 crore must issue e-invoices with IRN/QR; from 1 Apr 2025, AATO ≥ ₹10 crore must report within 30 days | Large IFM/AMC vendors will send IRN invoices; capture IRN and verify signed QR; smaller vendors won't | [GSTN advisory on 30-day limit (MahaGST copy)](https://www.mahagst.gov.in/public/uploads/gstnadvisory/1760531580_293%20Advisory%20Time%20Limit%20for%20Reporting%20e%20Invoice%20on%20the%20IRP%20Portal%20%20Lowering%20of%20Threshold%20to%20AATO%2010%20Crores%20and%20Above.pdf); [Tally: e-invoicing limit](https://tallysolutions.com/gst/e-invoicing-limit-india/) |
| **State Lift Acts** | E.g. Maharashtra Lifts, Escalators and Moving Walks Act 2017 commenced 1 Nov 2026 with 2026 Rules: Chief Electrical Inspector licenses erection/maintenance contractors; licence holders run audits/tests per schedules. Other states have their own Acts and inspectorates | Per-lift asset with licence-to-operate validity and last test; maintainer licence on vendor; state-specific schedules as data | [Maharashtra Act 2017 (PRS)](https://prsindia.org/files/bills_acts/acts_states/maharashtra/2018/2018MH15.pdf); [TaxGuru: Maharashtra Lifts Rules 2026](https://taxguru.in/corporate-law/maharashtra-lifts-escalators-moving-walks-rules-2026.html); [Elevator World overview](https://elevatorworld.com/?p=47581) |
| **Fire safety** | E.g. Maharashtra Fire Prevention and Life Safety Measures Act 2006: owner/occupier furnishes Form B from a Licensed Agency twice a year (January, July); agencies licensed by the Director (Form M). Extinguishers per IS 2190 (quarterly inspection, annual thorough inspection per secondary summaries) | Recurring compliance item "Form B" every Jan/Jul with evidence; licensed-agency licence on vendor; PPM schedules from IS 2190 as templates (data) | [Maharashtra Fire Act 2006 (mahafireservice)](https://mahafireservice.gov.in/directorate/fire-act/2006/English.pdf); [Guidelines to issue Form B](https://mahafireservice.gov.in/circular/Guidelines%20to%20issue%20Form%20B.pdf); [FPJ: Form B mandatory](https://www.freepressjournal.in/amp/mumbai/mumbai-fire-safety-week-begins-form-b-mandatory-for-all-structures); [BIS IS 2190:2010](https://law.resource.org/pub/in/bis/S03/is.2190.2010.pdf) |
| **STP / SPCB** | Consent to Establish and Consent to Operate from SPCB; CTO conditions on quality, quantity, online monitoring at STP outlet, recycling; OC can depend on CTO | Compliance items for CTO validity; monthly lab report evidence; operator vendor link; **no ingestion of OCEMS data in MVP** | [MPCB consent committee minutes example](https://www.mpcb.gov.in/sites/default/files/cc-meetings/minutes/Web_2nd_CC_meeting_of_2018_19_on_2562018_19072018.pdf); [NGT affidavit on STP consents](https://www.greentribunal.gov.in/sites/default/files/news_updates/Comprehensive%20Affidavit%20by%20R%201%20in%20EA%20No.17%202023%20(page%20nos.293%20301).pdf) |
| **Bio-Medical Waste Rules 2016** | Occupier hands waste to a CBWTF; CBWTF runs barcode and GPS; annual report Form IV by 30 June | CBWTF agreement as vendor document with expiry; manifest quantities by category; Form IV data export. No patient data | [CPCB bio-medical page](https://cpcb.nic.in/bio-medical/); [Odisha SPCB: duties of the occupier](https://ospcboard.odisha.gov.in/wp-content/uploads/2017/01/Duties-of-the-occupier.pdf); [Bar-code guidelines for HCFs and CBWTFs](https://dste.py.gov.in/ppcc/pdf/Guidelines/Guidelines_for_Bar_Code_System_for_HCFs_and_CBWTFs.pdf) |
| **Association procurement** | E.g. Maharashtra model bye-laws: committee may spend on repairs up to a limit without tenders; above it, tenders, general-body approval, then contract | Thresholds and approval routes as tenant/property settings; tender evidence; GB resolution reference | [Model bye-laws (WIRC-ICAI copy)](https://old.wirc-icai.org/images/material/MODEL-BYE-LAWS-2014-RSP.pdf); [Moneylife: awarding tenders for major repairs](https://moneylife.in/article/housing-society-problems-and-solutions-awarding-tenders-for-major-repairs-and-breakup-of-maintenance-charges/72032.html) |
| **DPDP Act 2023** | Contract staff, technicians and guards are data principals; the association/institution is the fiduciary for its contractor records; PropSquare is processor | Minimise: no ID documents of individual guards by default (agency attests police verification); if stored, short retention and crypto-shredding per ADR-0014; no PII in logs | Security model `docs/research/vertical-expansion/artifacts/security-privacy-model.md` §9.5; ADR-0014 |

## 7. Integration map

| System | Direction | Purpose | Style | Notes |
|---|---|---|---|---|
| **Tally Prime** | PropSquare → Tally | Vendor masters (ledgers under Sundry Creditors), purchase/journal vouchers for approved bills, payment vouchers for recorded payments, TDS/RCM markers | **File export first** (XML import via Gateway of Tally → Import → Vouchers), later HTTP XML to a local Tally server only via a customer-run connector | BRD integrations table "File export first, API later". Tally XML import fails silently on bad ledgers: export must be idempotent with stable GUIDs (UUID v7). [Tally: import vouchers](https://help.tallysolutions.com/article/te9rel64/Data_Management/DM_Import_Vch.htm); [Tally XML integration](https://help.tallysolutions.com/xml-integration/) |
| **Zoho Books** | PropSquare → Zoho | Vendors (contacts), bills, vendor payments | CSV import first; later REST API (`/books/api/v3/bills`, `/vendor-payments`) with OAuth per tenant, credentials encrypted, write-only | [Zoho Books API: Bills](https://zoho.com/books/api/v3/bills); [Zoho Books API: Vendor payments](https://zoho.com/books/api/v3/vendor-payments) |
| GST e-invoice (inward) | Vendor → PropSquare | Verify signed QR on vendor invoice; store IRN | Offline QR signature verification against NIC public key; IRN status lookup only via a licensed GSP partner | Adapter in infrastructure; inbound payload parsing with Zod in infrastructure only |
| GSTIN / PAN validation | PropSquare → GSP / provider | Validate GSTIN status and legal name at onboarding | Provider adapter with fake for tests | No PII in URL params; cache results |
| PSARA / state licence look-ups | Staff (manual) | Verify agency licence | **Manual first** (staff checks public list, records method/date); scraping state portals is fragile and may breach terms | [PSARA portal](https://psara.gov.in/) |
| Attendance sources | Agency system / guard app / biometric vendor → PropSquare | Daily post/shift attendance | Inbound API with service-account credentials (VX-17) or CSV upload; idempotent inbox; **no device drivers** (hardware out of MVP) | Counts and staff ids per contractor, minimised |
| IFM CAFM (Facilio, in-house) | Bidirectional | Work orders and PPM status where the IFM runs its own CAFM | Outbound webhooks (VX-16) and inbound events | Avoid becoming a second CAFM for IFM-run sites |
| Communications | Internal | Expiry reminders, approval requests, work-order notifications | Outbox events → communications (ADR-0018) | Templates as data |
| Receivables | Internal | Recharges, concessionaire billing | Event → Receivables drafts | Never posts from outside |

## 8. Business models and competitors

### 8.1 Models

| Model | Description | Assessment |
|---|---|---|
| **SaaS module (estate operations add-on)** | Per property or per asset / per vendor contract pricing; part of W5 | Primary. Matches VX-15 and the earlier study's "estate operations add-on: per sq ft or per asset count" (01 §9) |
| **IFM / security-agency channel partnership** | IFMs (e.g. Sodexo, ISS, Updater, BVG — Track B §1.4) or large security agencies deploy PropSquare at their client sites for helpdesk, attendance, compliance evidence; revenue share or reseller | Strong for commercial/hospital/campus where the IFM runs operations. Risk: the IFM is also the party being scored, so the association/owner must own the tenant and data |
| **Vendor-side subscription** | Vendor firms pay to maintain one compliance profile across clients, receive work orders, track bill status | Attractive later; requires a multi-tenant vendor org model (§9). Do not charge vendors for access to clients' tenders (conflict of interest) |
| **Procurement marketplace / commission** | PropSquare lists vendors and takes commission on contracts | **Not recommended.** BRD excludes a marketplace for home services; a B2B marketplace adds conflict of interest with the association's tender duty and possible intermediary/aggregator exposure |
| **Compliance-as-a-service partners** | CA firms / compliance consultants operate the principal-employer checklist for many associations | Good channel; similar to "CA firms" channel in the earlier study (D14) |

### 8.2 Competitors and alternatives (vendor claims unverified)

| Player | Relevant features | Source |
|---|---|---|
| MyGate (ERP) | Vendor master, purchase request → RFQ → PO, bill booking linked to PO, MRN, staff attendance via guard app/QR/biometric, accounting | [MyGate expense management](https://mygate.com/expense-management); [MyGate vendor bill management](https://mygate.com/blog/housing-society/vendor-bill-management/) |
| ADDA | Purchase workflow for community procurement, accounting | [ADDA blog: Purchase Workflow](https://adda.io/blog/wp-json/wp/v2/posts/18728) |
| NoBrokerHood | Staff and visitor management, amenities; no clear vendor/work-order module found | [NoBrokerHood features](https://nobrokerhood.com/solutions/nobrokerhood-features) |
| Facilio | CAFM: work orders, contractor/vendor management, PPM, connected buildings (commercial) | [Facilio FM software](https://facilio.com/product/facility-management-software/) |
| SpaceBasic | Hostel/campus housing: mess planning, dining attendance, cashless; laundry feedback | [SpaceBasic](https://spacebasic.com/); [Capterra listing](https://www.capterra.com/p/10025548/SpaceBasic/) |
| Tally Prime / Zoho Books | Payables, TDS, GST incl. RCM — the books of account | Partner, not compete |
| IFM in-house CAFM | Operated by IFM for client | Channel or integration |

**Positioning.** MyGate/ADDA already offer society-side procurement and bill booking, so P0 (directory only) would be
uncompetitive for associations. PropSquare's differentiation should be: (a) **statutory compliance evidence**
(principal employer, licences, Form B, lift, CTO, BMW) tied to vendors and assets, (b) **multi-property operator view**
for management companies (one tenant, many properties — the BRD's core shape), (c) clean export to the customer's
books rather than a second ledger.

## 9. Risks against CLAUDE.md non-negotiables and mitigations

| Risk | Non-negotiable | Mitigation |
|---|---|---|
| Payables drift into moving money (bank payouts, "pay now" buttons) | 9 (payment truth only from gateway), 03 C6 posture, Q-13 | `recorded_paid` with external reference only; no bank credentials, no payout APIs; copy says "recorded"; any future payout goes through VX-10 D13 owner ruling |
| Payables become an accounting system (GL, vendor ledger balances treated as books) | BRD out of scope "full double-entry accounting, expense management" | Register + export; no trial balance; Tally/Zoho remain books; BRD amendment states the boundary explicitly |
| Mixing payables into Receivables' ledger / number series | 6, 7 (ledger-first, gapless series for **our** documents) | Separate context (`vendors` or `procurement`); vendor bill numbers are vendor's display fields; no `number_series`; if PropSquare ever issues POs with numbers, they get their own non-financial series (gapless not required, still never identifiers) |
| Vendor bill / PO numbers used as identifiers | 8 | UUID v7 routes; vendor number only a display/filter field on staff list endpoints |
| **Tenant isolation for vendors serving many tenants** (an IFM or security agency at 40 societies across 10 tenants) | 3 (release blocker) | Vendor is **per-tenant** party record; a global "vendor organisation" (for vendor portal) exists only in identity-like global scope with **per-tenant links**; no cross-tenant search, inbox or aggregation (VX-17); vendor users have expiring grants, MFA at 2+ tenants; isolation tests for every vendor-portal endpoint and worker job; vendor documents uploaded "once" are **copied per tenant on consent**, never shared rows |
| Cross-context writes (approval updates both payables and Receivables recharge) | 11, §5 | Outbox event; Receivables drafts in its own transaction; idempotent consumer |
| DPDP for contract staff (guards, housekeepers, technicians) | 14, §10, ADR-0014 | Collect counts and agency-issued staff codes, not Aadhaar/ID scans; if photos/ID needed for gate, keep in `visitors`/staff with short retention; crypto-shred per person; no PII in logs; agency attests police verification |
| Compliance register gives false assurance ("PropSquare says compliant") | — (product liability) | Wording: "evidence on file / expired / missing", never "compliant"; verification method recorded; disclaimer; never claim NABH/fire compliance (01 §8) |
| Statutory rates hard-coded (minimum wages, TDS rates, RCM) | 12 | Effective-dated reference data, tenant-overridable, sourced from CA/counsel; versioned |
| Hardware attendance devices | BRD out of MVP | API/CSV ingestion only |
| Approval thresholds per organisation type in code | 12 | Settings with BRD-style defaults; no per-org-type branches |
| Domain impurity (SLA timers, expiry) | §4 deterministic domain | Injected clock; simulated-clock tests for reminders and SLA |
| Boundary principle in hospitals (patient attendants, dietary) | 01 §3 | Facility-side only: manpower contracts, counts, manifests; never patient linkage |

## 10. Open questions (candidates, not registered)

1. **Payables boundary (owner):** accept P1 "approve and record, export" as a BRD amendment to R3 "vendor contracts",
   given "expense management" is out of MVP scope? Or stay at P0 directory?
2. **Context shape (architecture):** extract `vendors`/`procurement` from `maintenance` from day one (because
   payables, approvals and compliance checklists have different actors and retention from tickets), or follow VX-15
   option C and extract later?
3. **Shared approval engine:** one maker-checker/quorum mechanism for refunds (VX-10), payment reversals (PAY-07) and
   procurement, or per-context approvals?
4. **Vendor organisation across tenants:** is a global vendor org (for a vendor portal and vendor subscriptions)
   acceptable under DPDP and isolation rules, with PropSquare as controller of platform account data (security model
   §1 open point)?
5. **Principal-employer checklist scope (counsel):** which obligations apply to RWAs/co-op societies vs companies under
   the OSH and Social Security Codes and state rules; registration thresholds; whether the society is an
   "establishment".
6. **TDS/RCM (CA):** does PropSquare compute or only carry codes? Proposal: carry codes and amounts entered/defaulted;
   Tally computes and files.
7. **Licence verification:** manual only, or integrate state portals where an official API exists? Terms of use for
   PSARA public lists.
8. **IFM channel:** who owns the tenant when an IFM brings PropSquare to a client site — the client (recommended) or
   the IFM?
9. **Attendance evidence:** is agency-system CSV/API enough for bill verification, or will buyers require device
   integrations (pushing R3 access-control integrations forward)?
10. **Concessionaires:** confirm revenue-share and MG billing stays in Receivables (Track B gap) and that a vendor can
    be both payee (payables) and account (Receivables) with a cross-context UUID link only.
11. **Vertical priority:** which vertical leads for this line — associations (principal-employer pain, MyGate parity),
    hospitals (BMW/NABH evidence, IFM channel) or schools (transport contractor compliance)?
12. **Retention:** vendor documents, attendance, manifests (BMW 5 years per Track B) — retention per class needs counsel.

## 11. Sources

Repository: `CLAUDE.md`; `docs/brd/PropSquare-BRD-v0.0.2.extracted.txt` (p.7 roadmap and out-of-scope; RPT-11;
MEM-12; integrations table); `docs/research/vertical-expansion/01-consolidated-report.md` (CAP-14, CAP-16, §8, §9);
`03-cross-functional-review.md` (C6); `artifacts/context-map.md`; `artifacts/adr-drafts/VX-10`, `VX-15`, `VX-17`;
`artifacts/security-privacy-model.md` (§1, T17, §9.5); `tracks/B-hospitals-large.md` (§1.4, §3, §5.2);
`tracks/D-schools-k12.md` (estate, transport, canteen rows); `packages/domain/tenancy/src/modules.ts`;
`packages/domain/identity/src/grants.ts`; `infra/db/migrations/0033_receivables_plans.sql`.

Web:
- [PSARA licensing portal](https://psara.gov.in/)
- [Private Security Agencies (Regulation) Act 2005 — India Code](https://www.indiacode.nic.in/bitstream/123456789/2024/1/A2005-29.pdf)
- [Goa Department of Home — PSARA portal note](https://www.goa.gov.in/wp-content/uploads/2025/02/DEPARTMENT-OF-HOME.pdf)
- [West Bengal Private Security Agencies Licensing Portal](https://home.wb.gov.in/psa)
- [GST Council — Notification 29/2018-Central Tax (Rate)](https://gstcouncil.gov.in/node/4500)
- [TaxGuru — Security services under reverse charge](https://taxguru.in/goods-and-service-tax/security-services-reverse-charge-mechanism-gst.html)
- [PRS — Occupational Safety, Health and Working Conditions Code 2020](https://PRSINDIA.org/files/bills_acts/bills_parliament/2020/Occupational%20Safety,%20Health%20And%20Working%20Conditions%20Code,%202020.pdf)
- [India Briefing — Contract labour laws under the OSH Code](https://www.india-briefing.com/news/india-contract-labour-laws-osh-code-47641.html/)
- [LKS — OSH Code](https://employmentlaw.lkslaw.com/labour-codes/osh)
- [TaxGuru — Contract labour under OSH Rules 2026](https://taxguru.in/?p=1072788)
- [PIB — Labour Codes backgrounder](https://pib.gov.in/PressReleasePage.aspx?PRID=2198662)
- [PRS — Code on Wages (Central) Rules 2026](https://prsindia.org/billtrack/code-on-wages-central-rules-2026)
- [Taxmann — Code on Wages guide](https://www.taxmann.com/post/blog/analysis-the-code-on-wages/)
- [Khaitan & Co — ERGO on principal employer PF/ESI liability](https://khaitanco.com/sites/default/files/2021-02/Ergo_05022021_0.pdf)
- [Corporate Professionals — Contractor and principal employer duties under labour codes](https://www.corporateprofessionals.com/articles/contractor-principal-employer-duties-obligations-and-vicarious-liabilities-under-labour-codes/)
- [Cyril Amarchand Mangaldas — The Social Security Code](https://www.cyrilshroff.com/wp-content/uploads/2025/11/The-Social-Security-Code.pdf)
- [Income Tax Department — Section 393](https://www.incometaxindia.gov.in/w/section-393-6)
- [Taxmann — Section 393 Income-tax Act 2025 TDS](https://www.taxmann.com/post/blog/section-393-income-tax-act-2025-tds)
- [India Briefing — Section 393 unified TDS framework](https://www.india-briefing.com/news/section-393-income-tax-act-2025-tds-rules-rates-compliance-guide-44450.html)
- [GSTN advisory — 30-day e-invoice reporting at AATO ≥ ₹10 crore (MahaGST copy)](https://www.mahagst.gov.in/public/uploads/gstnadvisory/1760531580_293%20Advisory%20Time%20Limit%20for%20Reporting%20e%20Invoice%20on%20the%20IRP%20Portal%20%20Lowering%20of%20Threshold%20to%20AATO%2010%20Crores%20and%20Above.pdf)
- [Tally Solutions — E-invoicing limit in India](https://tallysolutions.com/gst/e-invoicing-limit-india/)
- [PRS — Maharashtra Lifts, Escalators and Moving Walks Act 2017](https://prsindia.org/files/bills_acts/acts_states/maharashtra/2018/2018MH15.pdf)
- [TaxGuru — Maharashtra Lifts, Escalators and Moving Walks Rules 2026](https://taxguru.in/corporate-law/maharashtra-lifts-escalators-moving-walks-rules-2026.html)
- [Elevator World — Maharashtra Lifts Act 2017 overview](https://elevatorworld.com/?p=47581)
- [Maharashtra Fire Prevention and Life Safety Measures Act 2006](https://mahafireservice.gov.in/directorate/fire-act/2006/English.pdf)
- [Maharashtra Fire Services — Guidelines to issue Form B](https://mahafireservice.gov.in/circular/Guidelines%20to%20issue%20Form%20B.pdf)
- [Free Press Journal — Form B mandatory for all buildings](https://www.freepressjournal.in/amp/mumbai/mumbai-fire-safety-week-begins-form-b-mandatory-for-all-structures)
- [BIS IS 2190:2010 (public resource copy)](https://law.resource.org/pub/in/bis/S03/is.2190.2010.pdf)
- [MPCB consent committee minutes (STP conditions example)](https://www.mpcb.gov.in/sites/default/files/cc-meetings/minutes/Web_2nd_CC_meeting_of_2018_19_on_2562018_19072018.pdf)
- [NGT — affidavit on STP consents (EA 17/2023)](https://www.greentribunal.gov.in/sites/default/files/news_updates/Comprehensive%20Affidavit%20by%20R%201%20in%20EA%20No.17%202023%20(page%20nos.293%20301).pdf)
- [CPCB — Bio-medical waste](https://cpcb.nic.in/bio-medical/)
- [Odisha SPCB — Duties of the occupier (BMW)](https://ospcboard.odisha.gov.in/wp-content/uploads/2017/01/Duties-of-the-occupier.pdf)
- [Guidelines for bar-code system for HCFs and CBWTFs](https://dste.py.gov.in/ppcc/pdf/Guidelines/Guidelines_for_Bar_Code_System_for_HCFs_and_CBWTFs.pdf)
- [WIRC-ICAI — Model bye-laws 2014 (Maharashtra CHS)](https://old.wirc-icai.org/images/material/MODEL-BYE-LAWS-2014-RSP.pdf)
- [Moneylife — Awarding tenders for major repairs](https://moneylife.in/article/housing-society-problems-and-solutions-awarding-tenders-for-major-repairs-and-breakup-of-maintenance-charges/72032.html)
- [MyGate — Expense management](https://mygate.com/expense-management)
- [MyGate — Vendor bill management](https://mygate.com/blog/housing-society/vendor-bill-management/)
- [ADDA — Purchase Workflow post](https://adda.io/blog/wp-json/wp/v2/posts/18728)
- [NoBrokerHood — Features](https://nobrokerhood.com/solutions/nobrokerhood-features)
- [Facilio — Facility management software](https://facilio.com/product/facility-management-software/)
- [SpaceBasic](https://spacebasic.com/); [SpaceBasic on Capterra](https://www.capterra.com/p/10025548/SpaceBasic/)
- [Zoho Books API — Bills](https://zoho.com/books/api/v3/bills); [Zoho Books API — Vendor payments](https://zoho.com/books/api/v3/vendor-payments)
- [Tally — Import vouchers](https://help.tallysolutions.com/article/te9rel64/Data_Management/DM_Import_Vch.htm); [Tally — XML integration](https://help.tallysolutions.com/xml-integration/)

Caveats: several statutory details (OSH registration thresholds, floor wage status, TDS thresholds, lift inspection
frequency, IS 2190 intervals) come from secondary commentary and differ across sources; competitor features are from
vendor marketing and are unverified.
