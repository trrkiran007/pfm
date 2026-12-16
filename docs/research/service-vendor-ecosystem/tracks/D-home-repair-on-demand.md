# Track D — Home repair, maintenance and on-demand services

- Date: 2026-12-13
- Status: **Research. Descriptive and non-binding.** BRD section 7, the ADRs in `docs/adr/` and `docs/OPEN_QUESTIONS.md`
  win on any conflict. Nothing here changes scope. Every "recommendation" is input to an owner decision.
- Scope: services a **consumer** (owner, tenant, resident, club member, hostel resident) buys for **their own unit,
  vehicle or belongings** while living in a PropSquare property. The management's own common-area maintenance
  (helpdesk, AMC, PPM, housekeeping of common areas) belongs to another track; this track covers only the seams with it.
- Facility types considered: residential societies and gated communities (MVP), clubs (MVP), commercial buildings and
  malls (R1), and the verticals of the earlier study: student housing / PG / co-living, institutional housing (staff
  quarters), hospital campus estate, schools and universities (`docs/research/vertical-expansion/`).
- Fit scale (same as the earlier study, `01-consolidated-report.md` §2): **F0** fits as-is, **F1** configuration or
  template, **F2** extension of an existing context, **F3** new bounded context, **F4** out of product scope
  (integrate or partner).
- Web sources are cited inline as `[n]` and listed in §11. Market and competitor figures are secondary sources and
  directional. Legal points are a reading of public summaries, **not legal advice**; each needs counsel (see §10).

> **Correction notice (2026-12-13).** Some recommendations here were checked against the code later and
> corrected. Where this file and the [corrections table](../artifacts/README.md#corrections-found-while-writing-the-artifacts) disagree, the corrections table wins:
>
> - **Context:** `maintenance` is now **`estate-ops`** (R2-F03).
> - **C5:** event names are kebab-case per segment (fixed in place).
> - **C2:** permit activation consumes `receivables.invoice.settlement-changed.v1`, not a new settled event.

---

## 0. Summary

**Verdict.** The money, the risk and the regulation in in-unit home services sit with the **service transaction**
(consumer ↔ technician). The value PropSquare can capture without becoming a marketplace sits with the **property
permission around the service**: who may enter, when, with what goods, through which lift, against what deposit, and
who is owed what if a common area is damaged. That permission layer is a natural extension of what is already built
(amenity bookings with approval and deposits, BKG-12; ad-hoc invoices; defaulter standing; communications) and of
what is already on the roadmap (visitor management and vendor directory, R2).

- **Build (wedge, F1/F2, R1–R2):** *Move-in / move-out* and *interior / renovation work permits* as a property
  workflow: request → approvals (owner, committee, dues clearance) → permit fee and refundable deposit through
  Receivables → service-lift / loading-bay booking through Bookings → worker and goods passes through Visitors (R2) →
  completion inspection → deposit release with reasoned deductions.
- **Build lightly (R2, F3 inside the planned `maintenance` context):** a **society-curated approved-vendor
  directory** (documents, expiry dates, police-verification status as a flag, insurance expiry, block / ban list),
  with **no booking, no payment and no public ratings** in the first cut.
- **Partner, do not build (F4):** on-demand services, payments to technicians, warranties and damage cover. Use deep
  links or partner APIs to Urban Company–class aggregators; PropSquare never collects the consumer's money for a
  third-party technician.
- **Do not build:** an own marketplace (BRD §3 "Out of scope for MVP: Marketplace for third-party home services").
  Collecting payment for housekeeping-type services can make PropSquare the GST **deemed supplier** under CGST §9(5)
  at 18% for unregistered suppliers [7][8], a TCS collector under §52 [10], an **e-commerce entity** under the
  Consumer Protection (E-Commerce) Rules 2020 [4][5], an **aggregator** under the Code on Social Security 2020 and
  state gig-worker acts [12]–[16], and a collector of third-party funds under the RBI Payment Aggregator Directions
  2025 [17] — the Q-13 launch gate already flagged in CLAUDE.md.

---

## 1. Taxonomy

Legend. **Req/Opt**: R = required by the property's rules or by law at some point in the tenancy; O = optional,
consumer's choice. **Freq**: E = event (once per move, handover or renovation), P = periodic (AMC, quarterly), D =
on-demand (breakdown), S = seasonal. **Facility**: Res = residential society / gated community, Vil = villa
community, Club, Com = commercial / mall (R1), PG = student housing / PG / co-living, Inst = institutional and campus
housing (hospital staff quarters, university faculty housing, school staff housing). **Pays**: C→V consumer pays
vendor directly; C→A→V through an aggregator; C→S society collects a fee or deposit; D→V developer pays vendor
(defect liability).

### 1.1 Repair and handyman

| Type | Sub-types | Req/Opt | Freq | Facility | Actors | Who pays whom | Access needs | Society rules involved |
|---|---|---|---|---|---|---|---|---|
| Plumber | Leak, tap / mixer, flush tank, blockage, geyser connection, concealed-pipe repair, water-pressure pump inside unit | O (R when the leak damages a neighbour or common shaft) | D | All | Consumer, technician, front desk, neighbour | C→V or C→A→V; recharge by society if common shaft damaged | Worker pass; tools; sometimes shaft access (common area) | Work hours; neighbour-leak dispute rule; wet-area waterproofing standard |
| Electrician | Switch / socket, MCB / DB, fan / light install, earthing, wiring, inverter wiring | O (R for meter-side work: utility / society only) | D | All | Same + society electrician | C→V; meter-side by society | Worker pass; shutdown of floor feeder needs society | No work on meter room / rising main without society; shutdown notice |
| Carpenter | Door, hinge, lock fitting, wardrobe repair, furniture repair | O | D | All | Same | C→V / C→A→V | Worker pass; noise | Work hours; noise |
| Furniture assembly | Flat-pack (IKEA-type), bed, wardrobe | O | E (move) | Res, PG, Inst | Consumer, assembler (often retailer's partner) | Retailer → assembler (bundled) or C→V | Goods pass (delivery) + worker pass | Delivery hours; service-lift use |
| Painter | Interior repaint, touch-up, texture, wallpaper | O (R at move-out in many leases) | E / P (3–5 yr) | Res, Vil, PG, Inst | Consumer, landlord, painting firm | C→V; landlord deducts from tenant deposit (outside PropSquare) | Multi-day worker passes; material goods pass; debris | Work hours; debris; external-wall colour freeze (facade) |
| Waterproofing | Bathroom re-grouting, terrace (top floor), external wall seepage, sunken slab | O / R (to stop a leak into neighbour) | E | Res, Vil | Consumer, neighbour, waterproofing contractor, society | C→V; cost split disputes (unit vs common) | Neighbour access; terrace access (common) | Committee permission; inspection; bye-law on member vs society repairs [21] |
| Locksmith | Lock-out, lock change, digital lock | O (urgent) | D | All | Consumer, locksmith, **security** | C→V | **Identity proof of the resident** before opening; security present | Lock-out protocol (who may authorise opening a door) |
| Glass / facade | Window glass replacement, balcony glazing, grill, mosquito mesh, sliding track | O / R (facade change needs approval) | D / E | Res, Com | Consumer, fabricator, society | C→V | Ropes / scaffold on facade = common-area work; material pass | Facade uniformity; balcony enclosure rules; fire-safety (Bengaluru BBMP balcony case [24]) |

### 1.2 Appliance and equipment

| Type | Sub-types | Req/Opt | Freq | Facility | Actors | Who pays whom | Access needs | Society rules involved |
|---|---|---|---|---|---|---|---|---|
| AC service and repair | Wet service, gas top-up, install / uninstall, outdoor-unit relocation | O (installation of outdoor unit is rule-bound) | S (pre-summer) / D | All exc. some PG | Consumer, brand ASC, independent tech, aggregator | C→V, C→A→V, brand AMC | Outdoor-unit location may be on common ledge / shaft | Outdoor-unit placement, drain pipe routing, facade |
| Appliance repair | Washing machine, refrigerator, microwave, TV, dishwasher | O | D | All | Consumer, brand ASC, aggregator | C→V / brand warranty | Worker pass | Work hours (minor) |
| RO / water purifier | Filter change, AMC | O | P (3–6 months) | Res, PG, Inst | Consumer, brand AMC | C→brand | Worker pass (recurring) | — |
| Geyser | Install, element replacement, descaling | O (safety) | D / S | All | Consumer, electrician / brand | C→V | Worker pass | — |
| Chimney / hob | Deep clean, motor, install | O | P / D | Res, Vil | Consumer, brand / aggregator | C→V | Duct routing through facade | Duct exit through external wall |
| Inverter / battery | Install, battery replacement, water top-up | O (R in some areas with outages) | P / E | Res, Vil, PG | Consumer, dealer | C→V | Goods pass (heavy battery) | Battery disposal; DG-backup policy may make inverters unnecessary |
| Appliance installation | New appliance demo / install (bundled with retail) | O | E | All | Retailer, brand installer | Bundled | Goods + worker pass, often same day | Delivery hours; service lift |
| Smart lock / video door phone | Install, pairing | O | E | Res, Com | Consumer, installer | C→V | Door modification (main door may be common-standard) | Main-door uniformity, fire rating |
| CCTV inside unit | Camera install, NVR | O | E | Res, Vil, Com | Consumer, installer | C→V | Cable through common corridor | **Camera must not face common corridor / neighbour door** (privacy dispute); wiring in shafts |

### 1.3 Cleaning, hygiene and pest

| Type | Sub-types | Req/Opt | Freq | Facility | Actors | Who pays whom | Access needs | Society rules involved |
|---|---|---|---|---|---|---|---|---|
| Deep cleaning | Move-in / move-out clean, full-home, post-renovation | O (R at move-out in many leases and PG / co-living exit) | E | All | Consumer, cleaning crew, aggregator | C→A→V dominant | 3–6 person crew pass; machines | Work hours; water use |
| Bathroom / kitchen cleaning | Descaling, degreasing | O | P / D | All | Same | Same | Worker pass | — |
| Sofa / carpet / mattress | Shampoo, steam | O | P | Res, Vil, Club | Same | Same | Worker pass | — |
| Pest control | General (cockroach), termite (pre / post construction), bed bugs, rodents, mosquito | O / R (termite or bed-bug infestation spreads; society may mandate synchronised treatment) | P (quarterly) / D | All, **critical in PG / hostel** | Consumer, licensed PCO, society | C→V, or society-wide drive billed per unit | Worker pass; chemical notice to neighbours | Society-wide drive schedule; notice for chemical use; licensed operator |
| Water-tank cleaning (villa private sump) | — | O / R | P | Vil | Consumer, contractor | C→V | — | — |

### 1.4 Renovation, interiors and handover

| Type | Sub-types | Req/Opt | Freq | Facility | Actors | Who pays whom | Access needs | Society rules involved |
|---|---|---|---|---|---|---|---|---|
| Home inspection / snagging at handover | Pre-possession snag list, moisture, tiles hollowness, electrical, plumbing pressure | O (strongly advised) | E | Res, Vil, Com (fit-out) | Buyer, inspection firm, **developer CRM**, developer's contractor | C→V; developer rectifies at own cost (RERA §14(3)) [19][20] | Visit before possession: developer access control | Handover schedule; developer site rules |
| Defect-liability claim | Structural, workmanship, quality, services within 5 years of possession [19] | R (statutory right) | E (within 5 yr) | Res, Vil, Com | Allottee, association, developer | **D→V** (developer pays) | Developer's contractor needs repeated access | Claim logging; association-level vs unit-level |
| Interior designer / modular kitchen / wardrobes | Design, factory-made modules, site install | O | E (typically at possession) | Res, Vil, Com (fit-out) | Consumer, design firm, factory, installers | C→V (staged milestones, large ticket) | 2–8 weeks of passes; bulky goods; noise | **Renovation permit**, deposit, hours, debris, service lift |
| Civil renovation | Tile replacement, wall break / move, bathroom remodel, false ceiling, balcony enclosure | O (R permission) | E | Res, Vil, Com | Consumer, contractor, structural engineer (if needed), committee | C→V; society deposit C→S | Many workers; material and debris movement; **structural safety** | Committee written permission; structural changes need competent-authority approval [21][22]; caution deposit (one sample: min ₹35,000, refunded after inspection [23]); work hours; debris; insurance |
| Commercial fit-out (R1) | Shop / office fit-out | R (lease + building rules) | E | Com, Mall | Lessee, fit-out contractor, mall ops | C→V; fit-out deposit to landlord | Night work windows; hot-work permit | Fit-out manual, hot-work permit, fire NOC (out of this track, see estate-ops) |

### 1.5 Moving

| Type | Sub-types | Req/Opt | Freq | Facility | Actors | Who pays whom | Access needs | Society rules involved |
|---|---|---|---|---|---|---|---|---|
| Packers and movers | Intra-city, inter-city, vehicle transport, storage | O (the move itself is R-governed) | E | Res, PG, Inst, Com | Consumer, mover, aggregator, **security**, facility manager, landlord | C→V / C→A→V; society move fee and damage deposit C→S | Truck entry, **service lift or loading bay booking**, goods-out **gate pass** | **Move-in / move-out NOC** (owner consent for tenant, dues clearance), move fee, damage deposit, permitted hours, lift padding |
| Mini-truck / tempo for partial move | Single items | O | D | All | Consumer, logistics aggregator | C→A | Goods pass | Same as above, lighter |

### 1.6 Outdoor, vehicle and personal

| Type | Sub-types | Req/Opt | Freq | Facility | Actors | Who pays whom | Access needs | Society rules involved |
|---|---|---|---|---|---|---|---|---|
| Gardening / landscaping (private) | Villa garden, terrace garden, balcony planters | O | P (weekly) | Vil, Res (penthouse) | Consumer, gardener | C→V (often a recurring "daily help") | Recurring pass | Common landscape is the society's (other track) |
| Doorstep car service / wash | Daily wash, interior clean, periodic service pickup | O | P (daily wash) / E | Res, Vil, Com | Consumer, car-wash worker, service centre | C→V monthly | **Basement / parking access**, water and power point use | Daily car-wash worker registration; water use; parking-level access (PRK) |
| Tyres / battery / PUC | Doorstep tyre, battery jump, PUC van | O / R (PUC is legally required for the vehicle) | P / D | Res, Com | Consumer, vendor | C→V | Basement access | PUC van parking on campus |
| EV charger install (private) | Wall-box on allotted bay | O (permission R) | E | Res, Com | Consumer, installer, society electrician | C→V; electricity recharge C→S | Common-area cabling to allotted bay (PRK) | Permission, metering, fire norms |
| Mobile / laptop repair | Doorstep repair | O | D | All | Consumer, technician | C→V / C→A→V | Worker pass | — |
| Tailoring / alterations at home | Pick-up / drop, home visit | O | D | Res, PG | Consumer, tailor | C→V | Worker pass (short) | — |

### 1.7 Facility-type variations

- **Residential societies and gated communities (MVP):** the full taxonomy. The society's rules (NOC, deposit,
  hours) are the defining feature; the developer is often the first "tenant" of PropSquare (handover period).
- **Villa communities:** more private outdoor work (gardening, sump, terrace waterproofing); fewer lift constraints;
  stronger facade / elevation rules.
- **Clubs (MVP):** consumers are members, not occupants. In-unit services rarely apply; the relevant slice is
  member-owned items (locker, sports equipment re-stringing) and **club-run** services. Low fit for this track.
- **Commercial / malls (R1):** "unit" is a shop or office; services are B2B (fit-out, AV, pest, deep clean) and run
  under a fit-out manual and hot-work permits. Permit workflow fits strongly; consumer marketplace does not.
- **Student / PG / co-living:** the operator usually provides repair as part of rent; residents request, operator
  dispatches. That is the **helpdesk** (other track), not a consumer marketplace. Exit deep clean and damage
  deductions from the security deposit are the money seam (VX-10).
- **Institutional housing (hospital staff quarters, faculty housing, school staff housing):** the estate office does
  repairs; occupant-paid services are limited (AC, appliance, pest, moving). Moving permits and goods passes are
  relevant; occupancy change ties to HR events.

### 1.8 The seam with common-area maintenance

| Seam | Description | Implication |
|---|---|---|
| Same technician, two payers | The society's plumber also does private jobs for residents in the same visit | Directory entry shared; **the society must not be seen to endorse the private job**; payment for the private job never flows through society books |
| Unit → common | A leak "in my bathroom" originates in the common shaft or the flat above | A ticket must be **re-classifiable** from in-unit (consumer pays) to common (society pays) or neighbour (unit-to-unit dispute), with history kept |
| Common → unit (recharge) | A contractor engaged by a resident damages a common lift / corridor | Deduct from the renovation / move deposit, or raise an ad-hoc recharge invoice (VX-15 `maintenance.ticket.recharge-requested.v1` → Receivables drafts) |
| Shutdowns | Electrical or water shutdown requested by a private contractor | Society-controlled; notice to affected units through Communications |
| Defects | During the 5-year RERA period, a unit defect may be the developer's, the society's, or the occupant's | Classification is a dispute surface; evidence (photos, dates) matters |

---

## 2. Jobs-to-be-done by actor

| Actor | Jobs (when … I want to … so that …) |
|---|---|
| **Consumer (owner / tenant / resident)** | When something breaks, find a **trustworthy** technician fast who is allowed into the building. When I move, get the NOC, lift slot and gate pass without running between office and security. When I renovate, know the rules (hours, deposit, debris) upfront and get my deposit back quickly with a clear reason for any deduction. When I take possession, log snags against the developer and track rectification. Not be blocked at the gate. Know who entered my flat and when (I may not be home). |
| **Technician (independent)** | Get repeat work in the same complex; not wait 20 minutes at the gate each visit; know where to park, which lift to use; get paid on time; have my verification accepted once, not per society. |
| **Vendor firm (interior firm, mover, pest operator)** | Get a permit issued for the client without the client chasing the committee; have the crew list pre-approved; book the service lift for a whole day; recover the client's deposit-related disputes quickly; show compliance documents (licence, insurance) once. |
| **Aggregator (Urban Company–class)** | Reduce failed visits caused by gate friction; receive verified address / gate instructions; appear as a pre-approved partner in the society; avoid being blocked by "outsider" rules. |
| **Front desk / security** | Know who is expected today, for which unit, until when; let pre-approved workers in quickly; stop unpermitted goods leaving (move-out with unpaid dues); record entry / exit; handle lock-out requests with an authorisation trail. |
| **Property / facility manager** | Approve permits against a checklist; collect fees and deposits through the society's books; schedule the service lift; inspect and release deposits; recover damage; keep a vendor block-list; reclassify tickets unit ↔ common; avoid liability for a private contractor's work. |
| **Association / committee** | Set rules (hours, deposits, approved vendors) as data; approve structural or facade changes; give owner-consent for tenant moves; track the developer's defect rectification at handover (association-level snag list); keep records for disputes and AGM. |
| **Developer (often PropSquare's own tenant during handover)** | Run possession and snagging efficiently; demonstrate RERA compliance; but **is the party liable** for defects — a conflict of interest if the developer administers the app where claims are logged (§9). |

---

## 3. Engagement models

### 3.1 Models

| # | Model | How it works | PropSquare role | Money flow | Regulatory exposure (§6) |
|---|---|---|---|---|---|
| M1 | **Approved-vendor list (directory)** | Society curates vendors with documents; residents call directly | Directory and documents; optional "preferred" tag | None through PropSquare | Low. Possibly "e-commerce entity" only if transactions are facilitated; a passive list arguably not. Counsel. |
| M2 | **Request → quote → schedule → visit → close, with ratings** | Resident posts a job; vendors quote; resident picks; visit scheduled; close and rate | Workflow, messaging, ratings | Consumer pays vendor off-platform, or on-platform | Medium (off-platform) to **high** (on-platform): marketplace e-commerce entity, IS 19000 reviews, aggregator definitions |
| M3 | **Society-permission flows** | Move NOC, renovation / interior permit, deposits, lift / loading-bay booking, work-hour rules, worker and goods passes, completion inspection | **The property's own workflow** | Fees and deposits to the **society's collecting entity** (already how Receivables works) | Low: the society's own money, already handled under BR-PAY / Q-13 |
| M4 | **Aggregator referral (deep link / partner API)** | "Book an AC service" opens Urban Company / NoBroker / mover partner with prefilled address and gate instructions; partner books, collects and fulfils | Referral and gate integration (expected-visitor pass) | Consumer → aggregator; optional referral fee aggregator → PropSquare | Low for PropSquare if it never collects; referral fee is a B2B service (GST at 18% on the fee) |
| M5 | **Own marketplace** | PropSquare lists, prices, collects, settles vendors | Marketplace operator | Consumer → PropSquare (or its PA) → vendor | **Highest**: ECO §9(5) deemed supplier at 18% for unregistered suppliers of housekeeping services [7][8], TCS §52 [10], E-Commerce Rules duties [4][5], IS 19000 [18], aggregator contribution [12][13] and state welfare fee [14][15], PA authorisation or a PA's marketplace route [17], warranty and damage claims [11] |
| M6 | **Defect-liability claims to developer** | Unit snags and association snags logged with evidence, routed to the developer, tracked to rectification within 30 days [19][20] | Ticket and evidence workflow, statement at handover | Developer pays its own contractor | Neutrality: PropSquare must not be (seen as) the developer's tool to suppress claims |
| M7 | **Society-run bundled service** (society-wide pest drive, tank cleaning, facade cleaning) | Society contracts one vendor for all units, bills per unit | Ad-hoc invoice per unit; scheduling notice | Unit → society → vendor | Low; the society is the buyer (this is the common-area track, with a per-unit recharge) |

### 3.2 Recommended model per type

| Type | Recommended | Why |
|---|---|---|
| Move-in / move-out (any mover) | **M3** (+ M4 for the mover itself) | The rules, fees, deposit and lift are the society's. The mover choice is the consumer's. |
| Interior / modular kitchen / civil renovation | **M3** (+ M1 approved contractors optional) | Permit, deposit, hours, debris, structural approval are property workflows; ticket size and dispute risk make a marketplace unattractive. |
| Home inspection / snagging / defect liability | **M6** (R1, tied to "association roles and handover") | Statutory, evidence-heavy, high trust value. Requires neutrality controls. |
| Plumber, electrician, carpenter, locksmith | **M1** (society list) + **M4** (aggregator deep link) | Fragmented local supply; residents already call known people. |
| AC / appliance / RO / geyser / chimney / inverter | **M4** (aggregators and brand service centres) + M1 | Brand warranties and aggregator warranties [11] live with them. |
| Deep cleaning, sofa / carpet, bathroom / kitchen | **M4** | Aggregator-dominated; standardised SKUs. |
| Pest control | **M7** for society-wide drives; **M4** / M1 for private | Synchronised treatment is a property concern. |
| Smart lock, CCTV, glass / facade, EV charger | **M3** permission + M1 / M4 vendor | Each touches a common element (door standard, corridor privacy, facade, parking power). |
| Furniture assembly, appliance installation | M4 (retailer bundled) + **M3 goods pass** | The property only needs the gate / lift part. |
| Gardening (villa), daily car wash | **Visitors R2** recurring pass ("daily help" pattern) + M1 | Recurring workers are a visitor-management concern, not a marketplace. |
| Doorstep car service, tyres, PUC | M4 + parking-level access | — |
| Mobile / laptop repair, tailoring | M4 / none | Low property relevance; only the gate pass. |

---

## 4. Fit matrix vs PropSquare capabilities

Evidence uses file paths and requirement IDs. Status per the branch `i7-communications` (latest tags to I6.x).

| Capability needed | Fit | Evidence | Notes |
|---|---|---|---|
| Service lift / loading bay as a bookable resource (exclusive, with buffers) | **F0–F1** | Amenities with `approval_mode IN ('auto_confirm','staff_approval')` (`infra/db/migrations/0022_bookings.sql:24`); exclusion constraint on blocked range incl. buffers (CLAUDE.md §6, BR-BKG-01) | Create amenity "Service lift – Tower A", category free text (`packages/domain/bookings/src/amenity.ts:126-127`). Slot 15–1440 min (`0022_bookings.sql:25`). |
| Move fee | **F0** (ad-hoc invoice, I4) / F1 (AMN-11 services catalogue, R1) | BRD AMN-11 "Services catalogue for non-slot paid services (for example a move-in fee …)" P1 R1 (BRD line ~676); ad-hoc invoices built in I4 | Charge head "Move-in fee" as data (CLAUDE.md §1.12). |
| Refundable damage deposit tied to the lift booking | **F0** for a deposit on the booking | BKG-12 deposit in price rule (`0022_bookings.sql:92`, `deposit_minor`); one decision released / partially_released / forfeited with reason (`packages/domain/bookings/src/deposit.ts`, `0108_bookings_booking_deposit.sql`) | Released deposit becomes **advance credit** (`0109_receivables_deposit_release.sql`), not a bank refund. Refund to source is R1 (BRD R1 list; VX-10 refund aggregate). |
| Deposit held for weeks or months (renovation) | **F2** | A booking is ≤ 1440 min per slot (`0022:25`); BKG-12 decides the deposit after the booking ends | Needs a **security-deposit** model on the account: VX-10 `charge_head.nature = deposit`, `deposit_balance_minor`, release with approval. |
| Dues clearance before a move-out NOC | **F0** (as a query) | BR-BKG-06 defaulter block uses Receivables' published `AccountStanding` (CLAUDE.md §5); `0106_receivables_account_standing_idx.sql` | The permit use case would call the same published query. |
| Staff books on behalf (incoming tenant not yet a member) | **F0 / gap** | BKG-06 staff booking and `booking_payment` offline / add_to_invoice (`0104_bookings_booking_payment_staff.sql`); booking requires `member_id NOT NULL` (`0022:134`, study gap H20) | The incoming tenant must be invited as a member first (MEM), or VX-14 `booker_kind` widens it. |
| Single-step approval | **F0**; multi-step (owner consent + committee + manager) **F2** | `approval_mode` single step; multi-step approval is CAP-12 (01 report §6) | Owner consent for a tenant's move is a different actor than staff. |
| Work-hour rules (no drilling 13:00–16:00, no Sunday work) | **F1–F2** | Amenity schedules and blackouts exist (`amenity_schedule`, `amenity_blackout`, CLAUDE.md §3) for **bookings**; nothing governs worker entry | As settings for the permit + the visitors context. |
| Worker passes and goods gate pass | **F3** | Visitor management is R2 (BRD §3 R2); VX-15 proposes `visitors` context with `pass` state machine | Goods-out pass needs "linked to an approved permit / dues clear" check. |
| Renovation / interior permit aggregate | **F3** (in `maintenance` or a small `permits` module) | Not in BRD; VX-15 `maintenance` holds work permits for estate ops (CAP-16) | State machine: `requested → approved → active → completed → inspected → closed`, plus `rejected`, `suspended`, `cancelled`. |
| Completion inspection checklist with photos | **F3** | Document store is R2; signed upload links exist as a pattern (API-07, `@aws-sdk/client-s3`) | Evidence files via UUID keys and signed URLs (CLAUDE.md §7). |
| Damage recharge beyond the deposit | **F0** (ad-hoc invoice) / F2 (from a ticket) | I4 ad-hoc invoices; VX-15 `maintenance.ticket.recharge-requested.v1` → Receivables **drafts** | Never posted by maintenance; staff post (BR-MNY-03). |
| Notifications (permit approved, lift slot tomorrow, deposit released) | **F0–F1** | I7 Communications: templates as data, WhatsApp / email / in-app, quiet hours (`0113`–`0117`) | New templates only. |
| Approved-vendor directory with documents and expiry | **F3** (R2 vendor directory) | BRD R2 "staff and vendor directory"; VX-15 places it in `maintenance` | Expiry reminders like VX-15 compliance items. |
| Vendor technician login (multi-society) | **F2** in identity | VX-17 vendor grants with mandatory `expires_at`, MFA for 2+ tenants, platform suspend; security model T17 | Not needed for M1 (vendor never logs in). |
| Ratings and reviews of vendors | **F3** + regulatory | None | IS 19000 conformity process [18]; E-Commerce Rules on review manipulation [4]; MyGate's daily-help rating backlash [26]. |
| Consumer → vendor payment through PropSquare | **F4** | BR-PAY / PAY-08; Q-13 payment-aggregator launch gate (CLAUDE.md §14); 01 report §3 "Money flow" | Do not build. |
| Aggregator deep link with prefilled address / gate instructions | **F1–F2** (outbound link) / **F3** (`integrations` for webhooks) | VX-16 integration events and outbound webhooks; allowlist of ids only | Address sharing is personal data → consent ledger (VX-04). |
| Snagging and defect-liability tracking | **F3** (helpdesk R2) + R1 "association roles and handover" | BRD R1 list; RWA-01 (I4) | Needs neutrality: association-owned workspace. |

### 4.1 Deep-dive: move-in / move-out and renovation permission

These are the strongest-fit workflows because **every money and access step belongs to the property, not to the
vendor**. They reuse built contexts and the two planned R2 contexts, and they hit pains every society has (paper NOCs
at the office, WhatsApp lift scheduling, deposits refunded months later without reasons [23][25]).

**Move-in (tenant) — sequence**

1. Consumer (or owner on behalf of an incoming tenant) submits a **move request**: unit, date, window, direction
   (in / out), mover firm name (free text or directory id), truck size.
2. Checks run in the permit use case (application layer; permission checks there, CLAUDE.md §4):
   - Owner consent for a tenant (owner is a member of the unit; residency context, published query).
   - For move-out: `AccountStanding` clear (published Receivables query, as BR-BKG-06), or committee override with reason
     (pattern of `0107` defaulter override reason).
   - Rules as data: allowed hours, blackout dates (festival, AGM), max one move per tower per slot.
3. Approval: manager (single step today, F0) or owner → committee → manager (F2, CAP-12 multi-step).
4. On approval, in **separate transactions per context** (CLAUDE.md §5 — never one transaction across schemas):
   - Bookings: a **service-lift booking** (exclusive amenity, buffer for padding / unpadding), `staff_approval` already
     satisfied by the permit, with **deposit** from the price rule (BKG-12).
   - Receivables: the **move fee** as an ad-hoc invoice (or AMN-11 service, R1) on the unit's billable account.
   - Visitors (R2): a **truck + crew pass** for the window and a **goods pass** (in or out) linked to the permit.
   - The permit emits `permits.move.approved.v1` through its outbox; the others consume idempotently (inbox), which is
     the no-dual-write rule (CLAUDE.md §1.11).
5. Day of move: security checks the pass; goods-out pass blocks exit if the permit is not approved (dues check
   happened at step 2, not at the gate, so the gate never sees balances — privacy).
6. After the move: staff inspection (lift, corridor); BKG-12 deposit decision (released / partially released /
   forfeited with reason; one decision, never changed). Damage beyond the deposit → ad-hoc recharge invoice (drafted,
   staff post).
7. Residency: occupancy start / end is updated by staff (not automatically by the move permit — the permit is evidence,
   not the occupancy truth).

**Renovation / interior work permit — sequence**

1. Request: scope (categories: painting, tiling, false ceiling, modular kitchen, bathroom remodel, wall change,
   balcony / facade, electrical rewiring), duration, contractor, worker count, **structural flag**.
2. Rules as data: deposit by scope tier (one public sample: minimum ₹35,000 for up to four months [23]; Mumbai guides
   ₹7,500–₹50,000 [25]); allowed hours; debris rules (bagged, removed daily, through service lift only); insurance
   requirement for large jobs; structural changes require a licensed engineer's certificate and the competent
   authority's approval (Maharashtra model bye-law: committee permission for additions or alterations; structural
   change needs the competent authority [21][22]; Karnataka's 2026 apartment law reportedly requires plan sign-off before
   work starts [24] — verify).
3. Approval chain (committee for structural / facade, manager otherwise).
4. Money: permit fee (income charge head) and **security deposit** (deposit-nature charge head, VX-10). The deposit is a
   liability held on the account for the permit's life — **not** a booking deposit, because the permit spans weeks.
5. Access: recurring worker passes for the crew for the permit's dates and hours; goods passes for materials and debris;
   optional recurring service-lift slots (VX-14 / BKG-15 recurring series, or a daily booking).
6. Monitoring: violations (work outside hours, debris in corridor) logged against the permit with photos; repeated
   violations → `suspended` (worker passes revoked via event).
7. Completion: inspection checklist; deposit release with approval (VX-10: release → advance lot → refund aggregate if
   cash-out wanted); deductions as ad-hoc invoices settled by credit application; reason visible to the member.

**Why it fits PropSquare** — every step is an existing primitive: configurable rules (CLAUDE.md §1.12), bookings with
DB-proven exclusivity, deposits with a one-time reasoned decision, Receivables gapless documents for fees, the published
`AccountStanding` query, the outbox, communications templates. The two missing pieces (visitors, and a long-lived
deposit) are already on the roadmap (R2) or drafted (VX-10).

**Why it matters commercially** — it is the one vendor-related workflow that **every** property runs, regardless of
which technician or aggregator the resident picks; it generates society revenue (fees) and reduces disputes (deposit
reasons); and it is a credible differentiator against gate-first apps whose move workflows are visitor-centric.

---

## 5. Gap register

Severity: H = blocks the wedge or creates legal exposure; M = degrades it; L = nice to have. Effort in "TI" (team
iterations, the earlier study's unit): S ≤ 0.5, M ≈ 1, L ≥ 2.

| ID | Description | Verdict | Severity | Effort | Roadmap overlap | Dependencies |
|---|---|---|---|---|---|---|
| HRS-G01 | **Work permit aggregate** (move, renovation, interior, facade, EV charger, CCTV) with state machine, scope tiers, rules as data, violations, completion | F3 (inside `maintenance` or a small `permits` module) | H | M | VX-15 work permits (CAP-16); not in BRD | G02, G03, G04 |
| HRS-G02 | **Long-lived security deposit** on the account (held for weeks / months, released with approval, deductions as ad-hoc invoices) | F2 receivables | H | M | VX-10 (deposit-nature charge head, `deposit_balance_minor`) | BR-MNY-03/04; 0109 origin widening |
| HRS-G03 | **Worker and goods passes** linked to a permit (recurring crew pass, goods-in / goods-out pass, truck pass) | F3 `visitors` | H | L | BRD R2 visitor management; VX-15 `visitors` | G01; VX-17 not needed for passes |
| HRS-G04 | **Multi-step approval** (owner consent → committee → manager) with reasons | F2 | M | M | CAP-12 multi-step approval; RWA (R1) | Residency published query for owner of unit |
| HRS-G05 | **Refund deposit to source / bank** instead of advance credit | F2 | M | M | BRD R1 "refunds to source"; VX-10 refund aggregate | Gateway refund webhook (BR-PAY-02 pattern) |
| HRS-G06 | **Booking for a non-member** (incoming tenant, mover company) | F2 | M | S | VX-14 `booker_kind`; study gap H20 | — |
| HRS-G07 | **Work-hour and quiet-period rules for worker entry** (distinct from amenity schedules and COM quiet hours) | F2 | M | S | 0114 quiet hours is for messaging only | G03 |
| HRS-G08 | **Approved-vendor directory**: categories, documents, licence / insurance expiry, police-verification **status flag** (no documents of the person beyond what is needed), block list with reason | F3 `maintenance` | M | M | BRD R2 vendor directory; VX-15 | Retention class; consent (VX-04) |
| HRS-G09 | **Ticket reclassification** unit ↔ common ↔ neighbour, with who-pays recorded | F3 helpdesk | M | S | BRD R2 helpdesk | Other track (common-area) |
| HRS-G10 | **Snagging / defect-liability workspace** (unit and association snag lists, evidence, 30-day clock, developer acknowledgement) with **association ownership** | F3 helpdesk + R1 handover | M | M | BRD R1 association roles and handover; RERA §14(3) | Neutrality rule (§9 risk K5) |
| HRS-G11 | **Inspection checklist with photo evidence** | F3 (shared with helpdesk / compliance) | M | S | R2 document store | Signed URLs (API-07) |
| HRS-G12 | **Aggregator deep link / partner booking** with prefilled address and an auto-issued expected-visitor pass | F1 (link) / F3 (`integrations` webhooks) | L | S / M | VX-16 | Consent to share address (VX-04); G03 |
| HRS-G13 | **Vendor ratings and reviews** | F3 + regulatory | L (and risky) | M | none | IS 19000 process; E-Commerce Rules; defamation and worker-impact risk |
| HRS-G14 | **Society-wide service drive** (pest, tank, facade cleaning) billed per unit, with notice and opt-in | F1–F2 (ad-hoc invoice run + COM) | L | S | BIL ad-hoc | — |
| HRS-G15 | **Lock-out authorisation protocol** (who may authorise a locksmith; identity check log) | F3 visitors | L | S | R2 | Audit |
| HRS-G16 | **Consumer-to-vendor payment, escrow, warranty, damage cover** | **F4** (do not build) | — | — | Out of scope (BRD §3) | Q-13; PA directions |
| HRS-G17 | **Unit-level service history** ("what was done in my flat": permits, inspections, defects) visible to the next owner on transfer | F2 / F3 | L | S | R1 handover statement | Privacy: past occupant identity must not leak to next owner |

---

## 6. Regulatory impacts

Two questions decide exposure: **(a) does PropSquare facilitate the transaction between consumer and vendor**, and
**(b) does money for the vendor pass through PropSquare or its gateway account**. M1 and M3 avoid both. M4 avoids (b)
and minimises (a). M5 hits both.

### 6.1 Consumer Protection (E-Commerce) Rules 2020 — "e-commerce entity" / "marketplace e-commerce entity"

- In force since 23 July 2020 [5]. An e-commerce entity must run a grievance mechanism, appoint and display a grievance
  officer, acknowledge complaints within 48 hours and redress within one month [4][5]. A **marketplace** entity must
  obtain seller undertakings and display seller details; sellers too must appoint grievance officers [4]. The Rules
  also prohibit manipulation of prices and of reviews (review falsification). 2021 draft amendments proposed a chief
  compliance officer, nodal contact and resident grievance officer — notification status unverified [6].
- **Trigger for PropSquare:** M2 with on-platform quotes, booking and payment, and M5, would make PropSquare a
  marketplace e-commerce entity for services. M1 (a society's list) and M3 (the society's own permits, fees and
  deposits) do not sell third-party services. M4 is the aggregator's transaction; PropSquare should avoid pricing,
  ranking for pay or collecting.
- **Consequence if triggered:** grievance officer and SLAs, seller (vendor) details display, undertakings, review
  integrity, liability exposure in consumer fora for service failures.

### 6.2 BIS IS 19000:2022 — online consumer reviews

- Published 2022; voluntary at launch [18]; a BIS conformity-assessment scheme for the review **process** exists as of
  February 2026 [18]. No mandatory date found.
- **Consequence:** if PropSquare publishes resident ratings of vendors (G13), it should follow IS 19000 principles
  (verified-purchase reviews, no suppression of negatives, disclosure of paid / incentivised reviews, moderation
  policy). Rating **daily help** has documented social harms [26]. Recommendation: no public ratings in the first cut;
  a private "recommend / don't recommend" visible only to the committee, or none.

### 6.3 GST — CGST §9(5) (ECO pays tax) and §52 (TCS)

- Housekeeping services such as **plumbing and carpentering** supplied through an e-commerce operator are notified
  under §9(5): the **ECO pays GST (18%)** as if it were the supplier, except where the actual supplier is liable to
  register under §22(1) [7][8][9]. Sources differ on which notification inserted the entry (23/2017 vs 17/2021) —
  verify against the gazette [8].
- §52 TCS: an ECO collecting consideration on behalf of registered suppliers collects TCS at **0.5%** (0.25% CGST +
  0.25% SGST, or 0.5% IGST) from 10 July 2024 [10].
- An "electronic commerce operator" (CGST §2(45)) is a person who owns, operates or manages a digital platform for
  electronic commerce; the §9(5) and §52 duties bite where supply is **through** the ECO and the ECO collects
  consideration. **Consequence:** M5 would make PropSquare the deemed supplier issuing tax invoices for small, often
  unregistered technicians — a tax-invoice series, returns and liability that sit outside its numbering model and its
  "collecting entity" design (each collecting entity is the society, not PropSquare). M1/M3/M4 avoid it. Society
  permit fees and deposits are the society's own supplies (the existing GST fields on society invoices apply).

### 6.4 Code on Social Security 2020 and state gig-worker acts — "aggregator"

- The Code defines an aggregator as a digital intermediary or marketplace connecting buyers of a service with the
  service provider; aggregators in notified categories contribute **1–2% of annual turnover, capped at 5% of amounts
  paid or payable to gig and platform workers** [12][13]. The four labour codes were brought into force on
  21 November 2025 [13]; Social Security (Central) Rules 2026 reportedly notified 8 May 2026 with aggregator returns
  [12]; aggregator onboarding to e-Shram is mandated [12]. Commencement of the contribution itself: unverified.
- **Karnataka** Platform-Based Gig Workers (Social Security and Welfare) Act 2025 (Act 72 of 2025, effective
  30 May 2025): a welfare fee of **1–5% of each payout** to gig workers, aggregator registration and data sharing with a
  welfare board [14][15]. **Rajasthan** Platform Based Gig Workers (Registration and Welfare) Act 2023: registration of
  aggregators and workers, welfare board and fund [14]. Telangana has a 2025 draft [14].
- **Consequence:** a marketplace that dispatches and pays technicians is squarely an aggregator (registration, data
  sharing with boards, welfare fee per payout in Karnataka). A society's vendor list and permit workflow is not.
  Even M4 referral fees should be structured so PropSquare does not dispatch or pay workers.

### 6.5 RBI Payment Aggregator Directions 2025 — third-party funds

- RBI issued the consolidated Regulation of Payment Aggregators Directions on 15 September 2025 [17]. Non-bank PAs need
  authorisation and ₹15 crore net worth at application [17]. A marketplace is itself a "merchant" for PA purposes; its
  settlement to sellers runs through the PA's escrow under Chapter V [17] — the exact marketplace settlement mechanics
  need counsel.
- **Consequence:** PropSquare collecting from residents and paying technicians would either need a PA's marketplace /
  split-settlement product (the PA carries the escrow) or authorisation itself. This is the **Q-13** launch gate the
  repo already tracks. M3 keeps every rupee on the **society's** gateway credential (CLAUDE.md §1.9), unchanged.

### 6.6 Police verification of workers

- No national mandate. Sikkim has a statute (2008); Gurugram administration ordered RWAs to ensure domestic-help
  registration; Delhi requires verification for placement agencies; Hyderabad police urge it; Karnataka issues a Police
  Verification Certificate via Seva Sindhu [27].
- **Consequence:** PropSquare should store a **status flag and an expiry date** for a vendor's workers (verified / not,
  by whom, valid until), never the certificate content, ID numbers or Aadhaar (01 report §3: "No Aadhaar number at
  rest"). The obligation, where it exists, sits with the RWA or employer.

### 6.7 RERA §14(3) — defect liability

- Defects in structure, workmanship, quality or provision of services notified within **five years of possession**
  must be rectified by the promoter without charge within **30 days**; otherwise the allottee is entitled to
  compensation [19][20]. Cosmetic vs structural disputes are common; claims are time-barred after the window [19].
- **Consequence:** snag and defect logs are **evidence**: timestamps (UTC, injected clock), immutable history, photos
  with UUID storage keys, and export. The developer may be PropSquare's paying tenant — the association must own (or
  co-own) the defect workspace (risk K5).

### 6.8 Housing-society bye-laws and state apartment laws

- Maharashtra model bye-laws (2014): additions / alterations need the committee's written permission; structural
  changes need the competent authority; members bear their own non-structural repairs; inspection by the secretary
  with notice [21][22]. A draft 2026 revision is out for comment [22].
- Karnataka's 2026 apartment law reportedly lists owner duties and prohibited works, with association notice and cost
  recovery [24] (secondary source; verify text and status). Societies routinely set deposits and NOC fees; the
  legality of high non-refundable charges is contested [25].
- **Consequence:** rules must be configurable per property (CLAUDE.md §1.12) and **refundable vs non-refundable must be
  explicit** in the charge head (deposit nature vs income).

### 6.9 Insurance and warranty

- Aggregators offer service guarantees and damage cover (Urban Company: up to 30-day service guarantee on some
  categories, up to ₹10,000 damage protection, a 1-year extended warranty capped at ₹10,000) [11]. Societies may require
  contractor all-risk or third-party liability insurance for large renovations.
- **Consequence:** PropSquare should not offer warranties or insurance. It can record the **insurance expiry** of an
  approved contractor (directory) and require an upload for permits above a threshold (stored setting).

---

## 7. Integration map

| Partner class | Examples | Integration | Data out (allowlist) | Data in | Contract style |
|---|---|---|---|---|---|
| On-demand aggregators | Urban Company, NoBroker home services, Housejoy, MyGate partners [1][2][26] | Deep link with category; later partner API / webhooks | Consent-gated address (tower / unit label), gate instructions, an expected-visitor token; never name or phone unless consumer consents (VX-04) | Booking window, partner job id (opaque), worker count → auto expected-visitor pass | Referral agreement (no collection by PropSquare); VX-16 `ext.*` events, ids only, signed, SSRF-guarded |
| Packers and movers | Mover aggregators, IBA-listed transporters [28] | Deep link; mover firm entered as free text or directory id | Move date / window, lift slot, permitted hours | Truck number for the pass (vehicle number is personal data only when linked to a person — treat as pass data, short retention) | Referral; no payment |
| Retailers with install | Furniture / appliance retailers | None initially; expected-delivery pass by the consumer | — | — | — |
| Lead-gen directories | Justdial, Sulekha (pay-per-lead) [3] | None; they are competitors for discovery, not partners | — | — | — |
| Verification providers | Background-verification APIs; state police portals [27] | Out of scope for MVP; vendor supplies a status | — | Status + expiry only | If ever integrated: processor agreement, no document storage |
| Insurance | Contractor liability, home contents | None; record expiry | — | — | — |
| Payment gateway | Razorpay (existing, per collecting entity) | **Only for society fees and deposits** (existing PAY flows) | — | Verified webhooks (BR-PAY-01/02) | Unchanged |
| Developer CRM (handover) | Developer's own CRM / ERP | Inbound defect status via public API (R3 ADM-09, pulled forward per the earlier study) | Snag ids, codes | Rectification status, codes only | VX-16 integrations; codes, no free text |

---

## 8. Business models, competitors, why we win or lose

### 8.1 Market

- Indian home-services spend ≈ ₹5.1–5.2 lakh crore (US$57–59 bn) in FY25, **less than 1% online** by net transaction
  value; online ≈ ₹41–43 bn in FY25, projected ₹85–88 bn by FY30 (18–22% CAGR) (Redseer, via press) [29].
- Urban Company: FY25 revenue ₹1,144.5 crore on net transaction value ≈ ₹3,271 crore; first full-year profit ₹240 crore
  [1][30]; analyst estimate of a 27.5% consumer-paid take rate [1]; InstaHelp (instant house help) drove a swing to a
  consolidated loss in FY26 [1].
- Lead-gen (Sulekha) charges prepaid per accepted lead; historically ≈5% average provider payments [3].

### 8.2 Business model options for PropSquare

| Option | Revenue | Fit | Comment |
|---|---|---|---|
| Permit workflows inside the per-property subscription (or a paid module) | Subscription uplift | **High** | Value to the paying customer (society / manager): fee collection, fewer disputes, less staff time |
| Society keeps its fees and deposits; PropSquare charges nothing per transaction | — | High | Keeps PropSquare out of third-party money |
| Referral fees from aggregators (M4) | Per booking or CPA, B2B invoice to the aggregator | Medium | Must not rank vendors for pay without disclosure; conflict with "society-curated" trust |
| Sponsored "preferred vendor" placement | Ads | Low | Erodes trust; E-Commerce Rules disclosure |
| Own marketplace take rate | 15–30% | **Not recommended** | Out of BRD scope; ECO, aggregator, PA and consumer-forum exposure; supply ops |

### 8.3 Competitors

| Competitor | What they do in this space | Threat |
|---|---|---|
| MyGate | Gate-first; daily-help ratings; local services directory; "Services" bookings fulfilled by third-party partners [26] | High on gate / passes; their permit workflows are visitor-centric |
| NoBrokerHood / NoBroker | Society app + NoBroker's own packers-movers and home services [2] | High: cross-sells its own services to residents |
| ADDA / ApnaComplex (ANACITY) | Accounting-first society apps; resident-added vendors; household services booking; ApnaComplex acquired by Nestaway [26] | Medium |
| Urban Company, Housejoy | Service supply, warranty, training | Partner, not competitor, unless they build society tools |
| Justdial, Sulekha | Discovery and lead-gen [3] | Low for the property workflow |

**Why we win:** ledger-grade fees and deposits (gapless receipts, reasoned deposit decisions, BR-MNY-03), DB-proven
lift scheduling (no double booking), multi-property operators with per-property rules as data, neutrality (we do not
sell services to the residents we administer), and later a clean defect-liability record.
**Why we lose:** no gate / visitor module until R2 (competitors start at the gate); no native app until R1; NoBroker /
MyGate subsidise with service revenue; residents expect "book a plumber" in the same app.

---

## 9. Risks vs CLAUDE.md non-negotiables and mitigations

| # | Risk | Non-negotiable touched | Mitigation |
|---|---|---|---|
| K1 | Scope creep into a marketplace | §1.1 BRD-driven; BRD §3 out of scope | Record as out of scope; only M1 / M3 / M4 considered; marketplace is an owner decision with counsel (OQ candidates) |
| K2 | Collecting money for vendors | §1.9 payment truth; Q-13; PA directions | Money only to the society's collecting entity; vendor payments never through PropSquare |
| K3 | Permit approval writes to bookings, receivables and visitors in one transaction | §1.11 no dual writes; §5 one schema per transaction | Permit emits an outbox event; each context consumes idempotently; compensations on failure (permit `approved_partial` visible to staff) |
| K4 | Deposit refunded with no ledger trail, or a renovation deposit modelled as a long booking | §1.6 ledger-first; BR-MNY-03/04 | VX-10 deposit-nature charge head and ledger entries; never a booking spanning months |
| K5 | Developer tenant controls defect claims against itself | §1.3 tenant isolation (who owns data); neutrality | Association-owned workspace; immutable claim history (append-only); export for RERA; developer sees only its acknowledgement view |
| K6 | Vendor / worker PII (names, phones, police-verification documents, Aadhaar) in logs, events, audit | §10 no PII in logs; §11 crypto-shredding | Store status flags and expiry, not documents; ids-only events (OQ-341 allowlist pattern); short retention for passes (VX-15) |
| K7 | Multi-society technician sees one society's data in another | §1.3 isolation; NFR-08 | VX-17 grants with expiry, MFA for 2+ tenants, no cross-tenant inbox; and in M1 vendors do not log in at all |
| K8 | Lift-booking abuse or double booking during move season | §1.10 DB-proven bookings | Existing exclusion constraint; one-move-per-tower-per-slot as amenity, not a code branch |
| K9 | Hard-coded society rules (hours, deposit amounts) | §1.12 configuration is data | Settings with documented defaults; per property |
| K10 | Ratings harm workers or are manipulated | Not a non-negotiable; legal (E-Commerce Rules, IS 19000) | No public ratings in first cut; committee-only notes with reason length limits like 0108 |
| K11 | Address and gate instructions shared with aggregators | §11 security; consent (VX-04) | Per-share consent; tokens instead of identity; allowlisted payload |
| K12 | Permit or snag numbers used as identifiers | §1.8 numbers are never identifiers | Permit ids are UUID v7; any human "permit number" is display-only |

---

## 10. Open questions

1. **Owner:** Is the work-permit layer (move, renovation, interior) an R1 or R2 item, and does it sit in the planned
   `maintenance` context (VX-15) or a separate small `permits` module? (ADR needed.)
2. **Owner:** Confirm "no own marketplace" as a BRD §7-level rule (like the boundary principle), so it cannot be traded
   in a deal.
3. **Counsel:** Does an M4 deep link with a referral fee, or an M1 directory with a "preferred" tag, make PropSquare an
   "e-commerce entity" under the E-Commerce Rules 2020, an ECO under CGST §2(45), or an "aggregator" under the Code on
   Social Security / Karnataka Act 2025?
4. **Counsel:** Exact §9(5) housekeeping entry text and the §22(1) exception; current status of the 2021 E-Commerce
   Rules amendments; commencement of the aggregator contribution under the Code.
5. **Counsel:** Legality limits on non-refundable society NOC / move / renovation fees by state (Maharashtra bye-laws
   and draft 2026, Karnataka 2026 apartment law), so the product can warn on configuration.
6. **Product:** Should a renovation security deposit be released to advance credit (current pattern, 0109) or must it
   be refundable to bank at release (R1 refund-to-source, VX-10)? Residents generally expect cash back.
7. **Product:** Who may book on behalf of a non-member (incoming tenant, mover)? Is VX-14 `booker_kind` the vehicle,
   or must the incoming tenant be invited as a member first?
8. **Product / security:** For defect-liability tracking where the developer is the PropSquare tenant, who owns the
   data after handover, and how does it transfer to the association (BRD R3 "transfer of a property and its history")?
9. **Security / privacy:** Retention for worker passes, goods passes, permit photos and vendor verification flags;
   whether vehicle numbers on truck passes are personal data in this context.
10. **Product:** Ratings — none, committee-only, or IS 19000-conformant public reviews?
11. **GTM:** Which aggregator partnership (if any) to pilot, and on what commercial terms (no collection by PropSquare)?
12. **Product:** Should society-wide service drives (pest, tank cleaning) belong to this track's permit / recharge
    flow or to the common-area AMC track?

---

## 11. Sources

1. Urban Company financials and take rate — Inc42, "Inside Urban Company's Marketplace Model: What It Earns From Every
   Booking", https://inc42.com/features/inside-urban-companys-marketplace-model-what-it-keeps-from-every-booking/ ;
   Inc42, "Why InstaHelp Isn't Helping Urban Company's Finances", https://inc42.com/features/why-instahelp-isnt-helping-urban-companys-finances/ ;
   Emkay initiation (Aug 2026, 27.5% take-rate estimate), https://bsmedia.business-standard.com/_media/bs/data/market-reports/equity-brokertips/2026-08/17875566750.10615400.pdf ;
   Urban Company director report (FY26 InstaHelp loss), https://www.goodreturns.in/company/urban/director-report.html
2. NoBroker packers and movers and home services — "About NoBroker Packers and Movers",
   https://www.nobroker.in/packers-and-movers/about-us ; Entrepreneur India, "NoBroker Is Solving the Real Estate
   Puzzle Through Tech-Led Solutions", https://www.entrepreneur.com/en-in/technology/nobroker-is-solving-the-real-estate-puzzle-through-tech-led/351088
3. Lead-gen — Sulekha "Advertise" (pay per lead), https://www.sulekha.com/collateral/advertise ; Quartz, "How Sulekha
   reinvented itself to survive in era of Ola, Zomato", https://qz.com/india/1805932/how-sulekha-reinvented-itself-to-survive-in-era-of-ola-zomato ;
   Wikipedia, "Justdial", https://www.wikipedia.org/wiki/Justdial
4. Consumer Protection (E-Commerce) Rules 2020 — text, https://taxguru.in/wp-content/uploads/2020/07/Consumer-Protection-E-Commerce-Rules-2020.pdf ;
   LiveLaw, "Consumer Protection In The Online Marketplace — An Analysis of Consumer Protection (E-Commerce) Rules, 2020",
   https://www.livelaw.in/columns/consumer-protection-in-the-online-marketplace-an-analysis-of-consumer-protection-e-commerce-rules-2020-161516
5. Khaitan & Co, "Stricter Regulations on E-Commerce – The Consumer Protection (E-Commerce) Rules, 2020",
   https://khaitanco.com/sites/default/files/2020-08/Stricter%20Regulations%20on%20E-Commerce%20%E2%80%93%20The%20Consumer%20Protection%20(E-Commerce)%20Rules,%202020.pdf
6. PRS India, "Draft amendments to the Consumer Protection (E-Commerce) Rules, 2020",
   https://prsindia.org/billtrack/draft-amendments-to-the-consumer-protection-e-commerce-rules-2020
7. GST Council, Notification 17/2017-CT(Rate) (ECO) consolidated, https://gstcouncil.gov.in/sites/default/files/2024-02/17-eco_notification-cgst.pdf
8. TaxGuru, "Section 9(5) GST: supply of notified services", https://taxguru.in/goods-and-service-tax/section-9-5-gst-supply-notified-services.html ;
   West Bengal CT, "Services through ECO 9(5)", https://comtax.wb.gov.in/GST/GST_PPU/Services%20through%20ECO_9(5).pdf
9. ClearTax, "GST on notified services by e-commerce operators (9(5))", https://cleartax.in/s/gst-on-notified-services-ecommerce-operators-95
10. Mondaq, "Reduction in rate of GST collected by the e-commerce operators" (Notification 15/2024-CT, 10 July 2024),
    https://www.mondaq.com/india/sales-taxes-vat-gst/1516974/reduction-in-rate-of-gst-collected-by-the-e-commerce-operators ;
    Taxmann, "ECOs to collect 0.5% TCS …", https://www.taxmann.com/post/blog/ecos-to-collect-0-5-tcs-on-net-value-of-taxable-supplies-made-through-it-by-other-suppliers-notification/
11. Urban Company, "Extended warranty T&C", https://www.urbancompany.com/extended-warranty/tnc ; Urban Company
    service page (30-day guarantee, ₹10,000 protection), https://urbancompany.com/bangalore-electricians-horamavu-agara-horamavu
12. DLA Piper, "India mandates aggregator onboarding to eShram portal",
    https://knowledge.dlapiper.com/dlapiperknowledge/globalemploymentlatestdevelopments/2026/india-mandates-aggregator-onboarding-to-eshram-portal-to-expand-social-security-coverage ;
    Nishith Desai Associates analysis, https://www.nishithdesai.com/default.aspx?id=15152 ; PIB backgrounder,
    https://pib.gov.in/PressReleasePage.aspx?PRID=2200767
13. Business Standard, "Gig workers' welfare: aggregators' turnover contribution" (21 Nov 2025),
    https://www.business-standard.com/industry/news/gig-workers-welfare-aggregators-turnover-contribution-125112101188_1.html ;
    Free Press Journal, "Labour policy update: new codes grant gig platform workers social security …",
    https://www.freepressjournal.in/amp/business/labour-policy-update-new-codes-grant-gig-platform-workers-social-security-e-shram-registration-and-aggregator-contributions
14. PRS India, "The Karnataka Platform-based Gig Workers (Social Security and Welfare) Bill, 2025" (incl. Rajasthan 2023
    context), https://prsindia.org/bills/state-legislative-briefs/the-karnataka-platform-based-gig-workers-social-security-and-welfare-bill-2025 ;
    PRS, "Draft Telangana Gig and Platform Workers Bill, 2025", https://prsindia.org/bills/state-legislative-briefs/the-draft-telangana-gig-and-platform-workers-registration-social-security-and-welfare-bill-2025
15. India Code, Karnataka Act 72 of 2025, https://www.indiacode.nic.in/handle/123456789/22201 ; Khaitan & Co ERGO
    (27 Nov 2025), https://www.khaitanco.com/sites/default/files/2025-11/ERGO%20-%20Karnataka%20Gig%20workers%20-%2027%20Nov%202025.pdf
16. Outlook Business, "Karnataka passes gig-workers welfare bill, to collect 1–5% welfare fee from aggregators",
    https://www.outlookbusiness.com/news/karnataka-passes-gig-workers-welfare-bill-to-collect-15-welfare-fee-from-aggregators
17. RBI, Master Direction — Regulation of Payment Aggregators, https://rbi.org.in/Scripts/BS_ViewMasterDirections.aspx?Id=12896 ;
    consolidated directions (15 Sep 2025), https://website.rbi.org.in/documents/d/rbi/finalconsolidatedpadirection15092025_ann
18. PIB, "BIS framework for online consumer reviews" (IS 19000:2022), https://pib.gov.in/PressReleasePage.aspx?PRID=1882828 ;
    BIS conformity scheme (Feb 2026), https://www.bis.gov.in/wp-content/uploads/2026/02/scheme-online-review-Feb-26.pdf
19. Housing.com, "Defect liability period: what every homebuyer must know",
    https://housing.com/news/defect-liability-period-what-every-homebuyer-must-know/ ; LiveLaw, "Himachal RERA rejects
    … complaint filed more than 10 years after possession", https://livelaw.in/consumer-cases/himachal-rera-rejects-homebuyers-structural-defect-complaint-filed-more-than-10-years-after-taking-possession-277280
20. Free Press Journal, "MahaRERA directs Borivali developer to fix structural defects in flats within 30 days",
    https://www.freepressjournal.in/amp/mumbai/maharera-directs-borivali-developer-to-fix-structural-defects-in-flats-within-30-days ;
    TaxGuru, "Defect liability period under RERA", https://taxguru.in/corporate-law/defect-liability-period-rera.html
21. WIRC-ICAI, "Model Bye-Laws 2014" (Maharashtra co-operative housing societies),
    https://old.wirc-icai.org/images/material/MODEL-BYE-LAWS-2014-RSP.pdf ; "Norms for members undertaking repairs in
    their flats", https://sahakarsutra.blogspot.com/2011/10/norms-for-members-undertaking-repairs.html
22. Moneylife, "Maharashtra puts draft model bye-laws for housing societies up for public comments",
    https://www.moneylife.in/article/maharashtra-puts-draft-model-byelaws-for-housing-societies-up-for-public-comments-what-is-set-to-change/81379.html
23. Scribd, "Renovation guidelines" (one society's sample; caution deposit, refund after inspection),
    https://www.scribd.com/document/658231488/Renovation-guidelines
24. Propnewz, "Karnataka Apartment Act 2026: renovating a flat …", https://www.propnewz.com/blog/karnataka-apartment-act-2026-renovating-flat-17-owner-duties-section-18-prohibited-works-section-19-structural-alteration-facade-association-notice-cost-recovery-bengaluru-buyer-2026-11-12 ;
    Deccan Herald, "Bommanahalli fire: BBMP bars apartment owners from renovating balcony",
    https://www.deccanherald.com/india/karnataka/bengaluru/bommanahalli-fire-bbmp-bars-apartment-owners-from-renovating-balcony-1033158.html
25. NoBrokerHood, "Society rules for flat renovation in Mumbai", https://www.nobrokerhood.com/blog/society-rules-for-flat-renovation-in-mumbai/ ;
    Geosquare, "Bengaluru real estate: can housing societies legally charge ₹1 lakh for a NOC?",
    https://www.geosquare.in/bengaluru-real-estate-can-housing-societies-legally-charge-1-lakh-for-a-noc-36343-news.html
26. MyGate, "Feature in focus: Local services", https://mygate.com/blog/feature-in-focus/local-services/ ; MyGate help,
    "Is there any option to delete the review of my daily help", https://help.mygate.in/articles/129786-is-there-any-option-to-delete-the-review-of-my-daily-help ;
    HuffPost India (2018) on ratings of domestic workers, https://www.huffingtonpost.in/2018/11/18/how-apartmentadda-mygate-commonfloor-make-class-privilege-in-gated-colonies-visible_a_23591186/ ;
    Entrepreneur India, "Nestaway acquires ApnaComplex", https://www.entrepreneur.com/en-in/news-and-trends/nestaway-technologies-acquires-apnacomplex-to-offer/346337
27. Police verification — Tribune, "Gurugram admn mandates domestic help registration",
    https://www.tribuneindia.com/news/haryana/gurugram-admn-mandates-domestic-help-registration-479486 ;
    Millennium Post, "Police verification must for pvt agencies providing domestic helps to get licence",
    https://www.millenniumpost.in/delhi/police-verification-must-for-pvt-agencies-providing-domestic-helps-to-get-licence-527443 ;
    The News Minute, "Hyderabad police urge mandatory verification of domestic workers",
    https://www.thenewsminute.com/telangana/hyderabad-police-urge-mandatory-verification-of-domestic-workers
28. Movers — NoBroker guide, "How to check genuine packers and movers", https://www.nobroker.in/packers-and-movers/guides/how-to-check-genuine-packers-and-movers/ ;
    iPleaders, "Packers and movers negligence", https://blog.ipleaders.in/packers-and-movers-negligence/ ;
    Housing.com, "How to avoid fraud while packing and moving", https://housing.com/news/how-to-avoid-fraud-while-packing-and-moving/
29. Market sizing — IBEF, "India's online home services market to grow 22% to Rs 8,800 crore by FY30",
    https://ibef.org/news/india-s-online-home-services-market-to-grow-22-to-rs-8-800-crore-us-1-billion-by-fy30-report ;
    Outlook Business, same report, https://www.outlookbusiness.com/news/indias-online-home-services-market-to-grow-at-22-to-hit-88-billion-by-fy30-report
30. Entrackr, "Urban Company posts Rs 1144 Cr revenue and Rs 285 Cr PBT in FY25",
    https://entrackr.com/fintrackr/urban-company-posts-rs-1144-cr-revenue-and-rs-285-cr-pbt-in-fy25-9373371 ;
    YourStory, "Urban Company posts first full-year profit …", https://yourstory.com/2025/06/urban-company-first-full-year-profit-revenue-jumps-38-ipo

Caveats on sources: market and take-rate figures are press or analyst secondary sources; legal summaries are from law
firms, PRS and tax portals, not gazettes; one renovation-deposit figure comes from a single society's published
guideline. Unverified items are marked in the text and listed in §10.
