# Track B — Daily-living and doorstep services

2026-12-13 · research track · service-vendor ecosystem study

> **Status: descriptive, non-binding research.** Nothing here creates a requirement, ruling or decision. Binding sources
> are BRD §7 > owner rulings (ADRs, `docs/OPEN_QUESTIONS.md`) > the rest of the BRD > CLAUDE.md. The BRD lists
> "Marketplace for third-party home services" as **out of scope for MVP** (BRD §3, line 210) and puts visitor
> management and the staff and vendor directory in **R2**, vendor contracts and access-control integrations in
> **R3** (BRD lines 187–196, 1253–1254). No code is proposed for MVP. Market facts below come mostly from company
> pages and press; they are directional and flagged where weak.

## Contents

1. [Scope and one-paragraph verdict](#0-scope-and-verdict)
2. [Taxonomy](#1-taxonomy)
3. [Jobs-to-be-done by actor](#2-jobs-to-be-done-by-actor)
4. [Engagement models](#3-engagement-models)
5. [Fit matrix against PropSquare capabilities](#4-fit-matrix)
6. [Gap register DLS-G01..](#5-gap-register)
7. [Regulatory and compliance impacts](#6-regulatory-and-compliance-impacts)
8. [Integration map](#7-integration-map)
9. [Business and monetisation models; competitors](#8-business-and-monetisation)
10. [Risks against CLAUDE.md non-negotiables](#9-risks-against-non-negotiables)
11. [Open questions for business](#10-open-questions-for-business)
12. [Sources](#sources)

---

## 0. Scope and verdict

**Scope.** Every recurring or on-demand service that reaches a household or member at its door, or sets up inside the
premises, to support daily living: subscriptions (milk, newspapers, water), quick-commerce and e-commerce deliveries,
domestic workers, vehicle cleaning, laundry, waste and recycling, pet care, food, repairs and small trades. Facility
types: residential communities, high-rises and villas (MVP), clubs and gyms (MVP), commercial buildings and malls
(R1), and the earlier-study verticals (student/PG housing, institutional and staff housing, hospital campus estate,
schools, universities).

**Verdict.** PropSquare should **not** sell, order, schedule or settle any of these services. Indian incumbents
(MyGate, NoBrokerHood, ADDA) already compete on **gate access, daily-help attendance and parcel handling**, and they
fund it with advertising and services commerce. The value PropSquare can add, and the only part that is "place"
work under the earlier study's boundary principle (vertical-expansion `01-consolidated-report.md` §3), is:

1. **Who may enter, when, to which unit**: a property-scoped **access-pass registry** for domestic workers, vendor
   workers and delivery partners (multi-household, consented, short retention). This is the BRD R2 "visitor
   management, staff and vendor directory" scope, and maps to the proposed `visitors` context.
2. **Mailroom**: parcel intake, OTP or code handover, returns, locker hand-off. Same context.
3. **The property's own money from vendors**: licence fees for kiosks, laundry stores, car-cleaning concessions,
   weekly-haat stalls, all billed through existing Receivables to the vendor as a billable party. This is a
   Receivables extension, never a payment path between household and vendor.

Everything else (ordering milk, booking a maid, paying a cook's salary, police verification itself, lockers) is
**F4: integrate a partner or leave it out**. Household-to-worker and household-to-vendor money must never pass through
PropSquare (NN 9, Q-13, RBI Payment Aggregator Master Direction 2025).

---

## 1. Taxonomy

Legend. **Req**: R = effectively required for the facility to run; C = common, optional to the household but the
property must manage access; O = optional convenience. **Freq**: D daily, W weekly, M monthly, OD on demand, S seasonal.
**Facilities**: RES residential/high-rise/villa, CLB club/gym, COM commercial/mall, PG student/PG/co-living,
INS institutional/staff housing (incl. hospital estate quarters), SCH school, UNI university/hostel.
**Pays**: H→V household pays vendor directly; H→A household pays aggregator app; P→V property pays vendor (cost of
services, recovered through maintenance fees); V→P vendor pays property (licence, rent, revenue share).
**Access**: G gate, L lift (often service lift by RWA rule), PK parking, SP space on premises, U unit door.

### 1.1 Subscriptions and daily essentials

| # | Type | Sub-types | Req | Freq | Facilities | Actors who use it | Who pays whom | Access needs |
|---|---|---|---|---|---|---|---|---|
| T01 | Milk and dairy | Local milkman (loose/pouch), dairy co-op (Amul, Nandini, Aavin, Mother Dairy), D2C subscription (Country Delight, Akshayakalpa), aggregator subscription (BB Daily, Milkbasket) | C | D (05:00–07:30) | RES, INS, PG (mess), UNI (mess) | Household; mess contractor | H→V (monthly cash/UPI) or H→A (prepaid wallet) | G before security shift change, L, U (bag on door hook); batch entry of one rider for 50–300 flats |
| T02 | Newspapers and magazines | Hawker route, agency | O | D | RES, CLB (reading room), COM (lobby), SCH, UNI | Household; property for lobby copies | H→V monthly; P→V for common copies | G, L or drop at tower lobby |
| T03 | Drinking water | 20-litre can supplier, tanker (property-level), RO/water purifier AMC | C (cans), R (tanker for property when supply short) | D / W / OD | RES, PG, INS, SCH, COM | Household; property (tanker, common RO) | H→V cans; P→V tanker (property cost) | G, L (heavy load, service lift), PK (tanker bay) |
| T04 | LPG cylinder | Oil-company distributor (IOCL/BPCL/HPCL), piped gas (PNG) meter reading | C | M / OD | RES, PG, INS | Household | H→distributor (online or cash on delivery) | G, L (safety rule: cylinders in service lift), U |
| T05 | Groceries and quick-commerce | Blinkit, Zepto, Swiggy Instamart, Flipkart Minutes, BigBasket, JioMart, local kirana delivery | O (high volume) | OD (many per day per tower) | RES, PG, INS, UNI, COM (offices) | Household, students, office staff | H→A | G (pre-approval or auto-approval by platform), L, U; time-critical |
| T06 | Bakery, eggs, meat, fish | Local shop delivery, D2C (Licious, FreshToHome) | O | OD / W | RES, INS | Household | H→V or H→A | G, L, U |
| T07 | Fruit and vegetables | Push-cart hawker at gate, door-to-door vendor, weekly mandi/haat inside the society, farmer-producer organisation (FPO) market, app (Kisankonnect-type) | C | D (hawker), W (haat) | RES, INS, UNI (staff colonies) | Household | H→V cash/UPI; V→P stall fee for haat | G; SP (haat in parking or courtyard, 10–15 stalls of ~100–150 sq ft); waste clean-up |
| T08 | Flowers and pooja items | Daily flower subscription (garland on door), festival vendors | O | D / S | RES | Household | H→V or H→A | G, L, U (before dawn) |
| T09 | Tiffin and meal services | Home-cook tiffin, dabba service, cloud-kitchen subscription, PG/hostel mess (contractor) | O (R for PG/UNI mess) | D | RES, PG, UNI, COM | Household, students, office staff; property (mess contract) | H→V; P→V (mess contract recovered via fee); V→P (canteen licence) | G, L; SP (mess or canteen); FSSAI |

### 1.2 Deliveries and mailroom

| # | Type | Sub-types | Req | Freq | Facilities | Actors | Who pays whom | Access needs |
|---|---|---|---|---|---|---|---|---|
| T10 | E-commerce parcels | Amazon, Flipkart, Meesho, Myntra, Ajio; courier (Blue Dart, DTDC, Delhivery, Ekart, India Post); food delivery (Swiggy, Zomato) | R (volume) | OD (tens to hundreds per tower per day) | All | Household, students, office tenants, hospital staff | H→A (already paid or COD) | G; L or gate-drop; U; mailroom shelf; signature/OTP |
| T11 | Returns and reverse pickup | Return to e-commerce, exchange | C | OD | All | Household | n/a (platform) | G; pickup window; package left at desk |
| T12 | Mailroom and smart lockers | Front-desk parcel room, smart locker (Smartbox/QikPod-type, India Post-C-DAC pilot), cold locker for groceries | O (property choice) | D | RES high-rise, PG, UNI, COM, INS | Front desk, household | P→V locker lease or V→P revenue share; free to household | SP (locker bank, power, network) |
| T13 | Document and post | India Post, registered post, legal notices | R | W | All | Household, management office | n/a | Front desk acknowledgement |

### 1.3 Domestic workers (household employees)

| # | Type | Sub-types | Req | Freq | Facilities | Actors | Who pays whom | Access needs |
|---|---|---|---|---|---|---|---|---|
| T14 | Part-time maid | Sweeping/mopping, dishes, multi-household (3–8 flats/day) | C | D | RES, INS, PG (operator-employed) | Household | H→worker (monthly cash/UPI, advances) | G with identity check, L (service lift rule), U; attendance |
| T15 | Cook | Part-time, live-in | C | D | RES, INS | Household | H→worker | G, U |
| T16 | Nanny / baby-sitter / japa (post-natal care) | Agency-placed, freelance | O | D | RES | Household | H→worker or H→agency | G, U; child-safety sensitivity |
| T17 | Elder-care attendant / home nurse | Agency (home-health), freelance | O | D / live-in | RES, INS | Household | H→agency or H→worker | G, U; may be live-in (resident-like) |
| T18 | Driver | Personal, shared | O | D | RES, INS | Household | H→worker | G, PK (car access, keys) |
| T19 | Gardener | Villa private garden; property common garden is facility staff | O (villa) | W / D | RES villa | Household; property | H→worker; P→vendor for common | G, garden access |
| T20 | Live-in help | Full-time, resides in unit | O | continuous | RES, INS | Household | H→worker | Resident-like pass; police verification with address |
| T21 | On-demand instant help | Snabbit, Urban Company InstaHelp, Pronto (10–15 min, hourly); Bookmybai-type placement | O (growing) | OD | RES (top 10–15 cities) | Household | H→A | G at short notice; worker changes each visit |

### 1.4 Vehicle, laundry and personal services

| # | Type | Sub-types | Req | Freq | Facilities | Actors | Who pays whom | Access needs |
|---|---|---|---|---|---|---|---|---|
| T22 | Car and bike cleaning | Daily dusting by local cleaner, subscription startups (GOETC, Glint-type ~₹500–700/month), waterless wash, weekly wash | C | D / alternate day | RES, INS, COM (office parking) | Household, office tenant | H→V monthly or H→A; sometimes V→P concession fee | PK at 05:00–08:00, water point, keys sometimes; slot-level parking access |
| T23 | Laundry, dry-cleaning, ironing | Istriwala (press stall at gate or in basement), laundry app pickup, franchise store in society (UClean-type, 200–250 sq ft) | C | D / W | RES, PG, UNI, INS, CLB (towels: property) | Household, students; club (property cost) | H→V; V→P stall/space licence | G, L, U; SP (ironing kiosk, store) |
| T24 | Pet care | Dog walker (daily, multi-household), groomer (mobile van), vet visit, pet sitter | O | D / M | RES | Household | H→V or H→A | G, L (pet-lift rules), common areas (pet rules) |
| T25 | Tailor, cobbler, shoe/bag repair, key-maker, knife sharpener | Periodic visiting trades, kiosk | O | W / OD | RES, UNI, COM | Household | H→V | G; SP (small kiosk) |
| T26 | Beauty and wellness at home | Salon at home, massage (Urban Company, YesMadam) | O | OD | RES | Household | H→A | G, U |
| T27 | Tutors and coaches at home | Home tuition, yoga trainer, music teacher | O | W | RES | Household | H→V | G, U; sometimes uses clubhouse (Bookings) |

### 1.5 Waste, recycling and environment

| # | Type | Sub-types | Req | Freq | Facilities | Actors | Who pays whom | Access needs |
|---|---|---|---|---|---|---|---|---|
| T28 | Door-to-door garbage collection | Housekeeping staff (property), municipal/contracted collector | R | D | All | Property; household | P→V (property cost); municipal user fee | Service lift, collection point |
| T29 | Segregated waste and on-site composting | Wet-waste composter (OWC), compost vendor AMC, SWM 2026 bulk-generator processing or certificate | R (bulk generator) | D / M | RES large, COM, UNI, INS, SCH | Property, association | P→V | SP (composter area), records |
| T30 | Dry-waste recycling / kabadiwala | Scrap dealer buying paper, metal, plastic; app-based scrap pickup | O | W / M | RES, COM, UNI | Household; property (common scrap) | V→H (vendor pays household) | G, L |
| T31 | E-waste | Registered recycler drive, producer take-back | O | S | All | Household, property | Varies; often free | Collection drive space |
| T32 | Sanitary and special-care waste | Sanitary pad incineration, hazardous household waste | R (SWM 2026 stream) | D / W | All | Property | P→V | Separate bin, vendor pickup |

### 1.6 Domestic repair-type services (boundary note)

Plumber, electrician, carpenter, appliance repair, pest control and deep cleaning **inside a unit** are covered by
the home-services track, not here. They appear in this track only as **gate entries** (an approved one-off visitor
with a trade code). Common-area repairs are maintenance-context work (earlier study CAP-16).

### 1.7 How facility type changes the picture

| Facility | What differs |
|---|---|
| Residential (MVP) | Full list. Domestic help and deliveries dominate gate traffic. RWA rules on lifts and timings are frequent friction (Delhi-NCR lift and delivery-limit notices reported in the press). |
| Clubs and gyms (MVP) | Few household services. Relevant: towel laundry (property cost), café/juice-bar licence (V→P), personal trainers as vendor workers needing passes. |
| Commercial and malls (R1) | Deliveries to offices (mailroom per floor or central), courier, food delivery to office staff, car cleaning in basement, ironing and cobbler kiosks, water cans. Tenants (companies) not households are the "consumer". |
| Student / PG housing | Operator often provides laundry, mess, housekeeping (P→V); quick-commerce and food deliveries very high at night; returns; lockers attractive. Residents are adults; guardians may want delivery visibility (careful: privacy). |
| Institutional / staff housing (incl. hospital estate) | Similar to residential; employer runs estate; vendor passes tied to estate security; shift-time deliveries. |
| Schools | Very little: canteen licence (FSSAI), uniform/book vendor kiosks seasonal, water, waste. Pick-up/drop is the visitors track, not here. |
| Universities | Campus shops, laundry, mess, courier room, e-waste and composting at bulk-generator scale; hostel deliveries; vendor licences billed to outlets (earlier study CAP-06/CAP-11). |

---

## 2. Jobs-to-be-done by actor

| Actor | Jobs | Today's pain (India) |
|---|---|---|
| **Consumer / household** | Let my maid/cook/driver in without being called each day; know when she arrived and left; share a trusted worker with neighbours; pre-approve a delivery so the guard does not call; collect parcels safely if I am out; return a parcel; find a vetted local cleaner, laundry, milkman; not be overwhelmed by ads; keep my worker's data private | Intercom calls at 06:00; lost parcels; workers turned away when the app is down; ads in society apps (MyGate is ad-funded) |
| **Domestic worker / vendor worker** | Get through the gate fast; one identity for all the flats I serve; not lose a day's pay when a resident forgets to approve; not have my face/biometrics kept forever; use the service lift without humiliation; proof of attendance in a wage dispute | Repeated ID collection by each society; biometrics without consent (DPDP commentary); lift segregation rules reported in Delhi-NCR |
| **Vendor business** (dairy, laundry franchise, car-cleaning firm, locker operator) | Route access at fixed hours for many riders; one agreement with the property; a kiosk or stall space; a list of interested households (consent-based); predictable licence fee and invoice | Each RWA sets its own rules; no formal licence; cash "donations" to guards; data-sharing grey zone |
| **Front desk / security** | One screen: who is expected, who is a registered worker, which flats they serve; log in/out in seconds with poor network; parcel intake, shelf location, handover with OTP; night rules; blacklist (with due process) | Paper registers; multiple apps (society app + delivery app + locker app); disputes over lost parcels |
| **Property manager / facility manager** | Set rules per property (timings, lift use, delivery-to-gate vs to-door, worker registration needed); see gate volume; bill vendor licences; manage compost and waste vendors; evidence for SWM returns | Rules are WhatsApp messages; licence fees in cash without receipts |
| **Association / committee** | Approve vendors who may set up stalls; decide policy on deliveries and workers (bye-laws); revenue from kiosks to reduce maintenance; avoid liability for worker misconduct and for data misuse | Resident disputes over bans; no record of decisions; DPDP exposure as data fiduciary |

---

## 3. Engagement models

| Model | What PropSquare does | Money flow | Where it fits |
|---|---|---|---|
| E1 **Directory** | Lists vendors the property knows (name, trade, contact, verified-by-property flag). No ratings in v1 (defamation and moderation cost) | none | R2 "staff and vendor directory" |
| E2 **Approved vendor (property-sanctioned)** | Property admits a vendor business to operate on premises; vendor workers get passes; access windows | none, or V→P licence (E6) | `visitors` + licence in Receivables |
| E3 **Gate pass and attendance** | Registered worker/vendor pass; household links; check-in/out events; notifications to linked households | none | `visitors` (R2 visitor management) |
| E4 **Booking** | Vendor or household books a space/slot (haat stall, car-wash bay, laundry kiosk slot) | V→P or H→P fee via Bookings + Receivables | Bookings (needs non-member booker, CAP-12) |
| E5 **Subscription or order** | Household orders milk/laundry inside PropSquare | H→V through PropSquare | **Out of scope**: marketplace (BRD §3) |
| E6 **Space licence to vendor** | Licence agreement, monthly licence fee or stall fee, deposit, GST invoice, receipts | V→P via property's collecting entity | Receivables (needs organisation as billable party, CAP-04; leasing CAP-11 for long licences) |
| E7 **Marketplace payment** | PropSquare checkout for third-party services, splits to vendor | H→PropSquare→V | **Never**: collects third-party funds; RBI PA authorisation; Q-13 |
| E8 **Commission / referral** | Property or PropSquare earns a fee for routing households to a vendor/aggregator (link-out) | Aggregator → PropSquare or property, off-platform contract | Business option only; conflicts with neutral gate role (see §8) |

**Recommended per type**

| Type(s) | Recommended model | Why |
|---|---|---|
| T14–T21 domestic workers | **E3** (+E1 optional) | The property's job is access; employment and wages stay between household and worker. Instant-help apps (T21) get **E3 via integration**: aggregator pushes a short-lived pass request, household confirms |
| T10–T13 deliveries | **E3 + mailroom** (+ locker integration F4) | Highest daily volume; gate efficiency is the property's problem |
| T01–T09 subscriptions | **E2 + E3** (route pass for vendor riders); ordering stays in the vendor's app | Ordering is a crowded consumer market (BB Daily, Country Delight); access is ours |
| T07 haat, T23 laundry kiosk, T22 car-wash concession, T25 kiosks, T09 canteen | **E6 (+E4 for stall days)** | The property earns money; Receivables already posts invoices and gapless receipts |
| T28–T32 waste | **P→V vendor of the property**: maintenance/compliance contexts (earlier study CAP-16), with a waste log for SWM 2026 returns | It is a property obligation, not a household service |
| T22–T27 optional personal services | **E1** at most, plus E3 for entry | Low value to build; aggregator apps own discovery |

---

## 4. Fit matrix

Verdicts: **F0** fits as-is · **F1** configuration · **F2** extend existing context · **F3** new context (includes the
earlier study's *proposed* `visitors`, `maintenance`, `compliance`, `integrations`, which do not exist yet) ·
**F4** integrate a partner or out of scope.

Evidence is from branch `i7-communications` (checked 2026-12-13).

| Capability needed | Existing / proposed home | Verdict | Evidence |
|---|---|---|---|
| Record a household's worker as a *person* (not an occupant) | residency has member + occupancy with `type IN ('owner','tenant_occupant','family','lessee')` | F3 (`visitors`) — **do not** add a worker occupancy type | `infra/db/migrations/0011_residency.sql:43`. Workers are not occupants; adding them to residency would give them BR-ACC-02 visibility and fee-plan exposure |
| Worker linked to many households, possibly in many properties of the same tenant | none | F3 `visitors` (pass holder + household links) | Cross-property within a tenant is allowed; cross-tenant identity must not be (§9) |
| Gate check-in/out, attendance events, pre-approved deliveries | proposed `visitors` (`visitors.pass.{issued,checked_in,checked_out,expired,revoked}.v1`) | F3 | vertical-expansion `artifacts/context-map.md:56` |
| Notify linked households of check-in, parcel arrival | communications (I7) templates, rules, preferences, push R1 (COM-10), SMS R1 (COM-11) | F2 (new notification types + consumer of `visitors.*` events) | `0113`–`0125` communications migrations; notification types are data (`0120_tenancy_notification_types.sql`) |
| Property rules: delivery to gate vs door, worker hours, lift rule text, registration required | tenancy settings (configuration is data, NN 12) | F1 once `visitors` exists | tenancy `property_setting` pattern |
| Parcel log, shelf, OTP handover, returns | proposed `visitors` (mailroom aggregate) | F3 | none today |
| Smart locker hand-off | locker provider API | F4 via `integrations` | proposed `integrations` context, context-map line 57 |
| Police verification | State portals (Delhi CVR, Karnataka Seva Sindhu, Digital Police Portal) | F4: deep link + status code only, household or agency applies | no public APIs for third parties found |
| Background verification by agency (OnGrid/Veriffy-type) | partner | F4 | — |
| Vendor licence fee invoice and receipt | Receivables (charge head, ad-hoc invoice, gapless receipts) | F2: **billable party must be an organisation** | `billable_account` party is a unit or a member only: `0030_receivables_ledger.sql:14-16` (earlier study CAP-04) |
| Long licence (kiosk, laundry store): term, escalation, deposit | proposed `leasing` (CAP-11) or Receivables | F2/F3 | earlier study CAP-11 |
| Haat stall or car-wash bay booked by a vendor | Bookings | F2: booker must be a non-member party | `bookings.booking.member_id uuid NOT NULL`: `0022_bookings.sql:134` (earlier study CAP-12) |
| Vendor worker login (riders, laundry staff) | identity (global user) | F2: vendor-worker role with grant expiry, no consumer surface | earlier study CAP-14, threat T17, security model §9.5 |
| Waste vendor, composter AMC, SWM returns evidence | proposed `maintenance` + `compliance` | F3 | context-map lines 54–55 |
| Order milk / book maid / pay worker salary | — | **Out of scope** (marketplace, payroll; BRD §3) | BRD line 205–210 |
| Hardware: boom barriers, face terminals, RFID | BRD R3 access control | F4 (R3) | BRD line 2305 |
| Ratings and reviews of workers | — | Out of scope for now (defamation, DPDP, worker livelihood risk) | — |

---

## 5. Gap register

Severity: H/M/L for a residential property choosing a society-ops platform. Effort: S < 2 weeks, M 2–6, L 6–12,
XL > 12 engineer-weeks (rough, research-only).

| ID | Gap | Verdict | Sev | Effort | Roadmap overlap | Dependencies |
|---|---|---|---|---|---|---|
| DLS-G01 | **Pass-holder registry**: worker/vendor-worker person record (name, photo optional, trade code, masked ID ref, verification status code), not an occupant | F3 `visitors` | H | L | R2 staff and vendor directory, visitor mgmt | Boundary rule: no Aadhaar at rest (VB-09); retention class |
| DLS-G02 | **Household links**: one worker linked to many units, each link owned by a household, revocable by the household or the property; days/hours schedule per link | F3 | H | M | R2 | DLS-G01; residency published query for unit occupants |
| DLS-G03 | **Gate check-in/out and attendance events**: pass code / QR / guard lookup; offline-tolerant guard device; per-link attendance view for the household; worker can see her own log | F3 | H | L | R2; hardware R3 | Offline-first is out of MVP (BRD §3); needs a guard PWA mode with queueing — tension with "MVP requires connectivity" |
| DLS-G04 | **Delivery pre-approval and auto-approval**: household pre-approves a delivery (platform, window, count); property allows auto-approval per platform; leave-at-gate vs to-door | F3 | H | M | R2 visitor mgmt | DLS-G05 for parcel left at gate |
| DLS-G05 | **Mailroom**: parcel intake (carrier, size, shelf), notify, OTP/code handover, proxy collection by a household member, returns desk, ageing and escalation | F3 | H | M | none explicit in BRD (visitor mgmt adjacent) | communications notification types |
| DLS-G06 | **Locker integration**: deposit/collect events from locker provider; pass code delivery | F4 via `integrations` | M | M | R3 IoT / public API | CAP-15 integration platform; `ext.*` allowlist contract |
| DLS-G07 | **Aggregator pass requests** (Snabbit/InstaHelp/Pronto, quick-commerce): signed inbound request for a time-boxed pass for a named unit, confirmed by the household | F4 via `integrations` | M | M | R3 public API/webhooks | CAP-15; partner agreements |
| DLS-G08 | **Property access rules as data**: worker hours, delivery modes, lift rule notices, registration-required flags, max passes per unit | F1 on DLS-G01..05 | M | S | — | NN 12 |
| DLS-G09 | **Vendor as billable party** (organisation, GSTIN, place of supply) for licence fees and stall fees | F2 Receivables | H (for revenue) | M | earlier CAP-04, CAP-09 | Receivables foundation programme (W1/W2) |
| DLS-G10 | **Licence agreements** for kiosks, laundry store, car-wash concession, canteen: term, fee, escalation, deposit, renewal alerts; publishes schedules to Receivables | F2/F3 (`leasing`) | M | L | R1 Commercial/Mall; CAP-11 | DLS-G09 |
| DLS-G11 | **Stall/bay booking by a vendor** (weekly haat, car-wash bay, mobile groomer slot) | F2 Bookings | M | M | CAP-12 (non-member bookers) | DLS-G09 for billing |
| DLS-G12 | **Vendor business directory** (property-approved vendors, trades, contacts, documents such as FSSAI number, licence expiry) | F3 (`visitors` or `maintenance` vendor directory) | M | M | R2 vendor directory, R3 vendor contracts | compliance expiry alerts (CAP-16) |
| DLS-G13 | **Vendor-worker login** (vendor supervisor manages own riders' passes) with grant expiry, multi-property within a tenant, MFA when multi-tenant | F2 identity | M | M | IAM-11 (R2), CAP-14 | Threat T17 mitigations |
| DLS-G14 | **Verification status tracking**: police verification and BGV recorded as status + date + issuing authority code; document upload optional and short-retention; no certificate number at rest unless counsel agrees | F3 + F4 | M | S | — | DPDP counsel brief (LG-04) |
| DLS-G15 | **Worker data consent and retention**: notice in the worker's language, purpose limitation (entry and attendance only), deletion on de-link + N days, worker access to own data, no biometrics in v1 | F2 identity/audit + F3 | H | M | CAP-03 consent ledger | DPDP Rules 2025 timeline (May 2027) |
| DLS-G16 | **Restriction / blacklist with due process**: property can suspend a pass with reason code, review date, audit; no cross-property or cross-tenant sharing of blacklists | F3 | M | S | — | Legal review (defamation, livelihood) |
| DLS-G17 | **Waste and recycling log**: daily wet/dry/sanitary quantities, compost output, vendor pickups, SWM 2026 bulk-generator annual return evidence; e-waste handed to registered recycler | F3 `compliance`/`maintenance` | M (H for large societies, campuses) | M | CAP-16 | SWM 2026 thresholds per property |
| DLS-G18 | **Gate and delivery analytics**: volume by hour, by platform, by tower; worker attendance trends (aggregate only) | F2 reporting (read model of `visitors`) | L | S | RPT (I8) extension | `visitors.rpt_*` views |
| DLS-G19 | **Household-side worker ledger** (salary, advances, leave as notes, no money) | **Out of scope** (payroll; competitor feature) | L | — | — | Would invite PII and wage disputes; do not build |
| DLS-G20 | **Consumer ordering / subscriptions / marketplace checkout** | **Out of scope** (BRD §3; RBI PA) | — | — | — | — |
| DLS-G21 | **Service-lift and loading-bay reservation** for heavy deliveries (furniture, water cans in bulk, move-in) | F2 Bookings (resource kind) | L | S | CAP-12 | DLS-G11 |
| DLS-G22 | **Guard device constraints**: low-end Android, shared device, poor network, multilingual (Hindi + regional), large-button UI, voice prompts | F2 web/PWA | H (adoption) | M | R1 native apps, COM-14 multi-language (R2) | Offline queue conflicts with MVP connectivity assumption |

---

## 6. Regulatory and compliance impacts

| Area | What applies | Impact on PropSquare | Citation |
|---|---|---|---|
| Payment regulation | RBI Master Direction on Payment Aggregators (15 Sep 2025, updated Nov 2026) defines marketplace and merchant; non-banks facilitating payments for merchants need authorisation, with ₹15 crore → ₹25 crore net worth | Any household→vendor checkout or split payment puts PropSquare in PA territory. Keep to the property's own collecting entity (Q-13 own-merchant model). Vendor licence fees are payments **to the property**, which is fine. | [RBI Master Direction – PA](https://www.rbi.org.in/Scripts/NotificationUser.aspx?Id=12896&Mode=0); [RBI press release](https://www.rbi.org.in/scripts/BS_PressReleaseDisplay.aspx?prid=61218) |
| Data protection | DPDP Act 2023 and Rules 2025 (main obligations from May 2027 per earlier study §8). Commentary treats face/biometric data as needing heightened care and narrow purpose; RWA or management company is the data fiduciary, PropSquare a processor; consent as a condition of work is contested | Worker data: notice, purpose limitation, deletion on exit, no biometrics in v1, no marketing to workers. RWAs need a DPDP-ready configuration (consent text, retention) | [KS&K DPDP RWA guide](https://ksandk.com/data-protection-and-data-privacy/dpdp-act-rwa-compliance-guide/); [DPDPA FRT blog](https://www.dpdpa.com/blogs/facial_recognition_technology_frt_dpdpa_india.html); [IJIRL paper on residential surveillance and consent](https://ijirl.com/wp-content/uploads/2026/09/102.-INFRASTRUCTURAL-CONSENT-RESIDENTIAL-SURVEILLANCE-AND-THE-COHERENCE-OF-CONSENT-UNDER-THE-DPDPA-2023.pdf); [NoBrokerHood DPDP for society](https://www.nobrokerhood.com/blog/dpdp-act-for-society/) |
| Aadhaar | Aadhaar Act limits storage and use of Aadhaar numbers by non-authorised entities; earlier study VB-09 "no Aadhaar number at rest" | Masked reference and verification status only; reject 12-digit Aadhaar-shaped values in free text | vertical-expansion `artifacts/security-privacy-model.md` VB-09 |
| Police verification of domestic workers | State-run; Digital Police Portal for antecedent verification; Karnataka PVC for domestic servants via Seva Sindhu; Delhi CVR portal (domestic-help form partly offline). Some cities mandate it by police order; Delhi requires it for placement agencies' licences | PropSquare records status only; links to the state portal; never submits on behalf of household without a partner and consent | [Digital Police Portal](https://www.india.gov.in/digital-police-portal); [Delhi Police CVR manual](https://pcccvr.delhipolice.gov.in/ClientApp/documents/UserManual_CVR.pdf); [Karnataka PVC guide](https://www.aaptaxlaw.com/online/karnataka-police-domestic-help-servant-verification-online.html); [Millennium Post on Delhi agency licences](https://www.millenniumpost.in/delhi/police-verification-must-for-pvt-agencies-providing-domestic-helps-to-get-licence-527443); [Citizen Matters guide](https://citizenmatters.in/a-guide-to-background-checks-for-hiring-domestic-help-and-staff-in-gated-communities/) |
| Domestic worker welfare laws | Karnataka Domestic Workers (Social Security and Welfare) Bill 2025 (draft, Oct 2025): mandatory registration of workers, employers **and service providers**, 5% welfare cess, a tripartite board including RWAs and platforms. Tamil Nadu (2007) and Maharashtra (2008) welfare boards | If enacted, RWAs or platforms might be asked to report worker registrations. Do not build cess collection; at most export counts. Watch item for Karnataka launch | [The News Minute](https://www.thenewsminute.com/karnataka/karnataka-unveils-draft-law-to-safeguard-rights-of-domestic-workers-makes-registration-mandatory); [Explainer](https://www.thenewsminute.com/karnataka/explainer-karnataka-domestic-workers-draft-bill-and-why-unions-are-concerned); [Citizen Matters](https://citizenmatters.in/a-step-towards-dignity-karnatakas-draft-domestic-workers-bill-explained/); [Feminism in India](https://feminisminindia.com/2026/04/09/domestic-workers-and-the-law-that-still-wont-see-them/) |
| Gig and platform workers | Code on Social Security 2020 in force 21 Nov 2025; aggregators contribute up to 5% of amounts paid to workers (1–2% of turnover); Social Security (Central) Rules 2026 notified 8 May 2026 | If PropSquare ever routed paid jobs to workers it could be an "aggregator". Another reason to stay out of E5/E7 | [PIB backgrounder](https://pib.gov.in/PressReleasePage.aspx?PRID=2200767); [PIB](https://pib.gov.in/PressReleasePage.aspx?PRID=2198746); [Business Standard](https://www.business-standard.com/amp/industry/news/gig-workers-welfare-aggregators-turnover-contribution-125112101188_1.html); [LiveLaw](https://www.livelaw.in/articles/gig-platform-workers-code-on-social-security2020-543928) |
| Labour practice pressure on quick-commerce | Labour ministry asked Blinkit, Zepto, Instamart to drop "10-minute" promises (Jan 2026) | Gate friction becomes part of rider safety debates; fast, dignified gate flows are a positive story | [Entrepreneur India](https://india.entrepreneur.com/business-news/india-urges-quick-comm-platforms-to-drop-10-minute-delivery-deadline-for-gig-workers); [The Quint](https://www.thequint.com/jobs/10-minute-delivery-blinkit-swiggy-instamart-zepto-order-stop-promoting-what-changes-for-partners-latest-news) |
| RWA powers over entry and lifts | No national rule. Lift bans on delivery staff and delivery limits reported; RWA penalties require documented bye-laws; Maharashtra co-op residents can complain to the Deputy Registrar | Rules are property data (DLS-G08) with a bye-law reference field; PropSquare shows the rule, does not decide it | [ThePrint on guards vs delivery agents](https://theprint.in/india/security-guards-vs-delivery-agents-its-a-new-source-of-tension-across-delhi-ncr-societies/3049348/); [Madhyamam on lift ban](https://english.madhyamam.com/india/society-bars-zomatoswiggy-delivery-people-from-using-lifts-1100635); [Asianet on delivery limit](https://newsable.asianetnews.com/india/too-many-deliveries-delhi-society-s-notice-asking-to-hire-personal-security-guard-sparks-debate-gcw-sk1pkl); [ThePrint on RWA fines](https://theprint.in/feature/hung-clothes-on-your-balcony-thatll-be-rs-500-rwas-are-fining-everything-now/2889520); [Tribune: Chandigarh RWAs cannot block maids](https://www.tribuneindia.com/news/chandigarh/rwas-in-chandigarh-cant-block-entry-of-maids-delivery-boys-88626/amp) |
| Food vendors | FSSAI basic registration for petty food businesses (hawkers, temporary stalls; turnover ceiling revised by FSSAI order 13 Mar 2026); street vendors registered under the Street Vendors Act deemed registered | Licensed canteens/haat food stalls: store FSSAI number and expiry as vendor documents (DLS-G12); property is not the FBO | [FSSAI registration](https://fssai.gov.in/cms/registration.php); [FSSAI order 13 Mar 2026](https://www.fssai.gov.in/upload/advisories/2026/03/69b4054bb6cd6Order%20dated%2013thMarch2026_Revised%20Turnover%20threshold.pdf); [Chambers summary](https://chambers.com/articles/fssai-raises-turnover-limits-for-food-business-registration-and-licensing) |
| Solid waste | SWM Rules 2026 (in force 1 Apr 2026): four-stream segregation; Extended Bulk Waste Generator Responsibility (≥20,000 m² or ≥100 kg/day per summaries); on-site wet-waste processing or certificate; annual return by 30 June | Large societies, campuses and malls need logs and evidence (DLS-G17) | [Drishti IAS](https://www.drishtiias.com/daily-updates/daily-news-analysis/solid-waste-management-swm-rules-2026/print_manually); [ThePrint](https://theprint.in/india/centre-notifies-solid-waste-management-rules-applicable-from-april-1/2839425); [MPCB SWM 2026](https://www.mpcb.gov.in/sites/default/files/standing_orders/SWM_2026.pdf) |
| E-waste | E-Waste (Management) Rules 2022: bulk consumers (≥1,000 Schedule I units/FY) hand e-waste only to registered producers/refurbishers/recyclers | Rarely a society obligation; useful for campuses and offices; log hand-overs only | [LKS analysis](https://www.lkslaw.com/insights/articles/e-waste-management-rules-2022-an-analysis); [Legal500 overview](https://www.legal500.com/intelligence/india/environment/e-waste-management-rules-2022-an-overview) |
| GST on licence fees | Licence of space for a stall or kiosk is a taxable supply by the collecting entity (rate per CA) | Charge head with tax rate and SAC (existing `charge_head.tax_rate_bp`, `hsn_sac`); recipient GSTIN is CAP-09 | `0033_receivables_plans.sql:16-17`; LG-05 |

---

## 7. Integration map

| Partner class | Examples | Direction | Contract style (per earlier study §3) | Notes |
|---|---|---|---|---|
| Quick-commerce and e-commerce platforms | Blinkit, Zepto, Swiggy Instamart, Flipkart Minutes, Amazon, Swiggy/Zomato | Inbound: "rider arriving for unit X, order ref, ETA"; outbound: approval / leave-at-gate | Signed inbound API with service accounts (CAP-15); opaque order reference only; no product or address data; unit resolved by our id | Incumbents (MyGate) advertise auto-approval for trusted delivery platforms; partnerships are commercial, slow, and favour the incumbent with most societies |
| On-demand domestic-help apps | Snabbit, Urban Company InstaHelp, Pronto | Inbound pass request; outbound check-in event | Same; pass time-boxed to the job; worker identity is the partner's (masked) | ~4 M bookings/month reported mid-2026 across the three; concentrated in top cities |
| Subscription vendors | Country Delight, BB Daily, Akshayakalpa, local dairies | Route pass for rider list | Batch pass for a vendor's riders with a fixed window; no order data | Country Delight starts ~05:00 with fixed rider routes |
| Smart lockers | Smartbox, QikPod-type, India Post/C-DAC pilot | Locker events in; resident code out | Partner webhook in; `ext.*` out (allowlist-checked); locker hardware owned by partner | Indian locker networks have struggled; offer as optional property integration |
| Police and background verification | State police portals; BGV firms (OnGrid/Veriffy-type) | Outbound deep link; inbound status | Deep link only for state portals (no third-party API found); BGV partner returns status code and date, not report | Never store certificate PDFs by default |
| Gate hardware (R3) | Boom barrier, RFID, face terminals | Both | R3 access-control integrations | BRD keeps hardware out of MVP |
| Accounting | Tally, Zoho Books | Export of vendor licence income | R2 export | existing plan |
| Competing gate apps | MyGate, NoBrokerHood, ADDA Gatekeeper | Coexist: property keeps gate app, uses PropSquare for money | Optional: import flat roster to them, or receive nothing | Many societies already run one; a co-existence mode avoids rip-and-replace |

All partner payloads go through the proposed `integrations` context with the **PII allowlist contract test**
(OQ-341 pattern): ids, codes, timestamps; no names, mobiles or addresses in `ext.*` events.

---

## 8. Business and monetisation

### 8.1 Models

| Model | Who pays | Fit with PropSquare | Comment |
|---|---|---|---|
| Property licence fees for kiosks, laundry stores, car-wash concessions, haat stalls, canteen, locker bank space | Vendor → property (collecting entity) | **Strong**. Uses Receivables; offsets maintenance fees for residents; PropSquare earns its SaaS fee, not a cut | Needs DLS-G09/G10/G11 |
| Per-property module price for gate, workers and mailroom | Tenant (management company/RWA) → PropSquare | Strong; plan meter per unit or per tower | Incumbents price low or free (ad-funded), so price pressure is real |
| Vendor listing fee in the property directory | Vendor → property or PropSquare | Weak to moderate; looks like pay-to-play, undermines neutrality | If any, property charges it as a licence item, not PropSquare |
| Commission / referral from aggregators | Aggregator → PropSquare | Weak; conflicts with neutral access role, DPDP (resident data for marketing), and MyGate already sells ads at scale | Not recommended |
| Advertising | Brands → PropSquare | Not recommended; MyGate gets ~60–70% of revenue from ads and is criticised for it. "No ads, no resale of resident data" is a differentiator | — |
| Consumer convenience fee | Household → PropSquare | No; requires checkout of third-party services (PA) | — |
| Revenue share on locker deployments | Locker operator → property | Moderate, property-side licence | Same as licence fees |

### 8.2 Competitors

| Player | Strength | Weakness vs PropSquare's positioning |
|---|---|---|
| MyGate | Largest gate network; daily-help attendance, pre-approvals, delivery auto-approval, gate passes, services; ~2,800 advertisers; FY25 revenue ~₹173 cr with ad-led model | Ads and data concerns; accounting depth for associations is not its core; competitor (ADDA) campaigns about societies migrating away |
| NoBrokerHood | Parcel OTP, biometric/face check-in, daily-help salary tracking, local services | Bundled with NoBroker marketplace incentives; biometric-first conflicts with DPDP caution |
| ADDA (Gatekeeper) | Association ERP + gate; staff attendance, parcel OTP, "privacy-conscious" positioning, ad-free tier | Closest to PropSquare's ledger-first story; strong in accounting already |
| ApnaComplex, others | Accounting-led society software | Weaker gate side |
| Aggregators (Urban Company, Snabbit, Pronto) | Consumer demand, worker supply | Need gate access; potential partners, not competitors for PropSquare's buyer |

**Why PropSquare could win:** ledger-first, gapless receipts, multi-property tenant model for management companies,
no ads, DPDP-by-design worker data (no biometrics, short retention, worker self-access), coexistence with an existing
gate app. **Why it could lose:** incumbents' guard networks and partner integrations (auto-approval with delivery
platforms) are years ahead; gate apps are often free; guard-device and offline requirements are hard; buyers expect
gate + accounting in one product, and PropSquare's gate is R2 at earliest.

---

## 9. Risks against non-negotiables

| Risk | NN / rule | Mitigation |
|---|---|---|
| Holding funds: household pays vendor through PropSquare; vendor stall fees collected by PropSquare instead of the property | NN 9; Q-13 / LG-01; RBI PA MD 2025 | Only the property's collecting entity receives money (own merchant account). No split settlements, no wallets, no salary payouts. Vendor licence fees are the property's revenue. Record a BRD §7 rule: "PropSquare never collects money owed to a third party." |
| A worker or vendor company serves many properties and tenants: shared identity leaks presence across tenants | NN 3 (tenant isolation), NFR-08 | Pass-holder records are **tenant-scoped**; the same human in two tenants is two records; no global worker profile, no cross-tenant blacklist or rating. Vendor-worker logins follow T17 (grant expiry, MFA when multi-tenant, no cross-tenant inbox/search). Isolation tests for every `visitors` endpoint and gate job |
| Within a tenant, worker linked to units in two properties | ADR-0004 property RLS | Links are property-scoped; tenant-wide view only for tenant roles |
| Worker biometrics, photos, ID copies | DPDP; VB-09; CLAUDE.md §10 no PII in logs | No biometrics in v1; photo optional, property-configurable, deleted with the pass; masked ID ref only; pass events log ids; retention class "access pass: 30 days after expiry" (earlier security model §7) extended to "attendance events: N days, configurable" |
| Child safety (nannies) and elder care | Safety; DPDP children's data | Never link a worker to a named child; nanny pass is unit-level. Verification status visible to the linking household only |
| Blacklisting a worker harms livelihood; defamation | Legal | Property-level suspension with reason code and review date; no free-text public comments; audit; no sharing outside the property |
| Guard device outages lead to unsafe fallback (paper) | NFR-04 99.5% | Guard-mode degraded flow (cached roster for the shift, later sync) — needs a ruling because MVP is not offline-first |
| Gate events flood the outbox (thousands/day/property) | NN 11 outbox; NFR-02 | Attendance and parcel events are domain records in `visitors`; only state changes other contexts need (pass revoked, parcel collected for notifications) go to the outbox; communications batching |
| Delivery data reveals household behaviour (purchases, routine) | DPDP purpose limitation | Store carrier/platform code and timestamps, never item descriptions; short retention; no analytics on individual households |
| "Marketplace" creep through directory ratings and referrals | BRD §3 out of scope; NN 1 | Directory is property-curated, no ratings, no checkout, no commission |
| Space let twice (haat in parking vs parking allotment) | No cross-schema constraint | Same rule as earlier study: one inventory mode per space (`occupiable` / `bookable`), switch guarded by both contexts |

---

## 10. Open questions for business

1. **Gate or no gate?** Does PropSquare build its own gate and worker product (R2 visitor management), or coexist
   with MyGate/ADDA/NoBrokerHood and stay the finance and operations system? The answer changes R2 scope materially.
2. **Coexistence mode**: if coexisting, is a roster export or webhook to the incumbent gate app acceptable to them,
   and to our DPDP posture?
3. **Vendor licences first?** Approve pulling "vendor/organisation as billable party" (CAP-04) and simple licence
   fees (stall, kiosk, laundry, car-wash concession) ahead of gate work, since they use existing Receivables?
4. **No-ads, no-data-resale** as an explicit product promise and BRD rule?
5. **Biometrics**: rule out face/fingerprint for workers until R3 hardware and a counsel opinion?
6. **Worker self-access**: should domestic workers get a minimal login (see own attendance and pass, consent
   withdrawal), in their language? Who pays for SMS OTP?
7. **Police verification**: record status only, or partner with a BGV firm (consent-based, worker not charged)?
   Which states first (Karnataka draft law, Delhi agency licences)?
8. **Offline guard mode**: accept a ruling that guard check-in works on a cached shift roster despite the MVP
   connectivity assumption?
9. **Aggregator partnerships**: pursue quick-commerce / instant-help pass APIs, and accept that incumbents have
   them already?
10. **Waste compliance**: bundle SWM 2026 bulk-generator logs with the estate-operations line (CAP-16) or offer to
    large residential societies earlier?
11. **Karnataka Domestic Workers Bill**: if enacted with RWA/platform registration duties, is PropSquare willing to
    provide an export of registered workers per property (with consent)?
12. **Pricing**: module price per unit vs per tower for gate/mailroom, given free ad-funded competitors.

---

## Sources

Incumbents and market

- [Mygate – Locate & manage househelp](https://mygate.com/daily-help-management/)
- [Mygate – Approve visitors in a tap (pre-approvals)](https://mygate.com/pre-approvals)
- [Mygate – Visitor management](https://mygate.com/visitor-management)
- [Mygate – FAQs](https://mygate.com/faqs/)
- [Mygate – Daily staff attendance](https://mygate.com/blog/feature-in-focus/daily-staff-attendance)
- [Mygate ad platform](https://mygate.com/ad-platform/)
- [Inc42 – How Mygate turned ad sales into biggest revenue generator](https://inc42.com/startups/how-mygate-reduced-cash-burn-by-85-in-fy24-turned-ad-sales-into-biggest-revenue-generator)
- [Inc42 – Mygate trims FY25 loss](https://inc42.com/buzz/mygate-trims-fy25-loss-by-61-to-%E2%82%B915-4-cr/)
- [BestMediaInfo – Mygate advertising FY25](https://bestmediainfo.com/mediainfo/mediainfo-marketing/mygate-aims-to-generate-over-rs-160-crore-from-advertising-in-fy25-4507747)
- [ADDA – Why societies migrate from Mygate (competitor claim)](https://contact.adda.io/why-societies-migrating-from-mygate/)
- [NoBrokerHood features](https://nobrokerhood.com/solutions/nobrokerhood-features)
- [NoBrokerHood – Pre-approvals and daily help](https://www.nobrokerhood.com/blog/gated-society-pre-approvals-and-daily-help-management/)
- [NoBrokerHood – Advanced parcel management](https://www.nobrokerhood.com/blog/nobrokerhood-exclusive-introducing-advanced-parcel-management-for-your-society/)
- [ADDA – Staff & domestic help management](https://ind.adda.io/staff-management)
- [ADDA – Parcel management](https://ind.adda.io/parcel-management)
- [ADDA – Gate module](https://ind.adda.io/gate-module)
- [Entrepreneur India – Instant househelp market heats up](https://india.entrepreneur.com/business-news/deep-pockets-more-burn-indias-instant-househelp-market-heats-up)
- [YourStory – Pronto's 10-minute model](https://yourstory.com/2025/11/prontos-10-minute-model-redefining-domestic-help-in-urban-india?rand=3404)
- [YourStory – Snabbit](https://yourstory.com/2025/09/mumbai-startup-on-demand-home-services-snabbit)
- [Business Today – Snabbit, Urban Company and Pronto](https://www.businesstoday.in/latest/corporate/story/are-snabbit-urban-company-and-pronto-fighting-indias-next-app-war-531140-2026-05-12)
- [ThePrint – Domestic workers in 10 mins](https://theprint.in/ground-reports/first-chips-condoms-now-domestic-workers-in-10-mins-apps-pull-strings-consumers-rule/2613784)
- [Entrepreneur – Meet the new milkman (Country Delight)](https://www.entrepreneur.com/en-in/starting-a-business/meet-the-new-milkman/373321)
- [Deonde – Country Delight business model](https://deonde.co/blog/country-delight-business-model/)
- [BBDaily app listing](https://apps.apple.com/ai/app/bbdaily/id1148331468)
- [GOETC daily car cleaner](https://apps.apple.com/cz/app/goetc-your-daily-car-cleaner/id1623583223)
- [The News Minute – CleanseCar funding](https://www.thenewsminute.com/atom/cleansecar-receives-angel-investment-rs-35-crore-venture-catalysts-91636)
- [Indian Retailer – UClean franchising](https://indianretailer.com/franchisetv/archives/interviews/uclean-making-laundry-local-success-story-through-franchising)
- [YourStory – QikPod pivot](https://yourstory.com/2022/02/how-pandemic-helped-qikpod-to-build-robots-ecommerce)
- [Deccan Herald – India Post smart locker pilot, Bengaluru](https://www.deccanherald.com/city/life-in-bengaluru/bengaluru-postal-dept-to-make-parcel-delivery-smarter-802691.html)
- [TechRadar – Xiaomi and Smartbox](https://www.techradar.com/news/xiaomis-partnership-with-smartbox-aims-to-ease-order-delivery-in-india)
- [The Hans India – Weekly markets in residential areas](https://thehansindia.com/news/cities/hyderabad/weekly-markets-edging-out-rythu-bazaar-569028)
- [Deccan Herald – RWA farmers' markets](https://www.deccanherald.com/features/farmers-markets-leaf-composting-key-initiatives-of-historic-rwa-2947446)

Regulatory: listed inline in §6.

Repository evidence (branch `i7-communications`): `infra/db/migrations/0011_residency.sql:43`,
`0022_bookings.sql:134`, `0030_receivables_ledger.sql:14-16`, `0033_receivables_plans.sql:16-17`,
`0120_tenancy_notification_types.sql`; BRD `docs/brd/PropSquare-BRD-v0.0.2.extracted.txt` lines 187–210, 1253–1254,
2305; `docs/research/vertical-expansion/01-consolidated-report.md` §3, §6, §11;
`docs/research/vertical-expansion/artifacts/context-map.md:54-57`;
`docs/research/vertical-expansion/artifacts/security-privacy-model.md` §6, §7, §9.5.
