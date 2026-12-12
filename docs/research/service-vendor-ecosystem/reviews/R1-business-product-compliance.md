# Review R1 — Business, product, commercial and compliance

**Service-vendor ecosystem study** · 2026-12-13 · branch `i7-communications` · **descriptive, non-binding**

> This review creates no requirements, rulings or decisions. BRD section 7, the ADRs, `docs/OPEN_QUESTIONS.md` and
> CLAUDE.md win on any conflict. Nothing here is legal, tax or financial advice. Every legal row still needs counsel
> or CA confirmation (Q-13/LG-01, LG-04, LG-05).

**Panel.** Product head; business and commercial lead; residential-society (RWA) committee member; club and
commercial property manager; institution estate officer; compliance counsel (India: RBI payments, GST, labour codes,
consumer protection, DPDP).

**Read.**
- The study: `01-consolidated-report.md`, `02-capability-gap-matrix.md` and tracks A–G.
- For context: CLAUDE.md and the BRD v0.0.2 extract (business model at line 137, roadmap at lines 160–197, out of
  scope at lines 200–210, later modules at line 1253, Q-02/Q-11/Q-13 at lines 2847–2940).
- `docs/OPEN_QUESTIONS.md` (LG-01..05).
- The earlier vertical-expansion study (`01-consolidated-report.md` §3, §6, §9, §12 D1–D19; and
  `03-cross-functional-review.md`).

Contested legal facts were spot-checked on the web. Sources are listed in §5.

---

## 1. Summary verdict

**Accept with major changes.**

The core posture is right and should stand: no order-taking, no consumer→vendor money, no ads or leads. It is the
cheapest regulatory position, it fits the subscription model (B7) and it fits the "ledger-first, ad-free" story.
The tax and labour analysis behind it (GST s.9(5)/s.52, TDS s.393(1), SS Code aggregator, state gig acts) is sound
and well hedged in Track G.

The weaknesses are commercial and product weaknesses, not regulatory ones:

1. **The proposed binding rule is drafted too broadly.** "Never earns revenue tied to vendors", as a BRD §7 rule,
   would contradict the study's own "explore" verdict on B2B SaaS for vendor firms (M3). It would also block
   property-side income tooling. A §7 rule is nearly impossible to unwind later.
2. **"Ad-free" is conflated with "no commercial income from the premises".** The property's physical media and
   activation income is left out: brand activations, sponsorships, hoardings, lift and lobby screens, film shoots,
   ATM, vending and coin-laundry sites. That is the largest pot of vendor money an RWA or club can earn without any
   digital ads to residents. Leaving it out leaves money on the table for the customer.
3. **The offer sequence is one-size-fits-all and not merged with the earlier study.**
   - It conflicts with earlier decision D5 (estate operations is partner-led; the register comes only with a wedge-3
     design partner).
   - It ignores the MVP club segment: concession, trainer and event-vendor needs sit at #7.
   - It overstates how much of offer #1 is already built.
4. **The buyer is unclear.** BRD Q-11 makes the management company the customer and the association its client.
   The study sells "the vendor layer your association controls". It also never addresses the case where the
   management company is itself the security, housekeeping or IFM vendor, which is common in India. That is the
   biggest neutrality risk in the whole design.
5. **The gate strategy is under-argued.** "Interoperate first" assumes the incumbents will open APIs, which they
   have no incentive to do. Meanwhile PropSquare stays the monthly bill app, which hurts the BRD's consumer-adoption
   metric.

**Finding count:** 1 Critical, 12 Major, 10 Minor (23 in total).

---

## 2. Findings

Severity:
- **Critical:** would lead to a wrong binding decision.
- **Major:** materially changes the recommendation, sequence or commercial case.
- **Minor:** correctness, completeness or wording.

| ID | Severity | Section affected | Finding | Evidence | Recommended change |
|---|---|---|---|---|---|
| R1-F01 | **Critical** | §3 posture, §14 V1, V4; Track G §10 | The posture to be written into BRD §7 says PropSquare "never… earns revenue tied to vendors" and its "revenue stays the tenant subscription". That contradicts three things: M3 "B2B SaaS for vendor firms: Explore, R3" (§10); M10 referral "conditional"; and modules priced on property income. Because §7 rules override everything (BRD §7 preamble: "binding and override other sections"), the wording would forbid a vendor-firm subscription forever. Separately, "revenue tied to vendors" does not say which ties are harmful. | Report §3 last paragraph vs §10 M3/M10; BRD line ~1255 "These rules are binding and override other sections" | Redraft V1 as three testable prohibitions. PropSquare never: **(a)** accepts orders, sets prices, quotes or allocates workers for third-party supplies to consumers; **(b)** collects, holds, routes, splits or instructs consideration for a third-party supply; **(c)** earns revenue that varies with resident–vendor transactions or with residents' attention (commission, leads, ads, paid ranking, data sales). State expressly that a flat subscription paid by a vendor firm for its own B2B tooling, which gives it no access to residents, is **not** barred by the rule (counsel-gated, see V18). Keep the architecture guard (REG-G18) as the enforcement. |
| R1-F02 | Major | §1 bullet "RBI payment-aggregator rules", §9 Payments row | The RBI PA Master Direction 2025 para 10(b) is confirmed: "A PA business shall not carry out marketplace business." But it binds **PAs**, not marketplaces. A marketplace that uses a licensed PA is lawful, subject to para 13(f) (seller onboarding). The executive summary presents 10(b) as the reason PropSquare cannot be a marketplace. That rationale is wrong and an owner or investor can easily rebut it, which weakens the real case: holding money breaks NN 9 and LG-01, and order-taking triggers ECO and aggregator duties. | RBI MD para 10(b), 13(f), 6(a) (fetched 2026-12-13); Track G §2.1 row (c) states it correctly ("a marketplace *or* a PA, never both") | Rewrite the bullet: "If PropSquare took consumer→vendor payments it would either need RBI PA authorisation (₹15 crore net worth, rising to ₹25 crore, plus escrow), and then could not run the marketplace itself (para 10(b)), or it would become a marketplace merchant of a licensed PA with seller-onboarding duties (para 13(f)) and full ECO liability. Either way NN 9 and the LG-01 opinion break." |
| R1-F03 | Major | §12, §14 V3; earlier study D2, D3, D5 | There is no merged roadmap with the earlier study. **Conflict 1:** D5 says the estate-operations line is "partner-led; the compliance register only once a wedge-3 design partner is signed", but this study puts the vendor and compliance register at #2 and procurement at #6. **Conflict 2:** both studies compete for the same W1 Receivables foundation (VX-05 payer, VX-10 deposits, VX-11 tax), and neither says which wedge gets it first. CLAUDE.md requires conflicts between binding sources to be recorded, not chosen silently. The research studies are not binding, but the owner decisions will be. | Earlier `01-consolidated-report.md` §12 D2, D5; this report §11 "changes to earlier drafts" lists VX-15/VX-04/VX-05/VX-11 but not D5 or D2 | Add a "relation to D1–D19" table. Either propose amending D5 (the register is no longer hospital-led because residential demand now justifies it) or move the register behind a design partner. Produce one combined sequence for W1 consumers: permits deposits (VX-10), adults' housing, vendor payer (VX-05). Raise it as new decision V19. |
| R1-F04 | Major | §3, §10 positioning, §12 | The buyer (ICP) does not match the BRD. BRD Q-11 (answered): "the management company stays the customer; the association is its client" (R1). The positioning "the vendor layer **your association** controls" speaks to the client, not the payer. Self-managed RWAs are the core market of MyGate, ADDA and NoBrokerHood for gate and daily help, and PropSquare's tenant model may not sell to them directly at all. The gate offer's competitive logic depends on that answer. | BRD lines ~2930 (Q-11); Track B §8.2; Track G B7 | Add decision V14: who buys the vendor layer (developer during handover, management company, self-managed RWA as its own tenant, club, institution)? Write the value proposition per buyer (§3 below). If self-managed RWAs are in scope, record that as a Q-11 extension. |
| R1-F05 | Major | §3, §5 procurement axis, §13 risks, SVC-12, SVC-17 | Neutrality when **the customer is also the vendor** is missing. Indian management companies often supply the security, housekeeping and technical manpower themselves. Developers supply maintenance during the defect-liability period (Track D notes this only for defects). The design has three-quote procurement, SLA scorecards, three-way match against attendance and committee governance aids. When the management company is both operator and vendor, those features are either neutered or become a weapon in tenant–association disputes. The same applies if OMHOME Services, the BRD's legal owner, or any affiliate ever offers services on the platform: that is self-preferencing. | BRD lines 14–30 (OMHOME owner); Track F §2 (property manager JTBD); report §13 "association conflict of interest" covers committees only | Add a **related-party rule**: a vendor record carries a `relatedParty` flag (tenant itself, tenant affiliate, developer, committee member's interest). Disclosure is mandatory and visible to the association role. Related parties are excluded from any "approved" badge unless the association approves them. Scorecards and attendance reconciliation are visible to the association (R1 role) by right. Add the platform-owner affiliate rule to V1 (no self-preferencing). Add a risk row to §13. |
| R1-F06 | Major | §12 sequence | The sequence is not segmented, so it under-serves MVP clubs and mis-times developer value. **Clubs** (MVP; the seed has "Meadows Club") earn mainly from concessions, trainers, coaches and event-vendor panels (L5 + SVC-10), which sit at #7. **Developers** at handover see 12–24 months of fit-outs on every new tower, so permits and snagging matter most then. **Mature RWAs** care about gate, daily help and (in NCR/DG-heavy markets) utilities. **Institutions** need compliance and procurement. | Report §12; Track E §4.3–4.4; Track C exec summary ("most frequent money flow after maintenance"); BRD Q-06 (high-rise residential pilot, Candeur) | Replace the single list with one common **minimal lovable wedge** (F07) plus segment packs: Club pack (concessions, trainers, event panels), Handover pack (permits, deposits, snagging, crew passes), Society pack (vendor register, property income, gate-lite), Utilities pack (metering), Institution pack (compliance, procurement). Owners pick by pilot segment (Q-06). |
| R1-F07 | Major | §12 row 1, §7 | "Highest fit with built code" overstates readiness. Offer 1 needs: a new permit aggregate (F3 `maintenance`); long-lived deposits (HRS-G02, VX-10, W1, not built); a non-member booker (HRS-G06); goods and crew passes (HRS-G03 in the R2 `visitors` context); and dues-clearance wiring. Only the day-slot lift booking, ad-hoc invoices and notices are F0. | Gap matrix SVC-05/09/10/03 rows; §7 table "F0 for a day slot" | State the true dependency set and size. Define the **minimal lovable wedge** as a permit plus a deposit plus a crew/goods pass printed or shown at the gate (no guard device), plus a one-click dues-clearance NOC. Everything else is later. |
| R1-F08 | Major | §12 row 3, §14 V12, Track B §8.2 | The gate strategy rests on an untested assumption. "Interoperate first" needs MyGate, ADDA or NoBrokerHood to accept a roster export or webhook, and they have no incentive to. If PropSquare stays out of daily use, residents open it monthly. The BRD's "consumer adoption" metric suffers, and incumbents that bundle accounting can displace PropSquare from billing. | BRD success metrics (line ~145); Track B §10 Q1–2, §8.2 "why it could lose" | Make V12 a real decision with options: (a) no gate, finance-only coexistence; (b) **gate-lite**: household pre-approval, daily-help passes and permit passes checked by the guard on any phone, PWA, online, no attendance analytics; (c) full gate in R2. Test (b) in discovery. Record the defensive risk: an incumbent bundles free accounting. |
| R1-F09 | Major | §4 taxonomy, §10 M8, §1 "Rejected" list | **Money left on the table for the customer.** The property's physical commercial media and activation income is missing from the master taxonomy: brand activations and sampling (an established society-marketing channel), event sponsorship, lobby, lift and gate screens and hoardings, film and ad-shoot location fees, and ATM, vending, coin-laundry, water-ATM and battery-swap sites. Hoardings appear only in Track C. "Reject ads" is about **PropSquare's digital ads to residents**. It should not suppress the association's own licence income from physical space, which fits L5 and bookings with no digital targeting. | Track C §3.2 and §8.1 (hoarding); Track E row "Association/festival services" (sponsorship banners); report §1 rejected list "listing fees and ads" | Add a "Premises commercial income" family (L4 permit + L5 licence or booking). Rules: committee approval, rates published to residents, no targeting of minors, no use of resident data, a municipal advertisement-permission document for outdoor hoardings, ASCI and FSSAI category blocks reused from FEL-G17. Clarify the "ad-free" promise: no in-app or message ads by PropSquare; the property may license its physical space. |
| R1-F10 | Major | §10 M6/M9, §14 V4 | **Vendor fees charged by the association** are not addressed. Many societies charge registration, pass or parking fees to car cleaners, laundry and istri vendors, delivery hubs, or the society's own approved-vendor list. M6 rejects a listing fee paid to PropSquare. Track G rightly says the property could charge it "as a licence item", but the consolidated report never adopts that, so the panel cannot tell whether it is allowed. There is also an equity risk: fees on individual domestic workers are regressive and politically toxic. | Track B §8.1 row "Vendor listing fee … if any, property charges it as a licence item"; Track G M6 | Adopt as a variant of L5: a property-charged vendor access or registration fee billed to the vendor as payer. Conditions: published to residents; no ranking effect; **off by default for individual domestic workers** (configurable, with a cap); state-law check (OQ-G11). PropSquare's price never varies with it. Add it to V4 and V17. |
| R1-F11 | Major | §12 row 4, §9 GST row | The L5 tax burden on associations is unflagged, so RWAs may refuse income features. Vendor income is outside mutuality and is taxed (Track C §6.6). The ₹7,500/month member exemption does not cover it. For a GST registration threshold, aggregate turnover counts exempt supplies too, so an unregistered RWA can be pushed into registration [R, CA]. The vendor-paying bank or telco deducts TDS. Clubs face the mutuality question too (OQ-FEL-07). | Track C §6.6; Track G OQ-G15; Track E OQ-FEL-07 | Add to the Property income offer: a separate collecting entity per tax profile (CAP-10), a running **GST threshold monitor** for each collecting entity, a TDS-receivable record, and an income-tax report pack. Put a CA question in the LG-05 bundle. Present it as "earn safely", a selling point. |
| R1-F12 | Major | §4 taxonomy, SVC-01/03 | **The society's own employees** (manager, supervisors, watchmen, lift operators, plumbers, electricians and gardeners employed directly) are not a family. They are not vendors, yet BRD R2 names "**staff** attendance and vendor directory" together. They need a staff register, passes, shift attendance and the principal-employer duties that apply to direct employees (EPF/ESI thresholds). Payroll stays F4. | BRD line 1253 "staff attendance and vendor directory (R2)"; Track F V25 (staffing agency) and line 226 (payroll F4) only | Add a family "Property's own staff" (Req; L2 staff register + L3 attendance; payroll F4), reusing `visitors` passes and shift attendance (VRT-G07), with export to the payroll partner. Map it to SVC-03 or a new SVC-19. |
| R1-F13 | Major | §9 Telecom row, §12 row 4 ("tower and ISP fees") | **Exclusivity in telecom access.** Track C cites DoT moves against exclusive arrangements for passive telecom infrastructure, TRAI's in-building access recommendations, and the RoW Rules 2024 written-consent regime. The consolidated table drops the non-exclusivity point. Yet "ISP access fees" are marketed as association income, and exclusive ISP deals are a classic RWA kickback complaint. | Track C §6.1 (Khaitan "No More Exclusive Arrangements…"; TRAI 2017/2018/2023) | Add the row to §9. Make the product default to **non-exclusive, fee-schedule-published** provider licences, with an exclusivity flag that needs a recorded committee reason. Add a counsel question on whether exclusive ISP access fees are enforceable or lawful. |
| R1-F14 | Minor | §4 taxonomy | **Emergency and civic services** (non-commercial) are missing: fire, police, ambulance (112/108), nearest hospitals and blood banks, municipal and water-board complaint lines, DISCOM fault line, CGD gas-leak helpline. Emergency-vehicle gate rules are missing too. This is cheap and high-trust, and it differentiates against ad-led directories. | Not in §4; mentioned in passing only | Add as L1 "Emergency and civic directory", property-maintained, free in every tier, plus a gate rule "emergency vehicles: no pass". |
| R1-F15 | Minor | §4, SVC-03, SVC-05 | **Owners' delegates and rental intermediaries** are missing: brokers, rental agents and property managers acting for NRI or absent owners. Who may act for an owner (viewings, move-in permit, receiving bills) is a real daily problem. Tenant police verification is a legal duty in many cities and is a natural step in the move-in permit. | Not covered (no "NRI", "rental agent", "tenant verification" in any track) | Add "Owner delegate / agent" (L2 register with owner authorisation and expiry, L3 viewing passes). Add a "tenant move-in" permit type with a police-verification **status** field (no documents by default). |
| R1-F16 | Minor | §4, SVC-12 | **Capital projects and special assessments** (lift modernisation, repainting, waterproofing, façade, DG replacement) are the largest committee spends and the most contentious. They need multi-quote approval, general-body consent and a **special-levy invoice run**. The study covers routine AMCs only. | Track F covers AMCs and PPM; no capex project | Add a "Capex project" sub-type in procurement linked to an ad-hoc levy run (BIL) and sinking-fund reporting. Owner: SVC-12 + receivables. |
| R1-F17 | Minor | §9 Electricity row | The study cites the 2024 amendment (confirmed). A **draft** Electricity (Rights of Consumers) Amendment Rules 2026 (MoP, November 2026; proposed commencement 1 Apr 2027, one proviso 1 Apr 2028) also exists and has not been reviewed. | powermin.gov.in PDF (2026/11); CER IIT Kanpur commentary | Add a "watch" note. Re-check single-point and sub-metering provisions before the SVC-08 design. |
| R1-F18 | Minor | §9 Data row; Track G §6.1 | The DPDP dates are inconsistent. The report uses 13 May 2027 (correct) but Track G gives Phase II (Rule 4, consent managers) as 14 Nov 2026. Sources give the Rules as notified 13 Nov 2025, with Rule 4 from 13 Nov 2026. | Chambers; SCC Online; PIB (§5) | Align on the Gazette date. Keep "verify in Gazette" (LG-04). |
| R1-F19 | Minor | §9 Labour (gig) row | The 1–2% aggregator contribution is shown without the "rate not notified" hedge in the §9 table (only §8 says "disputed"). A Taxmann note (Sep 2026) says neither rate nor start date had been notified. Karnataka sector rates are reported inconsistently (1–5% statutory range; 1–1.5% in press; ₹1.50 cap for professional activity providers). | Business Standard; Taxmann; ThePrint; Deccan Herald (§5) | In the table write: "statutory range 1–2% of turnover capped at 5% of payouts; rate not notified as of Sep 2026 [S]". For Karnataka, cite the Feb 2026 notification only. |
| R1-F20 | Minor | §9 GST row | Recollection, unverified: the GST Council's 56th meeting (Sep 2025) reportedly brought **local delivery services through an ECO** under s.9(5) from 22 Sep 2025. That matters for any future "mailroom to doorstep" or porter service PropSquare might coordinate. | Panel recollection [R] | CA to confirm under LG-05. Add to the s.9(5) list if confirmed. |
| R1-F21 | Minor | §9; Track B §10 Q11 | State domestic-worker laws are omitted from §9 (for example the Karnataka domestic-workers bill and Maharashtra's 2008 board), though Track B raises them. They could impose registration duties on employers, placement agencies or RWAs, which touches the L3 pass registry. | Track B §10 Q11; Track G §5 domestic workers row | Add a watch row. Ask counsel (OQ-G07 bundle) whether an RWA-held pass registry has to export data to a welfare board. |
| R1-F22 | Minor | §14 V8, SVC-16 | Ratings visible to residents (V8), even when visit-linked, bring defamation and livelihood risk for individual domestic workers. They also create committee politics and IS 19000 moderation work, for little buyer value at first. | Track G §7.1; Track B §9 (blacklist harm) | Default V8 to **private feedback to the property** (no public stars) for individuals. Allow optional resident-visible ratings only for business vendors, and only after the moderation SOP exists. |
| R1-F23 | Minor | §12 row 5, §1 | Metered utilities is already in the BRD roadmap (BIL-18, P2, R2), which the consolidated report does not say. It is therefore not new scope. In DG-heavy and single-point markets (NCR) it may be the #1 money flow after maintenance. | Track C exec summary; BRD BIL-18 | State that BIL-18 already exists and put metering in the Utilities pack (F06), which can come early for NCR pilots. |

---

## 3. Missing vendor taxonomy

Engagement levels as in report §5 (L0 none … L8 marketplace). "Theme" maps to SVC-xx or proposes a new theme.

| # | Vendor / service type | Family | Req/Opt | PropSquare role | Theme |
|---|---|---|---|---|---|
| 1 | Property's own directly employed staff (manager, supervisors, watchmen, lift operators, plumbers, electricians, gardeners) | Property staff (new) | Req | L2 staff register + L3 passes and shift attendance; payroll F4 (export) | **SVC-19 (new) Staff register and attendance**, or SVC-03 |
| 2 | Emergency and civic: fire, police, ambulance, nearest hospitals, blood banks, municipal, water board, DISCOM fault, CGD gas-leak line | Emergency and civic (new) | Req (safety) | L1 non-commercial directory; gate rule for emergency vehicles | SVC-15 (or **SVC-20 new**) |
| 3 | Common-area insurance (fire/all-risk, public liability, lift third-party, committee D&O) and insurance brokers | Professional services | Req (strongly recommended) | Procurement register + policy expiry in compliance | SVC-12, SVC-13 |
| 4 | Home insurance, loans and investment sellers targeting residents | Finance-adjacent | Opt | L0 (no solicitation channel; stall booking only, labelled) | SVC-14 (block list) |
| 5 | Legal services: advocates for dues recovery, legal notices to defaulters, arbitration, registrar filings, notary | Professional services | Req (associations) | Procurement register; defaulter legal-notice step linked to receivables collections | SVC-12 (+ receivables R1 collections) |
| 6 | Brokers, rental agents and property managers for NRI or absent owners | Owner delegates (new) | Opt (common) | L2 delegate register with owner authorisation and expiry + L3 viewing passes | SVC-02/SVC-03 |
| 7 | Tenant (renter) police verification and rental move-in | Property workflow | Req (many cities) | L4 "tenant move-in" permit with verification status only | SVC-05 |
| 8 | Parking valets and parking operators (clubs, malls, events) | Mobility | Opt / Req (malls) | L5 concession + L3 staff passes | SVC-07 |
| 9 | Resident car-pool and office shuttles | Mobility | Opt | L0/L1 notice only (no ride matching; Motor Vehicles Act and aggregator risk) | SVC-14 |
| 10 | Private school vans and buses picking up resident children | Mobility | Opt (essential to families) | L3 vehicle and driver pass, verification status; no child tracking | SVC-03, SVC-16 |
| 11 | Accessibility services (ramp and lift-accessibility contractors, caregivers, sign-language for events); RPwD Act 2016 standards for commercial and public buildings | Accessibility (new) | Req (commercial/public), Opt (residential) | Compliance register item + L3 caregiver passes | SVC-13, SVC-03 |
| 12 | Elder-care attendants, assisted-living partners, emergency-response device installers | Senior care | Opt | L3 pass (no health reason); L1 directory | SVC-03, SVC-16 |
| 13 | Funeral and last-rites services, hearse access, mortuary van | Life events (new) | Opt (sensitive) | L1 directory + gate rule; no promotion, ever | SVC-15, SVC-16 |
| 14 | In-premises temple trust, priests, festival committees (donations, hundi) | Events / community | Opt | L5 stall income via an association entity; donations and 80G stay F4 | SVC-06, CAP-10 |
| 15 | Blood-donation camps, vaccination and health camps, mobile vans (Aadhaar or passport camps) | Camps and drives (new) | Opt | L4 event permit + space booking at zero or set tariff; no health data | SVC-05, SVC-10 |
| 16 | Government requisitions: polling station, census enumerators | Civic | Req (when requisitioned) | L4 booking at zero tariff + L3 passes | SVC-10 |
| 17 | Co-working or business-centre operator in the clubhouse | Space concession | Opt | F0 amenity (property-run) or L5 operator licence | SVC-07, SVC-10 |
| 18 | Storage and self-storage lockers (basement), storage operator | Space concession | Opt | L5 licence or L6 property-run rental | SVC-07 |
| 19 | Bank ATMs, kiosks, micro-branches | Space concession | Opt | L5 site licence (TDS by bank) | SVC-07, SVC-09 |
| 20 | Vending machines, coin-operated laundry, water ATMs, EV battery-swap stations | Space concession | Opt | L5 licence or revenue share + SVC-08 metered power to operator | SVC-07, SVC-08 |
| 21 | Brand activations and sampling agencies, event sponsorship by brands | Premises commercial income (new) | Opt | L4 permit + L5 booking/licence; committee approval; no resident data; no minors | **SVC-21 (new) Premises commercial income**, or SVC-07/10 |
| 22 | Hoardings, signage, lobby, lift and gate digital screens | Premises commercial income | Opt | L5 licence; municipal ad-permission document | SVC-21 / SVC-07 |
| 23 | Film, TV and ad-shoot location permissions | Premises commercial income | Opt | L4 permit + L5 location fee + deposit + insurance + crew passes | SVC-05, SVC-07, SVC-09 |
| 24 | Tree surgeons and arborists (municipal tree-felling permission) | Horticulture | Req (when needed) | Procurement + L4 permit with a civic-permission document | SVC-12, SVC-13 |
| 25 | Solar-panel cleaning; kitchen exhaust and duct cleaning (clubs, canteens: fire code); overhead and underground tank cleaning | Technical services | Req (several) | PPM work order + compliance evidence | SVC-11, SVC-13 |
| 26 | Lift modernisation, repainting, waterproofing, façade: capital projects | Capex projects (new) | Req (periodic) | Procurement (quotes, general-body approval) + special-levy run | SVC-12 + receivables |
| 27 | Pool lifeguards (also in Tracks E/F), confirm as statutory for public or club pools | Technical / safety | Req (clubs) | Compliance (certification expiry) + rostered attendance | SVC-13, SVC-03 |
| 28 | Cash-in-transit / cash pickup agencies for society cash collections | Security / finance-adjacent | Opt | Procurement register; offline-payment deposit evidence | SVC-12 (+ PAY offline) |
| 29 | Placement agencies for domestic workers (licensed in some states) | Domestic help | Opt | L2 agency record + licence document; workers stay pass-only | SVC-01 |
| 30 | Key holding, lost and found | Front desk | Opt | L3 register (custody log) | SVC-04 |
| 31 | Drone deliveries and drone roof or façade surveys | Future logistics | Opt (watch) | L4 permit (DGCA rules); no build now | SVC-05 (watch) |

---

## 4. Commercial assessment

### 4.1 What each customer actually pays for

| Buyer | Pays for | Vendor-layer hook | What they will not pay for |
|---|---|---|---|
| Developer (handover, defect-liability period) | Smooth possession; fewer complaints; brand | Fit-out permits, deposits, crew passes, dues NOC; snag workspace (owned by the association, F05/Track D) | Anything that records defects against itself in a form the association controls. Expect friction; sell to the association |
| Management company (BRD tenant) | Margin protection; fewer disputes; multi-property ops; renewals | Compliance register (liability shield); permits; property income it can show the association | Scorecards against its own manpower if it is the vendor (F05) |
| Self-managed RWA (if in scope, F04) | Transparency; low dues; committee protection | Published vendor choices, interest declarations, income from vendors and premises, gate-lite | A separate paid gate product next to a free ad-funded one |
| Club | Member experience; non-dues revenue | Concessions, trainers, coaches, event-vendor panels, premises income | Ordering and POS (out) |
| Institution estate office | Audit-ready compliance; procurement discipline | Compliance register, procurement, mess counts | A marketplace |

### 4.2 Packaging and pricing compatible with the posture

All prices are placeholders to validate in discovery (Q-02). The rule from F01 applies: the price never varies with
resident–vendor transactions or with the vendor income the property earns, beyond flat tiers.

| Module | Contents | Natural meter | Notes |
|---|---|---|---|
| Core (MVP) | Billing, receipts, bookings, notices | Per unit or member (BRD) | Add **Emergency and civic directory** and the **vendor directory (L1)** free in Core: trust and differentiation |
| Permits and passes (MLW) | Move and fit-out permits, deposits, crew and goods passes, dues NOC | Per unit per month, or per property flat during the handover year | First paid add-on; sold to developers and management companies |
| Vendor and compliance register | L2 register, documents and expiry, related-party flags, governance aids | Per property tier | Base for procurement; channel through IFM and CA firms (D14) |
| Property income | Vendor as payer, licences, premises income, activations calendar, GST threshold monitor, TDS receivable | Per property tier (flat) | **Never** a percentage of income (F01). Pitch: "the module pays for itself" |
| Utilities | Metered pass-through, no-profit report | Per meter per month | Clear, defensible meter |
| Procurement and contracts | Quotes, PO, three-way match, Tally export, capex projects | Per property tier | Institutions and large associations |
| Gate-lite → Gate | Pre-approvals, daily-help passes; later guard app and mailroom | Per unit; gate-lite bundled into "Permits and passes" | Competing at price with free gate apps is a losing game; compete on bundle and privacy |
| Vendor-firm workspace (M3, counsel-gated) | Compliance passport (upload once, share per property with consent), job cards, own-staff attendance | Flat subscription per vendor firm | No resident access, no leads, no ranking effect: allowed under the redrafted V1 |

### 4.3 Can an ad-free stance win against MyGate, NoBrokerHood and ADDA?

- **Yes for management companies, developers, clubs and institutions.** They buy finance-grade operations, not
  resident attention.
- **Contested for self-managed RWAs**, where ADDA already holds the "ad-free plus accounting" position (Track G §8).
  The win condition is a bundle: gapless receipts, permits, property income and governance. It is not gate parity.
- **"Ad-free" must be precise (F09).** It means no digital ads or data sales by PropSquare. The property may license
  its own space and earn from it.

---

## 5. Regulatory accuracy check

Status key:
- **confirmed:** matches a primary or authoritative source checked today, or settled knowledge.
- **partly:** core correct, details or framing off.
- **unverified:** not checked or sources conflict.
- **wrong:** contradicted.

| # | Claim in the study | Status | Source / note |
|---|---|---|---|
| 1 | RBI PA MD 15 Sep 2025 para 10(b): "A PA business shall not carry out marketplace business" | **confirmed** (text). The framing in §1 is **partly** wrong (F02) | [RBI — Master Direction on Regulation of Payment Aggregator](https://www.rbi.org.in/Scripts/NotificationUser.aspx?Id=12896&Mode=0) |
| 2 | Net worth ₹15 crore at application, ₹25 crore by the end of FY3 | confirmed | Same, para 6(a) |
| 3 | Para 13(f): a marketplace onboarded by a PA must not accept payments for a seller not onboarded | confirmed | Same |
| 4 | MD "updated 11 Nov 2026" | partly (page labelled updated; content of the update not reviewed) | Same |
| 5 | GST s.9(5): housekeeping services (plumbing, carpentry) through an ECO, except suppliers liable to register under s.22(1); restaurant services from 1 Jan 2022 | confirmed (Track G cites primary notifications; consistent with panel knowledge) | Notification 17/2017-CT(R) as amended; Circular 167/23/2021 |
| 6 | s.52 TCS 0.5% from 10 Jul 2024 | confirmed | Notification 15/2024-CT |
| 7 | GST s.9(5) extended to local delivery through an ECO (Sep 2025) | **not in the study**; unverified [R] | F20; CA to confirm |
| 8 | Income-tax Act 2025 s.393(1): TDS 0.1% for e-commerce (formerly 194-O), from 1 Apr 2026 | partly (rate and mapping confirmed by secondary sources; table row 8(v) vs 13 and the ₹5 lakh threshold unverified) | [TDSMAN — s.393(1) (194O)](https://blog.tdsman.com/2026/11/tds-on-e-commerce-transactions-section-3931-194o/); [TaxGuru — TDS under Income Tax Act 2025](https://taxguru.in/?p=1044146) |
| 9 | Direct-payment deeming carried from 194-O into s.393 | unverified (Track G marks [R]) | CA, LG-05 |
| 10 | Code on Social Security 2020 in force 21 Nov 2025 | confirmed | [Labour ministry notification](https://labour.gov.in/sites/default/files/e-_noti-ss_0.pdf); [PIB factsheet](https://pib.gov.in/FactsheetDetails.aspx?Id=150473) |
| 11 | Aggregator contribution 1–2% of turnover, capped at 5% of payouts | partly (statutory range; rate and start date not notified as of Sep 2026) | [Taxmann — aggregator obligations](https://www.taxmann.com/post/blog/analysis-aggregator-obligations-code-on-social-security/); [Angel One news](https://www.angelone.in/news/economy/gig-workers-welfare-swiggy-urban-company-uber-required-to-contribute-1-2-of-annual-turnover) |
| 12 | Karnataka Act 72 of 2025: welfare fee 1–5% of payout; rules 19 Nov 2025; levy from Feb 2026 | partly (range and dates confirmed; sector rates reported inconsistently) | [India Code — Act 72 of 2025](https://www.indiacode.nic.in/bitstream/123456789/22201/1/72_of_2025_%28e%29.pdf); [SCC Online — welfare fee notified](https://www.scconline.com/blog/post/2026/02/18/karnataka-government-notifies-gig-workers-welfare-fee-mandatory/); [ThePrint — 1–1.5% per transaction](https://theprint.in/india/governance/karnataka-forms-gig-workers-welfare-board-aggregators-to-contribute-1-1-5-welfare-fee-per-transaction/2837891) |
| 13 | Telangana Act 21 of 2026 | unverified by this panel (Track G cites PRS) | — |
| 14 | Electricity (Rights of Consumers) Amendment Rules 2024 (22 Feb 2024): single point by ballot; association meters, bills and collects on a no-profit-no-loss basis; tariff capped at the LT-domestic average billing rate | confirmed | [PIB — MoP amendment](https://pib.gov.in/PressReleasePage.aspx?PRID=2008289); [SCC Online — amendment rules 2024](https://www.scconline.com/blog/post/2024/02/27/mop-notifies-electricity-rights-of-consumer-amendment-rules-2024-legal-news/) |
| 15 | No later amendment noted | **incomplete**: draft 2026 amendment (proposed from 1 Apr 2027) | [MoP draft (Nov 2026) PDF](https://www.powermin.gov.in/static/uploads/2026/11/91cbea9d2d77a3f233f8cfce17c3329a.pdf); [CER IIT Kanpur commentary](https://cer.iitk.ac.in/odf_assets/upload_files/blog_Seeking_comments_on_Draft_Electricity_Rights_of_Consumers_Amendment_Rules_2026.pdf) |
| 16 | CBIC Circular 206/18/2023: electricity at actual cost as a pure agent is outside the value of supply | confirmed (panel knowledge; Track C cites primary) | GST Council circular PDF (Track C §6.5) |
| 17 | TRAI Rating of Properties for Digital Connectivity Regulations 2024 (voluntary; Property Managers) | confirmed for the 2024 regulation; the 14 May 2026 amendment is unverified by this panel | Track C §6.1 TRAI PDFs |
| 18 | Telecom RoW Rules 2024 (from 1 Jan 2025), written consent for private property | confirmed (panel knowledge) | Track C §6.1 |
| 19 | E-Commerce Rules 2020 duties; whether a no-ordering directory is an "e-commerce entity" | duties confirmed; applicability unverified (counsel, OQ-G03) | Track G §4 |
| 20 | Dark Patterns Guidelines 2023; CCPA self-audit advisory June 2025 | confirmed (panel knowledge) | Track G §4 |
| 21 | IT Rules amendment effective 15 Nov 2025 | partly (effective date consistent; the "36-hour" and Rule 3(1)(d) reading not re-checked) | Track G §4 |
| 22 | DPDP Rules notified 13 Nov 2025; Rule 4 from 13 Nov 2026; most obligations 13 May 2027 | confirmed (Track G's "14 Nov 2026" should be 13 Nov, F18) | [Chambers — DPDP regime takes effect](https://chambers.com/articles/s-r-data-india-s-digital-personal-data-protection-regime-takes-effect); [SCC Online — DPDP Rules highlights](https://www.scconline.com/blog/post/2025/12/26/digital-personal-data-protection-rules-2025-key-highlights/) |
| 23 | TRAI TCCCPR second amendment 12 Feb 2025 | confirmed (panel knowledge) | Track G §6.2 |
| 24 | RBI e-mandate framework 2026 (21 Apr 2026; ₹15,000 AFA limit) | unverified | Track G §2.1 (f) |
| 25 | Closed-system PPI exemption only for the issuer's own goods and services | confirmed | RBI PPI MD |
| 26 | NPCI ended P2P collect from 1 Oct 2025 | confirmed (panel knowledge) | Track G §2.2 |
| 27 | RWA ₹7,500 per member per month GST exemption does not cover vendor fees | partly (the limit is right; how it applies to vendor income and the registration threshold needs a CA, F11) | Track G OQ-G15 |
| 28 | DoT/TRAI stance against exclusive in-building telecom arrangements | in Track C, **omitted** from the consolidated report (F13); binding status unverified | Track C §6.1 |

---

## 6. Suggested new or changed decisions

| # | Change | Proposed framing | Panel recommendation |
|---|---|---|---|
| V1 (changed) | Redraft the posture as three testable prohibitions (F01) | No order-taking, pricing or allocation for third-party supplies; no handling or instruction of third-party consideration; no revenue that varies with resident–vendor transactions or resident attention. Explicitly allow flat B2B subscriptions from vendor firms (counsel-gated) and property-side income tooling. Add no self-preferencing for the platform owner or its affiliates | **Yes, as redrafted** |
| V3 (changed) | Segment the sequence (F06, F07) | Common MLW (permit + deposit + pass + dues NOC), then segment packs chosen by pilot segment (Q-06) | Yes |
| V4 (changed) | Split "revenue model" into three questions | (a) PropSquare revenue from residents' attention or transactions: **reject**. (b) Flat SaaS from vendor firms: **explore**, counsel-gated. (c) Property income from vendors and premises: **adopt**, transparency required | Yes |
| V8 (changed) | Ratings | Private feedback to the property by default; public ratings only for business vendors, after the moderation SOP | Yes (F22) |
| V12 (changed) | Gate options | (a) finance-only coexistence; (b) gate-lite in the MLW; (c) full gate in R2. Test (b) in discovery; do not assume incumbents will share APIs | (b), validated in discovery |
| V14 (new) | Buyer of the vendor layer (F04) | Developer, management company, self-managed RWA, club, institution; Q-11 extension if self-managed RWAs are tenants | Decide with Q-02 |
| V15 (new) | Related-party and neutrality rule (F05) | Mandatory related-party flag and disclosure; association visibility of scorecards; no approval badge for related parties without association approval; no self-preferencing for OMHOME or affiliates | Yes, BRD §7 candidate |
| V16 (new) | Definition of "ad-free" (F09) | No digital ads or data sales by PropSquare; property may license physical space and activations under committee approval and published rates | Yes |
| V17 (new) | Vendor fees charged by the association (F10) | Allowed as L5; off by default for individual domestic workers; capped; published; state-law check | Yes, with counsel |
| V18 (new) | Vendor-firm workspace (M3) timing | Pull a "compliance passport" forward with the register if an IFM or security-agency channel partner signs; otherwise R3 | Conditional |
| V19 (new) | Merged roadmap with the earlier study (F03) | One sequence for W1 consumers; amend or confirm D5 | Required before any BRD amendment |
| V20 (new) | Non-commercial directory (F14) | Emergency and civic directory free in every tier | Yes |
| V21 (new) | Telecom exclusivity (F13) | Default non-exclusive provider licences; exclusivity needs a recorded committee reason; counsel on legality | Yes |
| V11 (extended) | Counsel and CA brief | Add: PA MD framing (F02), association vendor fees and exclusivity (OQ-G11, F13), L5 tax burden and GST threshold (F11), local-delivery s.9(5) (F20), state domestic-worker registries (F21) | Engage now (as recommended) |

---

*End of review R1.*
