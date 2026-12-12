# Open-question candidates — service-vendor ecosystem

2026-12-13 · research artifact · **descriptive, non-binding**

> Candidates for the owner to triage into `docs/OPEN_QUESTIONS.md`. **This file does not edit that file**, and
> none of these is a ruling. Each candidate keeps its `OQC-Vnn` id until the owner assigns an OQ number. The ids
> are chosen not to collide with the register (`Q-01..Q-14`, `OQ-01..OQ-374`, `LG-01..LG-05`, `R-xx`, `PI-xx`) or
> with the earlier study's `OQC-01..` ids. R3 §5.4 recommends recording vendor items in the register **only after
> MVP launch**; nothing here goes into I8 (non-negotiable 1).
>
> **Consolidated from:** report §14 decisions V1–V21; Track B §10 (B-Q1..Q12); Track C §10 (UTL-OQ-01..14);
> Track D §10 (D-Q1..Q12); Track E §10 (D-FEL-1, OQ-FEL-01..12); Track F §10 (F-Q1..Q12); Track G §12 (D-G1..G5,
> OQ-G01..G16); R1 §5 and §6, R1-F10/F20/F21; R3 §5.4 W0 and R3-F28. Duplicates are merged; every source id is
> listed on the candidate that absorbed it (see the trace table at the end).
>
> **Bundling.** Every counsel item is bundled with **LG-01** (Q-13 payment-aggregator opinion) and/or **LG-04**
> (DPDP, Q-08/Q-09). Every CA item is bundled with **LG-05**. One brief per adviser, together with the earlier
> study's OQC-11 (CA) and OQC-12 (counsel) briefs, so the advisers answer once (report §12.1, V11).
>
> **Blocking** names the pack or first slice from report §12: G (guard rules), **permit v0**, gate-lite,
> developer handover, managed residential (register → gate → staff attendance), club, commercial / premises
> income, utilities-heavy, institution / estate ops, cross-cutting. "BRD" means it blocks the BRD amendment.

---

## Index

| ID | Owner | Topic | Blocks | Bundle |
|---|---|---|---|---|
| OQC-V01 | Business owner | Posture P1–P4 and essential-access rule as BRD §7 rules | BRD; everything | — |
| OQC-V02 | Business owner | Consumer→vendor money: never; split settlement (L7) deferred | BRD; club, commercial | LG-01 |
| OQC-V03 | Business owner | Merged roadmap, D5, and release placement of directory, permits and metering | BRD | — |
| OQC-V04 | Business owner | Buyer of the vendor layer; self-managed RWAs | Pricing; all packs | Q-02, Q-11 |
| OQC-V05 | Business owner | Revenue model, referral fees and partner bundles | Pricing; register | — |
| OQC-V06 | Business owner | Pricing and packaging meters | All packs | Q-02 |
| OQC-V07 | Business owner | Gate options, coexistence and aggregator partnerships | Gate-lite; managed residential | — |
| OQC-V08 | Business owner | Guard-device offline mode | Managed residential (gate) | — |
| OQC-V09 | Business owner | Worker records, worker self-access and biometrics | Managed residential | LG-04 |
| OQC-V10 | Business owner | Ratings | Register (ratings sub-flag) | LG-04 |
| OQC-V11 | Business owner | Promotions to residents and the meaning of "ad-free" | Club, premises income | LG-03 |
| OQC-V12 | Business owner | Association vendor fees | Club, premises income | LG-04 (via V31) |
| OQC-V13 | Business owner | Vendor-firm workspace (M3) timing | Register | — |
| OQC-V14 | Business owner | Payables boundary | Institution / estate ops | — |
| OQC-V15 | Business owner | Platform-wide vendor profiles and cross-tenant vendor copy | Register | LG-04 |
| OQC-V16 | Business owner | Emergency directory free; telecom licences non-exclusive | Register; commercial | — |
| OQC-V17 | Business owner | IFM channel ownership of the tenant; lead vertical for estate ops | Institution / estate ops | — |
| OQC-V18 | Business owner | Utilities scope: cost statement, prepaid variants, no disconnection, adapters | Utilities-heavy | — |
| OQC-V19 | Business owner | Sub-paise tariff precision and the rounding point | Utilities-heavy | — |
| OQC-V20 | Business owner | Boundary items: property café prepaid balance; senior-care scheduling | Club; none | LG-01 |
| OQC-V21 | Business owner | Waste-compliance bundling; domestic-worker registry export | Institution; managed residential | — |
| OQC-V22 | Counsel | Directory-only: e-commerce entity, ECO or aggregator? | BRD; register | **LG-01 + LG-04** |
| OQC-V23 | Counsel | Displaying a vendor's UPI handle; instructing splits | Register; L7 | **LG-01** |
| OQC-V24 | Counsel | Intermediary posture, moderation, grievance officer, suspensions | Register | LG-04 |
| OQC-V25 | Counsel | Liability for worker conduct; "verified" wording | Register; gate | LG-04 |
| OQC-V26 | Counsel | Worker data: lawful basis, fiduciary split, IDs, photos, biometrics | Gate-lite; managed residential | **LG-04** |
| OQC-V27 | Counsel | Breach notification to people who are not users | Managed residential | **LG-04** |
| OQC-V28 | Counsel | POCSO reach for clubhouse classes and coaches | Club (child-facing) | **LG-04** |
| OQC-V29 | Counsel | Social Security Code and state gig acts without payouts | BRD | LG-01 |
| OQC-V30 | Counsel | TCCCPR sender for property promotions | Club, premises income | LG-03 |
| OQC-V31 | Counsel | Association vendor fees and exclusivity under state law | Club, premises income, commercial | LG-04 |
| OQC-V32 | Counsel | State domestic-worker laws, welfare boards, placement agencies | Managed residential | LG-04 |
| OQC-V33 | Counsel | Move, NOC and renovation fees and deposits; dues check before NOC | **Permit v0** | LG-04 |
| OQC-V34 | Counsel | Principal-employer obligations for associations | Institution / estate ops | LG-04 |
| OQC-V35 | Counsel | Utilities law: sub-meters, single-point supply, EV chargers, connectivity rating | Utilities-heavy; permits | LG-04 |
| OQC-V36 | Counsel | Licence look-ups against public registers | Register | LG-04 |
| OQC-V37 | Counsel | Event-vendor panel exclusivity and consumer fairness | Club | LG-04 |
| OQC-V38 | CA | ECO, s.9(5), s.52 and s.393(1) attach points | BRD; register | **LG-05** |
| OQC-V39 | CA | Pure agent: electricity, DG, water and re-billed services | Utilities-heavy | **LG-05** |
| OQC-V40 | CA | Tax on property income from vendors; mutuality; threshold; TDS receivable | Club, commercial | **LG-05** |
| OQC-V41 | CA | Tax consequences of split settlement (L7 only) | L7 (not planned) | **LG-05** |
| OQC-V42 | CA | TDS and RCM on vendor bills: compute or carry codes | Institution / estate ops | **LG-05** |
| OQC-V43 | CA | Tax on any referral fee PropSquare receives | Register (M10) | **LG-05** |
| OQC-V44 | CA + product | Mess rebates as credit notes | Institution (hostel) | LG-05 |
| OQC-V45 | DPO | Retention per data class | Cross-cutting; every pack | **LG-04** |
| OQC-V46 | DPO | Consumption and delivery data | Utilities-heavy; gate | LG-04 |
| OQC-V47 | DPO | Gate DPIA, worker notice at the gate, interop terms | Gate-lite; managed residential | LG-04 |
| OQC-V48 | DPO | Sensitive-category and children display rules | Gate-lite; club | LG-04 |
| OQC-V49 | Product discovery | Guard-device field study and gate-lite validation | Gate-lite; V08 | — |
| OQC-V50 | Product discovery | Revenue-share bases and prime-time vendor caps | Club | — |
| OQC-V51 | Product discovery | Deposit release target; non-member bookers | Developer handover | — |
| OQC-V52 | Product discovery | Society-wide service drives; solar reporting | Estate ops; utilities | — |
| OQC-V53 | Product discovery | Attendance evidence for contract-staff bills | Institution / estate ops | — |
| OQC-V54 | Product discovery | Police verification: status only or BGV partner | Managed residential | LG-04 |
| OQC-V55 | Architecture | Where meters and the provider register live | Utilities-heavy | — |
| OQC-V56 | Architecture | Vendor as billable party; concessionaire as payee and account | Club, commercial | — |
| OQC-V57 | Architecture | Context map and shared approval engine as ADRs | Permit v0; register | — |
| OQC-V58 | Architecture | Defect-liability data ownership at handover | Developer handover | LG-04 |
| OQC-V59 | Architecture | Guard rules G1–G8 before any vendor code | G (first) | — |
| OQC-V60 | Architecture + security | Pass tokens and handover codes as bearer credentials | Gate-lite; mailroom | — |

---

## Business owner

### OQC-V01 — Posture and essential access as BRD §7 business rules

- **Question.** Adopt P1–P4 (no order-taking; no third-party consideration and no vendor as collecting entity;
  no transaction- or attention-linked revenue; no self-preferencing, related parties disclosed) and the
  essential-access rule (no gate rule on account standing) as BRD §7 rules?
- **Why it matters.** They decide PropSquare's regulatory class (payments, GST ECO, TDS, gig law). As §7 rules they
  outrank deals and are testable (guard rules G1–G8, schema tests).
- **Options.** (a) §7 rules; (b) product policy only; (c) ADR only.
- **Recommendation.** (a), with P4 including OMHOME affiliates.
- **Blocks.** The BRD amendment and every pack.
- **Source.** V1, V15, R1-F01/F05, R3-F18, D-G1, D-Q2, B-Q4.

### OQC-V02 — Consumer→vendor money: never; split settlement deferred

- **Question.** Confirm that PropSquare never facilitates ordering or payment between consumers and vendors, and
  that split settlement for contracted vendors (L7, Route or Easy Split) stays deferred and counsel-gated.
- **Why it matters.** A gateway order or `payment` row for a vendor's supply breaks non-negotiable 9 and reopens
  LG-01. The earlier "caterer as second collecting entity" idea leaked exactly this (R2-F02).
- **Options.** (a) Never, L7 deferred to R3+ with a design partner; (b) L7 for concessions only; (c) marketplace.
- **Recommendation.** (a). L8 stays rejected.
- **Blocks.** BRD; club and commercial packs (concession billing shape).
- **Source.** V2, V5, D-FEL-1, R2-F02, OQ-G02. **Bundle:** LG-01.

### OQC-V03 — Merged roadmap, D5 and release placement

- **Question.** Approve one merged sequence with the vertical-expansion study (amend or confirm its D5), and place:
  the directory (BRD R2 with visitor management, or earlier), permits (R1 or R2), and BIL-18 metering (R2, or
  pulled forward for single-point pilots).
- **Why it matters.** Lane A (Receivables) is shared; commercial and utilities packs cannot start before earlier
  W1–W3a. Requirements must be tagged R1–R3 with prefixes `VND`, `VIS`, `MLR`, `PMT`, `PRC`, `MTR`.
- **Options.** (a) Report §12 sequence: guards → permit v0 → packs by pilot segment; (b) BRD order unchanged
  (directory R2, contracts R3); (c) gate first.
- **Recommendation.** (a). Permits in R1 as permit v0; directory and register with R2 visitor management unless a
  pack pulls them; BIL-18 pulled forward only with a utilities design partner.
- **Blocks.** BRD amendment.
- **Source.** V3, V19, R1-F03/F06/F23, D-G5, D-Q1, UTL-OQ-01.

### OQC-V04 — Buyer of the vendor layer

- **Question.** Is the buyer the tenant per Q-11 (developer, management company, club, institution estate office),
  and are self-managed RWAs a buyer?
- **Why it matters.** It decides packaging, channel and whether association-governance aids are core. A
  self-managed RWA as tenant extends Q-11 and touches Q-02.
- **Options.** (a) Tenant only; (b) tenant plus self-managed RWAs; (c) RWAs first.
- **Recommendation.** (a) now; decide (b) together with Q-02 pricing.
- **Blocks.** Pricing and every pack's discovery quota.
- **Source.** V14, R1-F04, R1 §4.1. **Bundle:** Q-02, Q-11.

### OQC-V05 — Revenue model, referral fees and partner bundles

- **Question.** Confirm the three-part revenue rule: (a) no revenue from residents' attention or transactions;
  (b) flat SaaS from vendor firms explored, counsel-gated; (c) property income tooling adopted. Are referral fees
  (background checks M10; ISP, CPO, solar installers) and partner bundles (M12) acceptable?
- **Why it matters.** Referral fees vary with transactions (P3) and may make PropSquare an ECO or aggregator.
- **Options.** Referral fees: forbid; allow only flat and disclosed; allow per referral with disclosure.
- **Recommendation.** Forbid per-referral fees for now; a flat, disclosed partner fee only after OQC-V22/V43.
  Partner bundles: property opt-in only, deferred.
- **Blocks.** Pricing; register (BGV partner).
- **Source.** V4, D-G2, UTL-OQ-10, M10, M12, OQ-G16.

### OQC-V06 — Pricing and packaging meters

- **Question.** Which meters and tiers: per unit, per property tier, per meter, per tower; gate-lite bundled into
  "Permits and passes"; emergency and L1 directory free in Core?
- **Why it matters.** Free ad-funded gate apps set the reference price; per-unit gate pricing loses. The price must
  never vary with vendor income or transactions (P3).
- **Options.** See [discovery-pilot-and-economics.md](discovery-pilot-and-economics.md) §4.
- **Recommendation.** R1 §4.2 packaging: Core + L1 free; Permits and passes per unit or flat handover-year price;
  register, property income and procurement per property tier; utilities per meter.
- **Blocks.** Every pack's go/no-go.
- **Source.** Q-02, B-Q12, R1 §4.2. **Bundle:** Q-02.

### OQC-V07 — Gate options, coexistence and aggregator partnerships

- **Question.** Choose (a) finance-only coexistence with MyGate, NoBrokerHood or ADDA; (b) gate-lite in the minimal
  slice; (c) full gate (R2). If coexisting, is a roster hand-off acceptable? Pursue quick-commerce or instant-help
  pass-request partnerships?
- **Why it matters.** The gate is the largest offer (6–11 TI), with the highest operational and privacy risk.
  Incumbents may not share APIs. Aggregator requests trigger physical access (R3-F09).
- **Options.** As above; interop only as pull-by-id under a DPA, never PII push (R2-F12).
- **Recommendation.** (b), validated in discovery (OQC-V49). No aggregator partnership before the gate exists;
  then requests stay pending until the household confirms.
- **Blocks.** Gate-lite; managed residential pack.
- **Source.** V12, B-Q1, B-Q2, B-Q9, D-Q11, R1-F08, R2-F12, R3-F09.

### OQC-V08 — Guard-device offline mode

- **Question.** May guard check-in work offline on cached, signed, short-lived pass tokens with an idempotent
  event batch, despite the MVP connectivity assumption?
- **Why it matters.** Gates cannot stop when the network drops; offline also widens token-theft and replay risk
  and needs offline-PWA skills or the R1 native app.
- **Options.** (a) Online only with a paper fallback; (b) offline queue behind `gate.offline_queue`; (c) native app.
- **Recommendation.** Rule after the field study. Default (a); (b) per ADR draft SV-05 if the study shows outages
  matter.
- **Blocks.** Managed residential (gate). Not gate-lite (online only).
- **Source.** V9, B-Q8, R2-F12, R3-F07.

### OQC-V09 — Worker records, self-access and biometrics

- **Question.** Confirm pass-only records for domestic and delivery workers (login only for vendor supervisors);
  should workers get a minimal login in their language to see their own pass and attendance and withdraw consent,
  and who pays for the OTP SMS? Rule out face and fingerprint until R3 and counsel?
- **Why it matters.** Worker data concerns people who are not users (DPDP). Logins add identity and support cost;
  biometrics add a near-biometric data class.
- **Options.** Records: pass-only, or global user. Self-access: none, read-only link, login. Biometrics: never,
  later, now.
- **Recommendation.** Pass-only; a read-only link through the property (no account) after OQC-V26; biometrics
  ruled out; photos off by default.
- **Blocks.** Managed residential.
- **Source.** V7, B-Q5, B-Q6, R3-F03/F06. **Bundle:** LG-04 (via V26).

### OQC-V10 — Ratings

- **Question.** None, committee-only, private feedback to the property, or public reviews (IS 19000-conformant)?
- **Why it matters.** Ratings of individual workers risk livelihood harm, defamation and bias; public reviews
  bring intermediary and consumer-review duties.
- **Options.** As listed.
- **Recommendation.** Private feedback to the property by default, tied to recorded visits; public ratings only
  for business vendors after a moderation SOP and OQC-V24. Flag `vendors.ratings` off.
- **Blocks.** Register (ratings sub-feature only).
- **Source.** V8, D-Q10, R1-F22, R3-F10. **Bundle:** LG-04 (via V24).

### OQC-V11 — Promotions and "ad-free"

- **Question.** Will properties send third-party promotions through PropSquare channels at all? Confirm "ad-free"
  means no digital ads or data sales by PropSquare, while the property may license physical space.
- **Why it matters.** TCCCPR, DPDP consent, ASCI and dark-patterns rules; competitive positioning against
  ad-funded incumbents.
- **Options.** (a) No third-party promotions in MVP and R1; (b) property-authored, labelled, separate consent;
  (c) vendor-authored.
- **Recommendation.** (a) for MVP and R1; (b) later with the consent ledger; never (c). Financial-product
  solicitation blocked. V16 definition adopted.
- **Blocks.** Club and premises-income packs (activations).
- **Source.** V10, V16, D-G4, B-Q4, R1-F09. **Bundle:** LG-03 (DLT), via OQC-V30.

### OQC-V12 — Association vendor fees

- **Question.** Allow associations to charge vendors registration or pass fees as L5 property income?
- **Why it matters.** Common practice (car cleaners, laundry, delivery hubs) but contested; fees on individual
  domestic workers are regressive and may conflict with state law.
- **Options.** (a) Not supported; (b) allowed, off by default for individuals, capped, published; (c) unrestricted.
- **Recommendation.** (b) as data (`VIN_ASSOC_VENDOR_FEE` in catalogue-definitions.yaml), subject to OQC-V31.
- **Blocks.** Club and premises-income packs.
- **Source.** V17, R1-F10.

### OQC-V13 — Vendor-firm workspace (M3)

- **Question.** Bring a "compliance passport" (upload once, share per property with consent) forward with the
  register, or keep M3 at R3?
- **Why it matters.** It is a second customer type with its own support load and DPDP role; it is only worth it
  with a channel partner.
- **Options.** (a) R3; (b) with the register if an IFM or security-agency partner signs; (c) now.
- **Recommendation.** (b), counsel-gated (P3 allows flat subscriptions only).
- **Blocks.** Register.
- **Source.** V18, D-G3, R1 §4.2.

### OQC-V14 — Payables boundary

- **Question.** Accept "record, approve and export to Tally or Zoho; never pay; never the books of account" as a
  BRD amendment to R3 vendor contracts, given "expense management" is out of MVP scope?
- **Why it matters.** Paying vendors needs payout truth (D13) and money-out controls; recording does not.
- **Options.** (a) Directory only; (b) record and export; (c) pay.
- **Recommendation.** (b), with `recorded_*_minor` columns and no ledger, series or gateway.
- **Blocks.** Institution / estate-ops pack.
- **Source.** V6, F-Q1, R2-F21.

### OQC-V15 — Platform-wide vendor profiles and cross-tenant copy

- **Question.** Allow a global vendor organisation or profile shared across tenants, or a consented copy of a
  vendor's documents from one tenant to another?
- **Why it matters.** It changes ADR-0012 platform scope and the controller/processor split; it raises isolation
  risk (NFR-08).
- **Options.** (a) Tenant-scoped only; (b) consented copy (`vendors.cross_tenant_copy`); (c) global profile.
- **Recommendation.** (a) now; (b) with M3 after counsel; (c) not before OQC-V02 and counsel.
- **Blocks.** Register (sub-feature only).
- **Source.** V13, F-Q4, R2-F16, R3-F27. **Bundle:** LG-04.

### OQC-V16 — Emergency directory and telecom exclusivity

- **Question.** Make the emergency and civic directory free in every tier, with the rule "emergency vehicles need
  no pass"? Make ISP, IBS and tower licences non-exclusive by default, with exclusivity needing a recorded
  committee reason?
- **Why it matters.** Trust and safety; DoT/TRAI positions against exclusive in-building arrangements.
- **Recommendation.** Yes to both; legality of exclusivity in OQC-V31.
- **Blocks.** Register; commercial pack.
- **Source.** V20, V21, R1-F13/F14.

### OQC-V17 — IFM channel and lead vertical for estate operations

- **Question.** When an IFM firm brings PropSquare to a client site, who owns the tenant? Which vertical leads the
  estate-ops line: associations, hospitals or schools?
- **Why it matters.** Data ownership and churn risk; the procurement module's defaults differ by vertical.
- **Options.** Tenant owner: client or IFM. Vertical: associations, hospitals, schools.
- **Recommendation.** Client owns the tenant; IFM users hold expiring, organisation-scoped grants. Lead with
  associations and management companies (principal-employer pain), hospitals second.
- **Blocks.** Institution / estate-ops pack.
- **Source.** F-Q8, F-Q11, D14 (earlier study).

### OQC-V18 — Utilities scope

- **Question.** Is a utility cost statement (DISCOM bill, diesel, tanker amounts) in scope given "expense
  management" is out of MVP scope? Which prepaid-meter variant: view-only, or association-payee recharge? Confirm
  PropSquare never triggers a disconnection. When do AMR, prepaid and EV adapters come?
- **Why it matters.** The no-profit-no-loss report needs the cost side. A recharge variant moves money and must
  meet payment truth (ADR-0006, ADR-0011, D13). Disconnection is a legal act of the association.
- **Options.** Cost statement: recorded inputs only, or full expenses. Prepaid: view-only, or recharge through
  the association's own gateway credential.
- **Recommendation.** Cost statement as recorded inputs for the report only. View-only prepaid first. No automatic
  disconnects, ever. Adapters behind `metering.adapters` after CSV import works.
- **Blocks.** Utilities-heavy pack.
- **Source.** UTL-OQ-04, UTL-OQ-05, UTL-OQ-07 (owner part).

### OQC-V19 — Sub-paise tariff precision

- **Question.** How are rates below one paisa (cost-derived DG rates, common-area shares) stored, and where is the
  single rounding point?
- **Why it matters.** BR-MNY-01/02: integer money, half-up rounding per line. Floating point is forbidden.
- **Options.** (a) Integer milli-paise rates with one half-up rounding per invoice line; (b) round rates to whole
  paise; (c) a decimal type.
- **Recommendation.** (a), as in catalogue-definitions.yaml §12. Owner ruling interpreting BR-MNY-02.
- **Blocks.** Utilities-heavy pack.
- **Source.** UTL-OQ-03.

### OQC-V20 — Boundary items

- **Question.** (1) May a property issue a prepaid balance for its own café? (2) Is any care-service scheduling in
  scope for senior-living estates?
- **Why it matters.** (1) The closed-system PPI exemption covers only the issuer's own goods; a concession café is
  not the property's own. (2) The health boundary makes home-health booking F4.
- **Recommendation.** (1) No, except the existing advance credit for property-run services. (2) No; passes only.
- **Blocks.** Club pack (café).
- **Source.** OQ-FEL-06, OQ-FEL-12. **Bundle:** LG-01 (PPI part).

### OQC-V21 — Waste compliance and domestic-worker registry export

- **Question.** Offer SWM bulk-generator logs to large societies early, or only with estate ops? If a state law
  makes RWAs or platforms register domestic workers, will PropSquare export registered workers per property with
  consent?
- **Recommendation.** Waste logs with estate ops. Export only if the law requires it and counsel confirms
  (OQC-V32); consent-based, property-initiated.
- **Blocks.** Institution pack; managed residential.
- **Source.** B-Q10, B-Q11.

---

## Counsel (bundled with LG-01 and LG-04)

### OQC-V22 — Directory-only status

- **Question.** Does a property-curated vendor directory with no ordering, no payment and no ranking make
  PropSquare an "e-commerce entity" (E-Commerce Rules 2020), an "aggregator" (Code on Social Security; Karnataka
  Act 72 of 2025; Telangana), or an intermediary with marketplace duties? Does a "request a callback" or "send
  enquiry" button, a "preferred" tag, a deep link with a referral fee, or a listing fee change the answer?
- **Why it matters.** It is the study's biggest open item; it decides which L1 features are safe.
- **Options.** Feature-by-feature verdicts.
- **Recommendation.** Ask for a written opinion with a feature list (display, deep link, enquiry, tag, referral).
- **Blocks.** BRD amendment; register.
- **Source.** OQ-G03, OQ-G05, OQ-G08 (status part), OQ-FEL-09, D-Q3, D-Q4, R1 §5 row 19. **Bundle:** LG-01 +
  LG-04.

### OQC-V23 — Displaying a vendor's payment handle; instructing splits

- **Question.** Does showing a vendor's own UPI QR, intent or link (display only) create any PA, PPI or
  e-commerce role? If a collecting entity uses Route or Easy Split and PropSquare software instructs the transfers,
  does the LG-01 opinion change, and is the collecting entity a "marketplace" merchant under PA MD para 13(f)?
- **Recommendation.** Display-only handle is the default (money-flow option a). Ask the split question only for
  the record; L7 is not planned.
- **Blocks.** Register (payment handle); L7.
- **Source.** OQ-G01, OQ-G02, R1-F02. **Bundle:** LG-01.

### OQC-V24 — Intermediary posture, moderation and suspensions

- **Question.** Does property-driven moderation of vendor feedback risk IT Act s.79 safe harbour after the 2025 IT
  Rules amendment? Which grievance-officer and takedown duties apply? What protects against defamation and
  livelihood claims when a property restricts a worker?
- **Recommendation.** Reason codes, not narratives; review dates and right of reply; no cross-property sharing.
  Counsel confirms the grievance process.
- **Blocks.** Register (ratings, restrictions).
- **Source.** OQ-G04, R3-F10/F11, R3 §5.4. **Bundle:** LG-04.

### OQC-V25 — Liability and "verified" wording

- **Question.** If a worker admitted on a PropSquare pass commits an offence, how is liability split between the
  property and PropSquare? What badge wording is safe?
- **Recommendation.** Status wording only ("documents on file", "police verification status recorded on date");
  never "verified safe" or "trusted". Terms place verification decisions with the property.
- **Blocks.** Register; gate.
- **Source.** OQ-G06. **Bundle:** LG-04.

### OQC-V26 — Worker data

- **Question.** What is the lawful basis and notice for worker records (name, trade, verification status, photo)?
  Is the household or the property the fiduciary for a household's own employee, with PropSquare as processor?
  May a property store masked Aadhaar copies or police certificates at all? Are photos acceptable, and are
  biometrics ruled out?
- **Why it matters.** Workers are not users; DPDP obligations from 13 May 2027 (Gazette check under LG-04).
- **Recommendation.** Per-tenant pass-holder subject, crypto-shredding, notice at the gate in the worker's
  language, status-only verification, identity documents refused by default, photos off by default, no biometrics
  (ADR draft SV-06).
- **Blocks.** Gate-lite; managed residential; `gate.worker_photo`, `vendors.individual_documents`.
- **Source.** OQ-G07, B-Q5, R3-F03/F05/F06, R3 §5.4. **Bundle:** LG-04.

### OQC-V27 — Breach notification to non-users

- **Question.** How are workers and other non-user data principals notified of a breach: through the property,
  at the gate, by SMS?
- **Recommendation.** Through the property, with a runbook item and a template in the worker's language.
- **Blocks.** Managed residential.
- **Source.** R3-F28 (accepted as an adviser question). **Bundle:** LG-04.

### OQC-V28 — POCSO reach for clubhouse classes

- **Question.** Does a property (RWA or club) hosting vendor-run children's classes become an "institution in
  regular contact with children" with police-verification duties under the POCSO Rules 2020?
- **Recommendation.** Child-facing categories stay blocked on the consent ledger (CAP-03) and this answer;
  guardian-only enrolment; no child data on passes.
- **Blocks.** Club pack (child-facing classes, coaches).
- **Source.** OQ-FEL-05, R3-F12. **Bundle:** LG-04.

### OQC-V29 — Social Security Code and state gig acts

- **Question.** Could PropSquare be a Seventh-Schedule aggregator with a directory only? If it ever earned
  vendor-linked revenue, is the 1–2% contribution on total turnover? Has the rate been notified? Do the Karnataka
  or Telangana acts trigger registration without payouts?
- **Recommendation.** Answer together with OQC-V22.
- **Blocks.** BRD amendment.
- **Source.** OQ-G08, OQ-G09, R1-F19. **Bundle:** LG-01.

### OQC-V30 — TCCCPR sender for property promotions

- **Question.** Who is the sender or principal entity when a property sends a vendor offer by SMS or WhatsApp
  through PropSquare, and what DLT registration follows?
- **Blocks.** Club and premises income (promotions, later).
- **Source.** OQ-G10. **Bundle:** LG-03 (DLT) and LG-04.

### OQC-V31 — Association vendor fees and exclusivity under state law

- **Question.** Do state co-operative or apartment-ownership laws restrict committees from charging vendors fees
  or granting exclusive access (for example ISP exclusivity)? Should the product prevent or only disclose?
- **Recommendation.** Disclose by default, warn at configuration where a state rule is known, keep exclusivity
  off by default.
- **Blocks.** Club, premises income, commercial.
- **Source.** OQ-G11, R1-F10, R1-F13, V17, V21. **Bundle:** LG-04.

### OQC-V32 — State domestic-worker laws, welfare boards and placement agencies

- **Question.** Which state laws or bills (for example Karnataka, Maharashtra's board, Delhi agency licensing,
  police-registration orders in some cities) put duties on RWAs or platforms? Which states first?
- **Recommendation.** Watch list per state, re-checked before gate design.
- **Blocks.** Managed residential.
- **Source.** R1-F21, B-Q7 (state part), B-Q11. **Bundle:** LG-04.

### OQC-V33 — Move, NOC and renovation fees and deposits; dues check before NOC

- **Question.** By state, what limits apply to non-refundable move, NOC and renovation fees and to caution
  deposits (model bye-laws, draft 2026 bye-laws, Karnataka apartment law 2026)? Is a dues check before a move-out
  NOC lawful, and how does it sit with the essential-access rule?
- **Why it matters.** Permit v0 ships these as data; the product should warn on configuration.
- **Recommendation.** Fees off by default; legality warning per state; dues check on the NOC only, never on a
  person's entry or on daily-help passes.
- **Blocks.** **Permit v0.**
- **Source.** D-Q5, R3-F18. **Bundle:** LG-04.

### OQC-V34 — Principal-employer obligations

- **Question.** Which OSH Code, Social Security Code and state rules apply to RWAs and co-operative societies as
  principal employers of contract labour? Registration thresholds; is a society an "establishment"?
- **Blocks.** Institution / estate-ops pack (checklist defaults).
- **Source.** F-Q5. **Bundle:** LG-04.

### OQC-V35 — Utilities law

- **Question.** (1) Legal metrology and CEA status of private sub-meters used for billing: accuracy class,
  verification. (2) State single-point supply rules (SERC-wise) and disconnection for non-payment. (3) May a
  society refuse an EV charger at an allotted bay? (4) Property-manager obligations under the TRAI connectivity
  rating after the May 2026 amendment. (5) Effect of the draft 2026 Electricity (Rights of Consumers) amendment.
- **Blocks.** Utilities-heavy pack; EV-charger permit.
- **Source.** UTL-OQ-06, UTL-OQ-07 (legal part), UTL-OQ-11, UTL-OQ-12, R1-F17. **Bundle:** LG-04.

### OQC-V36 — Licence look-ups against public registers

- **Question.** May the product link to or query public licence registers (PSARA lists, FSSAI) where an official
  API exists, and on what terms of use? Manual look-up only otherwise?
- **Recommendation.** Manual look-up with date and result recorded (`licence_lookup`).
- **Blocks.** Register.
- **Source.** F-Q7. **Bundle:** LG-04.

### OQC-V37 — Event-vendor panel exclusivity

- **Question.** Must panel exclusivity and outside-caterer levies be visible before booking (consumer fairness),
  and do association bye-laws ever compel "panel only"?
- **Recommendation.** Always shown before booking; panel rules as data.
- **Blocks.** Club pack.
- **Source.** OQ-FEL-11. **Bundle:** LG-04.

---

## Chartered accountant (bundled with LG-05)

### OQC-V38 — ECO, s.9(5), s.52 and s.393(1)

- **Question.** Is PropSquare an ECO under CGST s.2(45) for a directory with no ordering and no payment? At which
  feature (enquiry, booking, payment link) does s.9(5) housekeeping or restaurant liability attach? Is the
  reported extension of s.9(5) to local delivery through an ECO in force? Is the direct-payment deeming carried
  from 194-O into s.393(1) of the Income-tax Act 2025, and which table row and threshold apply?
- **Blocks.** BRD; register.
- **Source.** OQ-G12, R1-F20, R1 §5 rows 7–9. **Bundle:** LG-05 (+ OQC-V22).

### OQC-V39 — Pure agent and per-line treatment

- **Question.** Electricity at actual cost as pure agent (Circular 206/18/2023); DG, water, tanker, EV charging and
  common-area electricity; re-billed services (pest control, laundry, tank cleaning): pure agent (Rule 33) or
  principal? Bill of supply vs tax invoice for mixed documents; effect on the RWA ₹7,500 exemption.
- **Blocks.** Utilities-heavy pack; society-drive recharges.
- **Source.** OQ-G13, UTL-OQ-02. **Bundle:** LG-05.

### OQC-V40 — Tax on property income from vendors

- **Question.** GST and TDS on kiosk licences, ISP and tower access fees, stall fees, outside-caterer levies,
  kitchen-use and panel fees, sponsorships and shoot fees (renting of immovable property or other services?).
  Mutuality for clubs; vendor income outside mutuality; whether exempt supplies count towards the GST registration
  threshold; TDS deducted by banks and telcos.
- **Why it matters.** L5 income can push an association into GST registration (R1-F11). The product needs a
  GST-threshold monitor per collecting entity and a separate entity per tax profile.
- **Blocks.** Club, commercial / premises income.
- **Source.** OQ-G15, OQ-FEL-07, R1-F11, R1 §5 row 27. **Bundle:** LG-05.

### OQC-V41 — Split-settlement tax (L7 only)

- **Question.** If a collecting entity uses split settlement for a concession canteen, what are its TCS (s.52),
  s.9(5) restaurant-services and s.393(1) obligations?
- **Blocks.** L7 only (not planned). Ask for the record.
- **Source.** OQ-G14. **Bundle:** LG-05.

### OQC-V42 — TDS and RCM on vendor bills

- **Question.** Should the procurement module compute TDS and GST reverse charge (for example RCM on security
  services from non-body-corporate suppliers), or carry codes and entered amounts for Tally to compute and file?
- **Recommendation.** Carry codes and amounts; Tally or Zoho computes and files.
- **Blocks.** Institution / estate-ops pack.
- **Source.** F-Q6. **Bundle:** LG-05.

### OQC-V43 — Referral fee tax

- **Question.** Any GST or TDS consequence for PropSquare if a background-verification or other partner pays it a
  referral fee?
- **Blocks.** Register (only if OQC-V05 allows referral fees).
- **Source.** OQ-G16. **Bundle:** LG-05.

### OQC-V44 — Mess rebates as credit notes

- **Question.** Mess-rebate rules (minimum leave days, cap, proration) as configurable defaults; GST treatment of
  rebates as credit notes.
- **Blocks.** Institution pack (hostels).
- **Source.** OQ-FEL-10, HED-G14 (earlier study). **Bundle:** LG-05.

---

## DPO

### OQC-V45 — Retention per data class

- **Question.** Confirm the R3 §4 retention table (vendor master, documents, pass holders, gate events, deliveries,
  mailroom, permits, inspection photos, ratings, incidents, children, sensitive passes, meter data, procurement,
  principal-employer evidence), including the 8-year financial rows and BMW manifests.
- **Blocks.** Cross-cutting; every pack (retention sweeper classes in catalogue-definitions.yaml §5).
- **Source.** OQ-FEL-08, D-Q9, F-Q12, R3-F16, Q-09. **Bundle:** LG-04.

### OQC-V46 — Consumption and delivery data

- **Question.** Retention and access for interval consumption data (billing purpose only) and for delivery logs
  that reveal behaviour.
- **Recommendation.** Period quantities as invoice lines; interval reads 13 months then aggregate; delivery logs
  30 days; aggregate-only analytics; no per-unit delivery analytics for staff.
- **Blocks.** Utilities-heavy; gate.
- **Source.** UTL-OQ-14, R3-F14. **Bundle:** LG-04.

### OQC-V47 — Gate DPIA, worker notice and interop terms

- **Question.** Run a DPIA-style assessment for the gate (voluntary; the property's significant-fiduciary status is
  its own question)? Notice text at the gate in the worker's language? DPA terms for any pull-by-id interop with an
  incumbent gate app?
- **Blocks.** Gate-lite; managed residential.
- **Source.** R3 §5.4, B-Q2, R2-F12. **Bundle:** LG-04.

### OQC-V48 — Sensitive-category and children display rules

- **Question.** Confirm that health-adjacent and life-event categories show as "visitor" with no reason or
  analytics, and that no child data appears on passes, devices or guard screens.
- **Blocks.** Gate-lite; club (child-facing).
- **Source.** R3-F12, R3-F13. **Bundle:** LG-04.

---

## Product discovery

### OQC-V49 — Guard-device field study and gate-lite validation

- **Question.** In 3–5 societies: devices, network quality and outages, languages, shift patterns, peak entries
  per hour, and current tool; does gate-lite (household pre-approval and daily-help passes, online only) work next
  to an incumbent?
- **Blocks.** Gate-lite build; input to OQC-V07 and OQC-V08.
- **Source.** R3 §5.4, report §12.1. Plan in [discovery-pilot-and-economics.md](discovery-pilot-and-economics.md) §3.

### OQC-V50 — Revenue-share bases and prime-time caps

- **Question.** Which revenue-share bases first (% of declared turnover with minimum guarantee, per head per
  session, per visit for aggregators)? Default cap on the vendor share of prime-time amenity slots, and who may
  override?
- **Blocks.** Club pack.
- **Source.** OQ-FEL-03, OQ-FEL-04.

### OQC-V51 — Deposit release target; non-member bookers

- **Question.** Should a renovation or move deposit be released to advance credit (today's pattern, migration 0109)
  or refunded to source (R1, VX-10)? Who may book a lift slot on behalf of a non-member (incoming tenant, mover):
  VX-14 `booker_kind`, or invite the tenant as a member first?
- **Recommendation.** Ask residents and managers; residents expect cash back, which needs VX-10 refunds.
- **Blocks.** Developer-handover pack (full permits).
- **Source.** D-Q6, D-Q7.

### OQC-V52 — Society-wide service drives; solar reporting

- **Question.** Do pest-control and tank-cleaning drives belong to the permit/recharge flow or to common-area AMCs?
  Are solar generation reports and net-meter credits for common facilities wanted?
- **Blocks.** Estate ops; utilities.
- **Source.** D-Q12, UTL-OQ-13.

### OQC-V53 — Attendance evidence for contract-staff bills

- **Question.** Is an agency's CSV or API enough to verify contract-staff bills, or do buyers require device
  integrations (pulling R3 access-control integrations forward)?
- **Blocks.** Institution / estate-ops pack.
- **Source.** F-Q9.

### OQC-V54 — Police verification approach

- **Question.** Record status only, or partner with a background-verification firm (consent-based, worker never
  charged, payer pays the provider directly)?
- **Recommendation.** Status only first; partner after OQC-V05 and OQC-V43.
- **Blocks.** Managed residential.
- **Source.** B-Q7. **Bundle:** LG-04 (via V26).

---

## Architecture

### OQC-V55 — Meters and the provider register

- **Question.** Meters as physical assets in `property_registry` with tariffs and readings snapshots in
  `receivables`? Is the utilities provider register a view of the `vendors` register?
- **Recommendation.** Yes to both; an ADR closes the earlier CAP-06 ADR gap.
- **Blocks.** Utilities-heavy pack.
- **Source.** UTL-OQ-08, UTL-OQ-09, R2-F09.

### OQC-V56 — Vendor as billable party; concessionaire as payee and account

- **Question.** Add `billable_account.vendor_id` as its own party kind (staged expand/contract behind
  `bil.vendor_party`), or an interim vendor account in W1? Can one vendor be both a payee in procurement and an
  account in Receivables, linked only by UUID?
- **Recommendation.** Party kind with a `num_nonnulls(...) = 1` CHECK after the fail-closed `invoice_guard`
  rewrite; UUID link only across contexts.
- **Blocks.** Club, commercial / premises income.
- **Source.** OQ-FEL-02, F-Q10, R2-F07/F08.

### OQC-V57 — Context map and shared approval engine

- **Question.** Record as ADRs: `vendors` (with a procurement module), `estate-ops` (merging VX-15 maintenance and
  compliance), `visitors`, `integrations`, `leasing` later; and a pure approval-policy module in the shared kernel
  with each context persisting its own approvals.
- **Why it matters.** Tracks asked whether the registry sits in `maintenance` and whether approvals are shared;
  R2 resolved both. The ADRs make it binding.
- **Blocks.** Permit v0 (`estate-ops` skeleton); register.
- **Source.** OQ-FEL-01, F-Q2, F-Q3, D-Q1 (context part), R2-F03/F18.

### OQC-V58 — Defect-liability data at handover

- **Question.** When the developer is the PropSquare tenant, who owns the snag and defect data after handover, and
  how does it transfer to the association (BRD R3 "transfer of a property and its history")?
- **Recommendation.** Snag workspace owned by the association from day one; the developer has a scoped grant.
- **Blocks.** Developer-handover pack.
- **Source.** D-Q8, R1 §4.1. **Bundle:** LG-04.

### OQC-V59 — Guard rules before vendor code

- **Question.** Land guard rules G1–G8, the split of Receivables' `public.ts` into queries and
  `public-commands.ts`, one composition file per context, and the fail-closed `invoice_guard`, before any vendor
  code (about 0.5–1 TI)?
- **Recommendation.** Yes; they also protect the earlier study's work.
- **Blocks.** Step G, first in the sequence.
- **Source.** R2-F01/F08, R3-F17.

### OQC-V60 — Pass tokens and handover codes

- **Question.** Accept ADR draft SV-05 rules: CSPRNG tokens stored hashed, attempt limits, single-use handover
  codes, short validity, a revocation propagation target, signed offline events, redaction in logs?
- **Blocks.** Gate-lite; mailroom.
- **Source.** R3-F02, R3-F15.

---

## Trace: source id → candidate

| Source | Candidate |
|---|---|
| V1, V15 | V01 |
| V2, V5 | V02 |
| V3, V19 | V03 |
| V4 | V05 |
| V6 | V14 |
| V7 | V09 |
| V8 | V10 |
| V9 | V08 |
| V10, V16 | V11 |
| V11 | Bundling note (all counsel and CA items) |
| V12 | V07 |
| V13 | V15 |
| V14 | V04 |
| V17 | V12 |
| V18 | V13 |
| V20, V21 | V16 |
| D-G1 / D-G2 / D-G3 / D-G4 / D-G5 | V01 / V05 / V13 / V11 / V03 |
| OQ-G01, G02 | V23 |
| OQ-G03, G05 | V22 |
| OQ-G04 | V24 |
| OQ-G06 | V25 |
| OQ-G07 | V26 |
| OQ-G08, G09 | V29 (status part also V22) |
| OQ-G10 | V30 |
| OQ-G11 | V31 |
| OQ-G12 / G13 / G14 / G15 / G16 | V38 / V39 / V41 / V40 / V43 |
| B-Q1, Q2, Q9 | V07 (Q2 also V47) |
| B-Q3 | Answered by report §12: vendor licences ride the Receivables lane (commercial pack), not ahead of the foundation |
| B-Q4 | V01, V11 |
| B-Q5, Q6 | V09 |
| B-Q7 | V54, V32 |
| B-Q8 | V08 |
| B-Q10, Q11 | V21 (Q11 also V32) |
| B-Q12 | V06 |
| UTL-OQ-01 | V03 |
| UTL-OQ-02 | V39 |
| UTL-OQ-03 | V19 |
| UTL-OQ-04, 05 | V18 |
| UTL-OQ-06, 11, 12 | V35 |
| UTL-OQ-07 | V18 (owner), V35 (law) |
| UTL-OQ-08, 09 | V55 |
| UTL-OQ-10 | V05 |
| UTL-OQ-13 | V52 |
| UTL-OQ-14 | V46 |
| D-Q1 | V03, V57 |
| D-Q2 | V01 |
| D-Q3, Q4 | V22 |
| D-Q5 | V33 |
| D-Q6, Q7 | V51 |
| D-Q8 | V58 |
| D-Q9 | V45 |
| D-Q10 | V10 |
| D-Q11 | V07 |
| D-Q12 | V52 |
| D-FEL-1 | V02 |
| OQ-FEL-01 | V57 |
| OQ-FEL-02 | V56 |
| OQ-FEL-03, 04 | V50 |
| OQ-FEL-05 | V28 |
| OQ-FEL-06, 12 | V20 |
| OQ-FEL-07 | V40 |
| OQ-FEL-08 | V45 |
| OQ-FEL-09 | V22 |
| OQ-FEL-10 | V44 |
| OQ-FEL-11 | V37 |
| F-Q1 | V14 |
| F-Q2, Q3 | V57 |
| F-Q4 | V15 |
| F-Q5 | V34 |
| F-Q6 | V42 |
| F-Q7 | V36 |
| F-Q8, Q11 | V17 |
| F-Q9 | V53 |
| F-Q10 | V56 |
| F-Q12 | V45 |
| R1-F10 | V12, V31 |
| R1-F11 | V40 |
| R1-F17 | V35 |
| R1-F19 | V29 |
| R1-F20 | V38 |
| R1-F21 | V32 |
| R3-F28 | V27 |
| R3 §5.4 W0 items | V22, V24, V26, V27, V28, V33, V47 |

**Counts.** 60 candidates: 21 business owner, 16 counsel, 7 CA (V44 shared with product), 4 DPO, 6 product
discovery, 6 architecture. Bundled with **LG-01**: 5 (V02, V20, V22, V23, V29). Bundled with **LG-04**: 24 (V09,
V10, V12, V15, V22, V24–V28, V30–V37, V45–V48, V54, V58). Bundled with **LG-05**: 7 (V38–V44). V11 and V30 also
touch **LG-03** (DLT). V22 carries both LG-01 and LG-04.
