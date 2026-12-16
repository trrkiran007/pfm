# Discovery, pilot and economics — vertical expansion

2026-12-13 · research artifact · **descriptive, non-binding**

> Business-side artifact requested by R1 (F03, F04, F08, F09, F10, F11, F24, §4–§8) and accepted in
> [03-cross-functional-review.md](../03-cross-functional-review.md). **Every number marked ⚑ is a placeholder**
> to be replaced by discovery evidence; none is research. Vendor capabilities and prices are **unverified**.
> Tax statements need CA confirmation (OQC-11). Nothing here is a customer commitment.

---

## 1. Wedge 1a: bottom-up sizing plan

**Segment.** Adult-only housing (residents 18+): PG and co-living for working professionals and college
students aged 18+, industrial and corporate worker dormitories, working-women hostels. Minors' hostels (1b)
and coaching hubs are excluded (R1-F05, D16).

### 1.1 Cities (8–10)

| Cluster | Cities | Why |
|---|---|---|
| IT and services hubs | Bengaluru, Hyderabad, Pune, Chennai, Gurugram/Noida (NCR) | Highest PG and co-living density; chains present |
| Manufacturing and electronics clusters | Sriperumbudur–Oragadam (Chennai belt), Hosur, Sanand (Ahmedabad), Noida/Greater Noida | Worker dormitories with corporate buyers |
| Education-adjacent, adult | Kota is **excluded**; instead Indore or Coimbatore (college PGs with 18+ residents) | Tests the college-PG sub-segment without minors |

### 1.2 Bands and what to count

| Band (beds per operator) | Buyer shape (R1-F24) | Count per city | Beds under management | Current tools |
|---|---|---|---|---|
| < 150 | Owner-operator | Count only (below the commercial floor, D15) | ⚑ | Spreadsheets, UPI QR, RentOk-type apps |
| 150–500 | Owner-operator or small chain | ⚑ | ⚑ | |
| 500–3,000 | Regional chain, management company | ⚑ | ⚑ | |
| > 3,000 | National chain (often in-house stack) | ⚑ | ⚑ | |
| Dormitories 300+ | Employer or facility contractor | ⚑ | ⚑ | |

**Sources to build the counts** (to be validated, not assumed): listing platforms and aggregators (operators
by city and bed count), State shops-and-establishments or trade-licence registers where public, GST registration
search by business description, industrial-park and SEZ dormitory disclosures, employer ESG reports, industry
associations of PG and co-living operators. Record each count with its source and date.

**SAM formula.** Σ over cities and bands ≥ 150 beds: operators × average beds × expected price per bed (§3),
less the share of national chains with in-house stacks.

### 1.3 Interview plan (15–20 interviews)

| Quota | Interviews |
|---|---|
| Co-living chains (500+ beds) | 4–5 |
| Owner-operators 150–500 beds | 5–6 |
| Worker dormitories (employer or contractor) | 3–4 |
| Working-women hostels | 2 |
| College PG with 18+ residents | 1–2 |
| Channel candidates (CA firm serving PGs, aggregator, IFM vendor) | 2–3 (in addition) |

### 1.4 Interview guide

1. Portfolio: properties, beds, cities, occupancy, average stay, share of residents staying < 90 days.
2. Money today: billing cadence, rent + food + utilities split, collection channels (UPI, cash, bank), month-end
   reconciliation hours, defaults, deposit size and refund practice and time.
3. Tax: GST registration; how 12A-exempt stays are documented today; early exits; who files (in-house or CA).
4. Documents residents ask for: rent receipts (HRA), deposit receipts, no-dues.
5. Compliance: police verification, Aadhaar copies (how stored), State deposit caps awareness.
6. Tools: current stack, cost, what they would drop; who decides; budget owner.
7. Pain ranking: collections, deposits and refunds, reconciliation, notices, room allocation, maintenance.
8. Willingness to pay: per bed per month vs flat fee; reaction to ⚑ price points; GST-inclusive view for
   unregistered operators; preference for annual vs monthly.
9. Onboarding: data available (resident list, opening balances); acceptable time to go live.
10. Support expectations: hours, language, channel (D19).
11. Pilot interest: willing to sign an LOI for a **paid** pilot at a disclosed discount (D17)?

**Output.** A one-page summary per interview (no personal data of residents; business contact details stay
in the CRM, not in the repository), a coded pain and WTP table, and the SAM update.

---

## 2. Adjacent segments

| Segment | Fit with bed-as-unit core | Minors? | Buyer | Priority call |
|---|---|---|---|---|
| Industrial and worker dormitories | High: beds, rooms, employer payer (CAP-04-lite via billing profile) | No | Employer, facility contractor | **1a candidate** |
| Working-women hostels | High | Mostly no | Operator, trust, State scheme operators | 1a |
| Corporate guest houses and transit hostels | Medium: nightly stays need CAP-12 night model | No | Corporate admin | Wedge 2 |
| Medical-college and nursing hostels | High, plus multi-entity | Some first-years under 18 | Institution estate office | Wedge 2 |
| Hospital staff quarters | High; payroll-deduction export | Families | Hospital estate | Wedge 2 |
| Senior living (estate side only; care stays F4) | Medium | No | Operator | Later; boundary principle applies (no care records) |
| Nursing-school hostels as own buyer | High | Some | School | Wedge 2 |
| Coaching-hub hostels | High technically | **Yes, many** | Operator | **Dropped as lead** (R1-F05); 1b only |
| MOB / chamber rental | Pack on R1 Commercial | No | Building operator | Configuration pack when 3+ operators confirm WTP |

---

## 3. Competitors per wedge

Vendor claims are **unverified**; confirm in discovery.

| Wedge | Competitor / substitute | Why we win | Why we lose |
|---|---|---|---|
| 1a Adult housing | Spreadsheets + Tally/Zoho Books + payment links + UPI QR | Gapless verifiable receipts, ledger-reconciled deposits, automated reminders, bill of supply | Free or already paid for; habit; CA keeps books |
| | SMB PG apps (e.g. RentOk) | Money discipline, audit, multi-property, deposit liability | Cheaper, self-serve today (we are assisted until CAP-18) |
| | In-house stacks at large chains (e.g. Stanza, Zolo) | — (not a target unless they seek to replace) | Built for them |
| | Society platforms that could move into PG (MyGate, NoBrokerHood, ADDA) | Billing depth, deposits, tax documents | Brand, distribution, existing app installs |
| 2 Institutional housing | Institution ERP hostel modules (Camu, MasterSoft, Fedena, Serosoft) | Multi-entity estate billing, quarters, guest house nights, payroll export | Already bundled with the ERP |
| | Spreadsheets + Tally at estate office | Same as 1a | Same as 1a |
| 3 Hospital campus estate | Spreadsheets + Tally | Rent, CAM, revenue share, TDS, gapless GST documents, audit | Low perceived urgency; long cycle |
| | CAFM tools (Facilio, Asset Infinity) | Indian rent, CAM and receipts | Strong helpdesk and PPM; buyers want FM first |
| | Global IWMS (Planon, Archibus, IBM TRIRIGA) | Price, India tax fit | Enterprise credibility, lease accounting |
| | IFM service companies (Sodexo, ISS, JLL, CBRE, Updater, BVG) | Partner, not competitor (D14) | They choose the tool |
| 4 School fee office | School ERPs (Entab, Fedena, Teachmint, regional ERPs) | Cash and cheque lifecycle, verifiable receipts, per-campus settlement, auditor access | ERP bundles fees at near-zero marginal price |
| | Fee-collection fintechs (Easebuzz, gateway-native school-fee products) | Ledger and documents, not just collection | Free to schools (MDR-funded) |
| | Fee-finance NBFCs (Jodo, GrayQuest) | Partners as sponsor payers | Bundle collection with finance |
| 5 University estate | Samarth (public HEIs, free) | — (D11: not targeted) | Free, mandated |
| | Private-university ERPs | Allotment rounds, estate billing, scale | Incumbent integration |

---

## 4. Unit-economics skeleton (placeholders)

All values ⚑. Model per wedge; shown for wedge 1a at a 150-bed operator (R1 §4).

| Line | Wedge 1a (150 beds) | Wedge 2 (institution, 1,000 beds) | Wedge 3 (hospital campus) | How to validate |
|---|---|---|---|---|
| Price | ⚑ ₹40–60 per bed per month; minimum fee ⚑ ₹6,000/month | ⚑ per bed + per entity | ⚑ per campus by bed band + modules | Interviews (WTP), Q-02 |
| ARPA (pre-GST) | ⚑ ₹6–9k/month | ⚑ | ⚑ | Derived |
| **GST effect** | 18% on subscription; creditable for registered operators, a **cost** for unregistered ones | Usually a cost (exempt outward supplies) | A cost for exempt hospital services | CA (OQC-11 item 8); show GST-inclusive price to exempt buyers |
| Infra cost per property and per 1,000 beds | ⚑ NFR-20 implies ~USD 30/property/month at 10 properties; target a few USD at 100+ | ⚑ | ⚑ | **PI-13 on staging** (measure, do not assume) |
| Messaging | Resident (+ optional emergency contact) WhatsApp/SMS/email per cycle: ⚑ messages per bed per month | Resident + guardian may **double** volume | Lessees, staff | Pass through at cost plus margin; BR-COM-06 metering |
| Payment costs | MDR on the customer's own merchant account (not ours) | same | same | No platform float (Q-13) |
| Onboarding cost | ⚑ hours per 150 beds (assisted; G-6 one working day for 300 beds) | ⚑ | ⚑ design-partner effort | Pilot instrumentation |
| Support cost | ⚑ tickets per 100 beds × cost per ticket; evening and weekend hours (D19) | ⚑ | ⚑ | Pilot |
| Gross margin | ⚑ | ⚑ | ⚑ | Derived |
| CAC | ⚑ field-assisted; at ₹6k/month a 12-month payback allows ~₹50–60k fully loaded | ⚑ | ⚑ high (6–12+ month cycle) | Channel pilots |
| Payback | Target ≤ 12 months; **no-go above 18** | ⚑ | ⚑ | Derived |
| Churn | Target logo churn < 2%/month | ⚑ | ⚑ | Pilot cohort |

**NFR-20 check.** Before any price is published, PI-13 must give measured monthly cost for the footprint, and
the model must show cost per bed at 10, 50 and 100 properties. If the infra plus messaging cost per bed exceeds
⚑ 15% of price per bed, revisit price or plan limits.

---

## 5. Channel options (D14)

| Channel | Wedges | Economics (⚑) | Risks |
|---|---|---|---|
| Direct field-assisted sale | 1a chains, 2, 3 | CAC high; works above the commercial floor | Not viable for < 150 beds |
| PG aggregators and listing platforms | 1a | Partner margin ⚑ 15–25% | Conflict if they build their own tools |
| CA firms keeping PG and trust books | 1a, 2, 4 | Referral fee ⚑ | Quality of onboarding |
| IFM vendors | 3, estate ops (W5) | Reseller margin ⚑ | They control tool choice; multi-tenant users (T17) |
| ERP vendors | 4, 5 (D7) | Revenue share ⚑ | Dependency; integration contract (VX-16) |
| Fee-finance partners | 4 | Co-marketing | Sponsor payer model required (CAP-04) |
| Self-serve | 1a small operators | Lowest CAC | Needs CAP-18 self-serve slice (W6); only if the floor is rejected (R1-F11) |

---

## 6. Success metrics per wedge (business acceptance, R1 §6)

Measured at design-partner scale over 2+ billing cycles.

| Wedge | Sellable when |
|---|---|
| 1a Adult housing | ≥ 3 paying operators, ≥ 1,500 beds live; 300-bed onboarding within 1 working day; collection by due date +10 points vs baseline; 100% of payments with a numbered receipt or bill of supply; zero double-let beds; deposit liability reconciles to the ledger every month end; refunds recorded within the operator's SLA; logo churn < 2%/month; cost per bed within model; projected payback ≤ 12 months |
| 1b Minors' hostels | 1a criteria + 100% of under-18 residents with a verifiable guardian consent record before processing; minors excluded from promotional messages (tested); counsel sign-off |
| 2 Institutional housing | ≥ 2 institutions with 2+ collecting entities on one campus; correct document per entity and series; staff-quarter recovery export accepted by payroll; guest-house nights without double booking |
| 3 Hospital estate | 1 signed design partner; outlet rent, CAM and quarters billed for 3 cycles; TDS receivable reconciled to certificates; no patient-identifying field in any payload (contract test); CFO reference |
| 4 School fees | Collection by instalment due date +10 points; counter cash reconciled daily with zero unexplained variance; guardian family payments; concession register accepted by the auditor; State fee-regulation report accepted where applicable |
| 5 University | 1 ERP partnership; 1 private university live on allotment (reproducible from the seed) and estate billing; 30k perf proof passed |

---

## 7. Rule: no live-money pilot on student-as-unit

**No live-money pilot runs on the "student as unit" mapping** (R1 §5, accepted in 03). Posted invoices,
receipts and ledger entries are immutable and gapless (BR-MNY-03, BR-MNY-05), so pilot data would become
permanent wrong history; receipts would lack the student and show the guardian as a unit "owner"; children's
identifiers would be held ahead of CAP-03; plan limits and reports would be distorted; and the features that
decide school deals (instalments, concessions, family payments) would be absent.

**Allowed instead:** discovery and shadow exercises with synthetic or school-exported, de-identified data and
no live collections, to validate fee structures, instalment calendars and counter workflows as input to
W2/W3b requirements.

---

## 8. Business go/no-go checklist (before any wedge build starts)

| # | Gate | Owner | Evidence |
|---|---|---|---|
| 1 | MVP launched; LG-01 (Q-13), LG-04 (DPDP), LG-05 (CA) closed (D3) | Owner | Launch record; gate closures |
| 2 | DPDP timeline confirmed from the Gazette (OQC-05) | Counsel | Dated note |
| 3 | Written CA opinion: 12A incl. early exit and bundled food, bill of supply, fallback rate, TDS rows (OQC-11) | CA | Opinion |
| 4 | Written counsel opinion: Fourth Schedule scope for PG operators, Aadhaar handling, deposit caps (OQC-12) | Counsel | Opinion |
| 5 | Bottom-up SAM for 1a + 15–20 interviews with documented WTP (§1) | GTM | SAM sheet; interview summaries |
| 6 | Pricing (Q-02, D9) incl. per-bed meter, minimum fee, GST-inclusive view for exempt buyers | CFO | Price book |
| 7 | Unit-economics model with infra cost measured on staging (PI-13) (§4) | CFO + SRE | Model |
| 8 | ≥ 3 signed design-partner LOIs for 1a, ≥ 1 paying (D17) | GTM | LOIs |
| 9 | Channel model chosen (D14) | GTM | Decision |
| 10 | BRD revision with requirement IDs for 1a; boundary principle as a business rule | Product | BRD |
| 11 | Support model (hours, languages) costed (D19) | Ops | Plan |
| 12 | Marketing claims reviewed by counsel; brand and positioning decided (D18) | Counsel + GTM | Review note |
| 13 | Payout-truth ruling (D13, OQC-10) | Owner | Ruling |

**No-go triggers:** DPDP obligations in force with LG-04 unresolved; CA unable to give a 12A position; fewer than
3 LOIs after discovery; projected CAC payback above 18 months; tax handling needing per-customer code (NN12).

---

## 9. Pilot plan — wedge 1a

| Item | Plan |
|---|---|
| Design partners (4) | (1) Multi-city co-living chain, 500–3,000 beds; (2) single-city owner-operated PG, 150–500 beds; (3) corporate or industrial worker dormitory, 300+ beds; (4) private college hostel with **18+ residents only** (term cycle optional, probes CAP-05) |
| Commercials (D17) | Paid pilot at a disclosed discount, not free; data processing agreement with PropSquare as processor; written exit and data-return terms; **no custom code commitments** |
| Preconditions | Go/no-go items 1–4, 10 and 13; 1a scope built and tested: bed kind with container rooms, `exclusive_per_unit`, emergency contact as an adult person (no guardian model needed), stay deposit, refund recording with SoD, bill of supply + 12A rule with early exit, no Aadhaar at rest; E2E-V01 and V02 green on staging |
| Duration | ~6 months. Weeks 0–4 onboarding and migration (opening balances, BIL-11); months 2–5 live, ≥ 3 monthly cycles and one move-out wave with deposit refunds; month 6 review. Partner 4 aligned with the July–August intake |
| Instrumentation | Baseline and pilot: collection %, DSO, time-to-receipt, onboarding hours, support tickets per 100 beds, infra and messaging cost per bed, staff hours on reconciliation, refund cycle time |
| Exit to scale | §6 row 1a met by ≥ 3 of 4 partners; ≥ 2 convert to list-price annual contracts; zero sev-1 finance defects (ledger mismatch, numbering gap, double-let); no regulatory complaint |
| Exit to stop or pivot | < 2 conversions; churn or price objection centred on per-bed pricing; tax handling needing per-customer code |
| Out of pilot | Minors (1b); coaching hubs; schools on student-as-unit; payouts executed by PropSquare |
