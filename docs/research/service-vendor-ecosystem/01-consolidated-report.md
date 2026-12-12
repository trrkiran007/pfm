# Service-vendor ecosystem study

**Consolidated report** · 2026-12-13 · branch `i7-communications` · research only

> **Status: descriptive, non-binding.** This study creates no requirements, rulings or decisions. It answers one
> question:
>
> *How should PropSquare support the vendors and service providers that consumers and facility actors rely on,
> required or optional, so facilities run smoothly and people's experience improves?*
>
> The question covers ISPs, TV, laundry, milk, flowers, gas, couriers, car cleaners, painters, handymen, repair
> technicians, packers and movers, tutors, internal and external food vendors, domestic help, security agencies,
> AMC contractors and every other vendor type in between.
>
> The study builds on the earlier [vertical-expansion study](../vertical-expansion/README.md). It covers MVP
> residential communities and clubs, R1 commercial buildings and malls, and the verticals studied there (student
> and institutional housing, hospital campus estate, schools, universities).
>
> **Scope.** BRD v0.0.2 lists "Marketplace for third-party home services" as **out of scope**. The staff and
> vendor directory, helpdesk and visitor management are R2. Vendor contracts are R3. Anything here needs a BRD
> revision before it can be built (CLAUDE.md non-negotiable 1).
>
> **Sources.** Legal and tax statements are marked in the tracks as primary, secondary or recollection. All need
> counsel and CA confirmation.

> **Revision 2 (after cross-functional review, 2026-12-13).** Three boards raised 73 findings: 7 Critical, 43 Major
> and 23 Minor. 71 are accepted and 2 become adviser questions (see [03-cross-functional-review.md](03-cross-functional-review.md)).
> The main changes:
>
> - **§3 posture.** Four testable prohibitions (P1–P4) replace the line "never earns revenue tied to vendors". P4
>   adds a related-party rule and bans self-preferencing. A new boundary rule says no gate rule may depend on
>   account standing.
> - **Money leak and guard.** A vendor can never be a collecting entity. The architecture guard REG-G18 is replaced
>   by concrete rules G1–G8, and they land before any vendor code.
> - **§1 and §9 regulation.** The RBI argument is corrected. Hedges added on the aggregator rate, DPDP dates, the
>   draft 2026 electricity rules, telecom exclusivity and state domestic-worker laws.
> - **§4 taxonomy.** 31 missing vendor types added, including the property's own staff, premises commercial income,
>   emergency and civic services, owner delegates and capex projects.
> - **§11 context map.** Four new contexts now (`vendors` with a procurement module, `estate-ops`, `visitors`,
>   `integrations`) and `leasing` later, instead of seven.
> - **§12 roadmap.** A merged, segmented roadmap with sizes in team-iterations (TI): a permit v0 slice of 2–3 TI,
>   about 28–44 TI for the full vendor layer, three lanes and a list of no-code W0 work.
> - **§13 risks.** New risk rows for vendor actors, with threats T-V01..T-V30.
> - **§14 decisions.** V14–V21 added; V1, V3, V4, V8 and V12 redrafted.

---

## Contents

1. [Executive summary](#1-executive-summary)
2. [Method](#2-method)
3. [The posture: directory and facilitation, never merchant of record](#3-the-posture)
4. [Vendor taxonomy (master)](#4-vendor-taxonomy)
5. [Engagement-model ladder](#5-engagement-model-ladder)
6. [Capability themes](#6-capability-themes)
7. [What fits today](#7-what-fits-today)
8. [Findings by track](#8-findings-by-track)
9. [Regulatory, tax and labour landscape](#9-regulatory-tax-and-labour-landscape)
10. [Market, competitors and business models](#10-market-competitors-and-business-models)
11. [Proposed context map and relation to the earlier study](#11-proposed-context-map)
12. [Recommended offers and sequence](#12-recommended-offers-and-sequence)
13. [Risks against non-negotiables](#13-risks-against-non-negotiables)
14. [Decisions the business must make](#14-decisions-the-business-must-make)
15. [Document map](#15-document-map)

---

## 1. Executive summary

**Short answer.** PropSquare should own the **property's side** of every vendor relationship. That means:

- who the vendor is and whether they are approved and compliant;
- who may enter, where and when;
- what permission or deposit the property needs;
- what the property bills the vendor, or bills residents for a service the property itself supplies;
- what the property buys from vendors (recorded only, never paid by us).

PropSquare should **not** own the **service transaction** between a consumer and a vendor: ordering, scheduling,
pricing, payment, commission or advertising. That is the BRD's out-of-scope marketplace. Owning it would change
PropSquare's regulatory class on four fronts at once:

- **Payments (NN 9, Q-13/LG-01).** Holding, routing or instructing the split of a third party's money breaks
  non-negotiable 9 and reopens the payment-aggregator launch gate. *(Revision 2: the RBI PA Master Direction's
  para 10(b), "a PA shall not carry out marketplace business", binds payment aggregators, not marketplaces. It
  matters only if PropSquare ever sought PA authorisation, option (c).)*
- **GST e-commerce-operator liability:** s.9(5) for housekeeping-type and restaurant services, and s.52 TCS.
- **Income-tax TDS:** s.393(1) of the Income-tax Act 2025.
- **Labour and consumer law:** "aggregator" contributions under the Code on Social Security and state gig-worker
  welfare fees, plus marketplace duties under the E-Commerce Rules.

What already exists covers some vendor needs, but no vendor capability exists:

| Area | Today |
|---|---|
| Space licences to vendors (kiosk, ISP rack room, rooftop tower) | **F1:** unit of kind `other` + `lessee` + fee plan (`0009:58`, `0011:43`, `0030:14`) |
| Property-run paid services (car-wash bay, laundry room slots) | **F0:** amenities + paid booking |
| Service-lift / loading-bay booking with approval and deposit (move-in, move-out, renovation) | **F0/F2:** bookings + BKG-12 deposits; long-lived deposits are VX-10 |
| Notices to residents | **F0:** communications (ADR-0018) |
| Global user who can hold grants in many tenants | **F0**; grant expiry and MFA for multi-tenant users are VX-17 |
| Vendor as a party, vendor roles, passes, mailroom, permits, work orders, procurement, metering | **None:** F2/F3 gaps |
| Consumer → vendor payment | **Impossible by design:** one gateway credential per collecting entity (`0046:42-43`); correct |

**Numbers.** Seven tracks raised **144 gaps**, which group into **18 capability themes (SVC-01..18)**:

- **68** extend existing contexts (F2);
- **53** need new contexts (F3). After review these become four: `vendors` with a procurement module, `estate-ops`, `visitors`, `integrations`;
- **6** are configuration (F1);
- **16** are rejected or out of scope (F4), essentially every money flow from consumer to vendor;
- **1** is a legal question with no verdict.

**Recommended offers** (all after MVP launch). *Revision 2: §12 replaces this list with a merged, segmented
roadmap. It starts with permit v0, about 2–3 TI on built code only, followed by segment packs. The full vendor layer
is about 28–44 TI, on top of the Receivables foundation.*

1. **Property permissions: move-in/out and renovation permits.** Highest fit for **v0**, which reuses built bookings
   (day deposit), ad-hoc invoices, the dues check and communications. The full offer needs long-lived deposits
   (VX-10a) and passes.
2. **Vendor and compliance register**, curated by the property: categories, documents and expiry, verification
   status, approvals. This is the base layer for every other offer.
3. **Gate, daily help and mailroom** (the R2 visitor-management module): privacy-first, ad-free, able to run
   alongside MyGate or ADDA.
4. **Property income from vendors:** vendor as billable party; licences, concessions, revenue share, tower and ISP
   fees.
5. **Metered utilities and pass-through billing:** electricity, water and gas sub-meters, DG and EV charging. The
   2024 consumer-rights amendment requires single-point supply to run no-profit-no-loss.
6. **Procurement, contracts and payables register** with principal-employer compliance. It is recorded and
   exported to Tally or Zoho, never paid by us. It belongs to the estate-operations line from the earlier study.
7. **Vendor bookings:** trainers, stalls, event-vendor panels, recurring batches.

**Rejected:** consumer→vendor checkout, ordering and subscriptions; multi-vendor wallets; commission, lead fees,
listing fees and ads; data products; home-health booking; domestic-worker payroll and ledgers; PropSquare as
marketplace or payment aggregator.

---

## 2. Method

The same divide-and-conquer approach as the earlier study: seven parallel research tracks, aggregation, three
review boards, and developer-ready artifacts. Every track first read the earlier study and reused its themes
(CAP-xx), ADR drafts (VX-xx) and boundary rules.

| Track | Scope | Gap prefix | Report |
|---|---|---|---|
| A | Platform baseline for vendors: seams, blockers, actor model, engagement models | VBL | [tracks/A-platform-baseline.md](tracks/A-platform-baseline.md) |
| B | Daily-living and doorstep services: milk, papers, flowers, groceries, water, laundry, car cleaning, domestic help, LPG, waste, pets, couriers and parcels | DLS | [tracks/B-daily-living-doorstep.md](tracks/B-daily-living-doorstep.md) |
| C | Utilities, connectivity and energy: ISPs, in-building networks, towers, DTH, PNG/LPG, electricity sub-metering, DG, solar, EV charging, water, STP | UTL | [tracks/C-utilities-connectivity-energy.md](tracks/C-utilities-connectivity-energy.md) |
| D | Home repair and on-demand: handymen, trades, AC/appliances, pest control, cleaning, renovation, interiors, packers and movers, snagging | HRS | [tracks/D-home-repair-on-demand.md](tracks/D-home-repair-on-demand.md) |
| E | Food, education, wellness, health-at-home, lifestyle and community: internal and external food, tutors, classes, trainers, salon, events, health boundary | FEL | [tracks/E-food-education-lifestyle.md](tracks/E-food-education-lifestyle.md) |
| F | Facility-side (B2B) and vertical-specific vendors: security, housekeeping and IFM, AMCs, STP, lifts, fire, professional services; mall, hospital, school, hostel, university and club ecosystems | VRT | [tracks/F-facility-b2b-and-vertical-vendors.md](tracks/F-facility-b2b-and-vertical-vendors.md) |
| G | Cross-cutting regulation, money flows, tax, labour, consumer protection, data, trust and safety, business models | REG | [tracks/G-regulation-money-trust.md](tracks/G-regulation-money-trust.md) |

Fit scale (same as the earlier study): **F0** fits as-is · **F1** configuration · **F2** extend an existing context ·
**F3** new context · **F4** out of scope, integrate or partner.

---

## 3. The posture

All seven tracks converged independently on one posture.

> **Directory and facilitation, never merchant of record.**
>
> PropSquare gives each property a vendor directory and compliance register that the property curates, gate access
> for vendor workers, property-permission workflows, and ratings protected against abuse.
>
> **Consumers pay vendors directly**, through the vendor's own UPI QR, intent link or payment link. That payment is
> never a `payment` row in Receivables.
>
> **When the property itself is the supplier** (society-run services, concession fees, kiosk licences, utility
> pass-through), the money goes through the existing Receivables loop on the collecting entity's own merchant
> account.
>
> **Four testable prohibitions** (revision 2, replacing "never earns revenue tied to vendors"):
>
> - **P1:** no order-taking, pricing, scheduling or worker allocation for supplies by third parties.
> - **P2:** no handling, holding, routing or instructing of third-party consideration. That covers no gateway
>   order, no `payment` row, no split instruction, and **no vendor as a collecting entity**.
> - **P3:** no PropSquare revenue that varies with resident–vendor transactions or with residents' attention (no
>   commission, leads, ads or data sales). Flat B2B subscriptions from vendor firms are allowed in principle,
>   counsel-gated (M3). Tooling for the property's own income is allowed.
> - **P4:** no self-preferencing of the platform owner (OMHOME Services) or its affiliates. A vendor related to the
>   customer (the tenant itself, an affiliate, the developer, or a committee member's interest) must be disclosed
>   and gets no approval badge unless the association approves it.

**Money-flow options** (Track G §2):

| Option | Merchant of record | Verdict |
|---|---|---|
| (a) Consumer pays vendor directly (vendor QR, intent or link shown for display only) | Vendor | **Adopt (default)** |
| (a′) PropSquare records "paid to vendor" amounts | Vendor | **Avoid.** At most a non-financial service note with no amount |
| (b) Vendor as a linked account under the property's gateway (Razorpay Route, Cashfree Easy Split) | Collecting entity | **Defer, counsel-gated.** Formally contracted vendors only. The property would become an e-commerce operator (ECO) and LG-01 reopens. |
| (c) PropSquare as marketplace or payment aggregator | PropSquare | **Reject** |
| (d) Property collects and pays the vendor | Collecting entity | **Adopt narrowly**, only where the property is genuinely the supplier. Payables are recorded and exported. |
| (e) Closed-loop wallet across vendors | Issuer | **Reject.** A club-only prepaid balance is the existing advance credit. |
| (f) UPI AutoPay / e-mandate | Merchant | Vendors only on their own merchant account. Property-fee AutoPay is a separate Receivables item. |
| (g) BBPS / Bharat Connect | Biller | Explore for the property's own dues (R2+). Utilities are already billers: deep-link only. |

**Why "no money" is not enough on its own.** Tax liability follows the **supply**, not the payment. GST s.9(5) and
s.52, and TDS under s.393(1), can be triggered if supplies are made "through" PropSquare, meaning ordering or
booking. So the rule is **no order-taking for third-party supplies**, as well as no money. Track G recalls that the
old TDS rule also counted payments made directly to the vendor; that is unverified and needs the CA.

**Boundary rules carried over from the earlier study and extended:**

- **Data:**
  - No Aadhaar number stored.
  - No biometrics for workers by default.
  - Worker data is held for one purpose: entry and safety.
  - Resident data is never shared with a vendor beyond what a visit needs: unit and first name, and a masked
    contact where possible.
- **Children:**
  - Children are enrolled in vendor activities only by a guardian.
  - No tracking of children.
  - No vendor marketing to minors.
- **Health:** no clinical data. Home-health vendors are F4, and health-adjacent passes carry no reason.
- **Vendor content and ranking:**
  - Notices are written by the property. Vendors cannot broadcast.
  - Anything promotional is labelled and needs a separate marketing consent (TRAI TCCCPR, DPDP).
  - No paid ranking.
- **Essential access (revision 2):** no gate or pass rule may depend on a household's account standing. Maids,
  deliveries and medical visits are never blocked for dues. Account standing gates amenities only (BR-BKG-06).
- **Architecture guard (revision 2, replaces REG-G18):** rules G1–G8 from R2. They land **before any vendor code**,
  at about 0.5–1 TI:
  - **G1:** no vendors, visitors, integrations or estate-ops code imports Receivables.
  - **G2:** Receivables publishes a query-only `public.ts` and a separate `public-commands.ts` with an importer
    allowlist.
  - **G3:** one composition file per context, with a binding test.
  - **G4:** Receivables consumers are a declared map from event type to effect class.
  - **G5:** gateway order creation is referenced only from online-payment and booking-checkout code.
  - **G6:** a schema test pins `payment.purpose`, `collecting_entity.relationship_code` and the series kinds.
  - **G7:** no gateway, payout, commission, settlement or wallet columns outside Receivables; amounts elsewhere are
    `recorded_*_minor`.
  - **G8:** an OpenAPI lint forbids checkout or pay semantics on vendor-facing tags.

---

## 4. Vendor taxonomy

This is a master list across tracks. "Req" means the vendor type is mandatory by law or essential for operations;
"Opt" means optional or experience-improving. The PropSquare role uses the engagement levels from §5. Each track's
detailed taxonomy has sub-types, frequencies, access needs and who pays whom.

| Family | Vendor types (non-exhaustive; see tracks) | Req/Opt | Typical facilities | Main actors | Who pays whom | PropSquare role (max level) | Track |
|---|---|---|---|---|---|---|---|
| Daily doorstep | Milk/dairy, newspapers, flowers/pooja, bakery, eggs/meat/fish, fruit and vegetable carts, weekly haat/mandi, water cans and RO service, tiffin | Opt | Residential, hostels, PG | Household, delivery staff, security | Consumer → vendor | L3 access + L5 stall fee | B, E |
| Quick-commerce and e-commerce deliveries | Blinkit, Zepto, Instamart, Amazon, Flipkart, Swiggy/Zomato riders | Opt | All residential, hostels, offices | Household, rider, security | Consumer → platform | L3 access (pre-approval), mailroom | B |
| Couriers and parcels | Courier, returns, documents, lockers | Opt (essential in practice) | All | Household, front desk | Consumer → carrier | L3 mailroom/locker | B |
| Domestic help | Maids, cooks, nannies, elder-care attendants, drivers, gardeners, car cleaners | Opt (essential to households) | Residential, villas | Household, worker, security | Household → worker | L2 verification status + L3 passes/attendance (no payroll) | B |
| Laundry and garment care | Laundry and dry-clean pick-up, ironing (istriwala), in-premises laundry store, tailor, cobbler | Opt | Residential, hostels, hospitals (linen: B2B) | Household, vendor | Consumer → vendor; vendor → property (licence) | L3 + L5 licence | B, F |
| Vehicle | Daily car/bike wash, doorstep service, tyres, PUC, EV charging CPO | Opt | Residential, offices | Household, vendor | Consumer → vendor / CPO | L3 + L5 bay licence + L6 EV kWh pass-through | B, C, D |
| Gas and fuel | LPG cylinder delivery, PNG (CGD company), DG diesel supplier | Req (cooking/energy) | Residential, hostels, canteens | Household, property | Consumer → distributor/CGD; property → supplier | L3 access; L6 DG pass-through | B, C |
| Waste and recycling | Housekeeping waste, kabadiwala, e-waste, composting, SWM contractor, BMW transporter (hospital) | Req (SWM Rules; BMW Rules) | All; hospitals | Property, vendor | Property → vendor (or vendor → property for scrap) | L4 compliance log + procurement register | B, F |
| Pets | Walkers, groomers, vets at home, boarding | Opt | Residential | Household | Consumer → vendor | L1–L3 | B, E |
| Connectivity | FTTH ISPs, neutral-host in-building networks, IBS/DAS, telecom towers, cable/DTH/IPTV, intercom/VoIP | Req (practically) | All | Household, property, provider | Consumer → ISP/DTH; provider → property (access/rooftop fee) | L2 provider register + L4 access permits + L5 licence income + connectivity-rating evidence | C |
| Electricity | DISCOM, common-area power, single-point supply sub-metering, prepaid meters, DG backup, rooftop solar (RESCO/PPA, net metering) | Req | Residential, malls, offices, hostels | Property, consumer, accountant | Consumer → DISCOM, or → property (pass-through, no-profit-no-loss) | L6 metered pass-through | C |
| Water | Municipal, tankers, water meters, WTP/STP operators | Req | All | Property | Property → vendor; consumer → property (pass-through) | L6 + procurement register + compliance | C, F |
| Smart home / IoT | Smart locks, CCTV for homes, home automation installers | Opt | Residential | Household | Consumer → vendor | L1 + L4 permit | C, D |
| Home repair and trades | Handyman, plumber, electrician, carpenter, painter, waterproofing, mason, locksmith, glass | Opt (needed when needed) | Residential, villas, PG | Household, technician, security | Consumer → technician/aggregator | L2 approved list + L3 pass + L4 permit (if structural); deep link to aggregators | D |
| Appliances | AC, RO, geyser, chimney, washing machine repair and AMC, inverter/battery | Opt | Residential | Household | Consumer → vendor | L1–L3 | D |
| Cleaning and pest | Deep cleaning, sofa/carpet, bathroom/kitchen, pest control (unit); society-wide drives | Opt | Residential | Household, property | Consumer → vendor; property drive billed per unit | L3; L6 society drive (ad-hoc charge) | D |
| Renovation and interiors | Interior designers, modular kitchen, civil contractors, debris removal | Opt | Residential, commercial fit-outs | Household/lessee, contractor, committee | Consumer → contractor; consumer → property (NOC fee, deposit) | **L4 permit + deposit + passes** (wedge) | D |
| Moving | Packers and movers, truck/tempo, furniture assembly, appliance installation | Opt (at move) | Residential, hostels, offices | Household, mover, security | Consumer → mover; consumer → property (move fee, deposit) | **L4 move permit + lift booking + goods pass** (wedge) | D |
| Handover and quality | Snagging/home inspection firms, defect-liability claims (RERA 5 years) | Opt | New residential | Owner, association, developer | Consumer → inspector | L4 snag workspace (association-owned) | D |
| Internal food | Clubhouse café/restaurant concession, canteen, PG/hostel mess caterer, office cafeteria/pantry, hospital dietary and attendant canteen, school canteen, vending machines | Req (institutions) / Opt | Clubs, hostels, offices, hospitals, schools | Concessionaire, property, consumers | Consumer → concessionaire; concessionaire → property (licence, revenue share) | L5 licence/revenue share; L6 property-run mess charge and rebates | E, F |
| External food | Swiggy/Zomato, tiffin, cloud kitchens, home chefs and bakers (residents), food stalls, flea markets | Opt | Residential, hostels | Household, rider, resident-entrepreneur | Consumer → vendor/platform | L3 access; L5 stall fee; L1 directory | E |
| Education and childcare | Tutors, coaching at home or in clubhouse, music/dance/art/language classes, daycare/creche, summer camps | Opt | Residential, clubs | Parent/guardian, child, trainer | Parent → trainer; trainer → property (room rental) | L3 visit pass + L5 room rental; children's controls | E |
| Fitness and sports | Personal trainers, yoga, swimming coaches, sports academies leasing courts, fitness aggregators | Opt | Clubs, residential, universities | Member, trainer | Member → trainer; trainer → property (rent / revenue share); aggregator → property (check-ins) | L5 + bookings (recurring, vendor rate group, caps) | E |
| Beauty and wellness | Salon/spa at home, beauticians, in-premises salon concession | Opt | Residential, clubs, malls | Consumer | Consumer → vendor | L1–L3; L5 concession | E |
| Health-at-home (boundary) | Doctors/nurses at home, physiotherapy, diagnostics sample collection, pharmacy delivery, elder care, ambulance tie-ups | Opt | Residential, senior living | Household | Consumer → provider | **L3 pass only (no reason, no clinical data)**; booking rejected (F4) | E |
| Events | Event organisers, caterers, decorators, photographers, sound, priests/festival services | Opt | Clubs, banquets, residential | Booker, vendor, property | Booker → vendor; vendor/booker → property (panel fee, outside-caterer levy, deposit) | L4/L5 event-vendor panel per amenity | E |
| Mobility | Cab services, shuttles, school buses (transport contractors), parking operators | Opt / Req (schools) | Offices, malls, schools | Property, parents | Consumer → operator; property → operator | L2 + compliance (vehicle fitness, driver verification) | E, F |
| Security and access | Security agencies (PSARA), guards, CCTV/access-control/boom-barrier integrators | Req | All | Property, agency | Property → agency | Procurement register + compliance + attendance | F |
| Housekeeping and IFM | Housekeeping firms, integrated FM companies, facade cleaning | Req | All managed facilities | Property, contractor | Property → contractor | Procurement + work orders + principal-employer checklist | F |
| Technical AMCs | Lifts/escalators, DG, HVAC/chillers, fire fighting and alarms, STP/WTP, pumps, solar O&M, swimming pool, gym equipment, intercom, IT | Req (several statutory) | All | Property, contractor technician | Property → contractor | Contracts/AMC + PPM work orders + compliance | F |
| Professional services | Auditors/CAs, legal, structural audit, valuers, insurance brokers, staffing/payroll agencies | Req / Opt | Associations, institutions | Committee, treasurer | Property → firm | Procurement register; auditor role read-only | F |
| Supplies | Uniforms, consumables, books (schools), linen (hospitals), medical gases (hospital facility side) | Req (institutions) | Schools, hospitals, hostels | Estate office | Institution → supplier | Procurement register (record only) | F |
| Vertical: mall/commercial | Cafeteria operators, mailroom, shuttles, signage, marketing agencies, parking operators | Req / Opt | Malls, offices | Property, lessees | Mixed | L5 + procurement | F |
| Vertical: hospital estate | Biomedical AMC, linen and laundry, dietary, CBWTF/BMW transporter, ambulance, attendant services (facility side) | Req | Hospital campuses | Estate office | Hospital → vendor | Procurement + compliance (BMW manifest) | F |
| Vertical: schools and hostels | Transport contractors, canteen, mess caterers, uniform and books, security, housekeeping | Req | Schools, hostels, PG | Institution, parents | Institution → vendor; parent → vendor (some) | Compliance (transport) + mess counts + L5 | F, E |
| Finance-adjacent | Insurance, loans, investment sellers targeting residents | Opt | All | Residents | — | **Not supported:** no solicitation channel (IRDAI/SEBI, ASCI, TRAI) | E, G |
| Verification and safety | Background-verification providers (AuthBridge, IDfy, OnGrid), police-verification portals | Opt (recommended) | All | Property, household | Payer → provider directly | F4 partner; record status only | B, G |
| Property's own staff *(rev. 2)* | Manager, supervisors, watchmen, lift operators, plumbers, electricians, gardeners on the property's payroll (not vendors; BRD R2 "staff attendance") | Req | All managed | Property, staff | Property → staff (payroll outside PropSquare) | L2 staff register + L3 passes and shift attendance; payroll F4 (export) | R1 |
| Premises commercial income *(rev. 2)* | Brand activations and sampling, event sponsorship, hoardings, lobby/lift/gate screens, film and ad shoots, ATMs, vending machines, coin laundry, water ATMs, EV battery-swap sites, co-working operator, self-storage | Opt | Residential, clubs, malls, campuses | Property, committee, agency | Agency/operator → property | L4 permit + L5 licence or booking; committee approval; published rates; no resident data; no minors (V16) | R1 |
| Emergency and civic *(rev. 2)* | Fire, police, ambulance (112/108), nearest hospitals and blood banks, municipal and water-board lines, DISCOM fault line, CGD gas-leak helpline; polling-station and census requisitions | Req (safety) | All | Everyone | — | L1 non-commercial directory, free in every tier; gate rule "emergency vehicles need no pass"; L4 zero-tariff booking for requisitions (V20) | R1 |
| Owner delegates *(rev. 2)* | Brokers, rental agents, property managers for NRI or absent owners; tenant (renter) police verification | Opt (common) | Residential | Owner, delegate, front desk | Owner → agent | L2 delegate register with owner authorisation and expiry + L3 viewing passes; "tenant move-in" permit with verification status only | R1 |
| Capex projects *(rev. 2)* | Lift modernisation, repainting, waterproofing, façade, DG replacement, tree surgeons (municipal permission) | Req (periodic) | Residential, commercial | Committee, general body | Property → contractor; residents → property (special levy) | Procurement module (quotes, general-body approval) + ad-hoc levy run | R1 |
| More professional and safety services *(rev. 2)* | Common-area insurance and brokers, legal services for dues recovery, cash-in-transit agencies, domestic-worker placement agencies (licensed in some states), lifeguards, kitchen-duct, tank and solar-panel cleaning, accessibility contractors (RPwD Act 2016) | Req / Opt | All | Committee, estate office | Property → vendor | Procurement module + compliance register item; placement agency as L2 record, workers pass-only | R1 |
| Life events and camps *(rev. 2)* | Funeral services and hearse access; temple trusts and festival committees; blood-donation, vaccination and Aadhaar/passport camps; private school vans; parking valets; key holding and lost-and-found | Opt | Residential, clubs | Households, committee | Varies | L1 (never promoted) / L3 passes (vehicle and driver verification status; no child tracking) / L4 camp permit; donations and 80G stay F4 | R1 |

---

## 5. Engagement-model ladder

Each vendor relationship can be supported at increasing levels of involvement. The ladder makes the posture concrete.
Levels L0–L6 are in scope after Go; L7 is counsel-gated; L8 is rejected.

| Level | Model | What PropSquare does | Money | Contexts | Verdict |
|---|---|---|---|---|---|
| L0 | None | Nothing | — | — | — |
| L1 | Directory and discovery | Property-curated list: category, contact (masked relay later), service area, deep links to aggregators and ISP portals | None | `vendors` | F3 (base) |
| L2 | Approved and verified register | Onboarding, documents with expiry (PSARA, FSSAI, licences, insurance), verification status (police verification or background check: status, date and issuer only), approval per property, suspension with due process | None | `vendors`, `compliance` | F3 |
| L3 | Access | Passes for workers (daily help, delivery, technician, tutor, nurse), household links, gate check-in/out, attendance, delivery pre-approval, mailroom | None | `visitors` | F3 (R2) |
| L4 | Property workflow | Move-in/out and renovation permits, approvals, work orders, snagging, event-vendor panels, technician work permits (rooftop, HT room) | Property fees and deposits through Receivables | `maintenance`, bookings, receivables | F2/F3 |
| L5 | Property income from vendors | Vendor as billable party: licences, concessions, revenue share and minimum guarantee, stall fees, rooftop/tower/ISP access fees, room rental to trainers | Vendor → collecting entity (existing Receivables) | receivables (payer model), `leasing`, bookings | F2 |
| L6 | Property-supplied services | Society-run laundry, re-billed pest control, mess charges, metered utilities and DG pass-through (pure agent / no-profit-no-loss) | Consumer → collecting entity | receivables | F2 |
| L7 | Split settlement for contracted vendors | Route or Easy Split under a **separate** collecting-entity credential, separate series, non-ledger pass-through | Consumer → PA → vendor | — | **Counsel-gated, R3+** |
| L8 | Marketplace | Ordering, pricing, worker allocation, checkout, wallet, commission, ads | PropSquare in the money or supply chain | — | **Rejected** |

The property's **own purchases** from vendors (AMCs, security, housekeeping, professional services) run on a separate
axis, the **procurement register**: contract, PO, bill, three-way match, tax flags, export to Tally or Zoho. It is
recorded only and **never paid by PropSquare**. Payout truth follows VX-10 and D13 from the earlier study.

---

## 6. Capability themes

> *Revision 2: the owning contexts in this table map onto the final context map in §11:*
>
> - `maintenance` and `compliance` become **`estate-ops`**.
> - `procurement` becomes a **module of `vendors`**.
> - Worker person records belong to **`visitors`**.
> - The 31 vendor types R1 added (§4) map onto existing themes:
>   - own staff → SVC-03;
>   - premises income → SVC-07/10;
>   - emergency directory → SVC-15;
>   - capex → SVC-12.

The 144 gaps deduplicate into 18 themes. The full matrix is in [02-capability-gap-matrix.md](02-capability-gap-matrix.md)
(and as [CSV](02-capability-gap-matrix.csv)).

| ID | Theme | Owning context (proposed) | Worst verdict | Earlier-study link | Gaps | Representative gaps |
|---|---|---|---|---|---|---|
| SVC-01 | **Vendor party, registry, categories, verification**: tenant-scoped vendor + per-property approval + worker records; category vocabulary with required documents; expiry reminders | new `vendors` | F3 | VX-02 vocab; VX-15 (directory moved out of `maintenance`) | 13 | VBL-G01, VRT-G01/G02, FEL-G01, REG-G01/G02 |
| SVC-02 | **Vendor identities, roles, vendor portal**: vendor roles, grant expiry, MFA for multi-tenant users, platform suspend, vendor supervisor login, vendor portal | identity | F2/F3 | VX-17 | 8 | VBL-G02/G03/G04, VRT-G12, DLS-G13 |
| SVC-03 | **Gate passes, worker access, attendance**: pass-holder registry outside residency, household links, check-in/out, delivery pre-approval, access rules as data, restrictions with due process, low-end guard device, worker and goods passes tied to permits | new `visitors` | F3 | VX-15 `visitors`; R2 visitor mgmt | 14 | DLS-G01..G04, G08, G16, G22, HRS-G03 |
| SVC-04 | **Mailroom and lockers**: parcel intake, notify, code handover, proxy collection; locker provider events | `visitors` (+ integrations) | F3/F4 | — | 2 | DLS-G05/G06 |
| SVC-05 | **Property permissions**: work-permit aggregate (move, renovation, interior, facade, EV charger, CCTV), multi-step approvals, shared approval engine (maker-checker), inspections with photos | `maintenance` (+ bookings, receivables) | F3 | VX-10 approvals; RWA-04 | 5 | HRS-G01/G04/G11, UTL-G15, VRT-G20 |
| SVC-06 | **Vendor as billable party (B2B)**: organisation payer with GSTIN, legal name, place of supply; recharges; festival-committee stall receipts | receivables | F2 | VX-05 payer/billing profile; VX-11 tax docs | 7 | VBL-G09/G11, DLS-G09, FEL-G02, REG-G11 |
| SVC-07 | **Space licences, concessions, revenue share**: kiosk, laundry store, car-wash bay, canteen, tower/IBS/ISP rack; space inventory; turnover declarations, minimum guarantee; caterer as second collecting entity | receivables + `leasing` | F2/F3 | CAP-06, CAP-11, VX-06, VX-12 | 9 | UTL-G11/G13, FEL-G03/G04/G13, VRT-G16 |
| SVC-08 | **Metered utilities and pass-through**: meters and readings, `metered` plan line with tariffs as data, quantity/rate on lines, per-line tax treatment (pure agent), cost statement and no-profit-no-loss report, common-cost allocation, CSV import, AMR/prepaid/EV adapters | receivables (+ integrations) | F2/F3 | CAP-06; BIL-18 (R2); VX-11 | 12 | UTL-G01..G09, G16 |
| SVC-09 | **Deposits, credit notes, refunds, TDS**: long-lived move/renovation deposit, refund to source, mess rebates as credit notes, TDS receivable | receivables | F2 | CAP-07/08/09; VX-10, VX-11 | 4 | HRS-G02/G05, FEL-G11, UTL-G12 |
| SVC-10 | **Vendor and service bookings**: provider party, non-member and vendor bookers, stalls and bays, lift/loading bay, recurring batches, multi-resource, vendor caps for prime time, event-vendor panels, property-run class plans | bookings | F2 | CAP-12; VX-14 | 10 | FEL-G05..G10, HRS-G06, DLS-G11 |
| SVC-11 | **Work orders, helpdesk, snagging, service history**: work orders to vendor technicians, unit ↔ common reclassification, defect-liability workspace owned by the association, society-wide service drives, unit service history | `maintenance` | F3 | CAP-16; R2 helpdesk | 7 | VBL-G07, HRS-G09/G10/G14/G17, VRT-G06 |
| SVC-12 | **Procurement, contracts and payables register**: AMC/contract rate models, request → quotes → committee approval → PO, contract-staff attendance, bill capture and three-way match, TDS/RCM flags, Tally/Zoho export, principal-employer checklist, committee governance aids | new `procurement` (or within `vendors`) | F3 (F4 for payment) | CAP-15 export; VX-10; R3 vendor contracts | 12 | VRT-G04..G11, REG-G14/G15 |
| SVC-13 | **Compliance registers**: owner-side statutory register, waste/SWM log, BMW manifest, school-transport compliance, connectivity-rating evidence | `compliance` | F3 | CAP-16; VX-15 | 5 | VRT-G03/G17/G18, DLS-G17, UTL-G18 |
| SVC-14 | **Communications, offers and marketing consent**: `promotional` category with separate consent purpose, organisation recipients, interest-list audiences, property-authored-only vendor content with a sponsored label, provider outage notices by structure node | communications | F2 | VX-04 consent | 6 | VBL-G14, FEL-G16/G17, REG-G08, UTL-G17 |
| SVC-15 | **Integrations, discovery, payment hand-off**: outbound webhooks and service accounts, deep-link directory, aggregator pass requests, "available providers" page, display-only vendor payment handle, masked contact relay | `integrations` + `vendors` | F2/F3/F4 | CAP-15; VX-16 | 7 | VBL-G17/G18, DLS-G07, REG-G07/G16 |
| SVC-16 | **Privacy, safety, trust and ratings**: worker-data consent and retention, consumption-data privacy, children in vendor activities, ratings tied to recorded visits with moderation, incident and suspension workflow, intermediary terms and grievance officer, dark-pattern self-audit | cross-cutting (`vendors`, identity, audit) | F2/F3 | CAP-03; security model | 11 | DLS-G15, FEL-G15, REG-G03/G05/G06/G09/G10 |
| SVC-17 | **Vendor and gate reporting**: gate and delivery analytics (aggregate), vendor scorecards | reporting | F2/F3 | CAP-17 | 2 | DLS-G18, VRT-G14 |
| SVC-18 | **Rejected or gated money flows and guards**: consumer→vendor payment, checkout, wallets, commission, ads, home health, worker ledger (all rejected); split settlement (counsel-gated); the architecture guard that enforces this | — / CI | F4 | Q-13, VX-10 | 10 | VBL-G10/G12, DLS-G20, FEL-G20/G21, HRS-G16, REG-G12/G18/G19 |

**Overlap with the earlier study.** SVC-06, 07, 08 and 09 are the same Receivables foundation the vertical study
put on its critical path: payer model, collection routes, rating bases, tax documents, deposits and refunds. The
vendor ecosystem **adds demand** for that work; it does not create a second programme. SVC-03, 05, 11, 12 and 13
are the estate-operations line (CAP-16), now sized for consumer-facing vendors as well as facility vendors.

---

## 7. What fits today

| Need | Built capability | Verdict | Gap to close |
|---|---|---|---|
| Kiosk, laundry store, ISP rack room, telecom tower licence | Unit `other`, occupancy `lessee`, fee plan, invoice run, gapless invoice and receipt | F1 | Vendor as payer (SVC-06), GSTIN on invoice, TDS receivable, escalation (`leasing`) |
| Society-run car-wash bay, laundry machines, banquet hall | Amenity, slots, pricing, paid booking saga, deposits | F0 | Vendor bookers (SVC-10) |
| Move-in/out lift booking with approval and deposit | Amenity with approval, BKG-12 deposit, cancellation policy | F0 for a day slot | Permit aggregate, long-lived deposit, goods pass, non-member booker |
| Move or NOC fee, damage charge | Ad-hoc invoice, gapless numbering | F0 | — |
| Dues clearance before a move-out NOC | Account standing (published query, defaulter block) | F0 | Wire it into the permit flow |
| Shutdown/outage and vendor-drive notices | Communications templates, quiet hours, preferences | F0 | Provider-authored, moderated (SVC-14) |
| Vendor technician serving many properties or tenants | Global `identity.user` with per-tenant grants | F0 | Grant expiry, MFA, vendor roles (SVC-02) |
| Mess charge for a hostel | Charge head, fee plan | F0 | Rebates as credit notes, per-meal counts |
| Pest-control drive billed per unit | Ad-hoc charge or one-off run | F1 | Opt-in list (SVC-11) |
| Anything involving the vendor as a party, passes, permits, work orders, procurement, meters | — | — | F2/F3 themes |

---

## 8. Findings by track

### Track A — Platform baseline

- **Seams:**
  - module flags are a plain code list with no DB CHECK, so new modules are cheap;
  - users are already global with grants per property;
  - space licensing works today;
  - property-run services fit as amenities;
  - notices from any context go through ADR-0018.
- **Blockers:**
  - one gateway credential per collecting entity, so consumer→vendor payment is impossible without someone holding
    money. That is correct and should stay;
  - the BRD puts the marketplace out of scope;
  - there are no payables, and payout truth has no ruling (D13);
  - roles are a closed list and grants never expire;
  - DPDP for worker data;
  - a billable party is a unit or a member only, with no B2B tax-invoice fields.
- **Actor model (recommended):**
  - **Vendor record:** tenant-scoped, with a per-property approval row.
  - **Workers:** global users only if they sign in. Most workers (maids, drivers, milk delivery) get **pass-only
    records** in `visitors`, never residency members.
  - **Platform-wide vendor profile:** only after a marketplace ruling and counsel, holding public business facts
    only.
  - **Context:** a separate `vendors` context, not a sub-module of `maintenance` (amends VX-15).

### Track B — Daily living and doorstep

- **Verdict:** PropSquare should not order, schedule or settle doorstep services. Its fit is **access**:
  - who may enter which unit, and when;
  - parcels;
  - the property's licence income from vendors.
- **High gaps (`visitors` context):**
  - a pass-holder registry kept outside residency;
  - one worker linked to many households;
  - gate check-in/out and attendance;
  - delivery pre-approval;
  - a mailroom with code-based handover;
  - consent and retention for worker data;
  - guard-device constraints (low-end Android, shared device, poor network, multilingual). This conflicts with the
    MVP's connectivity assumption and needs a ruling.
- **Wedge:**
  1. Licence fees for kiosks, haat stalls, laundry stores and car-wash concessions.
  2. Then gate and mailroom, positioned as **no ads, privacy-first, able to run alongside MyGate or ADDA**.

### Track C — Utilities, connectivity and energy

- **Fit:** pass-through utility billing fits the receivables core (F0 for charge heads, runs, gapless numbering and
  verified payments). Real metering is F2:
  - no `metered` line kind;
  - no quantity, rate or reading on invoice lines;
  - no per-line tax treatment;
  - one collecting entity per property.
- **Regulation (to verify):**
  - the 2024 amendment to the Electricity (Rights of Consumers) Rules requires **no-profit-no-loss** under
    single-point supply;
  - CBIC Circular 206/18/2023 treats electricity recovered at actual cost as **pure agent**.
- **Direct-billing providers:** ISPs, DTH, CGD gas and EV charge-point operators bill consumers directly.
  PropSquare handles access, licences, rooftop and riser space, permits, notices and **TRAI digital-connectivity
  rating evidence**.
- **Wedge:**
  1. Metered pass-through: CSV reading import, `metered` line, slab tariffs, tax treatment per line, no-profit
     report.
  2. Then a provider and space-licence register that publishes schedules to receivables.
- **Prepaid meters:** view-only, or with the association as payee. Never a balance held by PropSquare.

### Track D — Home repair and on-demand

- **Verdict:** the money, risk and regulation sit in the resident–technician deal. The value is the **property
  permission** around it.
- **Rule:** make "no own marketplace" a fixed rule. Collecting for technicians would trigger GST s.9(5) (18% on
  plumbing and carpentry supplied by unregistered vendors), TCS, marketplace duties, aggregator contributions and
  RBI payment-aggregator rules.
- **Wedge:** move-in/move-out and renovation/interior permits. They reuse lift booking with approval, BKG-12
  deposits, ad-hoc invoices, the dues check and communications, plus visitor passes (R2) and long-lived deposits
  (VX-10).
- **Next:** a vendor directory curated by the society (documents, expiry dates, verification flag). It has no
  payments and no public ratings.
- **On-demand work** goes to Urban Company–class partners through deep links.
- **Defect liability:** the association must own the defect-liability log. When the developer is the customer, it
  must not administer claims against itself.

### Track E — Food, education, wellness, lifestyle

- **Verdict:** vendors are **users of the property's space and payers to the property**:
  - licence fees and revenue share;
  - room rental, panel fees and outside-caterer levies.

  No consumer→vendor money: no meal wallets, café ordering, class-fee collection or home-health booking.
- **Fit today:**
  - fixed concession fee and mess charge: F0;
  - trainers on rooms: only by faking them as members.
- **Needs extensions:**
  - revenue share;
  - recurring batches;
  - event-vendor panels;
  - mess rebates;
  - vendor bookers;
  - children's controls;
  - an interest-list audience;
  - a vendor-content policy (blocked categories such as financial products and junk food near schools).
- **Wedge:** a "concession and panel" pack.
- **Open owner question (D-FEL-1):** does PropSquare *ever* facilitate vendor-to-consumer transactions?

### Track F — Facility-side and vertical vendors

- **Verdict:** no vendor capability exists today, by design. Most needs are F3: `maintenance`, `compliance`, and
  `vendors`/`procurement`.
- **Payables boundary:**
  - approve and record vendor bills, then export them to Tally or Zoho;
  - never pay vendors, never run payroll, never act as the books of account;
  - payables stay outside Receivables and its numbering.
- **Top gaps:**
  - vendor master;
  - documents with expiry (PSARA, lift and fire agency licences, waste agreement, EPF/ESI codes);
  - principal-employer monthly checklist (contract labour, EPF/ESI);
  - quotes, committee approval and three-way match;
  - TDS and GST reverse-charge flags;
  - Tally/Zoho export;
  - isolation for vendors serving many tenants.
- **Wedge:** a "vendor and compliance register" as the first slice of estate operations.
- **Channels:** IFM firms, security agencies, CA firms. The client keeps ownership of the tenant.

### Track G — Regulation, money, trust

- **Posture:** "directory and facilitation, never merchant of record" (§3).
- **Constraints:**
  - RBI PA Master Direction 2025 (updated 11 Nov 2026): ₹15 crore net worth rising to ₹25 crore, escrow, and **"a
    PA shall not carry out marketplace business"**;
  - GST s.9(5)/s.52 and TDS s.393(1) are triggered by supply through the platform;
  - Social Security Code aggregator contribution of 1–2% (whether notified is disputed); Karnataka Act 72 of 2025
    and Telangana 2026 levy welfare fees;
  - E-Commerce Rules, dark-patterns guidelines, IT Rules;
  - DPDP; TRAI TCCCPR for promotions.
- **Business models:**
  - **Adopt:** directory inside the subscription; paid tier for the register, gate and ratings; property income
    from vendors (M4); background-check referral with the payer paying the provider directly.
  - **Explore (R3):** B2B SaaS for vendor firms.
  - **Reject:** commission, lead fees, vendor listing fees, ads, data products, marketplace or PA.
- **Biggest open item:** one combined counsel and CA opinion on whether a **directory with no ordering** makes
  PropSquare an e-commerce entity or operator, or an aggregator. Bundle it with LG-01/04/05.

---

## 9. Regulatory, tax and labour landscape

Track G has the detail, with each source marked [P] primary, [S] secondary or [R] recollection. Every row needs
counsel or CA confirmation.

| Area | Rule (as reported) | Design impact | Theme |
|---|---|---|---|
| Payments | RBI Master Direction on Payment Aggregators (15 Sep 2025, updated 11 Nov 2026): authorisation, net worth, escrow; a PA may not run a marketplace; marketplaces must use onboarded sellers; Razorpay Route's payer-payee transparency requirement (deadline 31 Dec 2025) | Never route, split or hold vendor money; Route only counsel-gated (L7) | SVC-18 |
| Wallets | RBI PPI Master Direction: a closed-loop PPI is exempt only for the issuer's own goods and services | No multi-vendor wallet; club-only prepaid = advance credit | SVC-18 |
| Mandates | RBI e-mandate framework 2026: pre-debit notice, AFA thresholds | Vendor subscriptions only on the vendor's own merchant account | SVC-15 |
| BBPS | Bharat Connect "Housing society maintenance" category | Option for the property's own dues (R2+) | — |
| GST, e-commerce | s.9(5) notified services (housekeeping incl. plumbing and carpentry; restaurant services) make the ECO liable; s.52 TCS 0.5% | No order-taking for third-party supplies | §3 |
| Income tax | Income-tax Act 2025 s.393(1) TDS 0.1% on e-commerce (formerly 194-O); s.393 rent TDS ₹50,000/month; contractor TDS | TDS receivable (SVC-09); TDS flags on vendor bills (SVC-12) | SVC-09/12 |
| GST, property | Electricity at actual cost as pure agent (Circular 206/18/2023); RCM on security services from non-body-corporate suppliers; licence fees taxable 18% | Per-line tax treatment; RCM flags | SVC-08/12 |
| Consumer protection | E-Commerce Rules 2020 (marketplace duties, grievance officer, seller details); Dark Patterns Guidelines 2023; BIS IS 19000:2022 online reviews | Directory terms, grievance officer for listings, reviews tied to recorded visits, no paid ranking | SVC-16 |
| Intermediary | IT Act s.79 and IT Rules 2021 | Takedown and grievance process for vendor content | SVC-16 |
| Labour (gig) | Code on Social Security 2020: statutory range 1–2% of turnover capped at 5% of payouts; **rate and start date not notified as of Sep 2026 [S]**; Rajasthan 2023, Karnataka 2025 (Act 72), Telangana 2026 welfare fees | Do not be an aggregator: no allocation, no payouts | SVC-18 |
| Labour (contract) | Contract Labour Act / OSH Code 2020, minimum wages, EPF/ESI principal-employer liability | Principal-employer monthly checklist for societies and institutions | SVC-12 |
| Security | PSARA 2005 and state rules | PSARA licence document type with expiry and a look-up link | SVC-01/12 |
| Electricity | Electricity (Rights of Consumers) Rules 2020 and 2024 amendment (single-point supply, no-profit-no-loss, prepaid smart meters, EV charging); MoP EV charging guidelines 2024; rooftop solar (PM Surya Ghar, net or group metering) | Metered pass-through with cost statement; EV kWh billing; charger permits | SVC-08/05 |
| Telecom | Telecommunications Act 2023; Right of Way Rules 2024; TRAI Digital Connectivity Rating of Buildings regulations 2024 | Provider access permits; connectivity-rating evidence pack | SVC-13/05 |
| Gas | PNGRB / CGD authorisation | Access and permits only | SVC-05 |
| Metering accuracy | Legal metrology and CEA metering regulations for sub-meters (unconfirmed) | Meter accuracy class and calibration due date as attributes | SVC-08 |
| Food | FSSAI registration/licence (home chefs, caterers); FSSAI school-children regulations 2020 | FSSAI document type; school blocked-category list | SVC-01/14 |
| Children | POCSO; MoE coaching guidelines (advisory); DPDP children | Guardian-only enrolment; verification status for tutors; no child tracking | SVC-16 |
| Health | Telemedicine and home-health boundary; DPDP health data | Passes with no reason; home-health booking rejected | SVC-18 |
| Waste | SWM Rules 2016 (bulk generators), BMW Rules 2016, e-waste rules | Waste/SWM log; BMW manifest | SVC-13 |
| Data | DPDP Act 2023 / Rules 2025 (notified 13 Nov 2025; Rule 4 from 13 Nov 2026; most obligations from 13 May 2027; Gazette check pending, LG-04); Aadhaar Act | Worker data with purpose and retention; no Aadhaar number; processor terms with vendors | SVC-16 |
| Messaging | TRAI TCCCPR 2018 (promotional vs transactional, DND), WhatsApp business policy, ASCI | Separate promotional category and consent; sponsored label | SVC-14 |
| Telecom exclusivity *(rev. 2)* | DoT and TRAI positions against exclusive in-building and passive-infrastructure arrangements; RoW Rules 2024 consent regime | Provider licences non-exclusive by default; exclusivity needs a recorded committee reason (V21) | SVC-07 |
| Association tax *(rev. 2)* | Vendor and licence income is outside mutuality; exempt supplies count towards the GST registration threshold [R, CA]; TDS deducted by banks and telcos | GST-threshold monitor per collecting entity; separate entity per tax profile (CAP-10); TDS receivable | SVC-07/09 |
| Watch list *(rev. 2)* | Draft Electricity (Rights of Consumers) Amendment Rules 2026 (MoP, Nov 2026; proposed from 1 Apr 2027); state domestic-worker laws and boards (e.g. Karnataka bill, Maharashtra 2008 board); GST s.9(5) local delivery through an ECO (reported from 22 Sep 2025, unverified) | Re-check before SVC-08 and SVC-03 design; CA and counsel questions | SVC-08/03 |
| Finance solicitation | IRDAI / SEBI rules on distribution and solicitation | No channel for financial-product vendors | SVC-14 |
| Housing bye-laws | Model bye-laws (e.g. Maharashtra) for renovation, NOC and deposits; RERA 5-year defect liability | Permit rules as data; snag workspace owned by the association | SVC-05/11 |

---

## 10. Market, competitors and business models

**Competitors and incumbents** (vendor claims unverified):

| Segment | Players | How they monetise vendors | Our angle |
|---|---|---|---|
| Society super-apps | MyGate, NoBrokerHood, ADDA, ApnaComplex | Free or cheap to societies; revenue from ads, a services marketplace, fintech and partner integrations | **Ad-free, privacy-first, finance-grade** (gapless receipts, audit); can run alongside them; association-aligned governance |
| Home services | Urban Company (incl. InstaHelp), NoBroker services, Housejoy, Justdial/Sulekha (leads) | Commission and lead fees | Deep-link partner; we own permits and access, not the job |
| Quick and subscription commerce | Blinkit, Zepto, Instamart, Flipkart Minutes, Country Delight, BB Daily, Milkbasket | Retail margins | Access pre-approval and mailroom only |
| Domestic help platforms | Snabbit, Pronto, InstaHelp, Bookmybai | Per-booking fees | Pass requests through integrations (F4) |
| Utilities | Airtel, JioFiber, ACT, Excitel, LCOs; Tata Play; IGL/MGL/Adani Total Gas; Statiq, ChargeZone, Tata Power EZ; smart-meter vendors | Direct consumer billing | Access, permits, licences, pass-through billing, rating evidence |
| CAFM and IFM | Facilio, Asset Infinity, IFM companies (Sodexo, ISS, JLL, CBRE, Updater, BVG, Quess) | SaaS and services | Register, procurement and compliance for societies; IFM as channel |
| Accounting | Tally, Zoho Books | Licences | Export target for payables |
| Verification | AuthBridge, IDfy, OnGrid | Per check | Partner; payer pays directly |

**Business-model verdicts** (Track G §9):

| Model | Verdict |
|---|---|
| M1 property-curated directory inside the subscription | **Adopt** (base layer) |
| M2 paid tier: vendor compliance register, gate, ratings | **Adopt** (fits the Q-02 meters) |
| M3 B2B SaaS for vendor firms (job cards, staff attendance, invoices to the property on the vendor's own merchant account) | **Explore, R3** |
| M4 property income from vendors (licences, concessions, access fees) | **Adopt later** (needs the payer model), with transparency to residents |
| M10 background-verification referral (payer pays the provider) | Conditional; disclose any referral fee to the property |
| M12 partner bundles (ISP offers) | Defer; property opt-in only |
| M5 lead fees, M6 vendor listing subscription, M7 commission, M8 ads, M9 property cut of vendor sales, M11 data products, M13 marketplace/PA | **Reject** |

**Positioning (revised).** The buyer is the **tenant**, per BRD Q-11: a developer during handover, a management
company, a club, or an institution's estate office. A self-managed RWA is a buyer only if Q-11 is extended (V14).
The pitch to the buyer:

> "Run every vendor at your properties from one place: verified, compliant, recorded, ad-free, with the
> association able to see what it needs to."

The association is the buyer's client. The committee-governance aids (published vendor selection, interest
declarations, three quotes, scorecards visible to the association) keep that relationship healthy and protect the
buyer against kickback perceptions.

**"Ad-free" means** that PropSquare shows no digital ads and sells no data (V16). The property may still license its
own physical space for activations, hoardings, shoots, ATMs and vending, under committee approval and published
rates. That is property income at L5.

**Association vendor fees** (registration or pass fees charged to car cleaners, laundry vendors and delivery hubs)
are L5 property income (V17). They are off by default for individual domestic workers, capped and published, and
need a state-law check.

**The tax burden on associations** must be shown wherever L5 income is enabled (§9).

---

## 11. Proposed context map

*Revision 2: R2's consolidated map replaces the first draft's seven new contexts.* It builds on the earlier study's
map ([../vertical-expansion/artifacts/context-map.md](../vertical-expansion/artifacts/context-map.md)). The detailed
draft, with schema sketches and events, is in [artifacts/context-map.md](artifacts/context-map.md).

**The count:** four new contexts now and `leasing` later. That makes 12 contexts now and 13 with `leasing`. Each new
context costs about 0.5–1 TI to scaffold.

| Context | Status | Owns | Never |
|---|---|---|---|
| **`vendors`** | new | <ul><li>Vendor organisation (tenant-scoped) and per-property approval</li><li>Categories and required document types (NULL-tenant platform rows plus tenant overrides)</li><li>Organisation documents with validity</li><li>Related-party flag (P4)</li><li>Suspension with due process</li><li>Display-only payment handle</li><li>Feedback and ratings (later)</li><li>**Procurement module** (flag `procurement`): contracts/AMC, request → quotes → award, PO, vendor-bill register with three-way match, TDS/RCM flags, principal-employer checklist, capex projects, Tally/Zoho export</li></ul> | Person records of workers; gateway orders; Receivables writes; `number_series`; amounts other than `recorded_*_minor` |
| **`estate-ops`** (merges the earlier VX-15 `maintenance` and `compliance`) | new | <ul><li>**Permit** process manager (move, renovation, interior, tenant move-in, facade, EV charger, CCTV, technician, shoots, camps)</li><li>Inspections and evidence</li><li>Tickets and work orders</li><li>Assets and PPM</li><li>Statutory register</li><li>Waste and BMW logs</li><li>Transport compliance</li><li>Connectivity evidence</li></ul> | Posting money; issuing passes; editing bookings directly |
| **`visitors`** | new (BRD R2) | <ul><li>`pass_holder`: the worker person record, per-tenant id, verification status only</li><li>Household links</li><li>Passes and gate events</li><li>Attendance, including the property's own staff shifts</li><li>Delivery pre-approval</li><li>Mailroom</li><li>Restrictions</li><li>Owner-delegate viewing passes</li></ul> | Health reasons or trades shown for sensitive categories; gate rules keyed on account standing; balances |
| **`integrations`** (earlier VX-16) | new | <ul><li>Tenant-scoped partner connections (ADR-0016 shape)</li><li>Inbound projections, the `ext.*` contract, outbound subscriptions, deep-link directory</li></ul> | PII outside the allowlist (allowlist gains `*Qty` and `*Units`) |
| `leasing` (earlier VX-12) | later | Licence and concession agreements, escalation | Posting (publishes schedules only) |
| receivables | extend | <ul><li>Vendor party (`billable_account.vendor_id`)</li><li>Recipient snapshot and document kind</li><li>Per-line tax treatment</li><li>`collecting_entity.relationship_code` (never a vendor)</li><li>Deposit liability (VX-10a)</li><li>Credit notes, TDS settlements</li><li>Meters, readings and tariffs as billing inputs</li><li>Invoice origin keys</li><li>New events `invoice.settled` and `invoice.reopened`</li></ul> | Consumer→vendor money; vendor as collecting entity |
| bookings | extend | Booker kinds (non-member, vendor), permit-linked bookings (`approval_source = permit`), vendor caps, series, stalls | — |
| identity | extend | `ExternalRoles` (not staff), `subject_org_id`, `expires_at`, MFA for users in 2+ tenants, platform suspend | Counting external roles as staff |
| communications | extend | `promotional` category and consent purpose, organisation recipients, interest lists | Vendor-authored broadcasts |

**Changes to the earlier study's drafts:**

- **VX-15** is split into `estate-ops` and `visitors`. The vendor directory moves to `vendors`.
- **VX-05:** a vendor is a party kind of its own, not an organisation member.
- **VX-06:** add `relationship_code`.
- **VX-10:** carve out VX-10a.
- **VX-04:** add a promotional consent purpose.
- **VX-15, VX-16 and VX-17:** event names become kebab-case.
- **Shared approval engine:** a pure policy module in the shared kernel. Each context persists its own approvals.

---

## 12. Recommended offers and sequence

*Revision 2: merged with the earlier study's wedges, segmented, and sized. Effort is from R3 §5.2: ±30%, in
team-iterations (TI), after MVP launch, using the same gated workflow. At today's pace 1 TI ≈ 1–2.5 calendar weeks.
I6, the paid-booking saga, is the yardstick for any offer that moves money across contexts.*

### 12.1 Before any code (W0, no engineering)

- **BRD amendment.** P1–P4 and the essential-access rule become BRD §7 rules. Vendor requirements are tagged into
  R1–R3 with new prefixes `VND`, `VIS`, `MLR`, `PMT`, `PRC`, `MTR`. "Marketplace" stays out of scope.
- **Counsel and CA brief**, bundled with LG-01, LG-04 and LG-05 and the earlier study's adviser brief. It asks:
  - whether a directory with no ordering makes PropSquare an e-commerce entity, operator or aggregator;
  - the lawful basis for worker data, and how fiduciary roles split between household and property;
  - photos and Aadhaar copies;
  - POCSO reach for clubhouse classes;
  - ratings and suspensions (defamation, livelihood);
  - association vendor fees and telecom exclusivity;
  - L5 tax on associations, pure agent for electricity, s.9(5)/s.52/s.393, TDS receivable, RCM;
  - breach notice to people who are not users;
  - state domestic-worker boards.
- **Owner rulings:** V1–V21, especially **V9** (offline guard), **V12** (gate options), **V14** (buyer), **V19**
  (merged roadmap and D5).
- **Discovery:**
  - a guard-device field study in 3–5 societies;
  - willingness to pay against free incumbents;
  - 2–3 design partners per segment pack.
- **Nothing in I8.** No vendor tables, roles, enums or flags in MVP iterations (NN 1).

### 12.2 Common minimal slice

| Step | Size | Content | Depends on |
|---|---|---|---|
| G | 0.5–1 TI | Guard rules G1–G8, splitting Receivables' public surface, composition files per context, fail-closed `invoice_guard` (R2-F08) | — (protects both studies) |
| **Permit v0** | **2–3 TI** | <ul><li>Permit rules as data</li><li>Request</li><li>Dues check (published `AccountStanding`)</li><li>Maker-checker approval</li><li>Lift or loading-bay booking with a day deposit (BKG-12)</li><li>Fee by outbox → ad-hoc invoice</li><li>Notices</li><li>Front-desk "today's permits"</li><li>Printable permit QR with a UUID</li><li>Flag `permits`</li></ul> | Built code only; `estate-ops` skeleton |
| **Gate-lite** (optional, V12-b) | +1–2 TI | Household pre-approval and daily-help passes checked by the guard on any phone in the PWA; online only | Validated in discovery; V9 |

### 12.3 Segment packs (chosen by pilot segment, Q-06)

| Pack | Offers | Size (minimal → full) | Hard dependencies |
|---|---|---|---|
| **Developer handover** | Full permits (long-lived deposit VX-10a, crew and goods passes, inspections), snagging workspace owned by the association, tenant move-in permit | 4–6 TI (+3–4 with refunds) | VX-10a; document pipeline |
| **Managed residential** | Vendor and compliance register → gate, daily help and mailroom → own-staff attendance | 3–4 → 4–6 TI (register); 6–8 → 8–11 TI (gate) | Earlier CAP-01 vocabularies, VX-17 roles; for the gate, consent ledger (CAP-03), V9/V12, **99.9% availability measured for a quarter**, paper-fallback runbook, k6 load test of 2,000 entries per hour |
| **Club (MVP segment)** | Vendor bookings and concession pack: trainers, coaches, stalls, event-vendor panels, caps, interest lists; concession licence and revenue share | 1–1.5 → 1.5–2.5 TI (bookings); + property income 1.5–2.5 → 2–3 TI | Earlier CAP-12; property-income needs the Receivables foundation |
| **Commercial / premises income** | Property income from vendors (vendor party, licences, revenue share, minimum guarantee, TDS receivable, GST-threshold monitor), premises commercial income, ISP/tower licences | 1.5–2.5 → 2–3 TI | Earlier W1 (routes, billing profile, recipient GSTIN, tax docs), W2 payer, W3a rating bases; it rides the Receivables lane |
| **Utilities-heavy (NCR, single-point supply)** | Metered pass-through (BIL-18 is already R2): meters, CSV import, `metered` line, slab tariffs, cost statement, no-profit-no-loss report; adapters later | 2.5–3.5 → 3–4.5 TI (+1.5–2.5 adapters) | Per-line tax and entities (W1), **VX-07 schedule re-key** (W3a); CA ruling on pure agent |
| **Institution / estate ops** | Procurement module (contracts, bill register, approvals, export → quotes, three-way match, TDS/RCM, principal-employer checklist, capex) + work orders and PPM + statutory register | 3–4 → 4–6 TI (+3–4 work orders) | Approval policy (built in permit v0), export (CAP-15); **V19 amends or confirms D5** |
| Cross-cutting | Retention sweeper and worker subject, document pipeline with AV scan, guards, log redaction, ratings when ruled | 3–5 TI | — |

**Roll-up:**
- The full vendor layer is **about 28–44 TI**.
- Offers 2, 3 and 6 replace the earlier W5 estimate of 10–12 TI, so the **net addition to the earlier 33–44 TI
  programme is about 21–36 TI**.
- The Receivables critical path does not get longer. But the commercial and utilities packs cannot start before the
  earlier W1–W3a land.

**Three lanes**, each in its own contexts:

- **Lane A, Receivables:** W1 → W2 payer → W3a → property income → metering.
- **Lane B, operations:** permit v0 → register → gate (after the rulings and the availability measurement) →
  procurement.
- **Lane C, bookings and identity:** CAP-12, VX-17, vendor bookings.

At three lanes, the full layer takes roughly 9–18 months after launch.

**Skills to add:**
- field UX for low-literacy, multilingual guard and worker flows;
- offline PWA engineering (if V9 allows), or the R1 native app;
- integrations and partner management;
- a QA lab of real low-end Android devices;
- field onboarding and support;
- DPO and counsel time.

**Flags.** Module codes `permits`, `vendors`, `gate`, `mailroom`, `vendor_income`, `metering` and `procurement`, all
off by default per property, with `ModuleDependencies` declared. Sub-features are flagged too:

- `gate.offline_queue`
- `gate.worker_photo`
- `gate.aggregator_requests`
- `vendors.ratings`
- `vendors.individual_documents`
- `vendors.cross_tenant_copy`
- `metering.adapters`

**A flag may turn a feature off, never a control.**

**Not planned:**
- **Split settlement (L7):** only with counsel sign-off, a design partner and LG-01 reopened.
- **Marketplace (L8):** rejected.

---

## 13. Risks against non-negotiables

| Risk | Non-negotiable or rule | Mitigation |
|---|---|---|
| Money for a vendor's supply enters the property ledger or a gateway order | NN 9, NN 6, BR-PAY-08, Q-13 | P2; guard rules G1–G8; a vendor is never a collecting entity (`relationship_code`, G6); payment handle is display-only; no `payment` row ever |
| Order-taking makes PropSquare an e-commerce operator or aggregator even without money | Tax and labour law; BRD out-of-scope marketplace | P1; directory terms; counsel opinion |
| Customer is also the vendor (management company supplies the manpower; developer in the defect period); platform-owner affiliates | Neutrality, customer trust | P4; related-party flag with disclosure; scorecards visible to the association; no badge without association approval |
| Access used as coercion against defaulting households | Essential services; contested legality | Essential-access rule: no gate rule on account standing |
| Vendor users across many tenants; vendor supervisors issuing physical access | NN 3 tenant isolation | Tenant-scoped vendors; `subject_org_id`-scoped grants with expiry; MFA for users in 2+ tenants; supervisors request, the household or property approves; isolation tests on every `ps_system` path |
| Pass tokens and handover codes as bearer credentials for a door | Security (ASVS L2) | CSPRNG, stored hashed, attempt limits, single use for handover, short validity, a revocation propagation target, signed offline events, treated as secrets in logs (ADR draft SV-05) |
| Worker personal data for people who are not users (photos, IDs, verification) | DPDP; no PII in logs | Pass-holder subject per tenant (no cross-tenant linking); crypto-shredding; notice at the gate in the worker's language; status-only verification; no Aadhaar number or copies; photos off by default, EXIF stripped, no face matching; retention per class (ADR draft SV-06) |
| Document uploads (licences, challans, certificates) | Security, DPDP | Antivirus scan before release, type allowlist, EXIF strip, identity documents refused by default |
| Health inference through vendor category | Boundary principle | Sensitive categories shown to the guard as "visitor"; no category analytics |
| Children in vendor activities | DPDP children; POCSO | Guardian-only; blocked on CAP-03; no child data on passes or devices |
| Behaviour revealed by consumption or delivery data | DPDP purpose limitation | Aggregate-only analytics; short retention for interval data |
| Gate availability below a physical-control need | NFR-04 (99.5% MVP) | No gate sale before 99.9% is measured for a quarter; paper fallback; k6 at 2,000 entries per hour |
| Vendor or sponsored content steering residents | Dark-patterns guidelines; ASCI; TRAI | Property-authored only; sponsored label; separate consent; no paid ranking |
| Vendor-specific code branches | NN 12 configuration is data | Categories, document requirements, permit rules, access rules, tariffs and fees as data |
| Payables creep into accounting | BRD out of scope | Procurement records and exports only; `recorded_*_minor`; Receivables numbering untouched |
| Receivables extensions weaken ledger integrity | BR-MNY-03/04/05 | Fail-closed `invoice_guard`; staged expand/contract; NOT VALID → VALIDATE; lock order unchanged; at most one `number_series` row per transaction; reconciliation covers deposit caches |
| Operations at scale (a 1,000-unit society has 1,500–3,000 daily-help links) | Support | Bulk onboarding, L1 at the property and L2 at PropSquare, incident runbook, alerts (R3 §8) |

The full threat model (T-V01..T-V30) and the retention table are in
[artifacts/security-privacy-model.md](artifacts/security-privacy-model.md).

---

## 14. Decisions the business must make

| # | Decision | Recommendation |
|---|---|---|
| V1 *(redrafted)* | Adopt P1–P4 and the essential-access rule as BRD §7 business rules | **Yes** |
| V2 | Does PropSquare ever facilitate consumer→vendor transactions (ordering or payment)? (D-FEL-1) | **No** |
| V3 *(redrafted)* | Sequence | Guard work and permit v0 first, then segment packs chosen by pilot segment (§12) |
| V4 *(redrafted)* | Revenue model, as three questions | (a) Revenue from residents' attention or transactions: **reject**. (b) Flat SaaS from vendor firms: **explore**, counsel-gated. (c) Property income from vendors and premises: **adopt**, transparently |
| V5 | Split settlement for formally contracted vendors (L7) | Defer; counsel-gated; design partner required |
| V6 | Payables boundary | Record, approve and export; never pay; never the books of account |
| V7 | Domestic workers: pass-only records vs global users | Pass-only by default; login only for vendor supervisors |
| V8 *(redrafted)* | Ratings | Private feedback to the property by default; public ratings only for business vendors, after the moderation SOP |
| V9 | Guard device offline mode | Owner ruling after the field study. Recommended design: signed short-lived pass tokens and an idempotent gate-event batch (ADR draft SV-05) |
| V10 | Promotional messages to residents | Property-authored only, labelled, separate consent; financial-product solicitation blocked |
| V11 *(extended)* | Counsel and CA brief | **Now**, bundled (§12.1) |
| V12 *(redrafted)* | Gate options | (a) finance-only coexistence; (b) gate-lite in the minimal slice; (c) full gate (R2). **(b), validated in discovery.** Do not assume incumbents will share APIs |
| V13 | Platform-wide vendor profiles | Not until V2 and counsel; it would change ADR-0012's platform scope |
| V14 *(new)* | Buyer of the vendor layer | Tenant per Q-11 (developer, management company, club, institution); decide self-managed RWAs together with Q-02 |
| V15 *(new)* | Related-party and neutrality rule | Yes, as P4 |
| V16 *(new)* | Definition of "ad-free" | No digital ads or data sales by PropSquare; physical premises income allowed under committee approval and published rates |
| V17 *(new)* | Vendor fees charged by the association | Allowed as L5; off by default for individual domestic workers; capped; published; counsel check |
| V18 *(new)* | Vendor-firm workspace (M3) timing | Bring a "compliance passport" forward only if an IFM or security-agency channel partner signs; otherwise R3 |
| V19 *(new)* | Merged roadmap with the earlier study; amend or confirm D5 | Required before any BRD amendment |
| V20 *(new)* | Emergency and civic directory | Free in every tier |
| V21 *(new)* | Telecom exclusivity | Non-exclusive by default; exclusivity needs a recorded committee reason; counsel on legality |

---

## 15. Document map

| Path | What it is |
|---|---|
| [README.md](README.md) | Index and reading order |
| [01-consolidated-report.md](01-consolidated-report.md) | This report |
| [02-capability-gap-matrix.md](02-capability-gap-matrix.md) / [.csv](02-capability-gap-matrix.csv) | 144 gaps → 18 themes × 7 tracks |
| [03-cross-functional-review.md](03-cross-functional-review.md) | Dispositions of the 73 review findings |
| [tracks/](tracks/) | Seven track reports A–G with evidence and citations |
| [reviews/](reviews/) | R1 business, product and compliance · R2 architecture · R3 security, delivery, QA and operations |
| [artifacts/](artifacts/README.md) | Developer-ready drafts |
