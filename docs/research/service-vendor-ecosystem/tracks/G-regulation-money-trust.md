# Track G — Regulation, money flows, business models and trust & safety

> Service-vendor ecosystem study, cross-cutting track G. **Descriptive and non-binding.** Dated 2026-12-13.
> BRD section 7, the ADRs, `docs/OPEN_QUESTIONS.md` and CLAUDE.md win on any conflict. Nothing here is legal, tax or
> financial advice: every row that would shape a design needs counsel or CA confirmation (Q-13 / LG-01, LG-04, LG-05).

**Evidence grading used throughout**

| Mark | Meaning |
|---|---|
| **[P]** | Primary source read in this track (regulator, gazette, statute or the provider's own documentation) |
| **[S]** | Secondary source (law-firm note, trade press, aggregator); not checked against the primary text |
| **[R]** | Recollection or inference by this track, not re-verified on 2026-12-13; treat as a question, not a fact |

**Fit verdict scale** (same as the vertical-expansion study): F0 fits as built; F1 configuration or template data;
F2 additive extension inside an existing context; F3 new context, new aggregate family or contract change;
F4 do not build (integrate, partner, or out of scope).

---

## Contents

1. [Summary of the binding constraints](#1-summary-of-the-binding-constraints)
2. [Money-flow option matrix](#2-money-flow-option-matrix)
3. [Tax matrix](#3-tax-matrix)
4. [Consumer-protection and intermediary posture](#4-consumer-protection-and-intermediary-posture)
5. [Labour and gig-worker implications](#5-labour-and-gig-worker-implications)
6. [Data and marketing-consent rules](#6-data-and-marketing-consent-rules)
7. [Trust and safety framework](#7-trust-and-safety-framework)
8. [Market structure and competitor monetisation](#8-market-structure-and-competitor-monetisation)
9. [Business-model options with verdicts](#9-business-model-options-with-verdicts)
10. [Recommended posture](#10-recommended-posture)
11. [Gap register REG-G01..](#11-gap-register)
12. [Open questions for business, counsel and CA](#12-open-questions-for-business-counsel-and-ca)
13. [Sources](#13-sources)

---

## 1. Summary of the binding constraints

These are already binding on PropSquare and frame every vendor-ecosystem option. They come from the repo, not from
this research.

| # | Constraint | Source | Consequence for a vendor ecosystem |
|---|---|---|---|
| B1 | **Payment truth only from the gateway**, gateway credentials per collecting entity, no card data, credentials never returned | CLAUDE.md NN 9; BR-PAY-01/02/09; ADR-0016 | Any vendor payment PropSquare *records as paid* must come from a verified webhook on a credential the platform knows. A vendor's own UPI/QR payment is invisible to us and can never be "paid" in Receivables |
| B2 | **Each collecting entity brings its own merchant account**; funds settle to it, never to PropSquare | BRD PAY-08 (line 858–859, 2276–2277); BRD Q-13 | PropSquare holds no float. A vendor that is not a collecting entity has no route in our money model |
| B3 | **Q-13 / LG-01 is a launch gate**: written legal confirmation that the own-merchant-account model keeps PropSquare outside payment-aggregator regulation | OPEN_QUESTIONS R-F, LG-01 | Any vendor money flow that makes PropSquare touch, route, split or instruct third-party funds **reopens LG-01** and must be in the same counsel brief |
| B4 | **Ledger-first, append-only finance**; gapless numbering by row lock; posted records never edited | CLAUDE.md NN 6, 7; BR-MNY-03/04/05 | A vendor sale must never appear as a property invoice unless the collecting entity is the real supplier (principal). Mixing agency collections into the property ledger corrupts BR-MNY-04 and the GST position |
| B5 | **PropSquare never moves money** (no payouts, no nodal account); refunds are customer-executed or in-window gateway refunds; payout truth = verified webhook or confirmed bank line | Vertical study 03 C6, D13; VX-10 Option C rejected | "Property collects and pays the vendor" is a money-out flow under VX-10, executed by the customer, never by us |
| B6 | **"Marketplace for third-party home services" is explicitly out of scope for MVP** | BRD §3 "Out of scope for MVP" (line 210) | Anything beyond a directory is new scope requiring a BRD amendment. R2 lists "staff and vendor directory"; R3 lists "vendor contracts" |
| B7 | **Business model = subscription per tenant** (Q-02 open on pricing) | BRD line 137 | The paying customer is the tenant (developer/management company) and, via R1, the association. Vendor-paid revenue creates a **second customer whose interests diverge** from the first |
| B8 | **Communications consent**: promotional announcements respect quiet hours and opt-out; WhatsApp needs a recorded consent; template data is an id/code allowlist (no free text) | BR-COM-05; ADR-0018 (OQ-330, OQ-341) | Vendor promotions are promotional messages; they inherit opt-out, quiet hours, recorded consent, and need TRAI/WhatsApp-category handling (§6) |
| B9 | **No PII in logs; no Aadhaar number at rest; children never receive non-transactional messages and are never tracked** | CLAUDE.md §10; vertical study §3 boundary rules; security-privacy-model T05, CH-08 | Vendor-worker identity documents and resident contact sharing must follow the same rules |
| B10 | **Configuration is data**; no per-organisation code branches | CLAUDE.md NN 12 | Vendor categories, required licences per category and verification rules must be stored vocabularies (VX-02), not code |
| B11 | **Tenant isolation is a release blocker** (NFR-08) | CLAUDE.md NN 3 | A vendor serving many properties/tenants is a multi-tenant actor (security-privacy-model §9.5, T17): grants per tenant, no cross-tenant aggregation |

**One-line reading:** PropSquare can be a **directory and a facilitator** (discovery, access, scheduling at the gate,
trust signals, property procurement records) without new regulatory exposure; the moment it **takes the order, takes
the money, sets the price or takes a cut**, it picks up up to five regimes at once — RBI PA (or the collecting entity
does), GST e-commerce operator, income-tax e-commerce TDS, E-Commerce Rules marketplace duties and Social Security Code
aggregator contributions.

---

## 2. Money-flow option matrix

Who pays: a consumer (resident, member, patient attendant, student, staff) pays a service vendor. The property's own
purchases from vendors (AMC, security agency, housekeeping) are treated separately as option (d).

### 2.1 The matrix

| Option | How money moves | Merchant of record (MoR) | Licence / authorisation needed | GST / TDS consequence | Refunds and disputes | Fit with NN 6, NN 9, Q-13 | Verdict |
|---|---|---|---|---|---|---|---|
| **(a) Direct to vendor**: vendor's own UPI VPA/QR, UPI intent deep link, or the vendor's own payment link/gateway; PropSquare only displays the vendor's payment handle or a link | Consumer → vendor's bank/PA. PropSquare never sees the money | **Vendor** | None for PropSquare (no aggregation, no routing). Vendor needs only a bank account/UPI or its own PA merchant account | Vendor's own GST (if registered). For PropSquare, risk of being an ECO turns on whether the *supply* is "through" its platform (ordering/booking), not on payment (§3) | Vendor ↔ consumer; PropSquare only handles listing grievances | **Full fit.** Nothing enters the ledger; nothing to verify. Q-13 unchanged | **Adopt** (default) |
| **(a′) Direct to vendor, with PropSquare storing an "external payment reference"** (consumer marks "paid to vendor") | As (a) | Vendor | None | As (a). Storing amounts per vendor transaction strengthens the "facilitation" reading for ECO/TDS/aggregator tests | As (a) | Must **never** be a `payment` row (NN 9: success only from a gateway). Any record is a non-financial note outside Receivables | **Avoid**; if needed, a non-financial service-log note without amount |
| **(b) Vendor as linked account / sub-merchant under the property's collecting-entity gateway** (Razorpay Route, Cashfree Easy Split, PayU split) | Consumer → PA escrow under the **collecting entity's** merchant id → transfer to vendor's linked account (T+2 or deferred) | **Collecting entity** (it is the "marketplace" merchant to the PA); vendor is a KYC'd linked account | The **PA** (Razorpay/Cashfree) holds the authorisation; under the PA MD 2025 a PA must ensure "a marketplace onboarded by it does not accept payments for a seller not onboarded" [P]. Razorpay requires the linked party to "directly interface with your customers" and a written use-case for **Payer-Payee Transparency**, with a 31 Dec 2025 compliance deadline [P] | The collecting entity becomes an **e-commerce operator / marketplace** in tax terms for vendor supplies: GST s.52 TCS 0.5% on net taxable supplies, s.9(5) liability for notified services (housekeeping, plumbing, carpentry) from unregistered vendors, Income-tax Act 2025 s.393(1) (old 194-O) TDS 0.1% (§3). A society/RWA is ill-equipped for this | Refunds by the collecting entity with **transfer reversal** from the vendor's linked account; chargebacks hit the collecting entity's account first [S, Cashfree: refunds after split are netted against vendor settlements] | PropSquare does not hold funds (still NN 9-compatible in mechanics), **but**: the property ledger would carry receipts that are not the property's income (NN 6, BR-MNY-04 distortion; BR-PAY-08 receipts in the property's series for a vendor's supply). LG-01 must be re-opened because PropSquare would be **instructing splits** of funds | **Defer (R3+), counsel-gated**. Only for vendors the property formally contracts (e.g. a concession canteen whose sales the property shares). Never for ad-hoc home services |
| **(c) PropSquare as marketplace / payment aggregator** (PropSquare's own merchant account, escrow, payouts to vendors, commission netted) | Consumer → PropSquare PA escrow → vendor | **PropSquare** (marketplace merchant), or PropSquare **as a PA** if it aggregates for others | **RBI authorisation as PA** under the Master Direction on Regulation of Payment Aggregators, 15 Sep 2025 (updated 11 Nov 2026): net worth ₹15 crore at application and ₹25 crore by end of FY3, escrow at a scheduled commercial bank, merchant CDD and monitoring [P]. **"A PA business shall not carry out marketplace business"** (para 10(b)) [P] — so PropSquare could be a marketplace *or* a PA, never both. As a marketplace using a licensed PA, it is the PA's merchant with full ECO duties | Full ECO: TCS s.52, s.9(5) on notified services and restaurant services, TDS s.393(1), GST 18% on commission [R], plus Code on Social Security aggregator contribution (§5) | PropSquare runs disputes, refunds, chargebacks, grievance officer under E-Commerce Rules | **Breaks NN 9 / B2 / B5 and Q-13** (holds float, moves money). Changes the company's regulatory class | **Reject** |
| **(d) Property collects from consumer and pays the vendor** (pure agent or principal) | Consumer → collecting entity (existing Receivables) → collecting entity pays vendor from its bank (outside PropSquare) | **Collecting entity** as principal (resells the service) or as **pure agent** (Rule 33 CGST Rules conditions [R]) | None new for PropSquare; the collecting entity collects for itself. If it is really an agent collecting for many vendors it starts to look like an unlicensed aggregator (counsel) | Principal: the collecting entity charges GST on the full value (if registered) and claims ITC on the vendor's invoice. Pure agent: excluded from value only if the strict Rule 33 tests hold [R] | Refunds by the collecting entity; money-out under VX-10 (customer-executed, never by us) | Works **only where the property is genuinely the supplier** (e.g. society-run laundry, common-area pest control re-billed, a club's in-house F&B). Payment to the vendor is accounts payable: **F4 (Tally/Zoho, R2 export)**, or VX-10 money-out pattern | **Adopt narrowly**: "property-supplied services" as ordinary charge heads. Do **not** use it to front ad-hoc vendors |
| **(e) Closed-loop wallet / PPI** (resident tops up a "PropSquare/club wallet" spent at vendors) | Consumer → wallet issuer → merchants | Issuer | A **closed-system PPI** is exempt from authorisation only when issued by an entity "for facilitating the purchase of goods and services from that entity only" and "cannot be used for payment or settlement for third party services" [P, 2017 text; confirm against the 30 Sep 2026 update]. A wallet spendable at **third-party vendors** is a semi-closed PPI needing RBI authorisation [P] | Wallet top-up is not a supply; redemption at vendors triggers their GST [R] | Issuer handles | A club's own prepaid card for **its own** F&B/spa is the existing advance-credit mechanism (BR-BKG-03 advance credit) and fits; a multi-vendor wallet breaks Q-13 | **Reject** multi-vendor wallet; club-only prepaid = existing advance credit |
| **(f) UPI AutoPay / e-mandate** for subscriptions (milk, newspaper, laundry plan, tuition) | Recurring debit authorised by consumer to a **merchant** | Merchant that registered the mandate | RBI **Digital Payments – E-mandate Framework, 2026** (21 Apr 2026): no AFA up to ₹15,000 per transaction (₹1,00,000 for insurance, MF, card bills), pre-debit notice ≥ 24 h with merchant name, amount, date and mandate reference [P] | Merchant's | Merchant; mandate revocable by customer | For **the property's own fees**, a future gateway feature on the collecting entity's credential (fits NN 9 if success still comes from the webhook). For **vendors**, only on the vendor's own merchant account (= option a) | **Adopt for vendors only as (a)**; property-fee AutoPay is a separate Receivables backlog item |
| **(g) BBPS / Bharat Connect** | Consumer pays through any BBPS app (bank, PhonePe, Paytm); biller receives via its Biller Operating Unit | Biller | Biller onboarding through a BOU (bank or authorised aggregator); Bharat Connect has a **"Housing society maintenance"** category with 272 billers [P, bharat-connect.com] | Biller's own | BBPS complaint process | Good fit **for the property's own dues** (collecting entity as biller via its bank/PA; PropSquare supplies bill fetch). For vendors: irrelevant except ISPs/DTH/gas/electricity, which are already BBPS billers and need nothing from us | **Explore for property dues (R2+)**; for utilities, deep-link to BBPS-enabled apps (no integration) |

### 2.2 Notes behind the matrix

- **UPI mechanics for option (a)** [S]: NPCI ended P2P "collect" requests from 1 Oct 2025; P2M collect is being phased
  out on Android in favour of **UPI intent** and **QR**. A directory should therefore show a vendor's **static or
  dynamic QR / intent link**, never generate collect requests. Many small vendors use personal VPAs (P2P); that is the
  vendor's choice and outside our scope, but the product must not label a personal VPA as "verified merchant".
- **Why (b) is not free even though PropSquare holds nothing.** The collecting entity (often an RWA or a management
  company) becomes the marketplace in tax and consumer-law terms, and the property's receipt series would issue
  BR-PAY-08 receipts for money that is not its income. A separate vendor-collection credential, separate series and a
  non-ledger "pass-through" model would be needed, and LG-01 would have to cover "PropSquare software instructs splits on
  a customer's PA account". That is a large, counsel-gated piece for little gain.
- **Property purchases from vendors** (AMC, security, housekeeping, pest control, lift): accounts payable, purchase
  orders and vendor contracts are R3 ("vendor contracts") and the vertical study already ruled payables **F4 → Tally/Zoho
  (R2 export)** (CAP-15). Money-out, if ever recorded, follows VX-10 (reserve, approve, confirm by bank line).
- **Settlement of disputes in (a)**: PropSquare's role is limited to the listing (takedown, suspension, rating hold).
  That limit must be stated in the terms presented to residents and vendors (§4).

---

## 3. Tax matrix

All rows need CA confirmation (LG-05). Rates are as found on 2026-12-13.

| Tax rule | What triggers it | Applies to PropSquare under… | Applies to the collecting entity under… | Design consequence |
|---|---|---|---|---|
| **GST "e-commerce operator" (ECO)**: CGST Act s.2(44)/(45) — a person who owns, operates or manages a digital or electronic facility or platform for electronic commerce [R] | Supply of goods/services **over** the platform | (b) if PropSquare is seen as operating the platform for the collecting entity; (c) certainly. Directory-only (a) is arguable either way: counsel/CA | (b): the collecting entity runs the commerce on its own account | Keep ordering, pricing and payment **off** PropSquare for third-party vendors |
| **TCS under s.52 CGST**: 0.5% of net taxable supplies made through the ECO by other suppliers (0.25% CGST + 0.25% SGST, or 0.5% IGST) from 10 Jul 2024, Notification 15/2024-CT [S, multiple]; GSTR-8 monthly | ECO **collects the consideration** | (c) | (b) | A strong reason never to collect vendor consideration |
| **s.9(5) ECO pays the tax instead of the supplier** — Notification 17/2017-CT(R) as amended by 23/2017: "services by way of house-keeping, such as plumbing, carpentering etc." through an ECO, **except** where the supplier is liable to register under s.22(1) [P, consolidated notification text]; **restaurant services** through ECO from 1 Jan 2022 (Circular 167/23/2021) [P]; passenger transport and certain accommodation [R] | Supply **through** an ECO (the test is the supply, not the payment) | If PropSquare is an ECO for handymen/plumbers/carpenters (mostly unregistered), PropSquare would owe GST on the **full service value**, not on its fee. Same for an "internal food vendor" ordering module (restaurant services) | (b) for a canteen/food court module on the property's own platform | **Biggest single tax trap.** No order-taking for housekeeping-type or restaurant services by third parties on PropSquare. Booking a common-area **amenity** (existing BKG) is unaffected — the property is the supplier |
| **GST on PropSquare's own fees**: SaaS subscription 18% (already noted in the vertical study §8); any lead fee, listing fee or commission from vendors is a taxable service at 18% [R] | Charging vendors | Any vendor-paid model (§9) | — | Vendor-paid revenue needs vendor billing (tenant subscription billing is R2); B2C vendors below threshold cannot take ITC |
| **Income-tax Act 2025 s.393(1) (old s.194-O)**: TDS 0.1% of gross sales/services facilitated by an ECO, effective 1 Apr 2026; ₹5 lakh threshold for individual/HUF participants with PAN/Aadhaar [S; table row 8(v) vs 13 disputed between sources]. Old 194-O deemed a payment made **directly by the buyer to the participant** as credited/paid by the ECO [R] | Sale/service **facilitated through** the ECO's platform | (c), and arguably (a′) if PropSquare takes orders and the buyer pays the vendor directly | (b) | The deeming rule means "payments direct to vendor" does **not** by itself escape TDS if the order is taken on the platform. Another reason the line is **"no order-taking"**, not merely "no money" |
| **TDS on property's vendor payments** (contractors s.194C-equivalent, professional fees) [R] | Property pays AMC, security, housekeeping | No | Yes, outside PropSquare (Tally) | Payables stay F4 |
| **Invoicing agent vs principal** | Who issues the tax invoice to the consumer | — | (d): principal → property invoices with its GST; pure agent → Rule 33 conditions (contractual agency, separate indication on invoice, no own-account use) [R] | Existing charge heads already support "property-supplied service" with tax class as data (VX-11). Pure-agent lines would need a non-taxable "reimbursement" line kind: CA question |

---

## 4. Consumer-protection and intermediary posture

### 4.1 What makes PropSquare an "e-commerce entity" or an "intermediary"

| Regime | Trigger | PropSquare under directory-only (a) | Under order/booking of vendor services | Under (c) |
|---|---|---|---|---|
| **Consumer Protection (E-Commerce) Rules 2020** (23 Jul 2020) [S, multiple law-firm summaries; primary text not read] | Owning/operating a platform for **buying or selling goods or services** over a digital network; two models: marketplace and inventory | Arguably **not** an e-commerce entity if no buying/selling happens on the platform (pure information). Counsel to confirm, because the definition is broad | **Marketplace e-commerce entity**: grievance officer (acknowledge within 48 h; redress within one month [S]); display seller name, address, contact, grievance officer, ratings; obtain seller undertakings; no manipulation of price; no cancellation charges unless equally borne; seller details on request [S] | Marketplace or inventory entity with full duties |
| **Guidelines for Prevention and Regulation of Dark Patterns, 2023** (CCPA, 13 specified patterns incl. *disguised advertisement*, false urgency, basket sneaking, drip pricing, subscription trap) [S]; **CCPA advisory 5 Jun 2025** asking platforms to self-audit within three months and self-declare [S] | Applies to **all platforms systematically offering goods or services**, advertisers and sellers [S] | **Applies to any paid placement**: an un-labelled "featured vendor" is a disguised advertisement | Applies | Applies |
| **BIS IS 19000:2022 online consumer reviews** [S]; voluntary at launch, BIS certification scheme published (2026 PDF) [P exists, not read] | Collecting/publishing reviews | Voluntary; adopt as design baseline (verified-transaction reviews, no paid reviews unless disclosed, moderation policy published) | Same | Same |
| **IT Act s.79 safe harbour + IT Rules 2021** (amended 2022, 2023, and **2025 effective 15 Nov 2025**; 36-hour action on valid takedown directions; omission of the old voluntary-removal clarification in Rule 3(1)(d) creates uncertainty) [S] | Hosting third-party information (vendor listings, reviews, photos) | **Intermediary** for vendor-supplied content: publish rules, privacy policy, grievance officer, act on actual knowledge | Intermediary + e-commerce entity | Loses neutrality: it sets terms and prices |
| **Consumer Protection Act 2019 product/service liability** [R] | "Product service provider"/"product seller" definitions | Low: no supply by PropSquare | A marketplace that **guarantees** or **assigns** the worker can be pulled in as a service provider | High |

### 4.2 How to stay a "facilitator"

Design rules that keep PropSquare (and the property) on the facilitator side. Each is a product invariant to carry into
any future BRD amendment:

1. **No order-taking for third-party vendors.** PropSquare may show a vendor, its contact channel (masked), hours,
   categories, verification badges set by the property and the vendor's own payment handle. It never accepts an order,
   quote acceptance or booking for a third-party service.
2. **No price setting, no price display as an offer.** At most a vendor-declared indicative "price list" document,
   clearly attributed to the vendor.
3. **No payment flow.** Payment is option (a) only.
4. **No allocation or dispatch of workers** (that is what makes a platform an "aggregator" under labour law and a
   service provider under consumer law).
5. **No guarantee.** "Verified by the property" badges state exactly what was checked and when (e.g. "Police
   verification certificate sighted by the facility manager on 2026-11-02"), never "safe" or "guaranteed".
6. **Paid prominence is labelled or does not exist.** Ranking is by the property's curation and neutral sorting.
7. **Grievance path is published** for listing content (intermediary duty), with a clear statement that service
   disputes lie between consumer and vendor.
8. **The property curates, not PropSquare.** Each property decides which vendors appear ("property-approved vendor
   list"), consistent with the property being PropSquare's customer and the fiduciary for its residents' data.

**Where the line moves (and why that matters):** gate-pass and entry-log integration (visitor management, R2) is
*access control*, not commerce, and does not cross the line. A "request a callback" button is borderline: it transmits a
lead and starts to look like order facilitation (TDS deeming, ECO). Treat it as a counsel question (OQ-G05).

---

## 5. Labour and gig-worker implications

| Instrument | Status found | Trigger | PropSquare exposure | Notes |
|---|---|---|---|---|
| **Code on Social Security 2020** — "aggregator" = a digital intermediary or marketplace for a buyer or user of a service to connect with the seller or the service provider [S]; "platform work" = work outside a traditional employer–employee relationship where organisations/individuals use an online platform to access other organisations/individuals to provide specific services for payment [R]; obligations only for aggregators in categories in the **Seventh Schedule** (which lists, among others, *professional services providers* and *e-marketplace* [R]) | Code in force from **21 Nov 2025** with the other labour codes [S]; contribution **1–2% of annual turnover, capped at 5% of amounts paid/payable to gig and platform workers** [P, PIB/labour ministry]; whether the **rate has been notified** is disputed (Taxmann, Sep 2026: not notified) [S] | Being a Seventh-Schedule aggregator **connecting** users with service providers | Even a **directory** could fit the literal "aggregator" definition. The practical risk is low while PropSquare takes no fee from vendors and no payment; it becomes real if PropSquare earns vendor-linked turnover (lead fees, commission) | Contribution is on **aggregator turnover**, so even small vendor-linked revenue drags PropSquare's whole turnover into the base unless the rule apportions it — counsel question (OQ-G08) |
| **Karnataka Platform Based Gig Workers (Social Security and Welfare) Act 2025** (Act 72 of 2025) | Rules notified 19 Nov 2025; Board 27 Jan 2026; **welfare fee 1–5% of each payout**, quarterly self-declaration within 5 working days, **Payment and Welfare Fee Verification System** [S]; "professional activity providers" 1% capped at ₹1.50 per transaction from 13 Feb 2026 [S] | Platforms **making payouts** to gig workers | Only under (c), or if PropSquare paid workers | Bengaluru is a core launch market; any payout model attracts PWFVS integration |
| **Telangana Platform Based Gig Workers (Registration, Social Security and Welfare) Act 2026** (Act 21 of 2026) [S] | Enacted 2026; draft fee 1–2% of payout [S]; final rate unconfirmed | Payouts | As Karnataka | Hyderabad is likely a launch market |
| **Rajasthan Platform Based Gig Workers Act 2023** [R] | Enacted 2023; welfare cess on payouts [R] | Payouts | As above | Not re-verified |
| **Jharkhand** draft bill [S] | Draft, awaiting introduction (Nov 2025) [S] | — | — | Watch |
| **Domestic workers** | No central statute; state welfare boards (e.g. Maharashtra Domestic Workers Welfare Board Act 2008, Kerala, Tamil Nadu schemes) [R]; POSH Act 2013 treats a dwelling place as a workplace and covers domestic workers via Local Committees [R] | Engagement of domestic help | None as long as households engage help directly and PropSquare only records entry | Residential "daily help" entry management (R2 visitor management) is access control; never wages, attendance-for-pay or deductions |
| **Contract Labour / OSH Code 2020** for property-engaged agency staff (security, housekeeping) [R] | Codes in force Nov 2025 [S] | Property engaging contractors | Property's own obligation; PropSquare at most stores compliance documents (vertical study CAP-16 compliance register) | Fit with compliance register (F2) |

**Implication.** Labour exposure tracks the same two levers as tax: **money** (payouts, vendor-linked revenue) and
**control** (allocation, dispatch, pricing, rating-driven deactivation). A directory with property curation and no
vendor-paid revenue keeps PropSquare outside the payout-based state regimes and at the margin of the central aggregator
definition. Rating-driven "suspension" by the property is a property decision, not PropSquare's (keep it that way in UX
and terms).

---

## 6. Data and marketing-consent rules

### 6.1 DPDP Act 2023 and DPDP Rules 2025

Rules notified 13/14 Nov 2025 [S, sources disagree on the day]; Phase I (definitions, Board) immediate, Phase II
(consent managers, Rule 4) 14 Nov 2026, Phase III (most fiduciary obligations) 18 months → **13 May 2027** per the
vertical study's 2026-12-13 check [S]. Verify in the Gazette (LG-04).

| Data flow | Who is fiduciary | Lawful basis | Rules for the design |
|---|---|---|---|
| **Resident → vendor** contact (flat, name, phone) when a resident calls a vendor | The **resident** shares their own data with the vendor; the property is fiduciary for the directory data it holds; PropSquare is the property's processor | Voluntary provision for a specified purpose (s.7(a) legitimate use) when the resident initiates [R] | PropSquare never **pushes** resident lists to vendors. Prefer **masked calling or in-app relay**; share only flat/tower for a gate pass; no bulk export to vendors |
| **Property → vendor** (e.g. AMC needs unit occupant contact) | Property; vendor is the property's **processor** (or independent fiduciary) | Contract/legitimate use for the service | Property–vendor processing terms are the property's duty; PropSquare offers per-job, time-limited access (grants with expiry, security-privacy-model §9.5) |
| **Vendor-worker identity** (photo, ID proof, police verification) collected by the property for gate access | Property (fiduciary); PropSquare processor | Consent of the worker / legitimate use for security [R] | **No Aadhaar number at rest** (masked reference or "verified via DigiLocker" flag only; Aadhaar Act s.29 restrictions [R]); store **verification status and date**, not the certificate, unless the property needs the document (then encrypted, retention-limited); **no biometrics** (hardware out of MVP; biometric = sensitive in practice) |
| **Vendor business data** (GSTIN, PAN, licences) | Vendor's business data (not personal for companies; personal for sole proprietors) | Contract | Encrypt PAN for individuals; mask on display |
| **Vendor reviews by residents** | Reviewer's data shared with the property | Consent (shown to whom) | Reviews visible to property staff and, if enabled, residents of the **same property** only; never cross-tenant |
| **Platform account of a multi-tenant vendor user** | Counsel question already raised (security-privacy-model, W5) | — | Same rule: no cross-tenant aggregation |
| **Children** | — | DPDP s.9: no tracking, behavioural monitoring or targeted advertising directed at children [R] | **No vendor promotion to minors**; tutors/coaching promotions go to guardians only and only with marketing consent |

### 6.2 Marketing consent

| Channel | Rule | Source | Design consequence |
|---|---|---|---|
| **SMS / voice (commercial)** | TRAI **TCCCPR 2018**, second amendment 12 Feb 2025: tighter "service" vs "promotional" definitions, mandatory opt-out in promotional messages, header suffixes `-P` (promotional) / `-S` (service) / `-T`; promotional only to non-DND or with **explicit digital consent**; Digital Consent Acquisition (DCA) pilot (TRAI + RBI, Dec 2025); third amendment proposed 2026 to align explicit consent with DPDP [P/S] | TRAI regulation PDF; PIB | Vendor offers are **promotional**: separate templates, `-P` headers on the property's DLT entity, explicit consent records. SMS is R1 anyway |
| **WhatsApp** | WhatsApp Business messaging policy: opt-in required; marketing templates are a separate category with per-user frequency limits [R] | — | ADR-0018 already requires recorded consent (OQ-330). Vendor promotions would need a **marketing** consent purpose distinct from transactional consent (VX-04 consent ledger) |
| **Email / in-app** | DPDP consent for marketing; BR-COM-05 opt-out and quiet hours | BRD | In-app "offers" are still promotional: opt-out and frequency caps |
| **Ads inside the app** | Dark Patterns Guidelines (disguised advertisement) | CCPA | Labelled, never in transactional flows (pay, receipt, booking), never to minors |

**Conflict to flag:** BR-COM-05 covers "promotional or general announcements" from the property. It does not
contemplate **third-party** promotional content. Sending vendor promotions through the property's channels makes the
**property** the sender in TRAI and DPDP terms. That is a policy decision for the business (OQ-G11).

---

## 7. Trust and safety framework

### 7.1 Layers

| Layer | Control | Owner | PropSquare role | Evidence stored |
|---|---|---|---|---|
| **KYB (business vendor)** | GSTIN (where registered), PAN, Udyam, shop & establishment licence, bank account (for (b) only, held by the PA, not us) | Property | Capture fields as data; optional GSTIN check via a GSP/API (future) | Number (masked where personal), verified-at, verifier |
| **Category licences** (stored vocabulary per category, NN 12) | Security agency: **PSARA 2005** state licence [R]; pest control: Insecticides Act licence [R]; electrical work: licensed electrical contractor (state/CEA rules) [R]; lift AMC: state lift licence [R]; LPG: OMC-appointed distributor; piped gas: PNGRB-authorised entity [R]; food vendors: **FSSAI** registration/licence [R]; packers & movers: GST/IBA-approval (voluntary) [R]; ISPs: DoT ISP licence/authorisation [R] | Property | Required-document checklist per category; expiry reminders (compliance register pattern, CAP-16) | Document reference (UUID storage key), expiry, status |
| **Individual worker KYC** | Identity proof sighted; DigiLocker-based verification where available; **no Aadhaar number at rest** | Property / agency | Flag + date + masked reference | Status only |
| **Police verification** | State police tenant/servant verification (online in several cities) [S/R]; certificate sighted | Household / property / agency | Status, date, issuing district; renewal reminder (configurable period) | Status only by default |
| **Background check providers** | AuthBridge, OnGrid (Veriffy consumer product, 2025), IDfy offer domestic-help and staff checks [S, vendor marketing] | Property or household pays the provider directly | **Optional integration later (F4/partner)**; PropSquare never resells checks or holds payment for them (money rule) | Result status + provider reference |
| **Insurance** | Public liability (contractors), workmen's compensation/ESIC for agency staff, transit insurance (movers) [R] | Property (for contracted vendors) | Document + expiry | Reference, expiry |
| **Access control** | Time-boxed gate pass per job; entry/exit log; worker photo at gate | Property | R2 visitor management | Entry log (property-scoped) |
| **Women's and child safety** | Preference for female workers where requested; no unaccompanied access to minors' areas; tutor/coach verification; school/hostel campuses apply POCSO-aligned visitor rules (vertical study CBSE row) | Property / household | Flags and policies as data; **no profiling** of residents' household composition to vendors | — |
| **Incident handling** | Report → property review → suspend/ban vendor or worker **for that property** (tenant may extend to its properties); escalation to police is the resident's or property's act | Property | Incident record (codes + free text kept property-internal, never in integration payloads, OQ-341 pattern); audit trail | Incident aggregate (future helpdesk, R2) |
| **Ratings integrity** | Only residents with a recorded visit/entry for that vendor may rate; one rating per visit; no incentives; no paid reviews; publish moderation policy (IS 19000 baseline); vendor right of reply; property can hide abusive content (intermediary duty) | Property curates; PropSquare provides the mechanics | Neutral sort; no rating-for-money | Review rows with source visit id |
| **Platform-level actions** | Suspend a vendor user globally only for platform abuse (fraud, impersonation) — already proposed for multi-tenant vendor users (security-privacy-model §9.5) | PropSquare | Documented policy, audited | Audit row |

### 7.2 What PropSquare must not claim

"Verified" means *the property recorded that it checked X on date Y*. PropSquare does not verify workers and must not
say so; otherwise it assumes a duty of care (consumer-law service-provider exposure, §4.1) and shifts liability from the
property (its customer) to itself.

---

## 8. Market structure and competitor monetisation

| Player | Model found | Evidence | Lesson for PropSquare |
|---|---|---|---|
| **MyGate** | Society subscription + **advertising** (largest line: 60–65% [S, BestMediaInfo] or 65–70% [S, Indian Startup Times] of revenue), smart-home hardware; FY24 operating revenue ₹96.2 Cr [S, Inc42]; FY25 ₹173.5 Cr, net loss ₹15.4 Cr [S]; says it limits ad load and avoids programmatic ads; ~2,800 brands advertise [S] | Trade press | Ads on resident attention fund the gate product. A different customer (brands) from the society |
| **NoBrokerHood** | Core product **free** to societies, at times paying societies to adopt (The Ken, Jan 2024, via ADDA blog) [S]; ads priced per CPM, CPL or flat per society [P, its advertiser page]; parent cross-sells home services and financial services (~45% of parent revenue split roughly equally) [S, Inc42] | Advertiser page; trade press | Free-plus-cross-sell. Residents complained of more ads [S] |
| **ADDA** | **Subscription only**; claims no advertising or data-monetisation revenue; profitable (2024) [S, company statements] | Company statements | Positions "ad-free and private" against the above. Directly comparable to PropSquare's subscription-only business model (B7) |
| **ApnaComplex** (ANAROCK, acquired Jan 2021) | Subscription from associations [S] | Aggregators | Same |
| **Home-services aggregators** (Urban Company and others) [R] | Commission marketplaces with worker allocation, training, insurance; they carry the full ECO, s.9(5), TDS and aggregator burden | General knowledge | PropSquare cannot out-compete them on fulfilment; a property can list an aggregator as one "vendor" |
| **Quick commerce and dairy subscriptions** (Blinkit, Zepto, Instamart; Country Delight, BBDaily) [R] | Direct-to-resident; gate access is their only touchpoint with the society | General knowledge | Their need is **gate access and delivery-person entry**, not a marketplace |

**RWA politics** [S/R]. Exclusive vendor tie-ups (one ISP, one laundry, one milk vendor) are common and contentious:
residents perceive kickbacks; committee members who use the same contractor privately have a conflict of interest
(indiancooperative.com case commentary) [S]; the Registrar can supersede a committee or remove a member for acts
prejudicial to the society (Maharashtra Co-operative Societies Act s.78-A) [S]. A product that lets the committee
**publish** vendor selections, declare interests and show any fee the society earns from a vendor (e.g. ISP access fee)
is a governance feature that supports the association, PropSquare's customer. Exclusive in-building access for telecom
providers is also a regulatory topic (TRAI/DoT work on in-building digital connectivity) [R; verify].

**Resident attitudes** [S]: complaints of ad load after the MyGate→NoBrokerHood switches; ADDA markets "ad-free" as a
feature. Inference: in PropSquare's buyer (management companies, developers, associations), "no ads, no data sale" is
a selling point, consistent with the subscription model (B7).

---

## 9. Business-model options with verdicts

Tests: (T1) compatible with never holding funds (NN 9, B2, B5, Q-13); (T2) no conflict with the property/association
as the customer; (T3) does not trigger ECO/TDS/aggregator status; (T4) no dark-pattern or consent exposure.

| # | Model | T1 | T2 | T3 | T4 | Verdict |
|---|---|---|---|---|---|---|
| M1 | **Free, property-curated vendor directory** inside the subscription (R2 "staff and vendor directory") | Yes | Yes (serves the property) | Yes, if no ordering | Yes | **Adopt** — the base layer |
| M2 | **Directory as a paid module / higher tier** (vendor compliance register, gate integration, ratings) priced to the tenant | Yes | Yes | Yes | Yes | **Adopt** — fits Q-02 meters |
| M3 | **B2B SaaS for vendor firms** (AMC contractor, security agency, housekeeping firm): job cards, site attendance for their own staff, document expiry, invoices **to the property** (vendor's own merchant account) | Yes | Mostly (vendor is a separate customer but serves the property's operations; property controls access) | Yes (B2B software, not a marketplace) | Yes | **Explore (R3, with vendor contracts)**; multi-tenant vendor users already designed (T17) |
| M4 | **Property revenue from vendors** (licence fee for a kiosk/canteen, ISP access fee, concession revenue share) billed by the **collecting entity** as an ordinary invoice to the vendor as payer | Yes (existing Receivables; property's own income) | Yes (association earns, transparently) | Yes (property is the principal supplier of space/access) | Yes | **Adopt later** — needs the vendor as a payer (VX-05 payer model) and published-to-residents transparency |
| M5 | **Lead fees (CPL)** charged by PropSquare to vendors | Yes | **No** — PropSquare earns from the property's residents' attention; committee perceives a kickback | **Risky** (aggregator turnover, possible ECO "facilitation") | Needs labelled placement | **Reject for now** |
| M6 | **Vendor listing subscription** paid by vendors to PropSquare | Yes | **No** unless the property must approve each listing and gets the decision | Risky (aggregator definition; intermediary neutrality) | Labelled | **Reject for now**; reconsider only property-approved, no ranking effect |
| M7 | **Commission per transaction** | Only via (b)/(c) | No | **No** (ECO, s.9(5), TDS, aggregator, state welfare fees) | — | **Reject** |
| M8 | **Featured placement / advertising** to residents | Yes | **No** — conflicts with "ad-free" positioning and the association's interests | Dark patterns (disguised advertisement), TRAI promotional rules | Consent and minors | **Reject** (if ever: property-controlled, labelled, consented adults only, revenue to the property) |
| M9 | **Property revenue share on vendor sales** (property takes a cut of vendor transactions) | Only via (b) | Political risk (kickback optics) | Makes the property an ECO/marketplace | — | **Reject** as a PropSquare feature; property may agree flat fees under M4 |
| M10 | **Background-verification referral** (integration with AuthBridge/OnGrid/IDfy; payer pays provider directly) | Yes if PropSquare never collects | Yes if disclosed | Low | Disclose any referral fee | **Conditional (partner, F4)**; any referral fee disclosed to the property |
| M11 | **Data products** (resident demand, vendor analytics sold to brands) | Yes | **No** | — | **DPDP purpose limitation; children** | **Reject** |
| M12 | **Co-branding / partner bundles** (e.g. ISP partner offers to new properties) | Yes | Conditional on property opt-in | Low | Promotional consent | **Defer**; property-opt-in only |
| M13 | **PropSquare as marketplace/PA** | **No** | No | No | — | **Reject** (§2 (c)) |

---

## 10. Recommended posture

> **"Directory and facilitation, never merchant of record."**
> PropSquare provides each property with a **property-curated vendor directory and vendor compliance register**, gate
> access for vendor workers, and integrity-protected ratings. **Consumers pay vendors directly** (vendor's own UPI QR /
> intent link / payment link). PropSquare **never takes orders, sets prices, allocates workers, collects consideration
> or earns vendor-linked revenue.** Where the **property itself is the supplier** (society-run services, concession
> fees, kiosk licences), the money goes through the existing Receivables loop on the collecting entity's own merchant
> account. Split settlement under the property's credential (Razorpay Route / Cashfree Easy Split) is a **later,
> counsel-gated exception** for vendors the property formally contracts with, never for ad-hoc home services.
> PropSquare's revenue stays **subscription from the tenant/association** (Q-02 meters), never ads, leads or commission.

Why this is the stable point:

1. It keeps **Q-13/LG-01** as already briefed (no new money flow) — the cheapest regulatory position.
2. It avoids the **"supply through the platform"** trigger that powers GST s.9(5) (housekeeping, restaurant services),
   s.52 TCS, Income-tax s.393(1) TDS with its direct-payment deeming, E-Commerce Rules marketplace duties and Social
   Security Code aggregator turnover contributions.
3. It **aligns with the customer** (property/association) and with ADDA-style "no ads, no data sale" positioning; RWA
   governance features (published vendor choices, interest declarations) become a selling point.
4. It reuses designed pieces: VX-02 vocabularies (categories, licences), VX-04 consent ledger, VX-05 payer model (M4),
   VX-10 money-out (property payables, recorded only), compliance register (CAP-16), multi-tenant vendor users (T17),
   R2 visitor management and helpdesk.

---

## 11. Gap register

| ID | Description | Verdict | Severity | Effort | Dependencies |
|---|---|---|---|---|---|
| REG-G01 | **No vendor entity** in any context: name, categories, contact channel (masked), payment handle (display only), properties served, status. BRD has it only as R2 "staff and vendor directory" | F3 (new aggregate; likely a `vendors`/estate-operations context, VX-15) | High | M | BRD amendment (B6 marketplace out of scope; directory is R2); VX-02 vocabularies; VX-15 |
| REG-G02 | **Vendor category vocabulary with required licences/documents** per category (PSARA, FSSAI, electrical, lift, pest control, insurance) | F1 (data) on top of G01 | Medium | S | VX-02; compliance register (CAP-16) |
| REG-G03 | **Vendor-worker verification status** (ID sighted, police verification date, BGV reference) with **no Aadhaar number at rest**; renewal reminders | F2 (residency/visitor or vendor context) | High (safety) | M | G01; R2 visitor management; LG-04 brief |
| REG-G04 | **Gate pass for vendor workers** tied to a vendor and a unit (time-boxed) | F2 (R2 visitor management) | Medium | M | R2 VIS; G01 |
| REG-G05 | **Ratings and reviews with integrity rules** (visit-linked, one per visit, moderation, right of reply, property-scoped visibility) | F2 | Medium | M | G04 (visit evidence); IS 19000 baseline; intermediary policy (G09) |
| REG-G06 | **Incident and suspension workflow** (property-scoped ban; tenant-wide extension; platform-level suspend for abuse) | F2 (helpdesk R2) + platform policy | High (safety) | M | R2 helpdesk; ADM audit; T17 |
| REG-G07 | **Display-only vendor payment handle** (QR/intent link), explicitly outside Receivables, never a `payment` row; label "pay the vendor directly" | F2 (UI + vendor field) | Medium | S | G01; NN 9 test: no Receivables write from vendor flows |
| REG-G08 | **Marketing consent purpose for third-party/vendor promotions** distinct from property announcements; minors excluded | F2 (VX-04 consent ledger) | High (TRAI/DPDP) | M | VX-04; ADR-0018 policy step; business ruling OQ-G11 |
| REG-G09 | **Intermediary and directory terms**: listing rules, privacy notice for vendor content, grievance officer for listing content, takedown SOP (36 h on valid directions) | F1 (policy/content) + small admin tooling | High (legal) | S | Counsel (OQ-G03, OQ-G04) |
| REG-G10 | **Dark-pattern self-audit** across the app (any future "featured" element, consent UIs, payment flows), with a self-declaration on file | F1 (process) | Medium | S | CCPA advisory June 2025; DoD checklist |
| REG-G11 | **Vendor as payer** for property income (kiosk licence, ISP access fee, concession share) | F2 (Receivables; VX-05 payer model) | Medium | M | VX-05; M4 |
| REG-G12 | **Split settlement for contracted vendors** (Route/Easy Split under the collecting entity), separate credential and series, pass-through accounting outside the property ledger | F3 + counsel gate | Medium (only for concession/F&B campuses) | L | LG-01 re-opened; CA on ECO for collecting entity; VX-06 collection routes; VX-09 |
| REG-G13 | **Property-supplied services** (society-run laundry, re-billed pest control) as charge heads; pure-agent reimbursement line kind | F1 for principal (existing charge heads); F2 for pure-agent line | Low | S | VX-11 tax document model; CA (OQ-G13) |
| REG-G14 | **Vendor contracts, POs and payables** for the property's own vendors | F4 → Tally/Zoho (R2 export); R3 vendor contracts | Medium | — | CAP-15 |
| REG-G15 | **Committee governance aids**: publish vendor selection, interest declaration by committee members, disclosure of any fee the society earns from a vendor | F2 (R1 association governance, RWA-02..06) | Medium (politics) | S | R1 RWA; G01 |
| REG-G16 | **Masked contact / relay** between resident and vendor (no raw phone shared) | F3 (telephony provider) or F4 (defer; resident shares own number) | Medium (privacy) | L | Provider; DPDP; R1 SMS/voice |
| REG-G17 | **B2B workspace for vendor firms** (job cards, own staff site attendance, invoices to property on vendor's own merchant account) | F3 (product line) | Low now | L | T17 multi-tenant users; R3 vendor contracts; business decision D-G3 |
| REG-G18 | **Architecture guard**: CI/contract test that no vendor flow writes to `receivables` or creates gateway orders; arch rule that a vendor context cannot import receivables application commands | F2 (tests/rules) | High (protects NN 9) | S | G01; dependency-cruiser |
| REG-G19 | **Vendor commission, lead fees, ads, data products, PropSquare wallet** | F4 (do not build) | — | — | §9 verdicts |

---

## 12. Open questions for business, counsel and CA

### Business (owner)

| ID | Question | Track G default |
|---|---|---|
| D-G1 | Adopt "directory and facilitation, never MoR" as a **BRD §7 business rule** (like the vertical study's boundary principle) so it cannot be traded away in a deal? | Yes |
| D-G2 | Is any vendor-paid revenue (listing, lead, ads) acceptable to PropSquare's customers? | No; revenue stays subscription (Q-02) |
| D-G3 | Is a B2B product for vendor firms (AMC/security/housekeeping) a line worth exploring with R3 vendor contracts? | Explore after MVP launch |
| D-G4 | Will PropSquare let properties send **third-party promotions** through their channels at all? | No for MVP and R1; revisit with consent ledger |
| D-G5 | Which release owns the directory: R2 (as in BRD) with visitor management? | R2, together with VIS and helpdesk |

### Counsel (bundle with LG-01 and LG-04)

| ID | Question |
|---|---|
| OQ-G01 | Does displaying a vendor's own UPI QR/payment link (option a) create any PA, PPI or e-commerce role for PropSquare? |
| OQ-G02 | If a collecting entity uses Razorpay Route/Cashfree Easy Split for a contracted vendor and **PropSquare software instructs the transfers**, does that change the LG-01 opinion for PropSquare? Is the collecting entity (RWA, management company) then a "marketplace" merchant under PA MD 2025 para 13(f)? |
| OQ-G03 | Is a property-curated vendor directory with no ordering an "e-commerce entity" under the E-Commerce Rules 2020? Which duties (grievance officer, seller disclosure) apply anyway? |
| OQ-G04 | Intermediary posture after the IT Rules 2025 amendment: does property-driven moderation of vendor reviews risk s.79 safe harbour given the omitted Rule 3(1)(d) clarification? |
| OQ-G05 | Does a "request a callback / send enquiry" button amount to facilitating a supply (ECO, s.393 TDS deeming, aggregator)? |
| OQ-G06 | Liability if a vendor worker who entered via a PropSquare gate pass commits an offence: property vs PropSquare; wording of "verified" badges |
| OQ-G07 | DPDP: lawful basis and notice for storing vendor-worker identity/police-verification status; retention; is the property fiduciary and PropSquare processor for vendor users who serve multiple tenants? |
| OQ-G08 | Code on Social Security: could PropSquare be a Seventh-Schedule "aggregator" (professional services / e-marketplace) with a directory only? If it ever earns vendor-linked revenue, is the 1–2% contribution on **total** turnover? Has the rate been notified? |
| OQ-G09 | Karnataka/Telangana gig acts: any trigger without payouts (registration of platform, PWFVS)? |
| OQ-G10 | TCCCPR: who is the "sender"/principal entity when a property sends a vendor offer via SMS/WhatsApp through PropSquare? DLT registration implications |
| OQ-G11 | Do any state co-operative/apartment-ownership laws restrict committees from earning vendor fees or granting exclusive access (e.g. ISP exclusivity), and should the product prevent or only disclose such arrangements? |

### CA (bundle with LG-05)

| ID | Question |
|---|---|
| OQ-G12 | Is PropSquare an ECO under CGST s.2(45) for a directory with no ordering and no payment? At what feature (enquiry, booking, payment link) does s.9(5) housekeeping liability attach? |
| OQ-G13 | Pure-agent (Rule 33) vs principal treatment for property-supplied services that a society re-bills (pest control, laundry), and the invoice line kind needed |
| OQ-G14 | If a collecting entity uses split settlement for a concession canteen, what are its TCS (s.52), s.9(5) restaurant-services and s.393(1) TDS obligations? Confirm the s.393 table row and ₹5 lakh threshold |
| OQ-G15 | GST and TDS on M4 receipts (kiosk licence, ISP access fee): renting of immovable property vs other services; exempt status for RWA contributions up to the ₹7,500/month limit does **not** apply to vendor fees [R] |
| OQ-G16 | Any GST or TDS consequence for PropSquare if a background-verification provider pays it a referral fee (M10) |

---

## 13. Sources

Grading in brackets. Repo sources: CLAUDE.md; `docs/brd/PropSquare-BRD-v0.0.2.extracted.txt` (business model line
137, out of scope line 210, PAY-08 lines 858–859/2276–2277, BR-COM lines 1392–1410, Q-13 line 2931);
`docs/OPEN_QUESTIONS.md` (R-F, LG-01, OQ-101); `docs/adr/0016-payment-webhook-ingestion-and-tenant-resolution.md`;
`docs/adr/0018-communications-pipeline.md`; `docs/research/vertical-expansion/01-consolidated-report.md` (§3, §8, §12);
`03-cross-functional-review.md` (C6); `artifacts/security-privacy-model.md` (T05, T17, T22, §9.5);
`artifacts/adr-drafts/VX-10-money-out-deposits-refunds-and-credit-notes.md`; `artifacts/discovery-pilot-and-economics.md`.

**Payments and RBI**
- [P] RBI, Master Direction on Regulation of Payment Aggregator (PA), 15 Sep 2025, updated 11 Nov 2026 — https://www.rbi.org.in/Scripts/NotificationUser.aspx?Id=12896&Mode=0 (paras 4, 6(a), 10(b), 13(a)(f)(h), 16(a))
- [P] Razorpay, Route documentation (eligibility, Payer-Payee Transparency, linked accounts) — https://razorpay.com/docs/payments/route/
- [S] Cashfree, Easy Split FAQs / split payment gateway — https://www.cashfree.com/docs/payments/split/faq ; https://www.cashfree.com/en/easy-split/split-payment-gateway/
- [P] RBI, Master Direction on Prepaid Payment Instruments (closed-system PPI) — https://rbi.org.in/Scripts/BS_ViewMasDirections.aspx?id=12156 ; 2017 text https://rbi.org.in/Scripts/NotificationUser.aspx?Id=11142&Mode=0
- [P] RBI, Digital Payments – E-mandate Framework, 2026 — https://www.rbi.org.in/scripts/FS_Notification.aspx?Id=13374
- [S] NPCI P2P collect discontinuation (YourStory, Business Today) — https://yourstory.com/2025/08/npci-to-ends-p2p-collect-requests-on-upi-by-october-amid-fraud-concerns ; Cashfree UPI collect deprecation — https://www.cashfree.com/docs/payments/manage/payment-methods/upi-collect
- [P] Bharat Connect categories (Housing society maintenance) — https://bharat-connect.com/categories

**Tax**
- [P] Notification 17/2017-CT(R) (consolidated, ECO services incl. housekeeping) — https://gstcouncil.gov.in/sites/default/files/2024-02/17-eco_notification-cgst.pdf ; 23/2017-CT(R) — https://gstcouncil.gov.in/node/4446
- [P] CBIC Circular 167/23/2021-GST (restaurant services through ECO) — https://www.gstcouncil.gov.in/sites/default/files/2024-06/circular-167-2021-gst.pdf
- [S] TCS rate cut, Notification 15/2024-CT (Taxmann, Mondaq) — https://www.taxmann.com/post/blog/ecos-to-collect-0-5-tcs-on-net-value-of-taxable-supplies-made-through-it-by-other-suppliers-notification/ ; https://www.mondaq.com/india/sales-taxes-vat-gst/1516974/reduction-in-rate-of-gst-collected-by-the-e-commerce-operators
- [S] Income-tax Act 2025 s.393(1) e-commerce TDS (TDSMAN, Taxmann, TaxGuru) — https://blog.tdsman.com/2026/11/tds-on-e-commerce-transactions-section-3931-194o/ ; https://www.taxmann.com/post/blog/section-393-income-tax-act-2025-tds ; Income Tax Dept s.194-O page — https://incometaxindia.gov.in/w/section-194-o-6

**Consumer protection and intermediaries**
- [S] Consumer Protection (E-Commerce) Rules 2020 (Khaitan, L&S, Mondaq) — https://khaitanco.com/sites/default/files/2020-08/Stricter%20Regulations%20on%20E-Commerce%20%E2%80%93%20The%20Consumer%20Protection%20(E-Commerce)%20Rules,%202020.pdf ; https://www.lkslaw.com/insights/news/e-commerce-consumer-protection-e-commerce-rules-2020-notified
- [S] CCPA dark-patterns self-audit advisory, June 2025 — https://www.indialaw.in/md/blog/civil/ccpas-dark-patterns-mandates-self-audit/ ; https://www.exchange4media.com/marketing-news/ccpa-gives-ecomm-players-3-months-to-root-out-dark-patterns-144202.html
- [S] BIS IS 19000:2022 (PIB release; JSA) — https://pib.gov.in/PressReleasePage.aspx?PRID=1882828 ; https://www.jsalaw.com/newsletters-and-updates/bis-standard-on-online-consumer-reviews/ ; BIS scheme PDF — https://www.bis.gov.in/wp-content/uploads/2026/02/scheme-online-review-Feb-26.pdf
- [S] IT Rules 2025 amendment (PIB; Nishith Desai; Chambers) — https://pib.gov.in/PressReleasePage.aspx?PRID=2181719 ; https://www.nishithdesai.com/research-and-articles/hotline/technology-law-analysis/revised-framework-for-takedown-notices-to-online-intermediaries-15464

**Labour**
- [P] PIB/Labour Ministry backgrounder on the Social Security Code and aggregator contribution — https://pib.gov.in/PressReleasePage.aspx?PRID=2200767 ; https://labour.gov.in/sites/default/files/pib1945511.pdf
- [S] Code on Social Security, aggregator definition and Seventh Schedule (Taxmann, PSA) — https://www.taxmann.com/post/blog/analysis-aggregator-obligations-code-on-social-security/ ; https://psalegal.com/code-on-social-security-impact-on-online-aggregators/ ; Act text — https://www.indiacode.nic.in/bitstream/123456789/16823/1/aA2020-36.pdf
- [S] Business Standard, aggregator turnover contribution (Nov 2025) — https://www.business-standard.com/industry/news/gig-workers-welfare-aggregators-turnover-contribution-125112101188_1.html
- [P/S] Karnataka Act 72 of 2025 — https://www.indiacode.nic.in/bitstream/123456789/22201/1/72_of_2025_%28e%29.pdf ; welfare fee notification (SCC Online, Deccan Herald, Khaitan) — https://www.scconline.com/blog/post/2026/02/18/karnataka-government-notifies-gig-workers-welfare-fee-mandatory/ ; https://www.deccanherald.com/india/karnataka/swiggy-zomato-to-pay-welfare-fee-to-gig-workers-as-karnataka-notifies-1-levy-on-aggregators-3900681
- [S] Telangana Act 21 of 2026 (PRS) — https://prsindia.org/files/bills_acts/acts_states/telangana/2026/Act21of2026TG.pdf ; PRS brief on the draft — https://prsindia.org/bills/state-legislative-briefs/the-draft-telangana-gig-and-platform-workers-registration-social-security-and-welfare-bill-2025

**Data and communications**
- [S] DPDP Rules 2025 (PIB backgrounder; Chambers; Delhi IT annexure) — https://pib.gov.in/PressReleasePage.aspx?PRID=2190655 ; https://chambers.com/articles/s-r-data-india-s-digital-personal-data-protection-regime-takes-effect ; https://it.delhi.gov.in/sites/default/files/IT/generic_multiple_files/annexure-i.pdf
- [P] TRAI TCCCPR (Second Amendment) Regulations, 12 Feb 2025 — https://trai.gov.in/sites/default/files/2025-02/Regulation_12022025.pdf ; PIB on DCA pilot — https://pib.gov.in/PressReleasePage.aspx?PRID=2201612

**Market**
- [S] Inc42, Mygate FY24 — https://inc42.com/startups/how-mygate-reduced-cash-burn-by-85-in-fy24-turned-ad-sales-into-biggest-revenue-generator
- [S] BestMediaInfo, Mygate advertising — https://bestmediainfo.com/mediainfo/mediainfo-marketing/mygate-aims-to-generate-over-rs-160-crore-from-advertising-in-fy25-4507747
- [S] Indian Startup Times, Mygate FY25 — https://www.indianstartuptimes.com/?p=28225
- [P] NoBrokerHood advertiser page — https://www.nobrokerhood.com/advertise/
- [S] The Ken via ADDA blog (Jan 2024) — https://blog.ind.adda.io/2024/01/ken-article-mygate-nobrokerhood/
- [S] Inc42, NoBroker beyond listings — https://inc42.com/features/nobrokers-future-is-beyond-home-listings-but-will-profits-follow/
- [S] CXOToday, ADDA ad-free — https://cxotoday.com/corner-office/adda-revolutionizing-community-living-with-secure-and-ad-free-housing-society-management/
- [S] Inc42, ApnaComplex — https://inc42.com/company/apnacomplex/financials/

**Trust and safety, governance**
- [S] AuthBridge, domestic-help police verification — https://authbridge.com/blog/why-police-verification-for-domestic-helpers-is-becoming-more-important-than-ever/
- [S] OnGrid Veriffy launch — https://cxotoday.com/media-coverage/ongrid-launches-veriffy-bringing-background-verification-to-indian-households-and-small-businesses/
- [S] Maharashtra Co-operative Societies Act (s.78-A) — https://www.indiacode.nic.in/bitstream/123456789/15836/3/maharashtra.pdf ; conflict-of-interest commentary — https://www.indiancooperative.com/lawslegislations/when-mafioso-controls-co-operative/

**Not re-verified [R]** (flagged in the text): CGST s.2(44)/(45) wording; Rule 33 pure agent; 194-O direct-payment deeming
carried into s.393; Seventh Schedule category list; Rajasthan 2023 Act; domestic-worker state boards; POSH coverage of
dwelling places; PSARA, FSSAI, electrical, lift and pest-control licensing; WhatsApp marketing-template policy; DPDP
s.7(a) and s.9 readings; TRAI/DoT in-building access; RWA ₹7,500 GST exemption limit.
