# Track C — Utilities, connectivity and energy providers

2026-12-13 · research track of the service-vendor ecosystem study · **descriptive, non-binding**

> This track creates no requirement, ruling or decision. Binding sources stay as CLAUDE.md §0 orders them: BRD §7 >
> owner rulings (ADRs, `docs/OPEN_QUESTIONS.md`) > rest of the BRD > CLAUDE.md conventions. Where this note
> conflicts with any of them, they win. Regulatory statements are research summaries of public sources (cited inline,
> full list in §6.9). Many come from secondary commentary, and they are **not legal or tax advice**. Each one carries
> a verification flag where the primary text was not confirmed.

**Study question.** How should PropSquare support the ecosystem of service providers whose services consumers and
facility actors use, required or optional? **This track** covers utilities, connectivity and energy: fixed broadband,
mobile coverage, rooftop towers, TV, intercom/VoIP, piped gas and LPG, electricity (DISCOM, common area, sub-metering,
DG, solar, EV charging), water (municipal, tankers, meters, STP/WTP), waste contractors and smart-home/IoT providers.

**Baseline read.** CLAUDE.md; BRD v0.0.2 (§3 releases, out-of-scope list; §6.7 BIL-01/02, BIL-18; RWA-01; §11
integrations "Access control, IoT … meters" R3; PRK attribute "EV charger"); vertical-expansion study
(`01-consolidated-report.md` CAP-06/09/10/11/15/16, `03-cross-functional-review.md` C6/D13,
`artifacts/schema-deltas.md` V9, `artifacts/adr-drafts/README.md`); code spot-checks listed in §4.1.

---

## Executive summary

- **Utilities are the most frequent money flow in a community after maintenance.** In Indian gated communities and
  malls the property manager or association commonly bills sub-metered electricity, DG backup, water and sometimes
  piped gas to units. Clubs and residential MVP customers will ask for this early. The BRD parks it at **BIL-18
  "Metered charges (water, electricity) from imported readings", P2, R2**.
- **Fit is good where PropSquare is already strong** (charge heads, invoice runs, gapless numbering, ledger,
  verified payments). It is **weak** in four places: (1) no `metered` rating basis or meter/reading model;
  (2) tax lines model only CGST/SGST at a rate and cannot mark a line as **pure-agent reimbursement / outside the
  value of supply** or as exempt; (3) **one collecting entity per property**, while utility pass-through, tower
  rent and maintenance often belong to different legal entities or GST treatments (CAP-10); (4) **prepaid meters**
  hold consumer balances in a vendor's system, which collides with "payment truth only from the gateway" and "never
  hold funds" unless PropSquare stays a viewer.
- **Connectivity and energy providers are mostly not billed through the property.** ISPs, DTH, PNG companies and
  EV charge-point operators (CPOs) contract and bill the consumer directly. The property's role is **access
  (riser, rack, rooftop, parking), licensing, approvals and communications**. These need a provider register,
  access agreements, space licences and outage notices. They overlap the R2 vendor directory and R3 vendor contracts,
  and the earlier study's CAP-11 (licences) and CAP-16 (estate operations).
- **Regulation now points at the property manager.** TRAI's Rating of Properties for Digital Connectivity
  Regulations 2024 (amended 2026) names **Property Managers** as applicants for a connectivity rating. The
  Telecommunications RoW Rules 2024 require written consent for private-property installations. The 2024 amendment
  to the Electricity (Rights of Consumers) Rules lets owners choose a **single-point connection** where the
  association meters, bills and collects on a **no-profit-no-loss** basis. CBIC Circular 206/18/2023 treats
  electricity recovered **at actual cost as a pure agent** as outside the value of supply.
- **Recommended wedge:** **"Utility pass-through billing" on the existing receivables engine**: a `metered`
  plan-line kind with imported readings (CSV first), slab tariffs as data, a per-line **tax treatment**
  (`taxable` | `exempt` | `pure_agent_reimbursement`) and a no-profit reconciliation report. Pair it with a light
  **provider and space-licence register** that publishes licence-fee schedules to receivables (CAP-11 pattern).
  Prepaid meters, OCPP, AMR/IoT and DISCOM portals stay **integrations at the edge (R3 / CAP-15)**. PropSquare never
  holds prepaid balances.

---

## 1. Taxonomy

Legend: **Req** = required for the facility to operate / **Opt** = optional amenity. Facility types: **RES**
residential community (MVP), **CLB** club (MVP), **COM** commercial building (R1), **MAL** mall (R1), **PG**
student/PG and institutional housing, **HOS** hospital campus estate, **SCH** school, **UNI** university.
"Contracts with" and "Pays" describe the dominant Indian pattern; variants exist.

### 1.1 Connectivity

| Type | Sub-types | Req/Opt | Facilities | Actors | Who contracts with whom | Who pays whom | Physical needs |
|---|---|---|---|---|---|---|---|
| Fixed broadband / FTTH | National ISPs (Airtel, JioFiber), regional (ACT, Hathway, Excitel), local LCO/ISP franchises; leased lines for COM/MAL/HOS | Opt for RES (de facto expected); Req for COM, MAL, HOS, UNI, PG | All | Consumer, ISP, ISP field technician, property manager (PM), association | Consumer ↔ ISP (service). Property/association ↔ ISP (access permission, NOC, sometimes revenue share or bulk deal) | Consumer pays ISP directly. ISP may pay property a rack/riser licence or revenue share. Bulk deals: property pays ISP and recovers via charge head (PG, UNI hostels) | Riser/shaft space, floor distribution boxes, ODN splitters, rack in meter or telecom room, power for OLT/switch, rooftop for wireless backhaul |
| Neutral-host in-building network | Infrastructure provider (IP authorisation, formerly IP-I) builds a shared fibre/duct or DAS; multiple ISPs ride it | Opt (RES), increasingly Req (COM/MAL) | RES, COM, MAL, HOS, UNI | Neutral host, ISPs/TSPs, PM, developer | Developer/association ↔ neutral host (access + licence). Neutral host ↔ ISPs (wholesale) | ISPs pay neutral host; neutral host may pay property a licence fee | Common duct/riser, telecom room, pathway drawings |
| Mobile coverage / IBS / DAS | Passive DAS, active DAS, small cells, repeaters | Req for COM/MAL/HOS (basements, car parks), Opt RES | COM, MAL, HOS, UNI, RES towers | TSPs (Airtel, Jio, Vi, BSNL), IP/neutral host, PM | Property ↔ IP or TSP (space and power licence) | Often TSP/IP pays property; sometimes property funds (COM/MAL as tenant amenity) | Ceiling pathways, BTS room, power, cooling |
| Rooftop telecom tower / antenna | Ground-based or rooftop tower, rooftop pole, small cell | Opt (income) | RES, COM, MAL, HOS | Tower company (Indus, ATC, Summit etc.), TSP, association, PM | Association/owner ↔ tower company (lease/licence, written consent under RoW Rules) | Tower company pays rent (GST + TDS); property pays nothing | Rooftop, structural certificate, DG/power, access route |
| Cable TV / DTH / IPTV / OTT bundles | MSO/LCO cable, DTH (Tata Play, Airtel DTH, Dish, Sun Direct), IPTV via ISP, OTT bundles | Opt | RES, PG, UNI hostels, HOS wards, CLB lounges | Consumer, LCO/DTH, PM | Consumer ↔ provider; property ↔ LCO for SMATV/common dish | Consumer pays provider; common-dish fee sometimes in maintenance | Rooftop dish farm, headend, coax/fibre riser |
| Intercom / VoIP | Wired EPABX, IP intercom, app-based intercom (MyGate/NoBrokerHood-style) | Req (RES gate operations), Opt elsewhere | RES, PG, HOS, UNI | PM, security agency, vendor, consumer | Property ↔ intercom vendor (AMC) | Property pays vendor; recovered through maintenance | Exchange room, cabling, gate consoles |

### 1.2 Gas

| Type | Sub-types | Req/Opt | Facilities | Who contracts / pays | Physical needs |
|---|---|---|---|---|---|
| Piped natural gas (PNG) | CGD entity per geographic area (IGL, MGL, Adani Total Gas, GAIL Gas, Torrent Gas etc.) | Opt (RES), Req where LPG manifold is converted | RES, PG kitchens, HOS kitchens, CLB F&B, MAL food courts (commercial PNG) | Consumer ↔ CGD entity (domestic, billed directly, own meter). Society grants access/NOC. Commercial PNG: lessee or property ↔ CGD | Riser on façade, meter per unit, regulator, rights of way inside campus |
| Reticulated LPG | Society or builder-run manifold with bulk LPG from OMC/distributor | Opt | RES (older), PG | Property ↔ LPG distributor; property **re-bills units** by meter reading | Gas bank, manifold, unit meters, PESO licence |
| Cylinder LPG | OMC distributors | Opt | RES, PG, small CLB | Consumer ↔ distributor directly | Vehicle access, storage rules |

### 1.3 Electricity

| Type | Sub-types | Req/Opt | Facilities | Who contracts / pays | Physical needs |
|---|---|---|---|---|---|
| DISCOM supply, individual connections | One meter per unit, billed by DISCOM | Req | RES, COM, PG | Consumer ↔ DISCOM; property pays its common-area connection | Meter room, LT panel |
| DISCOM **single-point** supply | One HT/LT bulk connection; association meters, bills and collects from units (no-profit-no-loss) | Req where chosen | RES (group housing), COM, MAL (almost always), UNI, HOS | Association/developer ↔ DISCOM; units ↔ association | HT substation, sub-meters per unit, meter-reading process or AMR |
| Common-area power | Lifts, pumps, lighting, STP, clubhouse | Req | All | Property ↔ DISCOM; recovered through maintenance (CAM) | — |
| DG backup | Diesel/gas gensets; per-unit DG register on dual-source meters | Req (most RES/COM/MAL/HOS) | All | Property buys diesel, operates DG (or O&M vendor); units billed by DG units consumed or fixed | DG yard, fuel storage, dual-source meters, CPCB norms |
| Prepaid sub-meters | Dual-source prepaid meters with vendor cloud (Elmeasure, Crystal, Radius, Secure, Kimbal and others) | Opt | RES, PG, COM, MAL | Consumer recharges through vendor/bank/UPI; balance is held by meter vendor's platform or the association's account | Smart meters, gateways/DCUs, vendor backend |
| Rooftop solar | Capex (owned), RESCO/PPA (developer owns, sells kWh), net metering, gross metering, group/virtual net metering (state-specific) | Opt | RES (common facilities), COM, MAL, UNI, SCH, HOS | Association ↔ installer / RESCO ↔ DISCOM; PM Surya Ghar CFA for common facilities | Shadow-free roof, structural certificate, inverter room, bi-directional meter |
| EV charging | (a) private charger at allotted parking on resident's meter or a separate EV connection; (b) society common chargers; (c) CPO-operated community/public chargers (Tata Power EZ Charge, ChargeZone, Statiq, Bolt.Earth, Zeon, Fortum etc.) | Opt (rising to expected) | RES, COM, MAL, CLB, HOS staff parking, UNI | Resident ↔ installer/DISCOM; association ↔ CPO (host agreement, revenue share or opex model); driver ↔ CPO app | Parking space, cabling from meter room, load sanction, OCPP-connected chargers |
| Open access / green power | Group captive, green tariff | Opt | COM, MAL, UNI, HOS (large loads) | Owner ↔ generator/trader ↔ DISCOM | HT connection |

### 1.4 Water, waste, IoT

| Type | Sub-types | Req/Opt | Facilities | Who contracts / pays | Physical needs |
|---|---|---|---|---|---|
| Municipal water | Bulk connection to society (BWSSB, MCGM, DJB etc.) | Req | All | Association ↔ water board; recovered as charge head (flat, area or metered) | Sump, OHT, bulk meter |
| Tanker water | Private tanker vendors, municipal tankers | Req in deficit cities | RES, PG, COM, SCH | Property ↔ vendor (per load); recovered in maintenance or by meter | Tanker access road, sump inlet, quality testing |
| Borewell / groundwater | Own borewell under CGWA/state groundwater NOC | Opt / Req | RES, UNI, HOS | Property; NOC holder | Borewell, flow meter (NOC condition in notified areas) |
| Water sub-metering | Mechanical or ultrasonic/AMR flow meters per inlet | Opt | RES, PG, COM | Property bills units by consumption | Meter per inlet (often several per flat), AMR gateway |
| STP / WTP / RO operators | O&M contractors under AMC; recycled water for flushing/gardening | Req (STP in large projects under consent conditions) | RES, COM, MAL, HOS, UNI | Property ↔ operator (AMC); PCB consent holder | Plant room, lab testing, logbooks |
| Waste management | Segregated wet/dry pickup, bulk waste generator obligations, composting vendors, e-waste, bio-medical (HOS; earlier study CAP-16) | Req | All | Property ↔ contractor or municipal | Waste room, composter area |
| Smart home / IoT | Smart locks, home automation, video doorbells, leak and gas sensors, building BMS | Opt | RES (premium), COM, MAL, HOS | Consumer ↔ vendor; property ↔ BMS integrator | Network, gateway, integration with intercom/access (R3) |

### 1.5 Physical space as a resource

The property controls scarce, licensable space: **riser/shaft capacity, telecom/meter room rack units, rooftop
area, façade for gas risers, parking bays for chargers, dish farm, DG yard**. Today none of it is modelled except
parking spaces (PRK, with an "EV charger" attribute). Rooftop and rack are natural new "space" kinds, possibly
reusing the registry's structure/space model (CAP-01 vocabularies as data).

---

## 2. Jobs-to-be-done by actor

| Actor | Jobs |
|---|---|
| **Consumer (resident, lessee, member, student)** | Know which ISPs/DTH/PNG/CPOs can serve my unit and how to request one; see my electricity/DG/water/gas consumption and the bill, with the reading and tariff used; pay utility dues with maintenance in one payment; recharge a prepaid meter and see the balance; get outage notices (power cut, DG running, water shutdown, ISP fibre cut) and restoration; raise a request for a charger at my allotted bay; dispute a reading |
| **Property manager / estate officer** | Keep a register of providers allowed on site, their access agreements, insurance and contacts; issue NOCs and work permits to provider technicians; manage riser/rack/rooftop space and licence fees; import meter readings, validate anomalies (zero, negative, rollover, spike), bill units; buy diesel and allocate DG cost; manage tanker deliveries and allocate water cost; notify outages; prepare connectivity-rating evidence; manage EV charger requests and load |
| **Association (office-bearers, committee)** | Approve provider entry (no exclusivity unless voted), approve tower leases and CPO host agreements, set utility tariffs per no-profit rule, review utility pass-through surplus/deficit, decide single-point vs individual connections (ballot), approve solar/RESCO contracts |
| **Accountant / finance** | Book DISCOM/water/diesel/tanker bills as costs; reconcile recovered vs paid (no-profit-no-loss); correct GST treatment per line (taxable, exempt, pure agent); tower rent invoices with GST and track TDS deducted by tower company (Form 16A); separate collecting entity or ledger for pass-throughs if required; year-end certificate of utility recovery |
| **Provider (ISP, TSP/IP, CGD, CPO, meter vendor, STP operator, tanker vendor)** | Get permission to lay infrastructure; know contacts and access rules; schedule work; receive licence invoices; submit meter/consumption data (meter vendor, CPO); post outage/maintenance notices to residents through the property; get leads (residents requesting service) |
| **Provider technician** | Gate pass and work permit for a slot; access to riser/rooftop with escort; job completion sign-off; safety induction (rooftop, HT room) |

---

## 3. Engagement models

### 3.1 Provider onboarding and access agreements (non-money)

- **Provider register**: provider organisation, category (taxonomy above), regulatory identifiers (TSP licence /
  IP authorisation, CGD authorisation area, CPO details), contacts, insurance validity, agreement document, allowed
  zones (towers, risers, rooftop), allowed technician list. This is the R2 "vendor directory" and R3 "vendor
  contracts" in BRD §3, which the earlier study grouped under CAP-16.
- **Access agreement**: written consent (RoW Rules 2024 require it for private property; §6.1), term, removal
  notice (owner may ask for removal or relocation on 30 days' notice per the reported Rule 18), non-exclusivity
  clause, SLA for restoring common areas.
- **Technician access**: gate pass per visit, work permit for rooftop/HT/riser work. Depends on R2 visitor
  management and CAP-16 work permits.

### 3.2 Space and rooftop licences billed by the property

- Tower rent, IBS/DAS space fee, ISP rack/riser licence, CPO host fee, hoarding: **the property invoices the
  provider**. The provider is a B2B billable party (organisation, GSTIN, place of supply), not a unit occupant.
- Shape: agreement with term, escalation (e.g. 5% every 3 years for towers), security deposit, invoice schedule,
  GST 18% (reported; verify), **TDS deducted by the payer** and tracked against Form 16A.
- Fits the earlier study's **CAP-11** (lease/licence agreements publishing schedules to receivables, never posting
  itself), **CAP-04** (organisation as billable party), **CAP-09** (recipient GSTIN, TDS receivable), **CAP-08**
  (deposit as liability). Income tax: rent from outsiders is outside mutuality and taxable (§6.6).

### 3.3 Utility pass-through / sub-meter billing to units

- **Postpaid** (dominant for water, DG, single-point electricity in RES/COM/MAL): readings per meter per period →
  consumption → tariff (flat per unit, slabs, fixed charge, DG rate, minimum charge) → invoice line per meter or
  per charge head → collected with maintenance → reconciled against DISCOM/water/diesel cost.
- **Prepaid** (growing in RES, PG, MAL kiosks): consumer recharges a balance held by the meter vendor's platform
  (or the association's account); meter disconnects at zero (subject to rules on essential supply and hours).
  The property sees consumption and recharges; the money may never touch PropSquare's books except as a
  **recharge paid through the association's gateway**, which is the risky model (§9).
- **Common-area allocation**: common power, STP power, lifts and pumps are recovered either through fixed
  maintenance (CAM) or by apportioning the common meter cost by area/units (an allocation line, not a reading).
- **DG**: actual DG kWh per unit from the dual-source meter × DG rate (diesel cost ÷ DG kWh generated, plus O&M),
  or fixed DG charge per sanctioned load.
- **EV in society**: (a) resident's own meter: nothing to bill; (b) society charger on common meter: per-kWh from
  charger session data, or a fixed monthly EV amenity fee; (c) CPO charger: CPO bills the driver in its app, the
  society gets a host fee or revenue share (licence income, §3.2).

### 3.4 Consumer ↔ provider direct (PropSquare only facilitates)

- ISP, DTH, PNG (domestic), CPO public chargers, smart-home vendors bill consumers directly. PropSquare's role:
  **directory of approved providers per property, a "request service" lead form, NOC issuance, notices**. No money
  flow; any referral commission is a commercial question (§8) and touches the BRD out-of-scope "Marketplace for
  third-party home services".

### 3.5 Service requests and outage communication

- Outage/maintenance notices: planned power shutdown, DG running, water shutdown/tanker delay, ISP fibre cut, gas
  maintenance. This is **COM (I7) announcements** with an audience (property, tower, floor). It works today as a
  manual announcement; a provider-posted notice needs provider identities (CAP-14) and moderation.
- Utility complaints (no water in my flat, meter faulty, DG not switching) belong to **R2 helpdesk**.

### 3.6 Connectivity rating evidence

- Under TRAI's Rating of Properties for Digital Connectivity Regulations 2024, a **Property Manager** applies via a
  DCRA for a rating; evidence includes in-building infrastructure (ducts, risers, fibre readiness), provider
  presence, and measured coverage/throughput. PropSquare could hold: the provider register, a per-tower/floor
  infrastructure inventory, survey uploads, and export an evidence pack. This is documentation, not measurement.
  The 2026 amendment and rating manual changed details; **verify the current application flow** (§6.1).

---

## 4. Fit matrix

Scale: **F0** works today with configuration · **F1** small extension inside an existing aggregate ·
**F2** new capability in an existing context (needs schema widening / ADR) · **F3** new context or product line ·
**F4** out of scope / do not build.

### 4.1 Code evidence (spot-checks, read-only)

| Fact | Evidence |
|---|---|
| Charge heads carry `tax_rate_bp` (0 allowed, OQ-70), HSN/SAC, ledger code, allocation priority | `infra/db/migrations/0033_receivables_plans.sql` lines 9–19 |
| Plan-line kinds are closed: `fixed`, `per_area`, `per_unit_type` | `0033_receivables_plans.sql:65`; `packages/domain/receivables/src/fee-plan.ts:13–21, 104` |
| Invoice line kinds: `charge` (amount > 0) and `round_off`; tax split **only CGST + SGST** (`tax_minor = cgst_minor + sgst_minor`); no IGST, no exempt / non-taxable / reimbursement marker, no quantity / rate / reading fields | `0031_receivables_invoices.sql:150–176` |
| One collecting entity per property effective by date; number series per entity tax registration and FY | `0029_receivables_foundation.sql:25`; `0030_receivables_ledger.sql:71–107`; BRD RWA-01 |
| Invoice run idempotent per unit and period, snapshotting registry data | CLAUDE.md §5 invoice run; `packages/domain/receivables/src/invoice-run.ts` |
| Ad-hoc invoices for any charge head (BIL-08) | BRD §6.7 |
| Parking space attribute "EV charger" exists | BRD PRK (line ~1114 of extracted BRD) |
| Payment truth only from verified gateway webhook; offline payments with approvals | CLAUDE.md §1.9, §12 |
| Advance credit auto-applied (BIL-12) | BRD §6.7; `packages/domain/receivables/src/credit.ts` |

### 4.2 Matrix

| # | Capability needed | Fit | Existing / proposed anchor | Evidence and note |
|---|---|---|---|---|
| 1 | Utility as a charge head (Water, Electricity, DG, Gas) at a fixed or area rate | **F0** | BIL-01/02 | Fixed or per-area water charge works today. Many societies already bill water this way |
| 2 | One-off utility recovery (tanker surcharge, diesel spike) to many units | **F0** | BIL-08 ad-hoc | Amount computed outside PropSquare and typed or imported per unit |
| 3 | Outage / shutdown notices to a property or tower | **F0/F1** | COM announcements (I7) | Audience by structure node is F1 if not already supported |
| 4 | Pay utility dues online with maintenance, receipts gapless | **F0** | PAY, RCT | Once lines exist on invoices, payments and receipts are unchanged |
| 5 | Common-area cost apportioned by area / units (from a cost amount) | **F1** | per_area plan line with a rate derived each period | Needs a "rate from cost ÷ total area" helper or monthly plan-line amendment; better as a `cost_allocation` line kind (F2) |
| 6 | **Metered line**: reading import, consumption, slab/fixed/minimum tariff, DG register | **F2** | BIL-18 (R2), CAP-06, schema delta V9 `metered` | New `meter`, `meter_reading`, `tariff` (slabs as data). Line kind `metered` in plan line and an invoice line with quantity, unit price, reading refs. No ADR yet (adr-drafts README notes the CAP-06 ADR gap) |
| 7 | **Tax treatment per line**: exempt electricity, pure-agent reimbursement shown separately and outside value of supply, taxable DG/water/service charges | **F2** | CAP-09 | Today a line has only a rate; 0% "taxable" ≠ "exempt" ≠ "pure agent reimbursement" on a GST invoice/bill of supply. Mixed documents may need a **bill of supply** or separate document type |
| 8 | Separate collecting entity / series for pass-through (e.g. developer maintenance agency vs association) or tower rent | **F2** | CAP-10 | One entity per property today |
| 9 | No-profit-no-loss reconciliation (recovered vs DISCOM/diesel/tanker cost) per utility per period | **F2** | Reporting + cost capture | Cost side (DISCOM bill amount) is **expense data** — BRD excludes expense management; a minimal "utility cost statement" input is needed, not general AP |
| 10 | Prepaid meter: show balance and consumption, recharge | **F3 / F4 for money** | R3 IoT integrations | Viewing via vendor API is an integration (F3). Recharge money through PropSquare = holding consumer funds for a third party → F4 unless the recharge is an invoice for the association's own supply and the meter vendor only receives a top-up instruction after verified payment (see §9) |
| 11 | AMR / IoT meter data ingestion | **F3** | BRD §11 "meters" R3; CAP-15 | Webhook/file ingestion into readings; idempotent on (meter, timestamp) |
| 12 | EV charger requests at allotted bay, load approval | **F1/F2** | PRK attribute + R2 helpdesk/approvals (RWA-04) | Request + approval workflow; charger as an attribute of a space |
| 13 | EV session billing on society chargers (per kWh) | **F2** | Same as #6 with session import (CSV/OCPP backend export) | Session = reading pair; billed in the next run |
| 14 | CPO / tower / ISP / IBS **licence income** with escalation, deposit, GST 18%, TDS tracking | **F2** | CAP-11, CAP-04, CAP-08, CAP-09 | Provider as an organisation billable party; schedule publishes to receivables. The same pattern as R1 Commercial/Mall licence fees |
| 15 | Provider register, access agreements, technician permits | **F3** | R2 vendor directory, R3 vendor contracts, CAP-16 | New `vendors` / estate-ops context; shared with tracks on maintenance vendors |
| 16 | Space inventory: riser, rack units, rooftop zones | **F2** | CAP-01 vocabularies + registry | New space kinds in property_registry, like parking spaces; "allotment" to a provider |
| 17 | Connectivity rating evidence pack | **F2** | Provider register + documents (R2) + export | Documentation only |
| 18 | "Request a provider" lead form for consumers | **F1/F2** | COM + helpdesk | Must avoid becoming a marketplace (BRD out of scope) unless the BRD changes |
| 19 | DISCOM / water board portal integration (pay bulk bill, fetch bill) | **F4** | — | PropSquare never moves money (D13). Fetching bill PDFs via BBPS-style aggregators is possible but low value |
| 20 | Operating the DISCOM single-point billing as a licensee-like function (disconnection, tariff filing) | **F4** | — | Legal function of the association; PropSquare records, never decides disconnection |

### 4.3 Deep-dive A: sub-metered electricity, water, gas and EV on the receivables engine

**Data (proposal, research only).** All in `receivables` unless a later ADR moves meters to `property_registry`:

- `meter` (id, property_id, billable target: unit or account, utility kind as **data** — electricity_grid,
  electricity_dg, water, gas, ev — multiplier/CT ratio, digits for rollover, install/remove dates, serial as
  opaque text). Note: the serial and the reading history are consumption data about a person (DPDP §9).
- `meter_reading` (meter_id, read_at in property timezone date, value as integer in smallest register unit (e.g.
  Wh or 0.001 m³ — **no floats**, mirroring BR-MNY-01), source: manual / csv / amr / vendor_api, import batch id,
  status: accepted / flagged / replaced; **append-only**, corrections by a superseding reading with reason —
  same immutability discipline as the ledger).
- `tariff` as data (configurable per property, non-negotiable 12): fixed charge, slab bands (from, to, rate per
  unit in paise per unit — rate may need sub-paise precision, e.g. ₹7.35/kWh = 735 paise ✓, but DG ₹23.40/kWh with
  a 3-decimal cost-derived rate needs a scaled integer rate such as milli-paise and a stated rounding point),
  minimum charge, effective dates. Slab tariffs evaluated per billing period; pro-rated slabs for part periods.
- Plan line kind `metered` (V9 in `artifacts/schema-deltas.md`) referencing a tariff and utility kind.
- Invoice line widening: `quantity`, `uom`, `unit_rate`, `reading_open_id`, `reading_close_id`, and a
  `tax_treatment` (see below). Lines stay append-only.

**Run behaviour.** The invoice run already snapshots registry facts; for metered lines it would snapshot the
**accepted readings** and the tariff version. A missing reading is an **exception** in the run preview (BIL-05),
with policy options as data: hold the line, estimate (average of N periods, flagged and trued-up next period), or
bill minimum charge. Idempotency per unit and period holds; a late reading after posting becomes an adjustment
in the next run (never an edit of a posted invoice, BR-MNY-03). Concurrency: a reading import racing a run is the
same class of risk V9 notes for turnover declarations; the run must lock or snapshot the reading set by
`import batch ≤ run start`.

**Validation.** Reading < previous (rollover vs replacement vs error), spike over N× average, zero consumption on
occupied unit, meter replaced mid-period (two segments). All pure domain functions with ID-named tests.

**Gapless invoices.** No change: metered lines ride on the same posting transaction and `number_series` lock.
Recommendation: **do not** issue a separate utility invoice per meter; one invoice per account per period keeps
numbering simple. If a separate collecting entity or a bill of supply is required for pass-through (below), that is
a second series per entity (CAP-10), still gapless.

**GST treatment (needs CA confirmation; §6.5).**

| Line | Likely treatment (research view) | Engine need |
|---|---|---|
| Electricity recovered **at actual DISCOM cost**, separately shown, no markup | Pure agent: outside value of supply (CBIC Circular 206/18/2023) | `tax_treatment = pure_agent_reimbursement`; excluded from taxable value; shown separately; requires evidence of cost (DISCOM bill) |
| Electricity with a markup or bundled in maintenance | Part of a composite supply; taxable with maintenance if the RWA exceeds the exemption threshold | `taxable` at maintenance rate |
| Common-area electricity recovered from members | Mixed advance rulings: taxable in some, pure agent only when strictly at cost | Per-property setting with evidence; flag in OQ |
| DG power | Uncertain: electrical energy is exempt as goods, but DG recovery including O&M is often treated as a service | Treatment is a property setting; no hard-code |
| Water (municipal recovery) | Often exempt or pure agent; tanker cost bundling varies | `exempt` / `pure_agent_reimbursement` |
| EV charging on society charger | Reported as a service (charging is not "sale of electricity" under MoP guidelines); 18% often cited | `taxable` |
| Tower / CPO / ISP licence rent | Taxable (18% reported), TDS by payer | `taxable`, recipient GSTIN, TDS receivable (CAP-09) |

Also: the RWA maintenance exemption (₹7,500 per member per month, and turnover threshold) interacts with whether
reimbursements count toward the ceiling; this belongs in the CAP-09 CA brief.

**Prepaid vs postpaid.** Postpaid is a clean extension of BIL. Prepaid has three variants:
1. **Vendor-held balance** (consumer pays the meter vendor's gateway): PropSquare displays balance and consumption
   only. No money in PropSquare. **Safe.**
2. **Association-held balance, recharge via the association's gateway in PropSquare**: the recharge is an advance
   payment to the association for its own supply (association is the single-point consumer). Model as a
   **payment with an earmarked advance credit for a charge head** (needs earmarking, CAP-04) and a verified-payment
   event (`PaymentSucceeded`) that the integration adapter turns into a top-up instruction to the meter vendor
   via outbox (idempotent on payment id). The association holds funds, not PropSquare. **Feasible, F2–F3**.
3. **PropSquare-operated wallet** for many associations' meters: holding money / PPI territory. **F4**.

**Legal metrology / meter accuracy.** Electricity meters fall under CEA metering regulations and BIS standards;
sub-meters used for commercial billing are commonly expected to meet the same accuracy class. Water and gas meters
may fall under Legal Metrology rules. This is **unverified** in this track (search found no primary text); keep
as OQ (UTL-OQ-06). PropSquare's role: record meter make/class/calibration date as attributes and warn on expiry;
never certify accuracy.

### 4.4 Deep-dive B: rooftop / telecom / host licence income

- Same engine as R1 Commercial/Mall licence fees: an **agreement** (licensee organisation, licensed space, term,
  escalation rule, deposit, payment terms, GST, TDS expectation) that **publishes an invoice schedule** to
  receivables (CAP-11 "never posts itself").
- Invoices go to an **organisation billable account** (CAP-04), with recipient GSTIN and place of supply
  (inter-state tower companies → **IGST**, not supported today: line tax split is CGST+SGST only).
- **TDS receivable**: the tower company deducts TDS (rate and section numbering to be verified under the Income-tax
  Act 2025); the receipt allocates net cash + a TDS receivable line pending Form 16A (CAP-09). Without this, the
  invoice shows as partly unpaid forever.
- **Collecting entity**: tower rent often belongs to the association, while maintenance may be billed by the
  developer's maintenance agency pre-handover (RWA-06) → CAP-10.
- **Deposit** held as a liability (CAP-08), refunded on removal; PropSquare records the customer-executed refund.

---

## 5. Gap register

Severity: **S1** blocks a common paying scenario · **S2** workaround painful · **S3** nice to have.
Effort: rough engineer-weeks after the BRD revision, excluding discovery.

| ID | Description | Verdict | Sev | Effort | Roadmap overlap | Dependencies |
|---|---|---|---|---|---|---|
| UTL-G01 | Meter and reading model (append-only readings, integer register units, rollover/replacement, flags) | F2 | S1 (RES single-point, MAL, COM) | 3–4 | BIL-18 R2, CAP-06, V9 | ADR for rating bases (missing, per adr-drafts README) |
| UTL-G02 | `metered` plan-line kind with tariff-as-data (slabs, fixed, minimum, DG rate), estimates and true-up | F2 | S1 | 3–4 | BIL-18, CAP-06 | G01; BR-MNY rounding rule for sub-paise rates (owner ruling) |
| UTL-G03 | Invoice line quantity / uom / unit rate / reading references (display on invoice PDF) | F2 | S1 | 1–2 | BIL-07 | G01; migration widens `0031` invoice_line (expand-only) |
| UTL-G04 | Per-line tax treatment: taxable / exempt / nil / pure-agent reimbursement; bill of supply where applicable; IGST | F2 | S1 | 2–3 | CAP-09, LG-05 | CA opinion (UTL-OQ-01/02); BR-MNY-02 rounding per line unchanged |
| UTL-G05 | Multiple collecting entities per property, chosen by charge head (pass-through vs maintenance vs licence income) | F2 | S2 | 3–4 | CAP-10, RWA-01/06 | — |
| UTL-G06 | Utility cost statement input (DISCOM bill, diesel purchase, tanker loads) and no-profit-no-loss reconciliation report per utility and period | F2 | S2 | 2 | RPT (I8), out-of-scope "expense management" boundary | Owner ruling that a cost statement is not expense management |
| UTL-G07 | Common-cost allocation line (cost ÷ basis: area, units, occupied units, sub-meter share) | F2 | S2 | 1–2 | CAP-06 | G06 |
| UTL-G08 | Reading import (CSV first; validated preview, partial accept) and anomaly exceptions in run preview | F2 | S1 | 2 | BIL-05 | G01 |
| UTL-G09 | AMR/IoT and prepaid-meter vendor adapters (pull readings, balance view, recharge instruction after verified payment) | F3 | S2 | 3–5 per vendor family | BRD §11 R3 meters, CAP-15 | G01; earmarked advance (CAP-04); outbox |
| UTL-G10 | Provider (vendor) register with category, regulatory ids, agreement, insurance, allowed zones | F3 | S2 | 3–4 | R2 vendor directory, R3 vendor contracts, CAP-16 | Shared with other tracks of this study |
| UTL-G11 | Licence agreements for tower/IBS/ISP rack/CPO host with escalation, deposit, schedules to receivables | F2 | S2 (income) | 3–4 | CAP-11, R1 Commercial/Mall | CAP-04 org billable party, CAP-08 deposits, CAP-09 TDS |
| UTL-G12 | TDS receivable on receipts and Form 16A tracking | F2 | S2 | 1–2 | CAP-09 | G11 |
| UTL-G13 | Space inventory: riser, rack units, rooftop zones, dish farm; allotment to provider | F2 | S3 | 2 | CAP-01, PRK model | G10 |
| UTL-G14 | Technician gate pass and work permit (rooftop, HT room) | F3 | S2 | (part of visitors/CAP-16) | R2 visitor mgmt, CAP-16 | Provider identities (CAP-14) |
| UTL-G15 | EV charger request, load-approval workflow at an allotted bay; charger as space attribute with OCPP id | F2 | S2 | 2 | PRK, RWA-04 approvals, helpdesk R2 | Association approval policy (R1) |
| UTL-G16 | EV session import (CSV / CPO backend export / OCPP CSMS webhook) billed per kWh | F2/F3 | S3 | 2 + adapter | CAP-06, CAP-15 | G01/G02 |
| UTL-G17 | Outage / shutdown notices targeted by structure node, with provider as author (moderated) | F1/F2 | S2 | 1 | COM (I7), COM-10..14 | CAP-14 for provider author |
| UTL-G18 | Connectivity-rating evidence pack (provider presence, infrastructure inventory, survey docs) | F2 | S3 | 1–2 | R2 documents | G10, G13 |
| UTL-G19 | Consumer "available providers + request service" page | F1/F2 | S3 | 1 | — | BRD out-of-scope marketplace boundary (owner) |
| UTL-G20 | Consumption data privacy: purpose, retention, access by role for readings and smart-home data | F2 | S1 (compliance) | 1–2 | CAP-03 consent, DPDP | Counsel brief |
| UTL-G21 | Meter attributes for accuracy class, calibration/verification due date, seal number; expiry alert | F1 | S3 | <1 | CAP-16 compliance register | UTL-OQ-06 |

---

## 6. Regulatory impacts (India), with citations

### 6.1 Telecom access to buildings

- **Telecommunications (Right of Way) Rules, 2024** (in force 1 Jan 2025, replacing the 2016 RoW and 2022
  Infrastructure Safety Rules) apply to public **and private** property; facility providers must obtain the private
  owner's consent with a **written agreement**; the owner may request removal, relocation or alteration with
  **30 days' notice** (Rules 3, 15, 18 per commentary).
  *Impact:* access agreements and removal notices are record-keeping obligations the property will want logged.
  Sources: [Mondaq — Telecommunication Right of Way Rules 2024](https://www.mondaq.com/india/telecoms-mobile-cable-communications/1524992/telecommunication-right-of-way-rules-2024);
  [DoT — Telecommunications Act 2023 RoW Rules 2024 (PDF)](https://preprodeservices.dot.gov.in/sites/default/files/circular-notifications/Telecommunications_Act_2023_RoW_rules_2024_Final.pdf);
  [JSA — Telecommunication Right of Way Rules, 2024](https://www.jsalaw.com/?p=51810). *Verify:* in-building
  specifics were not found in commentary.
- **Network authorisation (successor to IP-I).** Under the Telecommunications Act 2023 authorisation rules, the
  IP-I registration is subsumed into an infrastructure-provider authorisation whose scope refers to passive
  infrastructure, RoW and **in-building solution (IBS)** infrastructure, relevant to neutral hosts.
  *Impact:* the provider register should record the authorisation type/number.
  Sources: [Khaitan — Draft Authorisation for Telecommunication Network Rules 2025](https://khaitanco.com/thought-leadership/DoT-releases-draft-authorisation-for-Telecommunication-Network-Rules-2025);
  [Mondaq — DoT notifies Telecom Network Authorisation Rules 2026](https://www.mondaq.com/dot-notifies-telecom-network-authorisation-rules-2026-what-has-changed/1829832);
  [Khaitan — DoT: No More Exclusive Arrangements for Passive Telecom Infrastructure](https://khaitanco.com/thought-leaderships/DoT-No-More-Exclusive-Arrangements-for-Passive-Telecom-Infrastructure).
  *Verify:* final rule text on active DAS sharing.
- **TRAI recommendations on in-building access (2017, 2018 response, 2023).** TRAI recommended mandatory sharing of
  in-building infrastructure in residential and commercial complexes on fair, transparent, non-discriminatory terms
  and flagged exclusive builder arrangements as harmful to residents.
  *Impact:* non-exclusivity is a sensible default clause; the product should not encode exclusivity as a feature.
  Sources: [TRAI — Recommendations on In-Building Access by TSPs, 20 Jan 2017 (PDF)](https://www.trai.gov.in/sites/default/files/2024-11/Recommendation_20_01_2017.pdf);
  [TRAI — Recommendation IBS, 9 Mar 2018 (PDF)](https://www.trai.gov.in/sites/default/files/2024-11/Recommendation_IBS_0932018.pdf);
  [TRAI — Recommendations 20 Feb 2023 (PDF)](https://www.trai.gov.in/sites/default/files/2024-09/Recommendation_20022023.pdf);
  [Indian Infrastructure — TRAI releases recommendations on in-building access](https://indianinfrastructure.com/2017/02/09/trai-releases-recommendations-on-in-building-access-by-telecom-service-providers/).
  *Verify:* whether DoT accepted these; the binding status of "societies cannot deny access" claims (law-firm
  marketing only: [Sudhir Rao — ISP blocking competitors](https://sudhirrao.com/insights/isp-blocking-competitors-legal-remedies)).
  Dispute examples: [Moneylife — terrace disputes and internet-provider restrictions](https://www.moneylife.in/article/housing-society-problems-and-solutions-terrace-disputes-and-internetprovider-restrictions/79788.html).
- **TRAI Rating of Properties for Digital Connectivity Regulations, 2024** (No. 7 of 2024, notified 25 Oct 2024),
  amended by a regulation of 14 May 2026 (in force 31 May 2026), with a rating manual of June 2026. Roles:
  **Digital Connectivity Rating Agencies (DCRAs)**, **Property Managers**, service providers. TRAI invited
  Property Manager registrations (notice 29 Sep 2025). Rating is described as voluntary in TRAI's FAQ.
  *Impact:* PropSquare tenants (developers, management companies) are natural "Property Managers"; an evidence pack
  is a differentiator (UTL-G18).
  Sources: [TRAI — PR No. 79 of 2024 (PDF)](https://trai.gov.in/sites/default/files/PR_No.79of2024.pdf);
  [TRAI — Notice 29 Sep 2025 (PDF)](https://trai.gov.in/sites/default/files/2025-09/Notice_29092025.pdf);
  [TRAI — Regulation 14 May 2026 (PDF)](https://trai.gov.in/sites/default/files/2026-05/Regulation_14052026.pdf);
  [TRAI — Rating Manual June 2026 (PDF)](https://trai.gov.in/sites/default/files/2026-06/Rating_Manual_09062026_3.pdf);
  [TRAI — Digital Connectivity Rating FAQs](https://trai.gov.in/hi/node/14086).
  *Verify:* amended obligations of Property Managers and whether rating became mandatory for any class.

### 6.2 Electricity

- **Electricity (Rights of Consumers) Amendment Rules, 2024** (notified 22 Feb 2024): owners in group housing
  societies/multi-storey buildings choose individual connections or a **single-point connection** by ballot; under
  single point the association does **metering, billing and collection**, the DISCOM tariff is capped at the
  average billing rate of LT domestic, and the association's charges for individual consumption are on a
  **no-profit-no-loss** basis; consumers may get a **separate connection for EV charging**; rooftop solar
  commissioning timelines shortened (30 → 15 days).
  *Impact:* (1) the single-point model is exactly the sub-meter billing wedge; (2) no-profit-no-loss requires the
  cost-vs-recovery reconciliation (UTL-G06); (3) tariffs must be per-property data.
  Sources: [PIB — Ministry of Power, amendment to Rights of Consumers Rules](https://pib.gov.in/PressReleasePage.aspx?PRID=2008289);
  [LegitQuest — Electricity (Rights of Consumers) Amendment Rules, 2024](https://www.legitquest.com/act/electricity-rights-of-consumers-amendment-rules-2024/f72a);
  [SCC Online — MoP notifies amendment rules 2024](https://www.scconline.com/blog/post/2024/02/27/mop-notifies-electricity-rights-of-consumer-amendment-rules-2024-legal-news/);
  [SolarQuarter — key amendments](https://solarquarter.com/2024/02/24/empowering-consumers-key-amendments-to-electricity-distribution-rules-by-the-ministry-of-power/).
  *Verify:* state regulations implementing single-point supply (they vary by SERC) and the treatment of DG.
- **EV charging — MoP Guidelines for Installation and Operation of EV Charging Infrastructure, 2024** (17 Sep 2024,
  amended later): cover residential and community charging; residential owners may use existing connections;
  reported right of residents to install chargers at their own parking, with societies not to impose arbitrary
  hurdles; community charging stations defined in a draft OM.
  *Impact:* charger requests are an approval workflow the association cannot simply refuse; PropSquare should
  record requests, decisions and reasons (UTL-G15).
  Sources: [BEE EV Yatra — MoP 2024 guidelines](https://evyatra.beeindia.gov.in/central-govt-initiative-details/ministry-of-power-mop-2024);
  [Ministry of Power — Electric vehicle](https://powermin.gov.in/en/content/electric-vehicle);
  [MoP — draft revised guidelines (PDF)](https://powermin.gov.in/sites/default/files/Request_for_comments_on_draft_revised_Guidelines_on_Electric_Vehicle_Charging_Infrastructure_for_EV.pdf);
  [Cartoq — societies must allow EV charging points](https://svb1.cartoq.com/car-life/government-mandates-housing-societies-must-allow-ev-charging-points-private-parking);
  [RMI — community charging in India](https://rmi.org/resources/community-charging-for-an-inclusive-ev-future-in-india/).
  *Verify:* final wording on societies, and state building bye-laws (EV-ready parking percentages, e.g. MoHUA model
  amendments: [MoHUA — EVCI guidelines (PDF)](https://mohua.gov.in/upload/whatsnew/5c6e472b20d0aGuidelines%20(EVCI).pdf)).
- **PM Surya Ghar: Muft Bijli Yojana** — central financial assistance for **group housing societies/RWAs** at
  ₹18,000/kW for common facilities including EV charging, up to 500 kW (3 kW per house, inclusive of individual
  systems), paid after installation, inspection and net metering; DISCOM-approved metering arrangement required.
  *Impact:* associations will want solar generation and net-meter credits reflected in common-area cost and
  reports; virtual/group net metering credit allocation is state-specific.
  Sources: [Delhi Solar — central subsidy](https://solar.delhi.gov.in/page/central-subsidy);
  [Lok Sabha AU1505 (PDF)](https://eparlib.nic.in/bitstream/123456789/2978624/1/AU1505_vQD5GI.pdf);
  [Mercom — housing societies rooftop solar programme](https://www.mercomindia.com/housing-societies-new-rooftop-solar-program);
  [OneIndia — PM Surya Ghar 19,035 housing societies](https://www.oneindia.com/spotlight/pm-surya-ghar-lights-up-19-035-housing-societies-with-422-30-crore-subsidy-benefits-9-09-lakh-hous-8211439.html).
  *Verify:* virtual net metering rules per state.
- **Metering accuracy and prepaid meters.** The search did not surface the primary CEA (Installation and Operation
  of Meters) amendment text or a legal metrology position on private sub-meters. Vendor material describes
  dual-source (grid/DG) prepaid meters and indicative DG tariffs of ₹22–28/kWh.
  Sources: [SolarSquare — sub-meter price](https://www.solarsquare.in/blog/sub-meter-price/?amp=1);
  [MyGate — prepaid meter feature](https://mygate.com/blog/feature-in-focus/prepaid-meter-2/);
  [CEEW — smart meters in India](https://www.ceew.in/publications/smart-meters-india-consumer-discom-benefits).
  *Verify (counsel):* UTL-OQ-06.

### 6.3 Piped natural gas

- PNGRB-authorised CGD entities provide domestic PNG within their geographic area; consumers apply with KYC and
  ownership proof or owner NOC. A 2026 PNGRB amendment lets existing **reticulated LPG manifolds** be used for PNG
  in housing societies after a third-party inspection compliance certificate; reporting says authorities can act
  if a society denies access, with LPG continuing only where PNG is certified technically infeasible.
  *Impact:* societies need to record CGD access approvals and LPG→PNG conversion; billing is direct (consumer ↔
  CGD), so PropSquare's role is records and notices. Society-run LPG manifolds remain a sub-metered billing case.
  Sources: [PNGRB — Domestic PNG FAQs (PDF)](https://www.pngrb.gov.in/pdf/faqs/pngFAQs/DpngFAQs.pdf);
  [PNGRB — guideline 8 Oct 2026 (PDF)](https://pngrb.gov.in/OurRegulation/pdf/approved-guideline/20261008_Guideline_UOE.pdf);
  [Business Today — can your housing society refuse PNG](https://www.businesstoday.in/india/story/can-your-housing-society-refuse-png-what-the-new-government-rule-says-522721-2026-03-27).
  *Verify:* primary amendment text.

### 6.4 Water and groundwater

- Groundwater abstraction needs CGWA or state groundwater authority permission in notified areas; Bengaluru
  assessment units are over-exploited (CGWA 2023 data, as reported). Tanker prices were capped by the Bengaluru
  district administration in March 2024 with weak enforcement.
  *Impact:* tanker cost allocation is volatile; per-load records (vendor, volume, price, date, quality test)
  support the no-profit reconciliation and committee scrutiny. Water meters per inlet multiply meter counts.
  Sources: [Citizen Matters — how Bengaluru's water tankers can be regulated](https://citizenmatters.in/bengaluru-private-water-tankers-unregulated-bbmp-trade-license-groundwater-quality-pricing);
  [Deccan Herald — residents fleeced despite price cap](https://www.deccanherald.com/india/karnataka/bengaluru/bengaluru-water-crisis-residents-fleeced-despite-price-cap-on-tankers-2928933);
  [ThePrint — what led to Bengaluru's water crisis](https://theprint.in/india/what-led-to-bengalurus-water-crisis-unchecked-concretisation-coupled-with-lack-of-political-will/1994542).
  *Verify:* CGWA guidelines for residential societies (current notification).

### 6.5 GST on utility recovery

- **CBIC Circular No. 206/18/2023-GST (31 Oct 2023):** where electricity charges are recovered by real estate
  owners, RWAs, developers etc. **as a pure agent**, they are not part of the value of supply; charging electricity
  **on actual basis** (the DISCOM amount, no markup) is treated as acting as a pure agent. Rule 33 CGST Rules
  requires the reimbursement to be separately shown on the invoice. Advance rulings on **common-area electricity**
  differ (taxable unless strict pure-agent conditions are met).
  *Impact:* UTL-G04 (tax treatment per line) and UTL-G06 (evidence of actual cost) are compliance-relevant, not
  cosmetic.
  Sources: [GST Council — Circular 206/18/2023 (PDF)](https://gstcouncil.gov.in/sites/default/files/2024-06/circular-no-206-18-2023.pdf);
  [Taxmann — GST on reimbursements post CBIC circular](https://www.taxmann.com/post/blog/analysis-gst-on-reimbursements-navigating-the-challenges-post-cbic-circular/);
  [GST Council — NCC Urban One advance ruling](https://www.gstcouncil.gov.in/hi/node/1224);
  [WB AAR — Prinsep Association of Apartment Owners (PDF)](https://comtax.wb.gov.in/GST/GST_Advance_Ruling_AA/WBAAAR_2024_PRINSEP_ORDER.pdf);
  [GST Council — GST on co-operative housing societies (PDF)](https://www.gstcouncil.gov.in/sites/default/files/e-version-gst-flyers/GST_ON_Co-operative_housing_Societies0509.pdf);
  [Housing.com — GST applies if electricity charges added to rent/maintenance](https://housing.com/news/gst-applies-if-electricity-charges-added-to-rent-maintenance-fee).
  *Verify (CA):* DG recovery, water, EV charging rate, and interaction with the RWA ₹7,500 exemption.

### 6.6 Income tax on tower / licence income

- Rent from telecom companies for rooftop towers is from outsiders and **outside mutuality**; tribunals have taxed
  it as house property income; GST at 18% is commonly cited (subject to registration thresholds); TDS is deducted by
  the telecom company (section and rate need checking under the Income-tax Act 2025).
  Sources: [Housing.com — housing societies and principle of mutuality](https://housing.com/news/housing-societies-principle-mutuality-taxation-receipts);
  [Taxscan — ITAT on terrace antenna income](https://www.taxscan.in/income-mobile-companies-space-terrace-installation-operation-antennas-taxable-house-property-income-itat/29860);
  [The Tax Talk — housing society vs the taxman](https://thetaxtalk.com/2025/05/your-housing-society-vs-the-taxman-what-every-rwa-needs-to-know/).

### 6.7 Data protection

- DPDP Act 2023 and Rules: interval consumption data (electricity, water, EV sessions, smart-home telemetry) can
  reveal occupancy and habits; it is personal data when linked to a unit occupant. Purpose limitation (billing),
  retention per data class, and role-based access follow the earlier study's CAP-03. No new citation gathered in
  this track; see the vertical-expansion `03-cross-functional-review.md` §4 for the DPDP timeline.

### 6.8 Building bye-laws and estate compliance

- EV-ready parking, telecom ducts (model building bye-laws referenced in TRAI recommendations), STP consent
  conditions, DG emission norms, PESO for LPG banks, CEIG for HT installations belong in the **compliance register**
  of CAP-16. Not researched further here.

### 6.9 Competitor and market sources

[ADDA — integrations](https://ind.adda.io/integrations); [ADDA — association ERP](https://ind.adda.io/association-erp);
[MyGate — society ERP](https://mygate.com/society-erp/); [MyGate — prepaid meter](https://mygate.com/blog/feature-in-focus/prepaid-meter-2/);
[NoBrokerHood — utility billing software](https://nobrokerhood.com/solutions/utility-billing-software);
[NoBrokerHood — how to recharge smart meter](https://www.nobrokerhood.com/blog/how-to-recharge-smart-meter/);
[Tata Power — EV charging for housing societies](https://tatapower.com/blogs/ev-charging-for-housing-society);
[Bolt.Earth — EV charging for societies](https://bolt-wordpress.bolt.earth/category/ev-charging-for-societies-and-apartment-complexes/);
[NoBrokerHood — EV charging business opportunity for societies](https://www.nobrokerhood.com/blog/ev-charging-business-opportunity-for-housing-societies/);
[Polaris Grids — smart meters for co-living](https://polarisgrids.com/smart-meters-for-co-living-spaces);
[IndianTelevision — last-mile monopoly in broadband](https://indiantelevision.com/news-headline/why-last-mile-monopoly-is-a-roadblock-in-broadband-growth).

---

## 7. Integration map

| Counterparty | Data | Direction | Mechanism (contract style) | Phase | PropSquare rules |
|---|---|---|---|---|---|
| Meter-reading staff / meter vendor export | Periodic readings | In | **CSV import** with preview and validation (first); versioned file schema in `packages/contracts` | Wedge | Idempotent on (meter, read date, source); append-only |
| AMR / smart-meter head-end (Elmeasure, Secure, Kimbal, Crystal, Radius-type) | Readings, events (tamper, disconnect), prepaid balances | In | Vendor REST pull by worker or vendor webhook to `/webhooks/meters/{credentialId}` (signature-verified like payments) | R3 / CAP-15 | Credentials encrypted per property, write-only; raw payload persisted; Zod parsing only in infrastructure |
| Prepaid meter vendor | Top-up instruction | Out | Outbox event after **verified** `PaymentSucceeded` for an earmarked prepaid charge head → adapter call, idempotent on payment id | R3 (variant 2 only) | Never before payment truth; failure leaves advance credit (like BR-BKG-03) |
| EV CPO backend (OCPP 1.6J/2.0.1 CSMS: Tata Power EZ Charge, ChargeZone, Statiq, Bolt.Earth etc.) | Session kWh per user/RFID for society-owned chargers; host-fee statements | In | CSV/API export from the CSMS. PropSquare does **not** become an OCPP CSMS | R3 | Sessions map to accounts by an opaque token, not personal data |
| ISP / TSP / IP partner portals | Feasibility, lead handoff, outage notices | In/Out | Email/webhook lead handoff; provider-authored notices via provider identity | R2+ | No PII to provider without consumer consent (CAP-03) |
| DISCOM portals / BBPS | Bulk bill amounts, PDF | In | Manual upload of bill as cost statement; optional bill-fetch via a BBPS aggregator later | Later / low | PropSquare never pays DISCOM bills (D13) |
| Water board / tanker vendors | Load records | In | Manual entry / CSV | Wedge (cost statement) | — |
| DCRA (TRAI connectivity rating) | Evidence pack | Out | PDF/ZIP export | R2+ | Documents via signed URLs |
| Accounting (Tally, Zoho Books) | Pass-through vs income ledgers | Out | Accounting export R2 with ledger codes per charge head | R2 | Ledger codes already on charge heads |

Contract style follows CLAUDE.md §8–9: inbound webhooks are signature-verified, persisted raw, acknowledged fast,
processed idempotently; outbound side effects only through the outbox; all adapters behind application ports with
fakes in tests.

---

## 8. Business models and competitors

### 8.1 For PropSquare's customers (properties)

- **Licence income**: tower rent, IBS space, ISP rack/riser fees, CPO host fee or revenue share, hoardings. PropSquare
  helps them bill, escalate, collect and account (UTL-G11/G12).
- **Utility pass-through**: not income (no-profit-no-loss), but cash-flow and compliance value; reduces disputes.
- **Solar savings**: lower common-area cost; reporting value.

### 8.2 For PropSquare

| Model | Description | Assessment |
|---|---|---|
| Metered-billing add-on | Price per meter or per metered unit per month | Natural meter for Q-02 pricing; aligns with value |
| Integration fees | Per AMR / prepaid vendor connection | Low volume; bundle |
| Referral fees from ISPs / CPOs / solar installers | Lead fee per activated connection | Touches the BRD out-of-scope "marketplace for third-party home services"; neutrality risk with associations; owner decision |
| Connectivity-rating evidence service | Packaged report for Property Managers applying to DCRAs | Small, differentiating, documentation-only |
| Payments margin on utility recharge | Convenience fees on prepaid recharge | Existing convenience-fee mechanism (OQ-08) applies only if money goes through the association's gateway; avoid if regulatory risk |

### 8.3 Competitors and adjacent players

| Player | Utility / connectivity relevance |
|---|---|
| **ADDA** | Claims smart water/electricity meter integration with slab-based bills and prepaid meter recharge (with Elmeasure) |
| **MyGate** | Prepaid meter integration with Crystal, Elmeasure, Radius; ERP integrations |
| **NoBrokerHood** | Utility billing software, smart meter integration claims, EV charging content |
| **Prepaid-meter vendors** (Elmeasure, Crystal, Radius, Secure Meters, Kimbal, Polaris Grids-type for co-living) | Own consumer apps and balances; potential partners, not competitors |
| **ISPs** (Airtel, JioFiber, ACT, Hathway, Excitel, local LCOs) | Seek building access; some run society partnership programmes |
| **DTH** (Tata Play, Airtel DTH) | Common-dish deals in societies |
| **CGD** (IGL, MGL, Adani Total Gas, GAIL Gas, Torrent Gas) | Direct billing; society access/NOC |
| **CPOs** (Tata Power EZ Charge, ChargeZone, Statiq, Bolt.Earth, Zeon, Fortum) | Opex/revenue-share host models with societies; their own apps bill drivers |
| **Tower / neutral host** (Indus, ATC, Summit Digitel, IBS specialists) | Lease counterparts |

PropSquare's differentiation is **ledger-first, gapless, verified-payment billing** with correct pass-through tax
treatment and no-profit evidence, not breadth of device integrations.

---

## 9. Risks vs CLAUDE.md non-negotiables, and mitigations

| Risk | Non-negotiable touched | Mitigation |
|---|---|---|
| Prepaid recharge makes PropSquare (or the platform) hold consumer balances for a meter vendor | §1.9 payment truth; earlier study D13 "PropSquare never moves money" | Only variant 1 (vendor-held, view-only) or variant 2 (association is the payee via its own collecting entity's gateway; top-up only after verified webhook through outbox). Variant 3 (platform wallet) F4 |
| Pass-through collected by the collecting entity is fine? | §1.6 ledger-first; RWA-01 | **Yes, in principle**: the association/collecting entity invoices its members and receives money into its own gateway account, exactly like maintenance. PropSquare is software, not a payee. Keep pass-through lines in the ledger like any charge |
| Late or corrected readings tempt edits to posted invoices | §1.6 append-only | Corrections only as adjustment lines in the next run or credit notes (BIL-16 R1); readings append-only with superseding records |
| Float arithmetic in kWh, litres, tariff rates | §1.5 integer paise | Integer register units; rates as scaled integers with one rounding point per line (half-up, BR-MNY-02); owner ruling for sub-paise rates |
| Hard-coded GST treatment or tariffs per organisation type | §1.12 configuration is data | Tax treatment and tariffs as per-property data with BRD defaults; no code branch per type |
| Meter vendor / CPO APIs called from domain or application | §4 dependency rules | Ports in application, adapters in infrastructure; Zod only for payload parsing in infrastructure |
| Cross-context reads (registry occupancy for meter → account mapping) | §5 | Invoice-run snapshot via published queries (existing pattern) |
| Consumption data as surveillance (occupancy, habits) | DPDP, §10 no PII in logs | Readings keyed by meter/account ids; no readings in logs/traces; retention per data class (CAP-03); interval data only if billing needs it; smart-home telemetry never ingested |
| Legal metrology / meter accuracy disputes | — | Record class/calibration; PropSquare never certifies; dispute workflow via helpdesk |
| Sequential invoice numbers exposed in provider portals or meter vendor callbacks | §1.8 | Only UUIDs cross integrations; numbers are display fields |
| Provider exclusivity or referral fees compromise neutrality and drift into marketplace scope | BRD out-of-scope list | Owner decision; default no referral economics; non-exclusivity in agreement templates |
| Single collecting entity forces wrong entity on tower invoices | RWA-01 | CAP-10 before licence-income billing |
| Inter-state licensees need IGST | BR-MNY-02 tax lines | CAP-09 IGST before B2B licence invoicing |

---

## 10. Open questions

| ID | Question | Owner |
|---|---|---|
| UTL-OQ-01 | Does the BRD revision pull **BIL-18 metered charges** from R2 into R1 (or earlier) for residential single-point societies and the R1 Commercial/Mall templates? | Owner / product |
| UTL-OQ-02 | GST treatment per line kind (electricity at actual, common-area electricity, DG, water, tanker, EV charging, licence rent): pure agent vs exempt vs taxable; bill of supply vs tax invoice for mixed documents; effect on the RWA ₹7,500 exemption | CA brief (with CAP-09) |
| UTL-OQ-03 | Precision rule for tariff rates below one paisa (e.g. cost-derived DG rate) and the single rounding point | Owner ruling (BR-MNY-02 interpretation) |
| UTL-OQ-04 | Is a "utility cost statement" (DISCOM bill, diesel, tanker amounts) within scope given "expense management" is out of MVP scope? | Owner |
| UTL-OQ-05 | Prepaid meters: which variant (view-only vs association-payee recharge) is acceptable; is variant 2 compatible with ADR-0006/ADR-0011 payment truth and D13? | Owner + architecture |
| UTL-OQ-06 | Legal metrology / CEA status of private sub-meters (electricity, water, gas) used for billing; what the property must hold (accuracy class, verification) | Counsel |
| UTL-OQ-07 | State single-point supply regulations (SERC-wise) and disconnection rules for non-payment by a member: does PropSquare ever trigger a disconnect instruction to a prepaid meter? (Research default: no automatic disconnects) | Counsel + owner |
| UTL-OQ-08 | Do meters belong in `property_registry` (physical asset) or `receivables` (billing)? Likely registry for the asset and receivables for tariffs/readings snapshot | Architecture ADR (CAP-06 ADR gap) |
| UTL-OQ-09 | Provider register: same context as maintenance vendors (R2 vendor directory) or a separate "utilities providers" view of it? | Study synthesis across tracks |
| UTL-OQ-10 | Referral fees from ISPs/CPOs/solar installers: permitted under the "no marketplace" scope line? | Owner |
| UTL-OQ-11 | Connectivity rating: current Property Manager obligations after the May 2026 amendment; is an evidence pack worth building? | Product + counsel |
| UTL-OQ-12 | EV charger approvals: does the association approval policy (RWA-04) apply, given guidelines reportedly restrict societies from refusing? | Counsel |
| UTL-OQ-13 | Solar: report generation and net-meter credits for common facilities; any virtual net-metering allocation to units (state-specific)? | Product |
| UTL-OQ-14 | Retention and access rules for interval consumption data under DPDP (billing purpose only) | Counsel (with CAP-03) |

---

### Appendix: suggested wedge sequence (research view, not a plan)

1. **W-U1 (after CAP-09/CAP-10 foundations):** meter + reading (CSV) + `metered` plan line + tariff as data +
   invoice line quantity/rate + per-line tax treatment + run-preview exceptions + no-profit report with cost
   statement. Covers RES single-point electricity, DG, water, society LPG and society EV chargers (CSV sessions).
2. **W-U2:** provider register + space licence agreements (tower, IBS, rack, CPO host) on the CAP-11 schedule
   pattern, organisation billable party, IGST, TDS receivable. Shared with R1 Commercial/Mall leasing.
3. **W-U3 (R3, CAP-15):** AMR/prepaid vendor adapters (view-only first), CPO session import, provider-authored
   notices, connectivity evidence pack.
