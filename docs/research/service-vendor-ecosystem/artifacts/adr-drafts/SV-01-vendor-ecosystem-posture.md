# SV-01: Vendor-ecosystem posture as business rules (P1–P4, essential access, display-only payment handle)

- Status: **Proposed — research draft, not accepted.** Not in `docs/adr/`. Gets an ADR number only after the BRD
  revision tags the rules, the owner rules on V1/V2/V4/V15/V16/V17, and the owner approves the ADR.
- Date: 2026-12-13
- Origin: 01 §3 (posture, money-flow options a–g), §5 (ladder L0–L8), §14 V1, V2, V4, V5, V6, V15, V16, V17; R1-F01,
  R1-F02, R1-F05, R1-F10; R3-F17, R3-F18; Track G §2
- Themes: SVC-15, SVC-16, SVC-18 (and the posture under every other SVC theme)
- Wave / lane: **W0** (BRD §7 amendment, counsel and CA brief). The enforcement mechanism is SV-02 (lane "G", before any
  vendor code).
- Depends on: none. Depended on by: every other SV draft.
- Amends earlier drafts: none directly. Restates the earlier study's boundary rules (no clinical data, children) for
  vendor actors.

## Context

- BRD v0.0.2 lists "Marketplace for third-party home services" as out of scope. Visitor management and the staff/vendor
  directory are R2; vendor contracts are R3 (01 §1 Scope).
- Consumer→vendor payment is impossible by design today: one live gateway credential per collecting entity
  (`infra/db/migrations/0046_receivables_gateway_credential.sql:42-43`), and `payment.purpose` admits only
  `invoices` and `booking` (`infra/db/migrations/0066_receivables_payment_online_fix.sql:11`). That is correct and must
  stay (non-negotiable 9, Q-13/LG-01).
- The first draft's rule "never earns revenue tied to vendors" was untestable and contradicted adopted models M3/M4
  (R1-F01). Tax liability follows the **supply**, not the payment: GST s.9(5)/s.52 and income-tax s.393(1) can be
  triggered by order-taking alone (01 §3).
- Societies ask to block maids or deliveries for defaulting households (Track E R-07). That is legally contested and an
  abuse vector (R3-F18, T-V19).
- The customer can also be the vendor (management company supplying manpower; developer in the defect-liability period;
  platform-owner affiliates) (R1-F05).

## Decision

1. **Posture.** PropSquare is **directory and facilitation, never merchant of record**. It owns the property's side of
   every vendor relationship (who, compliant, entry, permission, deposit, what the property bills or buys) and never the
   service transaction between a consumer and a vendor.
2. **Four testable prohibitions, proposed as BRD §7 rules** (candidate IDs `BR-VND-01..04`):
   - **P1 (no order-taking).** No order, cart, price list, slot, schedule or worker allocation for a supply made by a
     third party. A vendor booking of the *property's* space (SV-12 interest lists, bookings stalls) is not order-taking.
   - **P2 (no third-party consideration).** No gateway order, `payment` row, split instruction, payout, escrow, wallet or
     stored "amount paid to vendor" for a third party's supply. **A vendor is never a collecting entity** (pinned by
     `collecting_entity.relationship_code`, SV-02 G6, SV-07).
   - **P3 (no attention or transaction revenue).** No PropSquare revenue that varies with resident–vendor transactions or
     with residents' attention: no commission, lead fee, listing fee, paid ranking, ads or data sale. Flat B2B SaaS to
     vendor firms (M3) is allowed in principle, counsel-gated. Tooling for the **property's** own income (L5/L6) is
     allowed.
   - **P4 (neutrality and related parties).** No self-preferencing of the platform owner or its affiliates. A vendor
     related to the customer (the tenant, an affiliate, the developer, a committee member's interest) carries
     `related_party_code` and a disclosure; it gets no "approved" badge unless the association (not the tenant) approves
     it; the disclosure is visible to the association role.
3. **Essential-access rule** (candidate `BR-VIS-01`). No gate, pass, household-link or delivery rule may reference
   account standing, dues or invoice state. Maids, deliveries, medical and emergency visits are never blocked for dues.
   Account standing gates **amenities** (BR-BKG-06) and **property permissions that the property may lawfully refuse**
   (SV-04 move-out NOC), never essential access.
   - Enforced in the domain: the access-rule kind set is a closed vocabulary with **no standing predicate**; the
     `visitors` composition binds no `AccountStandingQuery` (SV-02 G3).
   - A permit's dues check (SV-04) controls the permit and its crew/goods passes only. It never touches a household's
     daily-help, delivery or visitor passes.
4. **Display-only payment handle.** `vendors.vendor.payment_handle_display` holds a UPI VPA or an `https` URL, shown to
   residents as text or a QR rendered client-side from that text.
   - Forbidden: amount (`am=`), transaction reference (`tr=`), note (`tn=`), merchant code or any parameter that makes
     it an order. Validation strips nothing: it **refuses** the value (422 `PAYMENT_HANDLE_INVALID`).
   - No click, scan or conversion is recorded against it (P3). No "mark as paid".
5. **Money-flow verdicts** (Track G §2, carried as the decision table):

   | Option | Verdict | Mechanism |
   |---|---|---|
   | (a) Consumer pays vendor directly via the display-only handle | **Adopt (default)** | Decision 4 |
   | (a′) PropSquare records "paid to vendor" amounts | **Reject.** At most a non-financial service note with no amount | SV-02 G7: no amount column outside Receivables except `recorded_*_minor` in procurement |
   | (b) Vendor as linked account under the property's gateway (Route, Easy Split) | **Defer, counsel-gated (L7, R3+)**; needs a separate credential, separate series, LG-01 reopened and a new ADR | Blocked by G5, G6 until then |
   | (c) PropSquare as marketplace or payment aggregator | **Reject** | — |
   | (d) Property collects for a service it genuinely supplies; pays its own vendors outside PropSquare | **Adopt narrowly** (L5/L6 on the existing Receivables loop; payables recorded and exported, SV-09) | SV-07, SV-08, SV-09 |
   | (e) Closed-loop wallet across vendors | **Reject.** Club-only prepaid = existing advance credit | — |
   | (f) UPI AutoPay / e-mandate | Vendors only on their own merchant account; property-fee AutoPay is a separate Receivables item | — |
   | (g) BBPS / Bharat Connect | Explore for the property's own dues (R2+); utilities: deep link only | SV-11 deep-link directory |

6. **Engagement ladder** L0–L8 (01 §5) is the scope vocabulary for BRD tagging. L0–L6 may be built after Go; L7 is
   counsel-gated; L8 is rejected.
7. **"Ad-free" (V16)** means no digital ads and no data sales by PropSquare. Physical premises income (hoardings,
   activations, shoots, ATMs, vending) is L5 property income under committee approval and published rates.
8. **Association vendor fees (V17)** are L5 property income: off by default for individual domestic workers, capped by a
   stored setting, published to residents. Counsel and state-law check before enabling.
9. **Boundary rules carried over** apply to vendor actors: no Aadhaar number stored; no biometrics; worker data for entry
   and safety only (SV-06); resident data to a vendor limited to unit and first name; no clinical data and no health
   reason on any pass; guardian-only enrolment of children, no tracking, no marketing to minors (SV-12).

## Consequences

- Positive: removes the payment-aggregator, e-commerce-operator and aggregator-levy exposure by design; the rules are
  testable, so they can be enforced by CI (SV-02) rather than review.
- Positive: a clear sales line against ad-funded incumbents ("ad-free, privacy-first, finance-grade").
- Negative: no transaction revenue; vendor discovery stays a cost centre bundled in the subscription.
- Negative: the essential-access rule will be unpopular with some committees; support needs a scripted answer.
- Risk: P1 depends on a counsel opinion that a directory with no ordering is not an e-commerce operator or aggregator
  (V11). If counsel disagrees, the directory (L1) itself must be narrowed.

## Alternatives considered

| Option | Why not |
|---|---|
| Keep the single rule "never earns revenue tied to vendors" | Untestable; contradicts M3/M4 (R1-F01) |
| Marketplace with commission (L8) | Out of BRD scope; GST s.9(5)/s.52, TDS s.393(1), aggregator levies, PA rules; breaks NN 9 |
| Split settlement now (L7) | Reopens LG-01; makes the property an e-commerce operator; no design partner |
| Allow gate rules on standing "as configuration" | Coercion of essential services (T-V19); contested legality |
| Payment handle with amount for convenience | An amount-bearing intent is an order (R3-F17); P1/P2 |

## Requirement and finding references

- Candidate BRD rules: `BR-VND-01` (P1), `BR-VND-02` (P2), `BR-VND-03` (P3), `BR-VND-04` (P4), `BR-VIS-01`
  (essential access), `VND-xx` (payment handle).
- Themes SVC-15, SVC-16, SVC-18. Gaps REG-G07, REG-G12, REG-G18, REG-G19, VBL-G10, VBL-G12, DLS-G20, FEL-G20, FEL-G21,
  HRS-G16.
- Findings R1-F01, R1-F02, R1-F05, R1-F10, R3-F17, R3-F18. Threats T-V19, T-V23. Decisions V1, V2, V4, V5, V15, V16, V17.

## Tests that prove it

- `BR-VND-02: a vendor id can never become a collecting entity` (catalogue test on `relationship_code`, SV-02 G6).
- `BR-VND-02: no gateway order or payment row can reference a vendor` (schema test: `payment` has no vendor column;
  `payment.purpose ∈ {invoices, booking}`).
- `VND-xx: a payment handle with am=, tr=, tn= or mc= is refused with 422 PAYMENT_HANDLE_INVALID` (table-driven over
  UPI intent and URL forms).
- `VND-xx: the payment handle response carries no amount, order or reference field` (OpenAPI lint, SV-02 G8).
- `BR-VND-03: no vendors or visitors table records clicks, scans or conversions` (information_schema test).
- `BR-VND-04: a related-party vendor shows no approved badge until the association approves` (use-case test).
- `BR-VIS-01: no access-rule kind can reference account standing` (domain test over the closed rule-kind set).
- `BR-VIS-01: the visitors composition binds no AccountStandingQuery` (SV-02 G3 binding test).
- `BR-VIS-01: a household in arrears keeps daily-help and delivery passes` (integration test with a seeded overdue
  invoice).

## Open questions

- Counsel: does a property-curated directory with no ordering make PropSquare an e-commerce entity, operator or
  aggregator (V11)? Does a move-out NOC dues check count as coercion under state co-operative law?
- Owner: V2 (never facilitate consumer→vendor transactions) and V4 (three-part revenue question).
- Owner: is the related-party disclosure visible to all residents or only to the association role?
- Counsel: association vendor fees (V17) under state co-operative law; telecom exclusivity (V21).
