# Cross-functional review — disposition record

2026-12-13 · descriptive, non-binding · reviews the consolidated report ([01](01-consolidated-report.md)) and the
gap matrix ([02](02-capability-gap-matrix.md)).

Three review boards read the report on their own and checked its claims against code, migrations, the BRD and
public sources. This document records what each board found, what we accepted, and how the report and artifacts
changed. The full reviews are in [reviews/](reviews/).

| Board | Seats | Review | Verdict |
|---|---|---|---|
| R1 | Head of Product, Head of Sales/GTM, CFO (CA lens), Legal and Compliance (India) | [R1-business-product-compliance.md](reviews/R1-business-product-compliance.md) (27 findings) | **Conditional Go for research; No-Go for any build or customer commitment today** |
| R2 | Architecture (read-only architect) | [R2-architecture.md](reviews/R2-architecture.md) (18 findings, claim verification, context map, 18 ADRs, schema deltas) | **Sound direction; corrections needed before it goes to the owner** |
| R3 | CISO/DPO, Engineering manager, QA lead and SRE | [R3-security-delivery-qa.md](reviews/R3-security-delivery-qa.md) (23 findings, threat model T01–T23, TI estimates, E2E-V01..V15) | **Accept the direction with major changes; build nothing before MVP launch** |

**Combined verdict.** All three boards endorse the **boundary principle** (estate and money, never clinical or
academic) and the **themes-before-verticals** approach. None of them supports building anything before MVP
launch. All three found the effort understated and the first wedge under-specified. Together they forced eight
material changes, listed in §1. The report now carries them (see its "Revision after review" box).

---

## 1. Material changes forced by the review

| # | Change | Driven by | Before | After |
|---|---|---|---|---|
| C1 | **Wedge order and shape** | R1-F05, F07, F08, F11, F24 | 1 Hostel/PG (incl. Kota) → 2 MOB → 3 Hospital estate → 4 School → 5 University | **1a Adult housing** (PG and co-living for 18+, worker dormitories, working-women hostels; commercial floor of about 150 beds or a minimum fee) → **2 Institutional housing** (medical-college and nursing hostels, staff quarters, guest houses) → **3 Hospital campus estate** (design partner only) → **4 School fee office** → **5 University estate and hostels** (ERP partner). **1b minors' hostels** only after CAP-03 and counsel sign-off. **MOB** becomes a configuration pack on the R1 Commercial Building template. Kota-type hostels dropped as a lead segment. |
| C2 | **Sizes in team-iterations (TI), critical path named** | R3-F14, R1-F02 | S/M/L, wedge 1 "M" | W0–W4 + W6 ≈ **23–32 TI**, W5 ≈ **10–12 TI**; remaining MVP ≈ 4–6 TI. Wedge 1a ≈ **5–7 TI after launch**, plus counsel. The critical path is the serial Receivables stream (≈ 11–16 TI). |
| C3 | **Wave plan re-ordered** | R2-F05..F08, R3-F03, F15 | W0 included enum work "while I8 touches them"; CAP-10 in W1 before its prerequisites; one W3 | **W0 = no code**: OQs (H2, parent-unit cycle guard), counsel and CA briefs, design hygiene. **W1 opens with a Receivables foundation programme**: collection routes, a billing-schedule dimension, account key (party, route), billing profile. **W3 split** into W3a (rating, leasing: hospital and R1 Commercial/Mall) and W3b (calendars and instalments: education). CAP-15 is a prerequisite of the school wedge. Waves become **amendments to R1–R3** in the BRD revision, not a second roadmap. |
| C4 | **BRD §7 conflicts correctly attributed** | R2-F01..F04 | §11 cited BR-BIL-01 and BR-PAY-08 only | Multi-schedule conflicts with **BR-BIL-02, OQ-63, OQ-72** (BR-BIL-01 is satisfied by per-plan keys). Multi-entity conflicts with **BR-RWA-01/03**. Guardian or sponsor visibility conflicts with **BR-ACC-02**. Family payment conflicts with owner ruling **OQ-102**. Each needs a BRD amendment or owner ruling, not just an ADR. |
| C5 | **Security and privacy made first-class** | R3-F01, F02, F04..F13, F18 | Consent ledger mentioned; denylist PII contract test | Threat model T01–T23; children's-data controls (institution-created guardian links only, custody flags → 404, majority transition, support-session purpose); money-out controls (separation of duties, bank-detail change cooling-off, batch hash, idempotent payout); **allowlist** PII test (OQ-341 pattern); retention per data class; crypto-shredding subject model for dependents; frozen public verification payload; SSO/SCIM/service-account/webhook-SSRF controls. See [artifacts/security-privacy-model.md](artifacts/security-privacy-model.md). |
| C6 | **Money-out posture** | R1-F15, R3-F02, R2 design (e) | "Refund payouts (to source and bank batch)" | PropSquare **never moves money**. It records customer-executed bank refunds, or uses gateway refunds inside the gateway window. A refund aggregate reserves funds at approval, and only verified confirmation marks it paid. **New decision D13: payout truth** under non-negotiable 9. |
| C7 | **Tax and legal corrected** | R1-F06, F12..F14, F21, F22, F26, R2-F17 | Several rows thin or stale | 12A: both conditions apply (≤ ₹20,000 per person per month **and** ≥ 90 days); early exit makes the stay retrospectively taxable; bundled meals; 5% fallback rate since 22 Sep 2025 (GST 2.0); bill of supply. **18% GST on our own subscription is a cost for exempt buyers.** TDS on rent at ₹50,000/month (Income-tax Act 2025, s.393). The MoE coaching guidelines are advisory, binding per adopting State. UGC 2018 and 2024-25 variants. No Aadhaar number at rest. Model Tenancy Act deposit caps to check. 80G donations → F4. **Counsel and CA engaged now**, bundled with LG-04/LG-05. |
| C8 | **Evidence corrected** | R2 §1, R1-F16, F23, R3-F21, F22 | H1 "3–5 layers"; "bed-as-unit proves no bed let twice"; "70% vertical-neutral"; stale status source; dead links | H1 is cheaper: responses are already open strings, so the gate is `MvpTemplateCodes` and the `release` CHECK. Bed-as-unit is **partially** proven: only primary occupancies are excluded, primary = bill-to, and container rooms bill or show as exceptions, so W1 adds unit-kind flags and an `exclusive_per_unit` exclusion. **H2 is a confirmed defect, broader than stated.** CLN-G02 is partly built (`0104` `add_to_invoice`). The "70%" figure is replaced: **83 of 101 gaps (82%) extend existing contexts; 16 need new estate-operations contexts; 2 are rejected.** Status comes from git tags (`v0.1.0-i6.1`) and `docs/iterations/I7.md`. Links are fixed. |

---

## 2. Disposition of every finding

**A** = accepted and applied · **A\*** = accepted with modification · **D** = deferred to BRD revision or owner ·
**R** = rejected (with reason).

### R1 — Business, product, GTM, finance, compliance

| ID | Sev | Disposition | Where applied |
|---|---|---|---|
| R1-F01 DPDP timeline | critical | **A\***: coordinator search (see below). The 12-month compression was **proposed in Jan 2026 and not notified as of late Oct 2026** per public trackers, so 13 May 2027 stands for most obligations. **Verify in the Gazette before circulation.** Either way, children's data already exists in the residential MVP (R3-F19), so it goes into the LG-04 brief now. | 01 §8; open-question candidates OQC-05 |
| R1-F02 wedge 1 size | critical | A | C2; 01 §1, §9.3 |
| R1-F03 unit economics | critical | A\*: skeleton with placeholder numbers; validate in discovery | [artifacts/discovery-pilot-and-economics.md](artifacts/discovery-pilot-and-economics.md) |
| R1-F04 bottom-up sizing | major | A: added as discovery work (15–20 interviews, 8–10 cities) | same |
| R1-F05 Kota | major | A | C1 |
| R1-F06 non-creditable GST | major | A | C7; 01 §9.2 |
| R1-F07 MOB → Commercial pack | major | A | C1 |
| R1-F08 adjacent segments | major | A: worker dormitories, working-women hostels, corporate guest houses, senior living (estate only), nursing-school hostels | 01 §5.5 |
| R1-F09 competitors | major | A\*: consolidated table per wedge in the economics artifact; vendor claims unverified | artifact |
| R1-F10 channel | major | A: D14 | 01 §12 |
| R1-F11 commercial floor | major | A: D15 | 01 §12 |
| R1-F12 12A traps | major | A | C7 |
| R1-F13 coaching advisory | major | A | 01 §8 |
| R1-F14 Aadhaar, MTA, verification, HRA receipts | major | A | 01 §8; template guardrail |
| R1-F15 refunds | major | A | C6 |
| R1-F16 70% | major | A | C8 |
| R1-F17 D8 | major | A: custom roles and public API pulled forward only when wedge 3 has a signed design partner; wedges 1–2 use role labels | 01 §12 |
| R1-F18 counsel now | major | A | C7; D10 |
| R1-F19 hospital GTM | major | A: design-partner only; never claim NABH compliance | 01 §5.1 |
| R1-F20 CEA count | minor | D: reconcile against the MoHFW list at BRD revision | OQC-12 |
| R1-F21 Track D entry 66(b) | minor | A\*: noted for the CA brief; Track D text kept as written (historical) | OQC-11 |
| R1-F22 UGC variants | minor | A: refund policy as per-institution configuration | 01 §8 |
| R1-F23 stale status, links | minor | A | C8 |
| R1-F24 buyer shape | minor | A | 01 §9.3 |
| R1-F25 attendant bookings | minor | A: boundary rule | 01 §3 |
| R1-F26 TDS s.393 | minor | A (CA to confirm) | C7 |
| R1-F27 missing decisions | minor | A: D13–D19 | 01 §12 |
| School student-as-unit pilot | — | **A: no live-money pilot on that mapping**; discovery or shadow only | 01 §4 |

### R2 — Architecture

| ID | Sev | Disposition | Where applied |
|---|---|---|---|
| R2-F01 BR-BIL-02 / OQ-63 / OQ-72 | High | A | C4 |
| R2-F02 BR-RWA-01/03 | High | A | C4; OQC-07 |
| R2-F03 BR-ACC-02 | High | A | C4; OQC-08 |
| R2-F04 OQ-102 | High | A | C4; ADR draft 09 |
| R2-F05 CAP-10 prerequisites | High | A: Receivables foundation programme first in W1 | C3 |
| R2-F06 billing profile | Medium | A | C3; schema V2 |
| R2-F07 school needs CAP-15 | Medium | A | C3 |
| R2-F08 split W3 | Medium | A | C3 |
| R2-F09 bed-as-unit prerequisites | Medium | A | C8 |
| R2-F10 bookings coupled to residency vocabulary | Medium | A: capability flags, opaque codes | ADR draft 02 |
| R2-F11 integration contract | Medium | A: `integrations` context, anti-corruption layer | ADR draft 16 |
| R2-F12 inventory mode | Medium | A | ADR draft 14 |
| R2-F13 consent owner | Medium | A: residency owns it; communications enforces at send | ADR draft 04 |
| R2-F14 H1 overstated | Low | A | C8 |
| R2-F15 citations | Low | A: H11 cites `0033:124-126`; CLN-G02 noted as partly built | 01 §7; 02 note |
| R2-F16 links | Low | A | C8 |
| R2-F17 80G | Low | A: F4 | C7 |
| R2-F18 parent cycle guard | Info | A: OQ candidate independent of this study | OQC-02 |
| H2 confirmed and broader | — | A: OQ candidate for the MVP (`hasUnits` and `defaultChargeHeads` from live template; untyped settings PATCH) | OQC-01 |

### R3 — Security, privacy, delivery, QA, operations

| ID | Sev | Disposition | Where applied |
|---|---|---|---|
| R3-F01 children threat model | critical | A | C5 |
| R3-F02 money-out fraud | critical | A | C5, C6 |
| R3-F03 W0 in I8 | major | A. Open response enums is offered to the owner as an option, not a recommendation | C3; OQC-03 |
| R3-F04 allowlist | major | A | C5; 01 §3 |
| R3-F05 breach notification | major | A: MVP need, routed via LG-04 (counsel to confirm DPDP and CERT-In timings) | OQC-05 |
| R3-F06 crypto-shredding subjects | major | A | security model |
| R3-F07 retention per class | major | A | security model |
| R3-F08 health inference | major | A: boundary rules | 01 §3 |
| R3-F09 sensitive eligibility attributes | major | A: coded flags only | 01 §3; security model |
| R3-F10 payer spoofing | major | A | security model |
| R3-F11 SSO/SCIM/webhooks | major | A | security model |
| R3-F12 vendor technicians | major | A: grant expiry; MFA for multi-tenant users | security model |
| R3-F13 frozen verification payload | major | A | 01 §3 |
| R3-F14 sizes | major | A | C2 |
| R3-F15 two roadmaps | major | A | C3 |
| R3-F16 test strategy | major | A | [artifacts/test-strategy.md](artifacts/test-strategy.md) |
| R3-F17 operations | major | A | test strategy §ops |
| R3-F18 fiduciary/processor roles | major | A | security model |
| R3-F19 residential minors | minor | A | OQC-05 |
| R3-F20 SES open/click for children | minor | A | security model |
| R3-F21 status source | minor | A | C8 |
| R3-F22 links | minor | A | C8 |
| R3-F23 effort units | minor | A\*: team-iteration column added per theme in the backlog CSV | artifacts/backlog.csv |

**Rejected findings: none.** Two items stay open because only the owner or advisers can close them: the DPDP Gazette
check (R1-F01) and the open-response-enums option (R3-F03).

---

## 3. Points of disagreement between boards, and resolution

| Topic | Positions | Resolution |
|---|---|---|
| Is MOB a wedge? | Track C: wedge 2. R1: fold into R1 Commercial. R2/R3: neutral. | **R1 accepted.** Booking extensions (CAP-12) still ship in W1, so MOB operators can be served as a configuration pack when 3+ confirm willingness to pay. |
| Pull public API and custom roles forward (D8) | Original report: yes. R1: only for wedge 3+. R3: SSO and custom roles carry real threat surface. | **Pull forward only with a signed wedge 3 design partner.** Role labels (terminology) cover wedges 1–2. |
| Engage counsel and CA at Go or now | Original: at Go. R1 and R3: now, bundled with LG-04/LG-05. | **Now.** Same advisers, small marginal cost, and the MVP already needs children's-data and bill-of-supply answers. This is a recommendation to the owner; it is not executed by this study. |
| Allocation engine: one generic schema for parking and beds? | Track E: generalise the parking draw. R2: new `allocation` context + pure library; parking stays in registry. | **R2 accepted.** BR-PRK rules bind parking; do not disturb a built, tested aggregate. |
| Family payment shape | Track D: one payment across accounts. R2: grouped order fanned out to N payments and N receipts. | **R2 accepted** (keeps BR-PAY-08 literal; amends OQ-102 only). |

---

## 4. Coordinator verification of the DPDP timeline (R1-F01)

A public-source search on 2026-12-13 found that MeitY **proposed** in January 2026 to compress the 18-month window
to 12 months, which would have moved the final date from 13 May 2027 to 13 November 2026. Trackers from late
October 2026 report that **no amendment had been notified**. Nothing later was found. **Status: unconfirmed for the
last six weeks; check the Gazette of India or MeitY directly.**

Sources:

- [Legal500 — Compression of DPDP enforcement timeline proposed by MeitY](https://www.legal500.com/intelligence/india/privacy/compression-of-dpdp-enforcement-timeline-proposed-by-meity)
- [Storyboard18 — MeitY proposes 12-month compliance timeline](https://www.storyboard18.com/digital/meity-seeks-industry-views-on-fast-tracking-dpdp-act-rollout-proposes-12-month-compliance-timeline-88332.htm)
- [S.S. Rana & Co. — MeitY plans to cut short DPDP compliance timeline](https://ssrana.in/articles/meity-plans-to-cut-short-dpdp-compliance-timeline-and-notify-cross-border-restrictions-for-sdfs/)
- [dpdprules.org — Is the 18-month window being cut to 12 months?](https://dpdprules.org/blog/dpdp-18-months-to-12-months-proposal)
- [CorpBridge — DPDP Act latest updates and timeline (2026)](https://corpbridge.in/compliance/dpdp-updates)
- [ProtectComply — DPDP Rules 2025 timeline](https://protectcomply.com/blog/dpdp-rules-2025-timeline/)
