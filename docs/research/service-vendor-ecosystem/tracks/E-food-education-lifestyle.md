# Track E — Food, education, wellness, health-at-home and lifestyle services

2026-12-13 · research track, service-vendor ecosystem study · **descriptive, non-binding**

> **Correction notice (2026-12-13).** Some recommendations here were checked against the code later and
> corrected. Where this file and the [corrections table](../artifacts/README.md#corrections-found-while-writing-the-artifacts) disagree, the corrections table wins:
>
> - **C7 / R2-F02:** mess shape **M2** and **FEL-G13** ("caterer as a second collecting entity") are superseded. A vendor is never a collecting entity; caterer split settlement is L7 (counsel-gated).

> This report creates no requirement, ruling or decision. Binding sources keep their order: BRD §7 > owner rulings
> (ADRs, `docs/OPEN_QUESTIONS.md`) > rest of the BRD > CLAUDE.md. The BRD puts **"Marketplace for third-party home
> services"** out of MVP scope (BRD §3, "Out of scope for MVP"). Nothing here should be built before MVP launch.
> Where this report says "recommend", it means "recommend for the BRD revision and owner decision".
>
> Legal and tax statements come from public secondary sources unless a primary text is linked. Every one of them
> needs counsel or CA confirmation before it shapes a product decision (same posture as LG-04 / LG-05 in the
> vertical-expansion study).

## Contents

1. [Taxonomy](#1-taxonomy)
2. [Jobs-to-be-done by actor](#2-jobs-to-be-done-by-actor)
3. [Engagement models and recommendation per type](#3-engagement-models)
4. [Fit matrix and deep-dives](#4-fit-matrix-and-deep-dives)
5. [Gap register FEL-G01..](#5-gap-register)
6. [Regulatory impacts](#6-regulatory-impacts)
7. [Integration map and contract style](#7-integration-map-and-contract-style)
8. [Business models, competitors, why we win or lose](#8-business-models-competitors)
9. [Risks against the non-negotiables](#9-risks-against-the-non-negotiables)
10. [Open questions](#10-open-questions)
11. [Sources](#11-sources)

### Summary

- **Verdict.** PropSquare should **not** become a food, tutoring, wellness or home-health marketplace. It should
  model these vendors in only three ways, each built on contexts that already exist:
  1. **Space and access.** The vendor occupies or uses the property's space: a concession outlet, a mess, a
     trainer's batch in a studio, a caterer at the banquet hall.
  2. **Money owed to the property.** Licence fee, revenue share, room rental, panel fee or outside-caterer levy,
     billed by Receivables and settled to the property's own collecting entity.
  3. **Information and governance.** Directory, panel, notices, vendor documents and their expiry.
- **Out of bounds.** Vendor-to-consumer money (meal orders, tuition, consultations) is an F4 boundary: it would make
  PropSquare a collector of third-party funds, which runs into non-negotiable 9, PAY-08 and the Q-13
  payment-aggregator gate.
- **Fit today.** Concession billing (fixed licence fee) and fixed mess charges are **F0/F1**. Trainers renting
  rooms are **F1**, with recurring series as F2 (BKG-15, R1). Batch enrolment, revenue share with turnover
  declarations, event-vendor panels and a vendor registry are **F2**. Meal wallets, ordering and home health are
  **F4**.
- **Recommended wedge.** The "**Concession and panel**" pack:
  - vendor registry with compliance documents (FSSAI, police verification attestation, insurance);
  - licence-fee and revenue-share billing to vendors (CAP-06);
  - trainer room-rental via recurring bookings (CAP-12);
  - event-vendor panel attached to banquet bookings, with panel fees billed and no consumer money touched.

---

## 1. Taxonomy

Legend:
- **Int/Ext**: internal means the vendor operates on the property's premises under an arrangement with the
  property; external means the vendor comes in to serve a consumer.
- **Req/Opt**: Required means the facility normally cannot run without it.
- **Pays**: C = consumer, P = property (society, operator or institution), V = vendor.
- **Facility codes**:

  | Code | Facility type |
  |---|---|
  | RES | Residential |
  | CLB | Club or gym |
  | COM | Commercial or mall |
  | HST | Student, PG and institutional housing |
  | HOS | Hospital campus estate |
  | SCH | School |
  | UNI | University |

### 1.1 Food

| Type | Sub-types | Int/Ext | Req/Opt | Frequency | Facility types | Actors | Who pays whom | Space / amenity need |
|---|---|---|---|---|---|---|---|---|
| Clubhouse café / restaurant concession | Café, bar (state excise licence), poolside kiosk, juice bar | Int | Opt (RES), Req (CLB) | Daily | RES, CLB, COM | Concessionaire, PM, members | C→V for food; V→P licence fee and/or revenue share; sometimes P→V subsidy | Outlet unit, kitchen, utilities sub-meter, seating, often part of a bookable lounge |
| Society canteen | Staff and security canteen, resident tuck shop | Int | Opt | Daily | RES (large), COM | Operator, PM, staff | C→V; V→P fee (often nominal) | Small outlet, utilities |
| Hostel / PG mess caterer | Fixed-menu mess, per-meal dining hall, contractor mess under mess committee | Int | **Req** (HST) | 3 meals daily | HST, UNI, SCH (boarding), HOS (nurses' hostel) | Caterer, warden, mess committee, resident, guardian | C→P (mess charge on the hostel invoice), then P→V contract payment (the common case); or C→V direct when the caterer is a separate collecting entity | Kitchen and dining hall (premises licence), cold store, attendance counter |
| Office cafeteria / pantry operator | Subsidised cafeteria, pantry, coffee vending | Int | Req (COM, large) | Daily | COM, HOS, UNI | Operator, occupier companies, facility manager | Occupier company → V (subsidy or coupons); employee → V; V→P rent or revenue share | Food court units, common seating (CAM) |
| Hospital dietary and attendant canteen | Patient diet kitchen (clinical, F4), attendant and staff canteen, food court | Int | Req (HOS) | Daily, 24×7 | HOS | Caterer, hospital estate, attendants | Patient diet is part of healthcare billing (F4). Attendant canteen: C→V, then V→P licence fee | Outlet lease (Track B, B1) |
| School canteen | Tuck shop, mid-day or lunch provider, boarding mess | Int | Req (boarding), Opt (day) | School days | SCH | Canteen contractor, school, parents, **children** | Parent→school (meal plan on the fee invoice) or parent→V; V→school licence fee | Canteen premises; HFSS restriction zone (§6.1) |
| Vending machines | Snacks, beverages, sanitary, micro-markets | Int | Opt | Continuous | All | Vending operator | C→V (UPI or cash); V→P rent per machine or revenue share | Floor spot plus power point (a "space licence", not a unit) |
| Home chefs / home bakers (residents) | Tiffin from a flat, cakes, festival sweets | Int (resident as seller) | Opt | Weekly or ad hoc | RES, HST | Resident-seller, buyers (neighbours), PM, association | C→resident-seller directly (UPI); usually no fee to P | None, or a stall slot at a flea market; bye-law and nuisance issues |
| Weekend food stalls / flea markets | Farmers' market, festival stalls, pop-ups | Int (event) | Opt | Weekly or monthly | RES, CLB, COM, UNI | Stall vendors, event committee | C→V; V→P stall fee (per stall per day) | Open area or hall booked as a multi-resource amenity (stalls = resources, AMN-12) |
| Swiggy / Zomato / quick-commerce delivery partners | Food delivery, grocery, quick commerce | Ext | Opt (consumer choice) | Many per day | RES, HST, UNI, COM, HOS | Delivery partner, resident, security | C→platform; no money to P | Gate, lobby drop-zone, lift rules (gate operations, R2 visitor management) |
| Tiffin services | Daily dabba, subscription meals | Ext | Opt | Daily | RES, HST, COM | Tiffin vendor, resident | C→V direct | Gate entry (recurring "daily visitor" pass, R2) |
| Cloud kitchens | Delivery-only brands; may rent a commercial kitchen inside a mall or mixed-use estate | Ext / Int (as tenant) | Opt | Daily | COM, RES (mixed-use) | Brand, PM | V→P rent and CAM (lease) | Commercial unit (R1 Commercial/Mall template) |

### 1.2 Education and children's activities

| Type | Sub-types | Int/Ext | Req/Opt | Frequency | Facility types | Actors | Who pays whom | Space / amenity need |
|---|---|---|---|---|---|---|---|---|
| Home tutors | Academic tuition at a flat; group tuition in a resident's flat | Ext | Opt | 2–5× weekly | RES, HST | Tutor, parent, **child** | Parent→tutor | Gate entry only |
| Coaching in clubhouse rooms | Group tuition, entrance-exam batches, Kumon-type franchises | Int (room user) | Opt | Weekly batches | RES, CLB, COM | Coach, parents, **children**, PM | Parent→coach (fee); coach→P room rental or revenue share | Activity room or classroom amenity, recurring slots |
| Music, dance, art, language classes | Keyboard, guitar, Bharatanatyam, Western dance, drawing, abacus, French or German, chess | Int (room user) | Opt | Weekly | RES, CLB, SCH (after hours), UNI | Instructor, parents, children and adults | Parent→instructor; instructor→P rental, revenue share, or the property runs the class and pays the instructor (club model) | Studio with mirrors or sound treatment, recurring slots, capacity |
| After-school care / daycare / crèche | In-premises crèche, after-school programme, playschool franchise | Int (operator) | Opt (RES), statutory trigger for some employers (COM, HOS, UNI) | Daily | RES, COM, HOS, UNI | Crèche operator, parents, **infants and children**, employers | Parent→V; employer→V (statutory crèche); V→P licence fee | Dedicated ground-floor space with fixtures; not bookable by the slot (lease-like) |
| Summer camps / workshops | Holiday camps, robotics, theatre, sports camps | Int (event) | Opt | Seasonal | RES, CLB, SCH, UNI | Organiser, parents, children | Parent→organiser (or →P when the club runs it); organiser→P rental | Several rooms and grounds for 1–6 weeks (composite multi-resource booking) |

### 1.3 Fitness, wellness and sport

| Type | Sub-types | Int/Ext | Req/Opt | Frequency | Facility types | Actors | Who pays whom | Space / amenity need |
|---|---|---|---|---|---|---|---|---|
| Personal trainers | Freelance PT in the society or club gym | Int (amenity user) or Ext | Opt | 3–6× weekly | RES, CLB | Trainer, client (member), gym manager | Client→trainer; trainer→P per-session floor fee, monthly trainer licence, or revenue share; in clubs the club often employs the trainer and sells PT packs (C→P) | Gym access for a non-member trainer (pass), sometimes a reserved corner |
| Group fitness / yoga / Zumba / pilates | Morning yoga batch, Zumba in the multipurpose hall | Int (room user) | Opt | Daily or weekly | RES, CLB, COM, UNI | Instructor, participants | Participants→instructor, instructor→P rental; or participants→P (club class pack) and P→instructor fee | Multipurpose hall, recurring slots, capacity |
| Swimming coaches | Learn-to-swim batches, squad coaching | Int | Opt (often seasonal) | Daily in season | RES, CLB, SCH, UNI | Coach, lifeguard (safety-critical), parents, children | Parent→coach; coach→P lane rental or revenue share; P pays the lifeguard (estate operations) | Pool lanes as resources (AMN-12), age and supervision rules |
| Sports academies leasing courts | Tennis, badminton, cricket nets, football, skating | Int | Opt | Daily batches | RES (large), CLB, SCH, UNI | Academy, members, outside students | Students→academy; academy→P monthly court lease or per-hour rental plus revenue share | Courts as resources, prime-time blocks, **non-member students entering** (H20, MEM-11) |
| Fitness aggregators | Cult.fit or FITPASS-type network access at the club gym | Ext (network) | Opt | Per visit | CLB, COM | Aggregator, gym owner | Aggregator member→aggregator; aggregator→P per visit or share | Gym capacity; check-in validation |
| Salon / spa / beautician | In-premises salon concession; salon-at-home (Urban Company type); freelance beautician | Int (concession) or Ext | Opt | Weekly or ad hoc | RES, CLB, COM, HST | Salon operator or professional, resident | C→V; concession V→P licence fee or revenue share; at-home: C→platform→professional | Salon outlet (unit) or gate entry |

### 1.4 Health at home (boundary: estate and access only)

| Type | Sub-types | Int/Ext | Req/Opt | Frequency | Facility types | Actors | Who pays whom | Space / amenity need |
|---|---|---|---|---|---|---|---|---|
| Doctor at home / society clinic | GP visiting hours in the clubhouse, on-call doctor tie-up | Ext or Int (room user) | Opt | Weekly OPD hour | RES, HST, UNI | Doctor (registered practitioner), residents | C→doctor; doctor→P room rental (consulting room as an amenity, as in the MOB pack) | Consulting room booking; **no appointment-with-patient data in PropSquare** |
| Nursing / physiotherapy at home | Home ICU, post-op nursing, elder physio | Ext | Opt | Daily (long episodes) | RES | Agency, nurse or attendant, family | C→agency | Gate pass for a recurring carer (R2 visitors, "daily help" pattern) |
| Diagnostics sample collection | Home blood collection; society health camps | Ext | Opt | Ad hoc or camp | RES, COM, UNI | Lab, phlebotomist | C→lab; camp may pay P a hall fee | Hall booking for a camp |
| Pharmacy delivery | Local chemist delivery, e-pharmacy delivery | Ext | Opt | Ad hoc | All | Pharmacy, delivery partner | C→pharmacy | Gate only; an in-premises pharmacy outlet is a lease (HOS/COM) |
| Elder-care services | Companion, day-care for seniors, emergency response | Ext | Opt | Daily | RES (senior living), HOS | Agency, family | C→agency | Gate pass; community room for day-care |
| Ambulance tie-ups | Ambulance on call, AED and first-aid training | Ext (contracted by P) | Opt (RES), Req (HOS, large CLB) | Event-driven | All | Ambulance provider, security, PM | P→provider retainer (estate cost), or C→provider per trip | Parking bay or standby point; emergency contacts list |
| Pet vets / groomers | Vet at home, pet grooming van, pet camps | Ext | Opt | Ad hoc | RES | Vet, groomer, pet parent | C→V | Gate; a pet-park amenity; groomer van parking slot |

### 1.5 Events, festivals and lifestyle

| Type | Sub-types | Int/Ext | Req/Opt | Frequency | Facility types | Actors | Who pays whom | Space / amenity need |
|---|---|---|---|---|---|---|---|---|
| Event vendors for banquet / clubhouse bookings | Caterers, decorators, photographers, DJs, tent and sound, priests or event anchors | Ext (panel or open) | Opt; often **mandatory panel** at clubs | Per booking | RES, CLB, COM, UNI, HOS (auditorium) | Booker (resident or member), vendor, PM, security | C→V direct; V→P panel or empanelment fee; C→P outside-caterer levy or kitchen-use fee | The bookable hall, kitchen, power and generator, setup and teardown buffers |
| Association / festival services | Ganesh or Durga puja pandal, Diwali events, community iftar, Christmas, Navratri; priests, idol makers, sound | Ext, commissioned by the association | Opt | Annual | RES, UNI, COM | Association or cultural committee, vendors, sponsors | Residents→association (contributions; donation receipts may differ from maintenance receipts); association→vendors | Common areas booked for days (composite booking); sponsorship banners |
| Travel / cab / shuttle | Society cab stand, office shuttle, school bus, last-mile shuttle | Ext (contracted by P) or Ext (to the consumer) | Opt (RES), Req (some HST, SCH, UNI) | Daily | RES, COM, SCH, UNI, HST | Transport operator, P, consumers, children (school bus) | P→operator (charged back via transport fee); or C→operator | Parking and stand; a school bus is a separate regulated domain (F4) |
| Insurance / financial-product sellers | Insurance, mutual funds, loans, credit cards, home loans at handover | Ext | Opt | Stalls, ads | RES, CLB, COM | Agent or distributor, residents | Product payments: C→insurer or AMC; V→P stall or ad fee | Stall in the lobby; **advertising to residents is regulated (§6.5)** |

Observations:

- **Most of the space is booked, not leased.** Trainers, coaches, instructors and event vendors occupy amenities
  for time windows. Concessionaires, crèches, salons and cloud kitchens occupy units for months. That split decides
  the context: Bookings for time windows, and units plus Receivables (CAP-11 leasing) for months.
- **Money to the property is the property's own revenue.** Fees, rentals, revenue share and levies fit
  Receivables. Money from consumers to vendors does not.
- **Children** appear in roughly a third of the types: tutors, classes, crèche, camps, swimming, school canteen.
- **Health** types touch the boundary principle even when PropSquare stores only a gate pass.

---

## 2. Jobs-to-be-done by actor

| Actor | Jobs (functional) | Pain today | What PropSquare could do (within the boundary) |
|---|---|---|---|
| **Consumer (resident, member)** | Find a trusted trainer, tutor, caterer or salon nearby; book the hall with a caterer; know who is allowed in; eat at the clubhouse café; join a yoga batch | WhatsApp-group recommendations; unclear rules on outside caterers; no idea whether a vendor is verified; separate payments to each vendor | Property-curated **directory and panel** with verification badges as dates (not guarantees); class and batch schedule; banquet booking showing panel vendors and levies up front (BKG-02 price breakdown); notices |
| **Parent / guardian** | Safe tutors and coaches; know when the child's class is on, cancelled or moved; crèche hours; summer camp sign-up | No verification evidence; tutor entry at the gate is ad hoc; children's data is spread across many vendors' apps | Child-safety attestations on the vendor record (police verification sighted, date); class notices sent **to the guardian, never to the child** (CH-09); no child profiling (CH-08) |
| **Student / hostel resident** | Mess menu, leave rebates, extra-meal charges, mess complaints; book a gym or court; cab or shuttle info | Mess bills opaque; rebates handled manually; mess committee spreadsheets | Fixed mess on the invoice (F0); rebates as credit notes (R1 BIL-16); per-meal metered import (R2 BIL-18; HED-G14) |
| **Patient attendant (hospital campus)** | Find the canteen, a pharmacy, a dorm bed, a shuttle | Not a PropSquare user except as a pass holder | Out of scope beyond the estate: the outlet lease is estate; the attendant canteen sale is the vendor's own POS (F4). No linkage of a person to a ward or bed below building level (§3 boundary rule) |
| **Vendor / trainer / instructor** | Get access to customers, rent a room at predictable times, get paid, renew documents | Ad hoc permission from the committee; disputes over slots; the society changes rules; cash collections | Recurring room bookings (BKG-15) in the vendor's own name; a clear invoice from the property for rental or revenue share; document expiry reminders |
| **Internal concessionaire (café, mess, salon, crèche)** | Licence term, monthly fee, utilities recovery, revenue share declaration, renewals | Paper agreements, monthly haggling, late fees uncollected | Lease and licence schedule (CAP-11) feeding Receivables; turnover declaration plus revenue share and minimum guarantee (CAP-06); sub-meter recovery (BIL-18) |
| **Property manager / facility manager** | Keep a vendor panel with compliance; control entry; bill vendors; resolve complaints; avoid liability | Expired FSSAI or insurance unnoticed; no audit of who approved whom; disputes over caterer exclusivity | Vendor registry with documents and expiry (R2 document store), approvals audited (ADM-01), panel rules as data (NN12), vendor invoices |
| **Association / committee (RWA, mess committee, cultural committee)** | Approve vendors, run festivals, transparent stall and sponsorship income | Income from stalls and sponsors not receipted; conflicts of interest | Ad-hoc invoices and receipts for stall fees and sponsorships (BIL ad hoc; a separate collecting entity for the association per CAP-10 / RWA-01) |
| **Institution (school, university, hospital, employer)** | Tender and empanel caterers, crèche and transport; statutory compliance; recover canteen and crèche costs | Contracts in ERP or paper; compliance evidence scattered | Estate side only: outlet licence billing, compliance register (CAP-16), crèche space licence; procurement and tendering stay in ERP (F4) |

---

## 3. Engagement models

| # | Model | Money flow | PropSquare's role | Existing capability | Notes |
|---|---|---|---|---|---|
| EM-1 | **Concession / space licence with fee and revenue share** | V→P (licence fee, utilities, revenue share, minimum guarantee); C→V for the product | Bill the vendor as a billable party; record turnover declarations; issue invoices and receipts to the vendor | Charge heads, fee plans `fixed` / `per_area` (`0033_receivables_plans.sql:65`); `lessee` occupancy; revenue share is CAP-06 (BIL-18-adjacent, F2) | The core wedge. The vendor is a **payer of the property**, which PropSquare already handles |
| EM-2 | **Trainer / instructor using bookable amenity rooms** | V→P room rental per slot or month; C→V for the class | The vendor books the room; property bills the rental (pay online, or "add to invoice") | Amenities, `per_slot` / `per_hour` pricing (`packages/domain/bookings/src/pricing.ts:6`); `add_to_invoice` (`0104_bookings_booking_payment_staff.sql:14`); **gap:** the booker must be a member (H20); recurring series are R1 (BKG-15) | Works today if the trainer is registered as a member with a special occupancy type; clean only with non-member bookers (CAP-12) |
| EM-3 | **Class / batch enrolment** | (a) Property-run: C→P, P→instructor (payroll or vendor invoice, outside PropSquare). (b) Vendor-run: C→V | (a) Property sells the batch as an amenity booking or membership-like plan; (b) directory only | (a) Shared amenity with capacity and per-head pricing (AMN-02/04) is a crude stand-in for a batch; true batch = recurring series + roster + term pricing (MEM-10 plans, BKG-15, R1); (b) F4 for money | For clubs (property-run classes) this is a real F2 need; for RES, prefer vendor-run plus EM-2 |
| EM-4 | **Ordering from the internal café (meal plans, coupons, wallet)** | C→V (or C→P if the property runs F&B) | **Do not build ordering or a wallet.** At most: a fixed meal plan billed by the property **when the property is the supplier** (mess); otherwise the vendor's own POS | Mess fixed plan F0; advance credit lots (BR-BIL-05) exist only as advances against the property's own invoices | A prepaid balance spendable at a **third-party** café is not a closed-system PPI (closed-system means the issuer's own goods only). See §6.4. |
| EM-5 | **Event vendor panel tied to banquet bookings** | C→V for services; V→P empanelment fee; C→P outside-vendor levy, kitchen-use fee, damage deposit | Panel list per amenity; booking add-ons for levies; the deposit covers vendor damage; vendor entry list for the event | AMN-10 add-ons (R1), deposits (BKG-12, P1 MVP), AMN-05 eligibility; panel itself is new (F2) | High value for clubs and large RES: fewer disputes, more levy income |
| EM-6 | **Directory / referral for external vendors** | C→V direct; maybe V→P listing fee | Curated list with verification dates; no ranking by payment; no consumer transaction | Nothing yet; R2 "staff and vendor directory" | A listing fee charged by the property is EM-1-like billing. A referral commission charged by **PropSquare** makes us an intermediary, which triggers the e-commerce rules and an ASCI posture (§6.6) |
| EM-7 | **Statutory or contracted service by the property** (ambulance retainer, shuttle, lifeguard, crèche for employees) | P→V (expense) recovered via charge heads | Recover the cost from consumers via fee plans; the vendor contract and expense side is R3 (vendor contracts) | Charge heads (F0); expense management is out of scope (BRD §3) | Do not build accounts payable |
| EM-8 | **Platform integration with an external aggregator** (Swiggy, Zomato, Urban Company, Cult.fit, lab chains) | C→aggregator | Gate pre-approval or verification of a visit only (R2 visitors); no commerce | None in MVP | Partnerships are a GTM option; the data contract must carry no health or child data (§7) |

### Recommendation per type

| Type | Recommended model | Why |
|---|---|---|
| Clubhouse café, society canteen, salon, vending, cloud kitchen, crèche space | **EM-1** | Money to the property only; maps to Receivables |
| Hostel / PG mess | **EM-1 + mess charge on the resident invoice** where the institution or operator is the supplier; caterer as a separate collecting entity (CAP-10) when it bills residents directly | Matches HED §3.3. Rebates as credit notes (BIL-16, R1); per-meal via metered import (BIL-18, R2) |
| Office cafeteria (COM) | EM-1 for the operator; employer subsidies and coupons stay in the operator's or employer's system (F4) | Employer coupons are third-party value (Sodexo-type meal cards are regulated PPIs) |
| School canteen | EM-1 for the licence; a meal plan on the school fee only when the school is the supplier; **no child-level purchase data** | Children's data (CH-08/CH-10) and the HFSS regulation are school compliance, not ours |
| Hospital canteen and dietary | EM-1 for the outlet; patient diet F4 | Boundary principle |
| Home chefs / bakers | EM-6 (directory with FSSAI number and date) at most; stall slots via EM-2 / flea market | Resident commerce is the residents' business; liability risk if we "list" an unregistered seller |
| Flea markets / food stalls | **EM-2 multi-resource** (stalls = resources, AMN-12, R1) + stall fee | Simple, auditable stall income |
| Swiggy / Zomato / tiffin | EM-8 (gate rules only, R2) | No product role. **Never** a "block deliveries for defaulters" feature (§9) |
| Tutors at home | EM-6 with child-safety attestation; gate pass (R2) | No money |
| Coaching, music, dance, art, language, yoga, Zumba | **EM-2** (vendor-run, room rental, recurring) for RES; **EM-3a** (property-run batches) for CLB | Clubs sell classes as their own revenue; societies just rent rooms |
| Crèche / after-school | EM-1 (space licence) + EM-6 attestation | Children; statutory crèche is the employer's obligation |
| Summer camps | EM-2 composite booking (several rooms over weeks) | CAP-12 composite |
| Personal trainers | EM-2 variant: **trainer access pass** with per-session or monthly floor fee (MEM-11 day passes, R1) | Non-member entering the gym |
| Swimming coaches, sports academies | EM-2 with lane/court resources (AMN-12) + revenue share option (CAP-06) | Prime-time blocks need recurring series |
| Fitness aggregators | EM-8 + EM-1 settlement statement (aggregator → property per-visit share billed as an invoice to the aggregator) | Aggregator is a billable organisation (CAP-04) |
| Doctors' visiting hours | EM-2 (consulting room rental), as the MOB pack | No appointments or patients in PropSquare |
| Nursing, physio, diagnostics, pharmacy, elder care, vets | EM-8 gate pass only; health camps as hall bookings | Boundary: no health data, not even "who called a nurse" |
| Ambulance, shuttle, lifeguard | EM-7 | Property expense recovered by charge heads |
| Event caterers, decorators, photographers | **EM-5** | Highest leverage for clubs and large societies |
| Festival services | Association collecting entity, ad-hoc invoices / receipts for contributions; vendor payments outside | Donation receipts (80G) are F4 per the earlier study |
| Insurance / financial sellers | EM-2 stall booking at most, with an ad-content policy owned by the property; **never PropSquare-originated promotion** | §6.5 and VB-10 |

---

## 4. Fit matrix and deep-dives

Fit scale as in the vertical study: **F0** fits as-is · **F1** configuration or template only · **F2** extension
of an existing context · **F3** new context · **F4** out of scope, integrate or partner.

### 4.1 Fit matrix

| Need | Fit | Evidence | Comment |
|---|---|---|---|
| Vendor as an occupier of an outlet unit, billed a monthly licence fee | **F1** | `lessee` occupancy (`packages/domain/bookings/src/amenity.ts:7` lists the residency occupancy types); fee plans `fixed`/`per_area` (`0033_receivables_plans.sql:65`); BIL-01 charge heads with HSN/SAC | Works with a unit of kind "other" under the R1 Commercial/Mall template. Unit kind `outlet` is CAP-01 |
| Licence fee + **revenue share / minimum guarantee** on declared turnover | **F2** | Plan line kinds closed to `fixed`, `per_area`, `per_unit_type` (`0033:65`); CAP-06 | Turnover declaration → variable line → posting in Receivables (single ACID context) |
| Utilities recovery from concessionaire (sub-meter) | **F2** (R2) | BIL-18 metered charges | Same as HOSL-G04 |
| Lease term, escalation, lock-in, deposit for concession | **F2/F3** | CAP-11 (VX-12 draft: `leasing` context that never posts) | R1 Commercial/Mall needs it anyway |
| Fixed monthly mess charge on hostel invoice | **F0** | HED track §3.3, fee plan `fixed` line | Already pilot-ready for adults' housing |
| Mess rebate for leave ≥ N days | **F2** (R1 BIL-16) | Plan lines must be > 0 (`fee-plan.ts:9`, HED §3.3) | Credit note with a rebate rule; **HED-G14** |
| Per-meal billing from mess counter | **F2** (R2 BIL-18) | HED-G14 | Import a quantity per member per period; never import what was eaten (diet can infer health or religion) |
| Caterer bills residents directly under its own GSTIN | **F2** | One live collecting entity per property (`0029_receivables_foundation.sql:43-45`, H15); CAP-10 | Collection route per plan (VX-06) |
| Meal wallet / coupons / café ordering | **F4** | Non-negotiable 9; PAY-08 ("never pass through"); RBI PPI directions | Partner with a café POS |
| Trainer books a studio room by the slot | **F1** | Amenity + `per_slot` pricing (`pricing.ts:6`); BKG-05 staff booking on behalf; `add_to_invoice` | Trainer must be a member today (H20, `0022_bookings.sql:134`) |
| Trainer books **every Tue/Thu 7–8 am for a term** | **F2** (R1 BKG-15) | BKG-15 P1 R1; CAP-12 | Series with per-occurrence exclusion check; partial-conflict policy |
| Non-member trainer / academy / coach as booker | **F2** | H20; CAP-12 `booker_kind` (VX-14 draft); MEM-11 day passes (R1) | Organisation booker billed on account |
| Court/lane resources (4 courts, 6 lanes) | **F2** (R1 AMN-12) | AMN-12 multi-resource | Needed for academies and stall layouts |
| Revenue share on class fees collected by the vendor | **F2** | CAP-06 turnover declaration, as for concessions | Same mechanism; declared participant count × rate also works |
| Property-run class batches (club sells a 12-session Zumba pack) | **F2** | MEM-10 membership plans with visit limits (R1); BKG-15 | Batch = plan + series + roster. No attendance data beyond check-in (BKG-16 QR) |
| Event vendor panel per amenity (allowed caterers, decorators) | **F2** | AMN-05 eligibility is booker-side only; no vendor entity exists | Vendor registry (R2) + panel link on amenity + booking vendor declaration |
| Outside-caterer levy / kitchen-use fee on a booking | **F1/F2** | AMN-10 add-ons (R1); price breakdown BKG-02 | Add-on with a conditional rule "if a non-panel caterer is declared" is F2 |
| Damage deposit covering vendor damage | **F0** | BKG-12 deposit release with deduction reason (P1 MVP) | Works today |
| Vendor entry list for an event / recurring tutor pass | **F3** (R2) | R2 visitor management; CAP-16 `visitors` (VX-15) | Not before R2 |
| Vendor compliance documents and expiry (FSSAI, police verification, insurance, trade licence) | **F3** (R2/R3) | R2 vendor directory + document store; MEM-12 document expiry (R2) | `maintenance` context in VX-15 holds the vendor directory |
| Directory of external vendors for residents | **F3** (R2) | R2 "staff and vendor directory" | Must be property-curated; no PropSquare ranking |
| Notices about classes, menus, panel changes, camp dates | **F0** | COM-04 announcements with targeting (structure node, unit type, occupancy type, list) | Children excluded as recipients once CAP-03 lands (CH-09) |
| Targeting "parents of children aged 6–12" for a camp | **F2 + counsel** | Announcements target occupancy and structure, not age; CAP-03 | Age-cohort targeting of guardians is profiling-adjacent; keep it to opt-in interest lists |
| Promotional messages by vendors to residents | **F4 / policy** | Category `announcement` respects opt-out and quiet hours (`packages/domain/communications/src/categories.ts:8`); VB-10 no PropSquare-originated marketing | Vendor-originated promotion through PropSquare should not exist; property-authored notices only |
| Health services (doctor, nurse, lab, pharmacy) beyond room hire and gate pass | **F4** | Boundary principle §3 | Not even a "service requested" log |
| Settlement split to vendors (Razorpay Route-type) | **F4 for now** | Non-negotiable 9; Q-13 | See §9 risk R-02 |

### 4.2 Deep-dive (a): internal food concessions and mess

**Concession (clubhouse café, canteen, salon, cafeteria, hospital food court).** Annual cycle:

1. The tenant creates the outlet as a unit and the operator as a member with occupancy `lessee` (or an
   organisation billable party later, CAP-04).
2. A fee plan carries:
   - the licence fee (`fixed`, GST 18% default; the CA sets the rate, BRD Q-07);
   - utilities recovery (fixed today, metered in R2);
   - a revenue-share line (new).
3. Each month the concessionaire submits a **turnover declaration**: amount, period and an evidence upload as a
   UUID-keyed object (API-07).
4. A pure domain function computes `max(MG, rate × turnover)` or `MG + rate × (turnover − threshold)` in integer
   paise, rounded half-up per line (BR-MNY-02).
5. Receivables posts the invoice inside the invoice-run transaction with gapless numbering (BR-MNY-05).
6. A late or missing declaration falls back to MG and raises a "declaration missing" exception in the run preview
   (BIL-05).
7. Corrections after posting are **credit notes** (BIL-16) and never edits (BR-MNY-03).
8. Audit records who declared and who approved (ADM-01).

**What not to build:**
- the café's POS, menu, kitchen tickets, inventory, or per-order consumer receipts. The café's sales are the
  vendor's supplies under the vendor's GSTIN;
- coupons or a "society wallet" usable at the café (§6.4);
- food-safety inspections as a clinical-like regime. A compliance register entry (FSSAI licence number, valid-to
  date, inspection date and outcome code) is enough; it is CAP-16 in R2/R3.

**Mess (hostel, PG, boarding, nurses' hostel).** Three settlement shapes, as the HED track found:

| Shape | Who supplies food (tax view) | PropSquare model | Fit |
|---|---|---|---|
| M1 | Institution or PG operator supplies (caterer is its subcontractor) | Mess charge head on the resident's invoice; P pays the caterer outside PropSquare | **F0** (fixed), F2 for rebates and per-meal |
| M2 | Caterer supplies directly to residents under its own GSTIN | Caterer is a second collecting entity on the same property, with its own series and gateway (CAP-10, VX-06) | **F2** (W1 foundation) <br>**⚠ Superseded: C7 (vendor is never a collecting entity)** |
| M3 | Caterer licence: caterer pays P a fee for kitchen and hall, collects from residents itself | EM-1 concession billing to the caterer; residents pay the caterer (off-platform) | **F1** (fixed fee), F2 (revenue share) |

**Meal plans and rebates (link to HED-G14).**
- A rebate for N or more days' leave is a **credit note computed by a pure rule** from approved leave days:
  rebate = per-day rate × eligible days, capped by the plan period. Leave approval is the warden's act. PropSquare
  stores only `from`, `to` and the approval, with no reason text (it could reveal medical or family matters).
- Per-meal or per-day billing is a **metered quantity import** (BIL-18 pattern). The feed carries
  `memberId, periodStart, periodEnd, mealCount`, never what was eaten. Diet type (veg, Jain, diabetic) can reveal
  religion or health. If a plan varies by diet, it should be a plan code chosen by the resident, not a diet
  attribute stored on the person.
- "Extras" (special dinner, guest meals) are ad-hoc invoice lines or a metered line.
- Prepaid "mess advance" is advance credit against the **property's own future invoices** (BR-BIL-05), which is
  not a wallet. It stays legitimate only while the property (or the caterer as a collecting entity in M2) is the
  supplier being prepaid.

### 4.3 Deep-dive (b): trainers and classes on amenities

**What works today (F1):**
- a "Studio A" amenity, exclusive mode, `per_slot` price, staff approval (AMN-07);
- the trainer registered as a member of a dummy "vendor" unit or as a `lessee`;
- staff book on the trainer's behalf (BKG-05) with "add to next invoice", so the trainer gets one monthly invoice
  with GST.

This is a hack: H20 forces a member and a unit, plan limits count trainers as members, and the trainer appears in
resident directories and audiences.

**What the clean model needs (F2, all inside Bookings and Receivables):**

| Element | Description | Roadmap |
|---|---|---|
| Organisation / non-member booker | `booker_kind = vendor` referencing a vendor-party id (from the R2 directory, or a receivables billable party); eligibility per amenity "vendors allowed" | CAP-12 / VX-14 `booker_kind` |
| Recurring series | Term-long weekly pattern; each occurrence proven by the exclusion constraint (BR-BKG-01) or the capacity sum (BR-BKG-02); conflict policy configurable (skip, fail all, waitlist) | BKG-15 (R1) |
| Prime-time protection for residents | Configurable cap: vendor bookings ≤ X% of weekly slots or none on weekend mornings | New limit type alongside AMN-06 (`packages/domain/bookings/src/limits.ts`) |
| Room-rental pricing | Vendor rate group (distinct from resident rate) | H19 rate groups (CAP-12) |
| Revenue share alternative | Instead of rent: declared participants × per-head share, or % of declared class fees, settled monthly | CAP-06 turnover declaration (same as concessions) |
| Participant headcount for shared amenities (yoga in a hall with capacity 40) | The vendor's booking consumes capacity equal to the declared batch size | BR-BKG-02 sum check already supports a booking with head count (per-head pricing exists, `pricing.ts:6`) |
| Property-run batches (clubs) | A "class plan" sells N sessions; enrolment books the series with a roster of members; cancellation refunds per policy | MEM-10 plans + BKG-15; F2 |
| Attendance | QR check-in per session (BKG-16, R1). **No performance, progress or skill data** about children | Boundary: academic records are F4 |
| Children in classes | Enrolment by guardian only; child as a dependent (CAP-02); notices to guardian (CH-09); no engagement analytics per child (CH-08); class rosters exported only with the export permission (CH-12) | W2 |

Revenue-share economics vary widely in practice:
- societies usually charge a flat room rental (₹200–₹1,000 per session, unverified, a discovery item);
- clubs commonly take 20–40% of class fees, or employ the instructor;
- Urban Company's take rate on salon professionals of about 20–25%
  ([Urban Company blog](https://www.urbancompany.com/blog/urban-company-announces-12-point-program-to-improve-partner-earnings-and-livelihood);
  [Free Press Journal](https://www.freepressjournal.in/amp/business/urban-company-cuts-commission-to-25-from-30-after-workers-protest))
  is a reference point for what vendors will tolerate.

All of these are configuration data, never constants (NN12).

### 4.4 Deep-dive (c): event vendor panels

Clubs and large societies routinely run panels. Examples:
- exclusive in-house catering, with outside catering not allowed
  ([Deccan Gymkhana terrace hall](https://deccangymkhana.co.in/our-facilities/terrace-party-hall/));
- "decorators from panel only", with flexible outside catering
  ([Catholic Gymkhana listing](https://wedmegood.com/wedding-venues/Catholic-Gymkhana-Charni-Road-471808));
- empanelment with a registration fee
  ([IICC vendor empanelment](https://iiccentre.com/tender/vendors-services-provider.pdf)).

**Proposed model (F2):**

| Element | Description | Context |
|---|---|---|
| Vendor party | Name, category code (caterer, decorator, photographer, sound, priest), GSTIN optional, FSSAI number and validity for food categories, insurance validity, contact as a business contact (not personal data where avoidable) | New `maintenance` (vendor directory) context per VX-15, or a light `vendors` registry if pulled forward |
| Panel | Effective-dated list per amenity × category with policy `exclusive` / `panel_only` / `open_with_levy` / `open` | Bookings (amenity configuration, as data) |
| Booking vendor declaration | At booking (BKG-02), the booker declares vendors per category from the panel or as "outside". Price breakdown adds the levy add-on (AMN-10) and the deposit | Bookings |
| Panel fee | Annual empanelment fee or per-event fee billed to the vendor by Receivables | Receivables (vendor as billable party, CAP-04) |
| Compliance gate | A vendor with an expired FSSAI or insurance date cannot be selected (configurable: warn or block) | Bookings reads the vendor registry's published query (stale is acceptable) |
| Event-day entry | Vendor staff list for the booking's time window | R2 visitors |
| Post-event | Deposit release with deduction reason (BKG-12); vendor rating **by the property** only (internal) | Bookings; no public reviews (reviews carry defamation and e-commerce rule exposure) |

**Explicitly not built:**
- quotes, menus, orders or payments between the booker and the vendor;
- commission on the vendor's sale to the booker.

The property earns levies and panel fees, which are its own revenue, settled to its own collecting entity.

---

## 5. Gap register

Severity: **blocker** / **major** / **minor** for the wedge. Effort: S ≤ 0.5 TI, M ≈ 1 TI, L ≈ 2–3 TI, XL > 3 TI
(team-iterations, as in the vertical study). Verdicts use the F-scale.

| ID | Description | Verdict | Severity | Effort | Roadmap overlap | Dependencies |
|---|---|---|---|---|---|---|
| FEL-G01 | **Vendor party / registry**: a non-resident organisation or individual with category codes, GSTIN, compliance documents (FSSAI, police-verification attestation, insurance, trade licence) and validity dates, with expiry reminders | F3 | blocker (wedge) | L | R2 staff and vendor directory; R2 document store; R3 vendor contracts; CAP-16 / VX-15 | CAP-14 vendor roles; document store (signed URLs, API-07) |
| FEL-G02 | **Vendor as a billable party** in Receivables (invoice the vendor, not a unit or member) | F2 | blocker | M | CAP-04 payer model (organisation party), VX-05 | Account key (party, route) in the W1 Receivables foundation |
| FEL-G03 | **Revenue share and minimum guarantee from turnover declarations** (concessions, academies, class fees, aggregator settlements) | F2 | major | M | CAP-06; BIL-18 (R2) | FEL-G02; declaration approval audit |
| FEL-G04 | **Lease / licence schedule** for concessions, crèche, salon (term, escalation, lock-in, deposit) | F2/F3 | major | L | CAP-11; R1 Commercial/Mall; VX-12 | CAP-08 deposits |
| FEL-G05 | **Non-member / vendor bookers** with a vendor rate group and eligibility "vendors allowed" | F2 | blocker (trainer model) | M | CAP-12; VX-14 `booker_kind`; H19, H20 | FEL-G01 |
| FEL-G06 | **Recurring booking series** for term batches | F2 | major | M | BKG-15 (R1) | Exclusion and capacity checks per occurrence |
| FEL-G07 | **Vendor share-of-inventory caps** (prime-time protection for residents) | F2 | minor | S | AMN-06 limits extension | FEL-G05 |
| FEL-G08 | **Multi-resource amenities** for courts, lanes, stalls | F2 | major (academies, flea markets) | M | AMN-12 (R1) | — |
| FEL-G09 | **Property-run class plans** (session packs, rosters, cancellations) | F2 | major (CLB) | L | MEM-10 (R1), BKG-15, BKG-16 | FEL-G06; CAP-02 for children |
| FEL-G10 | **Event vendor panel** per amenity and category, booking vendor declaration, conditional levy add-on, compliance gate | F2 | major (CLB, large RES) | M | AMN-10 (R1) add-ons | FEL-G01 |
| FEL-G11 | **Mess rebates** as rule-computed credit notes from approved leave (no reason text) | F2 | major (HST) | M | **HED-G14**; BIL-16 (R1) | CAP-07 adjustments |
| FEL-G12 | **Per-meal metered import** (count only, never items or diet) | F2 | minor | M | **HED-G14**; BIL-18 (R2) | Import contract allowlist (§7) |
| FEL-G13 | **Caterer as a second collecting entity** on one property | F2 | major (M2 mess, campus canteens) | (in W1) | CAP-10 / VX-06; H15 | Receivables foundation <br>**⚠ Superseded: C7** |
| FEL-G14 | **Vendor-visit passes** (tutor, trainer, nurse, caterer staff) with recurring validity, never linked to a reason | F3 | major (child safety, events) | L | R2 visitor management; VX-15 `visitors` | FEL-G01; boundary rules (no health inference) |
| FEL-G15 | **Children in vendor activities**: guardian-only enrolment, child as dependent, no tracking, roster export controls | F2 | blocker for child-facing classes | (in W2) | CAP-02, CAP-03; CH-01..CH-13 | Counsel (LG-04) |
| FEL-G16 | **Interest-list audiences** (opt-in "yoga updates", "summer camp") instead of demographic targeting | F2 | minor | S–M | COM-04 targeting; consent ledger (VX-04) | CAP-03 |
| FEL-G17 | **Vendor-content policy**: property-authored notices only; a "sponsored" flag when a notice promotes a commercial vendor; blocked categories (financial products) unless the tenant attests regulatory compliance | F2 (policy + small UI) | major (regulatory) | S | VB-10; BR-COM-05 | Counsel brief §6.5 |
| FEL-G18 | **Directory for external vendors** (tiffin, salon-at-home, tutors, vets) with verification dates, no ranking, no PropSquare commission | F3 | minor | M | R2 vendor directory | FEL-G01; e-commerce rules review |
| FEL-G19 | **Stall-fee / sponsorship receipting for associations** (festival committee as collecting entity) | F2 | minor | S | CAP-10; RWA (R1) | Donations/80G remain F4 |
| FEL-G20 | **Meal wallet / café ordering / vendor payments split** | **F4 (rejected)** | — | — | — | Would breach NN9 / PAY-08; RBI PPI and PA regimes |
| FEL-G21 | **Home health services** (booking nurses, labs, doctors; storing visits) | **F4 (rejected)** | — | — | — | Boundary principle §3 |
| FEL-G22 | **Fitness-aggregator check-in reconciliation** (visits × rate → invoice to aggregator) | F2 | minor | S | BKG-16 QR; FEL-G03 | Aggregator as billable party (FEL-G02) |

The gaps cluster into four existing themes: CAP-04 (G02), CAP-06 (G03, G22), CAP-11 (G04), CAP-12 (G05–G08)
and CAP-16 (G01, G14, G18). There are **two new themes**:
- **Vendor panels** (G10). It extends AMN-10.
- **Vendor-content policy** (G17). It extends BR-COM-05.

---

## 6. Regulatory impacts

All items need counsel or CA confirmation; the "status" column says what was checked.

### 6.1 Food safety (FSSAI)

| Rule | Substance | Product impact | Source / status |
|---|---|---|---|
| FSS (Licensing and Registration) — turnover thresholds revised | FSSAI order of 13 March 2026 reportedly raises the **basic registration** ceiling to turnover up to ₹1.5 crore and puts the State licence above that up to ₹50 crore. Home-based businesses, tiffin services and petty food businesses fall in basic registration. Older guides still say ₹12 lakh. | The vendor registry stores the **FSSAI number, type (registration/State/Central) and validity date**. We do not judge which one a vendor needs. Panel selection can require a valid number (FEL-G10). | [FSSAI order 13 Mar 2026 (PDF)](https://www.fssai.gov.in/upload/advisories/2026/03/69b4054bb6cd6Order%20dated%2013thMarch2026_Revised%20Turnover%20threshold.pdf); [Chambers: FSSAI raises turnover limits](https://chambers.com/articles/fssai-raises-turnover-limits-for-food-business-registration-and-licensing). Order snippet only; verify full text |
| Home bakers and tiffin: registration needed regardless of size; society bye-laws may bar commercial cooking in flats | Society NOC is not a statutory licence but often expected | Directory should show FSSAI status as a date the property checked. Never "verified by PropSquare" | [JustStart: FSSAI for home bakers and tiffin](https://juststart.co.in/blog/fssai-compliance-for-home-bakers-and-tiffin-services/) (secondary) |
| FSS (Safe food and balanced diets for children in school) Regulations 2020 | Restricts sale and advertising of HFSS foods in school canteens, mess premises and hostel kitchens, and within 50 m of school campus | School template: canteen concession terms mention compliance. **Property notices to school audiences must not promote HFSS food vendors** (FEL-G17 category block). | [FSSAI press release 9 Sep 2020](https://www.fssai.gov.in/upload/press_release/2020/09/5f589b491bc77Press_Release_Points_Food_School_09_09_2020.pdf); [Careers360: 10-point charter](https://news.careers360.com/10-point-charter-banish-junk-food-from-schools/amp). Final title differs from the 2018 draft ("Safe and Wholesome Food for School Children"); check Gazette |

### 6.2 GST on food and catering (CA to confirm)

| Supply | Rate (secondary sources) | Product impact | Source |
|---|---|---|---|
| Restaurant / mess / canteen, incl. contract supply to institutions (office, factory, hospital, educational) | 5% without ITC | Matters only when the **property** is the supplier (M1 mess); concession fees are a different supply (licence of space, typically 18%) | [ClearTax](https://cleartax.in/s/impact-gst-food-services-restaurant-business); [Taxscan: canteen/mess 5%](https://www.taxscan.in/catering-services-canteen-mess-offce-attract-5-gst/26517/) |
| Outdoor catering after GST 2.0 (22 Sep 2025, Notification 15/2025-CT(R)) | Standalone outdoor catering reportedly 5% without ITC; at "specified premises" (hotel tariff ≥ ₹7,500) 18% with ITC. **Sources conflict.** | Irrelevant to PropSquare unless the property itself caters. The outside-caterer **levy** charged by the property is the property's own supply (rate per CA) | [Notification 15/2025-CT(R) (BCAS copy)](https://bcasonline.org/wp-content/uploads/2025/09/No.15-2025-Central-Tax-Rate.pdf); [Motilal Oswal](https://www.motilaloswal.com/personal-finance/tax/gst-on-food-items-and-restaurants-rules-and-rates) |
| Food supplied by an educational institution to its students | Exempt; via outsourced caterer 5% (HED track) | M1 vs M2 mess shapes, charge head tax rate as data | [GST Circular 85/04/2019](https://gstcouncil.gov.in/sites/default/files/2024-06/circular-cgst-85.pdf) (cited in HED track) |

The product needs nothing new for this: charge heads carry rate and HSN/SAC as data (BIL-01). CAP-09 (bill of
supply, IGST) covers the rest.

### 6.3 Children's safety and children's data

| Rule | Substance | Product impact | Source / status |
|---|---|---|---|
| POCSO Rules 2020 | Institutions housing children or in regular contact with them (schools, crèches, sports academies, "any other facility") must ensure periodic police verification and background checks of staff | Vendor registry holds an **attestation**: "police verification sighted on date X by staff Y", with an optional document in the R2 document store and a renewal date. PropSquare does not perform verification. A clubhouse offering classes to children may itself be in scope; counsel to advise | [Business Standard: new POCSO rules](https://www.business-standard.com/article/pti-stories/centre-notifies-new-pocso-rules-making-law-for-sexual-offences-against-children-more-stringent-120031300398_1.html). Applicability to one-to-one home tutors is **not established** |
| MoE Guidelines for Regulation of Coaching Centres (16 Jan 2024) | No enrolment under 16; no misleading promises; tutor qualifications; refunds pro-rata (incl. hostel and mess); advisory, binding where a State adopts it | A coaching centre renting a clubhouse room is **the centre's** compliance; but a property advertising "IIT coaching batch" for 14-year-olds in a notice could be complicit. FEL-G17 content policy. Pro-rata mess refunds already noted (HED-G11) | [MoE guidelines PDF](https://education.gov.in/sites/upload_files/mhrd/files/document-reports/Guideliens_Coaching_Centres_en.pdf); [Lok Sabha answer (advisory to States)](https://eparlib.sansad.in/bitstream/123456789/2980286/1/AU48_BF3Oei.pdf) |
| Crèche: Maternity Benefit Act s.11A (50+ employees) and MWCD National Minimum Guidelines (2 Nov 2018) | Employer obligation; guidelines are model norms (child protection policy, space, staffing), non-binding without State rules | COM/HOS/UNI tenants may host a crèche for occupier employees; PropSquare holds only the space licence and compliance register entry | [Mondaq: national crèche guidelines](https://www.mondaq.com/india/Employment-and-HR/768260/National-Guidelines-On-Establishment-And-Operation-Of-Crches-Under-Maternity-Benefit-Legislation); [UGC copy of guidelines](https://www.ugc.gov.in/pdfnews/8502812_National-Minimum-Guidelines-Act-2017.pdf) |
| DPDP Act 2023 + Rules 2025: children | Verifiable parental consent; **no tracking, behavioural monitoring or targeted advertising directed at children**; Fourth Schedule exemptions for educational institutions, childcare/crèches and some others, within limits; most obligations from **13 May 2027** | Class rosters and camp enrolments are children's data. PropSquare acts as processor for the property. Apply CH-01..CH-13 (dependent without contact, guardian-only notices, no open/click tracking for minors, roster export permission). **A vendor-run class must not receive a child roster from PropSquare** (the vendor collects its own consent) | [DSCI FAQs on children's data](https://www.dsci.in/files/content/documents/2025/FAQs-on-Children-and-PwD-personal-data.pdf); [Storyboard18: Fourth Schedule exemptions](https://www.storyboard18.com/digital/dpdp-rules-carve-out-key-exemptions-for-healthcare-providers-schools-and-childcare-services-processing-childrens-data-84208.htm). Rule numbering differs across sources; verify Gazette |

### 6.4 Prepaid instruments, wallets and payment aggregation

| Rule | Substance | Product impact | Source |
|---|---|---|---|
| RBI Master Directions on PPIs | **Closed-system PPIs** are issued by an entity for its own goods and services only. They are not a payment system needing RBI authorisation, and they cannot settle third-party payments. Small and Full-KYC PPIs need authorisation. | A prepaid balance spendable at a **third-party** concessionaire is not closed-system. Even a property-issued wallet for its own café is a design PropSquare should not host: it holds consumer value and blurs NN9. Mess advance as **advance credit against the supplier's own invoices** (BR-BIL-05) is fine. Coupons should be the concessionaire's own POS feature. | [RBI MD on PPIs](https://www.rbi.org.in/Scripts/BS_ViewMasDirections.aspx?id=12156) (excerpts; consolidated text updated 2026 per search) |
| RBI (Regulation of Payment Aggregators) Directions, 2025 (effective 15 Sep 2025) | A PA aggregates customer payments to merchants and settles funds; non-bank PAs need authorisation; a "marketplace" is defined as an e-commerce entity facilitating buyer–seller transactions | Collecting class fees or meal payments for vendors and splitting them (for example via [Razorpay Route linked accounts](https://razorpay.com/docs/payments/route/)) would make PropSquare or the property a collector of third-party funds. **Stay with PAY-08**: funds settle only to the property's own collecting entity for the property's own supplies. Q-13 already gates this. | [RBI PA Directions 2025](https://rbi.org.in/Scripts/BS_ViewMasterDirections.aspx?Id=12896); [Khaitan ERGO](https://www.khaitanco.com/sites/default/files/2025-10/ERGO%20-%20PA%20Master%20Directions%20-%203%20Oct%202025.pdf) |

### 6.5 Advertising and financial-product solicitation

| Rule | Substance | Product impact | Source |
|---|---|---|---|
| IRDAI (Insurance Advertisements and Disclosure) Regulations 2021 | Insurance ads must not mislead; agent ads need insurer's prior written approval; ULIPs not to be promoted as pure investments | A society notice "buy health insurance from agent X" is an insurance advertisement. PropSquare should **not** carry vendor-authored financial-product content; the property may book a stall (EM-2). Category block in FEL-G17 | [IRDAI regulations 2021 (DFS copy)](https://financialservices.gov.in/beta/sites/default/files/2022-12/70.%20IRDAI%20Insurance%20Advertisements%20and%20Disclosure%20Regulations%202021_0.pdf); [Upstox summary](https://upstox.com/news/personal-finance/latest-updates/irdai-bars-insurers-from-advertising-unit-linked-policies-as-investment-products-issues-advertising-rules/article-96633) |
| SEBI and ASCI on finfluencers / financial ads | Investment advice requires SEBI registration; SEBI-regulated entities barred from association with unregistered finfluencers; ASCI requires credentials disclosure | Same: no "investment talk by resident X" promotion via PropSquare unless property-authored and neutral | [Khaitan: SEBI finfluencers](https://khaitanco.com/thought-leaderships/Finfluencers_In_The_Crosshairs_SEBIs_Regulatory_Clampdown); [exchange4media: ASCI rule](https://www.exchange4media.com/advertising-news/asci-new-rules-finfluencers-can-now-offer-investment-advice-only-if-registered-with-sebi-129252.html) |
| ASCI health and food claims; FSSAI school ad restriction | Health claims and HFSS ads to children are restricted | Notice templates are tenant data; FEL-G17 adds a "sponsored" flag and blocked categories; children never receive non-transactional content (CH-09) | [Social Samosa: ASCI health and finance influencer guidelines](https://www.socialsamosa.com/2023/08/ascis-guidelines-health-financial-influencers/) |

### 6.6 Consumer Protection (E-Commerce) Rules 2020 and health boundary

| Rule | Substance | Product impact | Source |
|---|---|---|---|
| Consumer Protection (E-Commerce) Rules 2020 | Marketplace entities must run a grievance mechanism with a named officer (48-hour acknowledgement, one-month redress), take seller undertakings, and display seller details; draft 2021 amendments (DPIIT registration) status unclear | If PropSquare lists vendors **and** facilitates transactions or charges a commission, it starts to look like a marketplace e-commerce entity. A property-curated directory without transactions or PropSquare commission keeps us a SaaS processor. A decision point for D-FEL-1 (§10) | [Khaitan: E-Commerce Rules 2020](https://khaitanco.com/sites/default/files/2020-08/Stricter%20Regulations%20on%20E-Commerce%20%E2%80%93%20The%20Consumer%20Protection%20(E-Commerce)%20Rules,%202020.pdf); [PRS: draft amendments](https://prsindia.org/billtrack/draft-amendments-to-the-consumer-protection-e-commerce-rules-2020) |
| Telemedicine Practice Guidelines 2020 (Board of Governors in supersession of MCI; NMC) | Consultations only by registered medical practitioners; conduct rules | Doctor's visiting hours = room hire. No consult scheduling, notes or prescriptions | [MoHFW telemedicine guidelines PDF](https://covid19dashboard.mohfw.gov.in/pdf/Telemedicine.pdf) |
| E-pharmacy (Drugs and Cosmetics) draft rules (2018; reiterated 2025) | Not enacted; registration, ad ban, Schedule-X exclusions proposed | No pharmacy ordering or prescription handling, ever. A pharmacy outlet lease is estate (EM-1) | [Scroll: draft rules](https://scroll.in/latest/893030/health-ministry-releases-draft-rules-to-regulate-online-sale-of-medicines); [Medical Dialogues 2025](https://medicaldialogues.in/amp/news/industry/pharma/draft-rules-set-to-regulate-online-sale-of-addictive-painkillers-psychotropic-drugs-govt-153286) |
| DPDP: health inference | DPDP has no separate "sensitive" class, but health data raises breach-harm and reputational stakes, and the earlier study's boundary bars holding it | **A nurse's recurring gate pass to flat B-1204 reveals a health condition.** Passes carry a neutral category ("home service"), never "nurse" or "physio", and are retained for short periods (security-privacy model retention table) | Earlier study §3 boundary and T06 |

---

## 7. Integration map and contract style

| Partner class | Direction | What crosses | Contract style | Never crosses |
|---|---|---|---|---|
| Café / canteen / mess POS (Petpooja-type, caterer software) | Inbound | Monthly turnover declaration (amount, period); per-member meal **counts** for metered mess | Public API with service account (CAP-15, ADM-09 pulled forward) or CSV import; idempotent on `(vendorId, period)`; amounts as `*Minor` strings | Items, diet types, per-order data, consumer names |
| Mess attendance / biometric counter | Inbound | `memberId` (or opaque external ref), period, count | Same as above; allowlist PII guard (OQ-341 pattern) | Biometric templates, timestamps of each meal |
| Fitness aggregators (Cult.fit / FITPASS-type) | Inbound | Visit counts per period per amenity; or per-visit check-in tokens | Settlement statement import → invoice to aggregator (FEL-G22) | Aggregator member identity beyond an opaque token |
| Delivery and quick-commerce apps (Swiggy, Zomato, Blinkit-type) | Inbound (R2+) | Pre-approval of a delivery at the gate | Via visitor-management context with a partner-issued opaque token (MyGate's "silent delivery" pattern exists, [Entrepreneur](https://entrepreneur.com/en-in/news-and-trends/coronavirus-mygate-partners-with-leading-e-commerce-setups/348135)) | Order contents (food, pharmacy) |
| Home-services aggregators (Urban Company-type), labs, home-care agencies | Inbound (R2+) | Expected visit, time window, neutral category | Same; category coded `home_service` | Service type for health, salon detail, prescriptions |
| School/coaching ERP | Inbound (school wedge) | Roster sync for guardian links | Per vertical study (CAP-15) | Academic data |
| Vendor KYC / verification providers | **Not integrated** | — | Property staff record attestations | Police-verification reports themselves (keep with property, or store as an uploaded document under strict retention) |
| Gateway | Outbound | Orders for the **property's own** supplies only | Existing Razorpay hosted checkout, per-entity credential (PAY-08) | Split settlements to vendors (Route) |

Outbound integration events to vendors (for example "your room booking confirmed") go through the communications
context as notifications to the vendor-party contact, not through the outbox to partner systems. Where a partner
needs events, the `ext.*` contract of VX-16 applies, with allowlisted keys only.

---

## 8. Business models, competitors

### 8.1 Business models open to the property (PropSquare enables, never takes a cut of vendor sales)

| Model | Payer → payee | PropSquare feature | Typical sizing (directional, unverified) |
|---|---|---|---|
| Concession licence fee | Vendor → property | EM-1 billing | Fixed monthly; MG plus % of turnover common in malls and campuses |
| Revenue share on classes, academies, aggregators | Vendor → property | CAP-06 declarations | 10–40% of class fees, by negotiation |
| Room / court / lane rental | Vendor → property | EM-2 booking with vendor rate | Per hour or per month |
| Panel / empanelment fee | Vendor → property | EM-5 | Annual fee; IICC-type registration fees |
| Outside-vendor levy, kitchen-use fee | Booker → property | EM-5 add-on | Per event |
| Stall fees, sponsorships | Vendor → association | EM-2 multi-resource + association entity | Per stall per day |
| Listing fee in directory | Vendor → property | EM-6 | Low; risks pay-to-be-listed perception |

### 8.2 PropSquare's own monetisation options

| Option | Assessment |
|---|---|
| **Module pricing** (vendor and concession pack as a plan feature, metered by active vendor parties or concession units) | Recommended; consistent with plan metering (BR-COM-06 pattern) and no regulatory exposure |
| Per-transaction fee on vendor invoices | Acceptable (it is our SaaS fee on the property's own billing) |
| Commission on vendor-to-consumer sales / lead fees from vendors | **Not recommended**: marketplace exposure (§6.6), PA exposure if money flows (§6.4), conflicts with "property-curated" trust, and the BRD puts marketplace out of MVP |
| Advertising to residents | **Rejected**: VB-10 (no PropSquare-originated marketing), children, financial-product rules |

### 8.3 Competitors and substitutes

| Player | What they offer in this track | Source | Threat to PropSquare |
|---|---|---|---|
| MyGate | Gate plus commerce: services module (cabs, cleaning, lab tests, packers) fulfilled by third-party partners; silent delivery with Swiggy/Zomato | [MyGate local services](https://mygate.com/blog/feature-in-focus/local-services/); [Entrepreneur](https://entrepreneur.com/en-in/news-and-trends/coronavirus-mygate-partners-with-leading-e-commerce-setups/348135) | High in RES for consumer-facing vendor features; weak on Receivables-grade concession billing |
| NoBrokerHood / NoBroker | Daily-help and service-provider management with KYC, reviews; NoBroker home services | [NoBrokerHood daily help](https://www.nobrokerhood.com/blog/looking-for-a-house-help-nobrokerhoods-maid-service-will-lessen-the-burden-for-you/); [NoBroker home services](https://www.nobroker.in/blog/home-service-app/) | High in RES; their marketplace is a revenue line, which we deliberately avoid |
| Urban Company | Salon, spa, repairs at home; 20–25% take rate | [Urban Company blog](https://www.urbancompany.com/blog/urban-company-announces-12-point-program-to-improve-partner-earnings-and-livelihood) | Not a competitor; an EM-8 partner at the gate |
| Cult.fit / FITPASS | Gym networks, franchise and marketplace supply; claims partner gyms earn more | [cult.fit business](https://business.cult.fit/franchise/cult-pass); [GrowthX deep dive](https://growthx.club/blog/cultfit-business-model) | Partner for CLB (per-visit settlement), competitor for club class sales |
| Practo, Tata 1mg, Apollo 24/7 | Consults, labs and pharmacy at home | (Not researched in depth; boundary F4) | None, by design |
| Swiggy / Zomato, tiffin aggregators | Food delivery | [ThePrint: guards vs delivery agents](https://theprint.in/india/security-guards-vs-delivery-agents-its-a-new-source-of-tension-across-delhi-ncr-societies/3049348/) | None; gate rules only |
| Restaurant POS (Petpooja etc.) and catering software | Café and mess operations | — | Integration partner (turnover and count feed) |
| Club ERPs and gym software | Class packs, PT sales, member POS | (Earlier study market notes) | Competitor for CLB property-run classes |
| WhatsApp groups and local classifieds | Recommendations, home chef sales, tutor discovery | — | The real incumbent: free, social, unaccountable |

### 8.4 Why we win or lose

**Win when**
- the buyer is the **property operator**, who earns money from vendors and needs it receipted, gapless and
  audited. That is our strength (BR-MNY-04/05);
- clubs need panels, levies and deposits tied to bookings, with the DB-proven no-double-booking guarantee
  (BR-BKG-01);
- multi-property operators (PG chains, campus estates) need the same concession and mess model across sites;
- trust and privacy matter: schools, hostels with minors, senior living. "We do not sell to your residents" is a
  differentiator.

**Lose when**
- the buyer wants a resident-engagement marketplace that subsidises the app (MyGate, NoBrokerHood monetise
  commerce and can price the society app low or free);
- the club wants an all-in-one POS plus class management (club ERPs);
- residents expect app-native ordering from the café.

---

## 9. Risks against the non-negotiables

| # | Risk | Non-negotiable / principle | Mitigation |
|---|---|---|---|
| R-01 | Collecting consumer money for vendor services (class fees, meals, caterer advances) | NN9 payment truth; PAY-08 "never pass through"; Q-13 PA gate; RBI PA Directions 2025 | Only the property's own supplies are invoiced. Vendor fees reach the property as **vendor-payable invoices**. Any split-settlement feature is F4 pending an owner ruling plus counsel |
| R-02 | Wallets, meal coupons, stored value | NN9; RBI PPI | No stored value beyond advance credit against the supplier's own invoices (BR-BIL-05). Reject FEL-G20 |
| R-03 | Health inference from vendor passes, health camps, nurse visits, pharmacy deliveries | Boundary principle §3; T06 | Neutral pass category; no reason or free text; short retention; health camp = hall booking only; no "services used" analytics |
| R-04 | Children's data in classes, camps, crèche, swimming | DPDP; CH-01..CH-13; CAP-03 | Guardian-only enrolment; dependents without contact; rosters never pushed to vendors; no tracking; child-facing vendor features gated on CAP-03 and counsel (as 1b minors' hostels) |
| R-05 | Mess diet data reveals religion or health | Boundary; minimal data | Diet is a plan code chosen by the resident, not a person attribute; counts only in imports |
| R-06 | Marketing to residents (vendor promos, financial products, HFSS food near schools) | VB-10; BR-COM-05 opt-out; IRDAI, SEBI, FSSAI | Property-authored notices only; "sponsored" flag; blocked categories; children never recipients of non-transactional content |
| R-07 | "Block Swiggy/Zomato or the maid for defaulters" requests (seen in practice, legally contested) | BR-BKG-06 defaulter block covers **amenity bookings** only; essential-services blocking is not in the BRD | Do not generalise the defaulter block to gate or vendor access. Record as out of scope. See [Trak.in](https://trak.in/stories/gurgaon-society-bans-zomato-swiggy-for-defaulters/) and [CourtKutchehry legal note](https://courtkutchehry.com/blog/gurgaon-housing-society-zomato-swiggy-ban-legal-rights) |
| R-08 | Vendor parties leak across tenants (one caterer serves many societies) | NN3 tenant isolation | Vendor party is **tenant-scoped**. The same caterer is a separate record per tenant; no global vendor profile or cross-tenant ratings (cf. HOSL R11) |
| R-09 | Sequential invoice numbers on vendor invoices used as identifiers | NN8 | Unchanged; vendor invoices are ordinary invoices with UUID routes |
| R-10 | Hard-coded panel policies or revenue-share formulas per facility type | NN12 configuration is data | Panel policy, levy, share basis, caps as stored settings with defaults |
| R-11 | Cross-context writes (booking with vendor levy posting into Receivables) | NN11 no dual writes | Same as paid-booking saga (ADR-0006): Bookings emits, Receivables posts via outbox; vendor registry read via published query |
| R-12 | Liability for vendor misconduct ("PropSquare-verified tutor") | Trust and legal exposure | Wording is "attestation recorded by <property> on <date>". PropSquare never verifies; no public ratings |
| R-13 | Scope creep into a marketplace | NN1 BRD-driven; BRD §3 out-of-scope | This study is input to the BRD revision only |

---

## 10. Open questions

| ID | Question | Owner | Blocks |
|---|---|---|---|
| D-FEL-1 | Does PropSquare stay **"vendors as payers of the property"** only, or ever facilitate vendor-to-consumer transactions? This report recommends the former. | Owner | Whole track scope; §6.4, §6.6 exposure |
| OQ-FEL-01 | Is the vendor registry its own small context pulled forward from R2, or part of `maintenance` (VX-15)? | Architect + owner | FEL-G01 sequencing |
| OQ-FEL-02 | Vendor as billable party: organisation party under CAP-04 (W2), or an interim "vendor account" in W1? | Architect | FEL-G02, wedge timing |
| OQ-FEL-03 | Revenue-share bases to support first: % of declared turnover with MG; per-head per session; per visit (aggregators)? | Product (discovery) | FEL-G03 |
| OQ-FEL-04 | Default cap on vendor share of prime-time amenity slots; who may override (committee approval)? | Product | FEL-G07 |
| OQ-FEL-05 | For children's classes run by vendors in clubhouses, does the **property** (RWA or club) become an "institution in regular contact with children" under POCSO Rules 2020 for police-verification duties? | Counsel (LG-04 bundle) | FEL-G15, attestation design |
| OQ-FEL-06 | Should a property-issued prepaid balance for its own café (property as supplier) ever be supported, given the closed-system PPI exemption? Recommendation: no. | Owner + counsel | FEL-G20 |
| OQ-FEL-07 | GST on outside-caterer levies, kitchen-use fees, panel fees, stall fees and sponsorships charged by RWAs and clubs (incl. the mutuality question for clubs) | CA (LG-05 bundle) | Charge-head defaults in templates |
| OQ-FEL-08 | Retention for vendor compliance documents and attestations (police verification copies especially) | Counsel | FEL-G01, FEL-G14 |
| OQ-FEL-09 | Is a property-curated external-vendor directory (no transactions) outside the E-Commerce Rules? Does a listing fee change that? | Counsel | FEL-G18 |
| OQ-FEL-10 | Mess rebate rules: minimum leave days, cap, proration basis. Configurable defaults per property, with sources from university and hostel practice | Product + CA | FEL-G11 (with HED-G14) |
| OQ-FEL-11 | Event-vendor panels: should panel exclusivity be visible to bookers before they book (consumer fairness), and is a "panel-only" rule ever compelled in RES (association bye-laws)? | Product + counsel | FEL-G10 |
| OQ-FEL-12 | Senior-living and elder-care estates: is any care-service scheduling in scope, or is it F4 as the boundary implies? | Owner | Senior-living segment (earlier study §5.5) |

---

## 11. Sources

Repository (read-only):
- `CLAUDE.md`
- `docs/brd/PropSquare-BRD-v0.0.2.extracted.txt`: §3 roadmap and out-of-scope list, AMN-01..12, BKG-01..16,
  MEM-10/11/12, COM-01..14, BR-COM rules, PAY-08, Q-08, Q-13
- `docs/research/vertical-expansion/01-consolidated-report.md`: §3 boundary, §4, §6 CAP-01..18
- `docs/research/vertical-expansion/03-cross-functional-review.md`
- `docs/research/vertical-expansion/artifacts/security-privacy-model.md`: T05, T06, CH-01..CH-13, VB-05, VB-10
- `docs/research/vertical-expansion/artifacts/adr-drafts/README.md`: VX-04, VX-05, VX-06, VX-12, VX-14, VX-15,
  VX-16
- `docs/research/vertical-expansion/tracks/E-higher-education.md` (§3.3 mess, HED-G14) and
  `tracks/A-platform-baseline.md` (H5, H15, H18–H20)
- Code:
  - `packages/domain/bookings/src/pricing.ts`, `packages/domain/bookings/src/amenity.ts`
  - `packages/domain/communications/src/categories.ts`, `packages/domain/communications/src/recipient.ts`
  - `infra/db/migrations/0022_bookings.sql`, `0033_receivables_plans.sql`,
    `0104_bookings_booking_payment_staff.sql`

External (accessed 2026-12-13; secondary unless marked primary):
- FSSAI, Order dated 13 March 2026, revised turnover threshold (primary, snippet) — https://www.fssai.gov.in/upload/advisories/2026/03/69b4054bb6cd6Order%20dated%2013thMarch2026_Revised%20Turnover%20threshold.pdf
- Chambers, "FSSAI raises turnover limits for food business registration and licensing" — https://chambers.com/articles/fssai-raises-turnover-limits-for-food-business-registration-and-licensing
- JustStart, "FSSAI Compliance for Home Bakers and Tiffin Services" — https://juststart.co.in/blog/fssai-compliance-for-home-bakers-and-tiffin-services/
- FSSAI press release, 9 Sep 2020, school children food regulations (primary) — https://www.fssai.gov.in/upload/press_release/2020/09/5f589b491bc77Press_Release_Points_Food_School_09_09_2020.pdf
- Careers360, "10-point charter to banish junk food from schools" — https://news.careers360.com/10-point-charter-banish-junk-food-from-schools/amp
- ClearTax, "Impact of GST on food services and restaurant business" — https://cleartax.in/s/impact-gst-food-services-restaurant-business
- Taxscan, "Catering services in canteen/mess/office attract 5% GST" — https://www.taxscan.in/catering-services-canteen-mess-offce-attract-5-gst/26517/
- BCAS copy, Notification No. 15/2025-Central Tax (Rate) — https://bcasonline.org/wp-content/uploads/2025/09/No.15-2025-Central-Tax-Rate.pdf
- Motilal Oswal, "GST on food items and restaurants" — https://www.motilaloswal.com/personal-finance/tax/gst-on-food-items-and-restaurants-rules-and-rates
- GST Council, Circular 85/04/2019 — https://gstcouncil.gov.in/sites/default/files/2024-06/circular-cgst-85.pdf
- Business Standard, "Centre notifies new POCSO rules" — https://www.business-standard.com/article/pti-stories/centre-notifies-new-pocso-rules-making-law-for-sexual-offences-against-children-more-stringent-120031300398_1.html
- Ministry of Education, Guidelines for Regulation of Coaching Centre 2024 (primary) — https://education.gov.in/sites/upload_files/mhrd/files/document-reports/Guideliens_Coaching_Centres_en.pdf
- Lok Sabha answer on coaching guidelines (primary) — https://eparlib.sansad.in/bitstream/123456789/2980286/1/AU48_BF3Oei.pdf
- Mondaq, "National Guidelines on Establishment and Operation of Crèches under Maternity Benefit Legislation" — https://www.mondaq.com/india/Employment-and-HR/768260/National-Guidelines-On-Establishment-And-Operation-Of-Crches-Under-Maternity-Benefit-Legislation
- UGC copy, National Minimum Guidelines for crèches — https://www.ugc.gov.in/pdfnews/8502812_National-Minimum-Guidelines-Act-2017.pdf
- DSCI, "FAQs on Children and PwD personal data" — https://www.dsci.in/files/content/documents/2025/FAQs-on-Children-and-PwD-personal-data.pdf
- Storyboard18, "DPDP Rules carve out key exemptions for healthcare providers, schools and childcare services" — https://www.storyboard18.com/digital/dpdp-rules-carve-out-key-exemptions-for-healthcare-providers-schools-and-childcare-services-processing-childrens-data-84208.htm
- RBI, Master Directions on Prepaid Payment Instruments (primary) — https://www.rbi.org.in/Scripts/BS_ViewMasDirections.aspx?id=12156
- RBI, Regulation of Payment Aggregators Directions 2025 (primary) — https://rbi.org.in/Scripts/BS_ViewMasterDirections.aspx?Id=12896
- Khaitan & Co, ERGO on PA Master Directions (Oct 2025) — https://www.khaitanco.com/sites/default/files/2025-10/ERGO%20-%20PA%20Master%20Directions%20-%203%20Oct%202025.pdf
- Razorpay, Route documentation — https://razorpay.com/docs/payments/route/
- IRDAI (Insurance Advertisements and Disclosure) Regulations 2021, DFS copy (primary) — https://financialservices.gov.in/beta/sites/default/files/2022-12/70.%20IRDAI%20Insurance%20Advertisements%20and%20Disclosure%20Regulations%202021_0.pdf
- Upstox, "IRDAI bars insurers from advertising unit-linked policies as investment products" — https://upstox.com/news/personal-finance/latest-updates/irdai-bars-insurers-from-advertising-unit-linked-policies-as-investment-products-issues-advertising-rules/article-96633
- Khaitan & Co, "Finfluencers in the crosshairs: SEBI's regulatory clampdown" — https://khaitanco.com/thought-leaderships/Finfluencers_In_The_Crosshairs_SEBIs_Regulatory_Clampdown
- exchange4media, "ASCI's new rule: finfluencers can offer investment advice only if registered with SEBI" — https://www.exchange4media.com/advertising-news/asci-new-rules-finfluencers-can-now-offer-investment-advice-only-if-registered-with-sebi-129252.html
- Social Samosa, "ASCI's guidelines for health and financial influencers" — https://www.socialsamosa.com/2023/08/ascis-guidelines-health-financial-influencers/
- Khaitan & Co, "Stricter Regulations on E-Commerce – The Consumer Protection (E-Commerce) Rules, 2020" — https://khaitanco.com/sites/default/files/2020-08/Stricter%20Regulations%20on%20E-Commerce%20%E2%80%93%20The%20Consumer%20Protection%20(E-Commerce)%20Rules,%202020.pdf
- PRS, "Draft amendments to the Consumer Protection (E-Commerce) Rules, 2020" — https://prsindia.org/billtrack/draft-amendments-to-the-consumer-protection-e-commerce-rules-2020
- MoHFW/Board of Governors, Telemedicine Practice Guidelines 2020 (primary) — https://covid19dashboard.mohfw.gov.in/pdf/Telemedicine.pdf
- Scroll, "Health ministry releases draft rules to regulate online sale of medicines" — https://scroll.in/latest/893030/health-ministry-releases-draft-rules-to-regulate-online-sale-of-medicines
- Medical Dialogues, "Draft rules set to regulate online sale of addictive painkillers, psychotropic drugs" — https://medicaldialogues.in/amp/news/industry/pharma/draft-rules-set-to-regulate-online-sale-of-addictive-painkillers-psychotropic-drugs-govt-153286
- Trak.in, "Gurgaon society bans Zomato, Swiggy for defaulters" — https://trak.in/stories/gurgaon-society-bans-zomato-swiggy-for-defaulters/
- CourtKutchehry, Gurgaon society delivery ban legal rights — https://courtkutchehry.com/blog/gurgaon-housing-society-zomato-swiggy-ban-legal-rights
- ThePrint, "Security guards vs delivery agents" — https://theprint.in/india/security-guards-vs-delivery-agents-its-a-new-source-of-tension-across-delhi-ncr-societies/3049348/
- Entrepreneur, MyGate partners with e-commerce platforms — https://entrepreneur.com/en-in/news-and-trends/coronavirus-mygate-partners-with-leading-e-commerce-setups/348135
- MyGate blog, "Local services" — https://mygate.com/blog/feature-in-focus/local-services/
- NoBrokerHood blog, maid service — https://www.nobrokerhood.com/blog/looking-for-a-house-help-nobrokerhoods-maid-service-will-lessen-the-burden-for-you/
- NoBroker blog, home service app — https://www.nobroker.in/blog/home-service-app/
- Urban Company, 12-point partner earnings programme — https://www.urbancompany.com/blog/urban-company-announces-12-point-program-to-improve-partner-earnings-and-livelihood
- Free Press Journal, "Urban Company cuts commission to 25% from 30%" — https://www.freepressjournal.in/amp/business/urban-company-cuts-commission-to-25-from-30-after-workers-protest
- cult.fit business, cult pass franchise — https://business.cult.fit/franchise/cult-pass
- GrowthX, "Cultfit business model" — https://growthx.club/blog/cultfit-business-model
- Deccan Gymkhana, terrace party hall — https://deccangymkhana.co.in/our-facilities/terrace-party-hall/
- WedMeGood, Catholic Gymkhana listing — https://wedmegood.com/wedding-venues/Catholic-Gymkhana-Charni-Road-471808
- IICC, vendors and service providers empanelment — https://iiccentre.com/tender/vendors-services-provider.pdf

Not verified in this track (flagged for follow-up): home sample-collection practices of lab chains (Tata 1mg,
Apollo, Practo); actual room-rental and revenue-share rates in Indian societies and clubs; the current status of
the 2021 e-commerce rule amendments; the exact Gazette title and clauses of the 2020 school food regulations; and
DPDP Fourth Schedule wording.
