# Epics and user stories — service-vendor ecosystem

2026-12-13 · research artifact · **DRAFT, descriptive, non-binding**

> Nothing in this file is a requirement. Story IDs (`SV-<EPIC>-nn`) and requirement candidates (`VND-`, `VIS-`,
> `MLR-`, `PMT-`, `PRC-`, `MTR-`, `BR-VND-` and the extension rows) are **proposals** for the BRD revision the owner
> would approve after MVP launch. Until then no commit, test, ADR or changelog may cite them as requirements
> (CLAUDE.md non-negotiable 1). At the revision each story maps to an approved ID, the `SV-*` prefix is retired and
> tests are renamed. "Marketplace for third-party home services" stays out of scope; nothing here builds ordering,
> pricing, scheduling, checkout, wallets or commission for third-party supplies (P1–P3).

**Inputs.** [01-consolidated-report.md](../01-consolidated-report.md) **revision 2** (authoritative: §3 P1–P4 and the
essential-access rule, §4 taxonomy incl. the 31 R1 additions, §5 ladder, §6 SVC-01..18, §11 context map, §12 roadmap,
§14 V1–V21), [02-capability-gap-matrix.csv](../02-capability-gap-matrix.csv) (144 gaps),
[03-cross-functional-review.md](../03-cross-functional-review.md), reviews
[R1](../reviews/R1-business-product-compliance.md) (§3 missing taxonomy), [R2](../reviews/R2-architecture.md) (§4
permit saga, §5 schema deltas, §6 events and guards G1–G8), [R3](../reviews/R3-security-delivery-qa.md) (§3 threats
T-V01..30, §4 retention, §5 effort, permit v0, flags, §6 QA, §7 E2E-SV01..15, §8 ops), and the earlier study's
[epics-and-stories.md](../../vertical-expansion/artifacts/epics-and-stories.md) and
[backlog.csv](../../vertical-expansion/artifacts/backlog.csv) (format; `VX-*` story IDs are cited as dependencies).
Companions: [backlog.csv](backlog.csv) (one row per story, same IDs), [brd-amendment-draft.md](brd-amendment-draft.md),
[context-map.md](context-map.md), [security-privacy-model.md](security-privacy-model.md), ADR drafts in
[adr-drafts/](adr-drafts/) (SV-01 posture, SV-02 guard rules, SV-03 context map; SV-04 permit process manager, SV-05
pass tokens and offline gate, SV-06 worker data are named in the report).

---

## 0. Conventions

### 0.1 Order (report §12)

Epics follow the report's sequence:

1. **W0** — no code: BRD amendment, counsel and CA briefs, owner rulings V1–V21, discovery.
2. **Common slice** — **SV-GRD** guards G1–G8 (before any vendor code), **SV-PMT** permit v0 (built code only),
   **SV-GTL** gate-lite (optional, V12-b, validated in discovery).
3. **Segment packs**, chosen by pilot segment (Q-06):
   - Developer handover — **SV-HND**
   - Managed residential — **SV-VND** register → **SV-GTE** gate and daily help + **SV-MLR** mailroom → **SV-STF**
     own staff
   - Club — **SV-VBK** vendor bookings and concessions (concession income uses SV-INC-01/03/05)
   - Commercial / premises income — **SV-INC**
   - Utilities-heavy — **SV-MTR**
   - Institution / estate ops — **SV-PRC** procurement, **SV-EOP** work orders, PPM and registers
4. **Cross-cutting** — **SV-CMS** communications, **SV-XCT** retention sweeper, document pipeline with AV, redaction,
   exports, ratings.

**Lanes** (report §12, R3 §5.2): Lane A Receivables (W1 → W2 payer → W3a → SV-INC → SV-MTR), Lane B operations
(SV-PMT → SV-VND → SV-GTE after V9/V12 and NFR-32 → SV-PRC/SV-EOP), Lane C bookings and identity (CAP-12, VX-17,
SV-VBK, SV-VND-13). Each lane stays in its own contexts (CLAUDE.md §5).

### 0.2 Story format

Each story carries: title, priority **within its pack** (P0 must for the pack to be sellable, P1 should, P2 could;
the Q-12 rule applies: P1/P2 are separate flagged slices that never block a P0), release candidate (R1 0.2.0, R2
0.3.0, R3 0.4.0, "pre-R1" for W0), size, user story, gaps covered, theme (SVC-xx), owning contexts, dependencies
(including earlier-study `VX-*` stories), flag, requirement candidates, acceptance criteria (Given/When/Then), tests
and DoD notes. Tags: **[perm]** permission, **[iso]** tenant/property isolation (other tenants' and properties'
records answer 404, CLAUDE.md §8), **[conc]** concurrency, **[clock]** injected-clock in the property timezone.

### 0.3 Test naming (CLAUDE.md §13, R3 §6.1)

Until the BRD revision, test names start with the story ID; afterwards they start with the approved requirement or
rule ID, for example `it('BR-VIS-03: a handover code locks after 5 wrong attempts', …)` or
`describe('PMT-02 move-out permit', …)`. Threat rows become acceptance criteria and tests name both IDs, for example
`BR-VIS-05 (T-V09): replayed partner request creates no pass`. Research IDs (SVC-, DLS-, REG-, T-V) appear in comments
only. Isolation tests run in `pnpm test:isolation`, races in `pnpm test:concurrency`. The **Tests** line of each story
lists the proposed names.

### 0.4 Flags (R3 §5.6)

Module codes `permits`, `vendors`, `gate`, `mailroom`, `vendor_income`, `metering`, `procurement`, all off by default
per property, with `ModuleDependencies` declared. Sub-feature flags: `gate.offline_queue`, `gate.worker_photo`,
`gate.aggregator_requests`, `vendors.ratings`, `vendors.individual_documents`, `vendors.cross_tenant_copy`,
`metering.adapters`; migration flag `bil.vendor_party`. **A flag may turn a feature off, never a control**: guards,
RLS, retention, redaction, rate limits, AV scanning, SoD and the essential-access rule are never flagged.

### 0.5 Definition of done (every story)

CLAUDE.md §16 applies unchanged: ID-named acceptance tests incl. permission and tenant-isolation tests; OpenAPI with
examples and the oasdiff gate (vocabularies are strings, never `z.enum`, R3 §6.4); audit events on writes; outbox
events where another context reacts, with consumer idempotency tested; UI at 360 and 1280 px, keyboard accessible,
strings externalised; empty, loading and error states; no lint, type, `arch:check` or security findings; changelog
with the approved ID. Every new `ps_system` path gets its own isolation test (R2-F19). Story-level DoD notes add only
what is specific.

### 0.6 Relation to the earlier study

The earlier study's W1–W3a Receivables foundation is a **hard dependency** of the commercial and utilities packs and
of the long-lived deposit; it is not re-planned here. Stories cite `VX-RCV-01..06`, `VX-TAX-01..05`, `VX-ADJ-01`,
`VX-DEP-01..04`, `VX-BKG-01/04/05`, `VX-IAM-05`, `VX-CNS-01..04`, `VX-RAT-01/02/04`, `VX-LSE-01/02`, `VX-INT-01..06`,
`VX-MNT-01/03/05/08`, `VX-CMP-01/02/05`, `VX-SCL-03`, `VX-PRT-03`. Where the two studies overlap (estate ops), this
study's stories **supersede** the facility-only scope: see Appendix E.

## 1. Epic index and totals against §12

Story sizes are point estimates in team-iterations (TI); the backlog carries ±30% (`size_ti_low`/`size_ti_high`, R3 §5.2). S ≤ 0.2 TI, M 0.2–0.5 TI, L > 0.5 TI.

| Epic | Name | Lane | Pack | Stories | TI (sum of stories) | §12 / R3 §5.2 range | Within range? |
|---|---|---|---|---|---|---|---|
| [SV-W0](#sv-w0) | W0: no-code preparation (BRD amendment, adviser briefs, owner rulings, discovery) | W0 | W0 | 8 | 0 | 0–0 (0 TI engineering; product, owner, counsel and CA time) | n/a (no code) |
| [SV-GRD](#sv-grd) | Guard rules G1-G8 (money boundary) | All lanes (precondition) | Common slice | 7 | 0.85 | 0.5–1 (§12.2 step G) | yes |
| [SV-PMT](#sv-pmt) | Permit v0 (move-in, move-out, renovation) on built code | Lane B (operations) | Common slice | 10 | 2.85 | 2–3 (§12.2 permit v0 (R3 §5.3)) | yes |
| [SV-GTL](#sv-gtl) | Gate-lite (optional, V12-b): pre-approvals and daily-help passes on any phone | Lane B (operations) | Common slice (optional) | 5 | 1.55 | 1–2 (§12.2 gate-lite +1-2 TI) | yes |
| [SV-HND](#sv-hnd) | Developer handover pack: full permits, deposits, passes, inspections, snagging | Lane B (+ Lane A deposits) | Developer handover | 10 | 4.05 | 4–6 (§12.3 developer handover 4-6 TI (+3-4 if refunds are not already built by VX-DEP-03..05)) | yes |
| [SV-VND](#sv-vnd) | Vendor and compliance register (L1-L2) | Lane B (+ Lane C identity) | Managed residential | 17 | 4.7 | 3–6 (§12.3 register 3-4 TI minimal → 4-6 full) | yes |
| [SV-GTE](#sv-gte) | Gate and daily help (full gate) | Lane B (operations) | Managed residential | 18 | 9.1 | 6–11 (§12.3 gate 6-8 → 8-11 TI with mailroom (SV-MLR); aggregator requests +2-3 TI in R3) | yes |
| [SV-MLR](#sv-mlr) | Mailroom and lockers | Lane B (operations) | Managed residential | 6 | 1.6 | 1–2 (inside §12.3 gate 6-8 → 8-11 TI) | yes |
| [SV-STF](#sv-stf) | Property's own staff: register and shift attendance | Lane B (operations) | Managed residential | 3 | 0.85 | 0.5–1 (part of the managed-residential pack) | yes |
| [SV-VBK](#sv-vbk) | Vendor bookings and concession pack (club) | Lane C (bookings and identity) | Club | 10 | 2.5 | 1–2.5 (§12.3 club 1-1.5 → 1.5-2.5 TI (bookings); concession income in SV-INC) | yes |
| [SV-INC](#sv-inc) | Property income from vendors and premises (L5) | Lane A (Receivables) | Commercial / premises income | 12 | 2.9 | 1.5–3 (§12.3 commercial 1.5-2.5 → 2-3 TI) | yes |
| [SV-MTR](#sv-mtr) | Metered utilities and pass-through (BIL-18) | Lane A (Receivables) | Utilities-heavy | 11 | 4.55 | 2.5–7 (§12.3 utilities 2.5-3.5 → 3-4.5 TI (+1.5-2.5 adapters)) | yes |
| [SV-PRC](#sv-prc) | Procurement, contracts and payables register (record only) | Lane B (operations) | Institution / estate ops | 14 | 4.5 | 3–6 (§12.3 institution 3-4 → 4-6 TI) | yes |
| [SV-EOP](#sv-eop) | Work orders, PPM and statutory registers (estate ops) | Lane B (operations) | Institution / estate ops | 11 | 3.75 | 3–4 (§12.3 work orders and PPM +3-4 TI) | yes |
| [SV-CMS](#sv-cms) | Communications for the vendor layer | Cross-cutting | Cross-cutting | 5 | 1 | 0.5–1.5 (not separately sized in R3 §5.2; lands inside the club and utilities packs) | yes |
| [SV-XCT](#sv-xct) | Cross-cutting: retention, documents, redaction, exports, ratings | Cross-cutting | Cross-cutting | 6 | 4.1 | 3–5 (§12.3 cross-cutting 3-5 TI) | yes |
| | **Total** | | | **153** | **48.85** | | |

### 1.1 Reconciliation with the report's roll-up (R3 §5.2 offers)

| R3 offer | Epics here | TI here | R3 range | Note |
|---|---|---|---|---|
| 1 Permits (v0 → full) | SV-PMT + SV-HND | 6.9 | 2–3 → 4–6 (+3–4 if refunds not built) | ≈ 0.9 above the full upper bound: the association snag workspace (HRS-G10) and R1's tenant move-in and owner-delegate items were not in R3's offer-1 sizing. Refunds assume VX-DEP-03/04 |
| 2 Vendor and compliance register | SV-VND | 4.7 | 3–4 → 4–6 | Minimal slice SV-VND-01..09, 11, 12 ≈ 2.9 TI |
| 3 Gate, daily help, mailroom (+ own staff) | SV-GTL + SV-GTE + SV-MLR + SV-STF | 13.1 | 6–8 → 8–11, +1–2 gate-lite, +2–3 aggregator requests | Within 11–16. Aggregator requests SV-GTE-13/14 = 1.4; offline SV-GTE-11 = 1.5 only if V9 = yes |
| 4 Property income | SV-INC | 2.9 | 1.5–2.5 → 2–3 | Rides Lane A after earlier W1–W3a |
| 5 Metering | SV-MTR | 4.55 | 2.5–3.5 → 3–4.5, +1.5–2.5 adapters | Core 2.95; adapters SV-MTR-10/11 = 1.6 |
| 6 Procurement (+ work orders, PPM) | SV-PRC + SV-EOP | 8.25 | 3–4 → 4–6, +3–4 work orders | Within 7–10 |
| 7 Vendor bookings and concession | SV-VBK | 2.5 | 1–1.5 → 1.5–2.5 | Upper bound |
| x Cross-cutting (+ guards, comms) | SV-XCT + SV-GRD + SV-CMS | 5.95 | 3–5, guards 0.5–1 (§12.2) | SV-CMS (1.0) was not sized by R3 |
| | **All epics** | **48.85** | 28–44 core; ≈ 36–56 with every add-on | Without the add-ons (gate-lite, guards, aggregator, adapters, work orders) ≈ 39.7 TI, inside 28–44 |

**Net of the earlier study:** SV-VND, SV-PRC, SV-EOP and SV-GTE supersede the earlier W5 estimate for facility vendors
(VX-MNT-07 vendor directory/AMC/permits 1.5 TI, VX-VIS-01 visitor passes, parts of VX-CMP-01), so the net addition to
the earlier 33–44 TI programme stays in the report's ≈ 21–36 TI band. At three lanes and 1–2.5 calendar weeks per TI
this is roughly 9–18 months after launch (report §12).

**Shortest sellable paths** (after launch and W0):

- **Any segment:** SV-GRD (0.85) → SV-PMT (2.85) ≈ 3.7 TI → E2E-SV01.
- **Developer handover:** + VX-DEP-01 (VX-10a) → SV-HND-01..05 ≈ 2.1 TI → E2E-SV02.
- **Managed residential (register first):** + SV-VND minimal ≈ 2.9 TI → E2E-SV07; gate only after V9/V12, the earlier
  consent ledger (VX-CNS-01) and **NFR-32 measured for a quarter**.
- **Club:** + VX-BKG-05 → SV-VBK-01..04, 06, 08 ≈ 1.65 TI.

---

<a id="sv-w0"></a>
## SV-W0 — W0: no-code preparation (BRD amendment, adviser briefs, owner rulings, discovery)

- **Goal.** Everything that must exist before a line of vendor code: the approved BRD revision, written adviser opinions, owner rulings V1-V21 and discovery evidence. No tables, roles, enums or flags in MVP iterations (NN 1).
- **Lane / pack.** W0 · W0
- **Contexts.** none (documents only)
- **ADR drafts.** SV-01 (posture)
- **Flags.** none
- **Depends on.** MVP launched; staging gate PI-01..16 and LG-01..05 closed (O-16)
- **Size.** 0 TI over 8 stories; target 0–0 TI (0 TI engineering; product, owner, counsel and CA time).

#### SV-W0-01 · BRD revision: posture rules, vendor modules, roadmap retag · P0 · pre-R1 · no code
*As an* **owner**, *I want* the vendor posture (P1-P4, essential access) written as BRD §7 rules and vendor requirements tagged into R1-R3, *so that* no vendor code is ever built from a research document (NN 1).

- **Gaps:** — · **Theme:** SVC-18 · **Contexts:** docs only
- **Depends on:** MVP launch; V1, V19 · **Flag:** none · **Requirement candidates:** BR-VND-01..13, BR-VIS-01..07, BR-PMT-01..04, BR-PRC-01..03, BR-MTR-01..04
- AC1 Given brd-amendment-draft.md, When the owner reviews it, Then each proposed rule and requirement is accepted, changed or dropped in writing and the accepted set is merged into a new BRD version (never into v0.0.2 in place).
- AC2 Given the merged BRD, When a developer searches it, Then 'Marketplace for third-party home services' is still listed out of scope with the clarification text, and every SV-* story maps to an approved ID or is marked dropped.
- AC3 Given V19, When the revision is approved, Then one roadmap (R1-R3) contains both this study and the earlier vertical-expansion study, and D5 is amended or confirmed in the same document.
- **Tests:** `(none: document review)`
- **DoD:** Revision recorded in CHANGELOG under the new BRD version; SV-* IDs retired.

#### SV-W0-02 · Counsel brief bundled with LG-01 and LG-04 · P0 · pre-R1 · no code
*As an* **owner**, *I want* one written counsel opinion on the questions the vendor layer raises, *so that* no design depends on an unverified legal reading.

- **Gaps:** VBL-G19 · **Theme:** SVC-16 · **Contexts:** docs only
- **Depends on:** LG-01, LG-04 · **Flag:** none · **Requirement candidates:** —
- AC1 Given the brief, When counsel answers, Then each question has a written answer: directory-without-ordering and e-commerce entity/operator/aggregator status; lawful basis for worker data and the household/property fiduciary split; DPDP role for platform-level vendor data (VBL-G19); photos and masked-Aadhaar copies; POCSO reach for clubhouse classes; ratings and suspensions (defamation, livelihood); IT Rules grievance and takedown timelines; breach notice to non-user workers (R3-F28); association vendor fees under state co-operative law; telecom exclusivity; state domestic-worker welfare-board duties; withholding a move-out NOC for dues.
- AC2 Given an answer that contradicts a proposed rule, When the BRD revision is prepared, Then the rule is changed before approval and the change is recorded as an open question resolution.
- **Tests:** `(none)`
- **DoD:** Recorded decision or document; no code.

#### SV-W0-03 · CA brief bundled with LG-05 · P0 · pre-R1 · no code
*As an* **owner**, *I want* one written CA opinion on the tax questions the vendor layer raises, *so that* tax treatment on vendor and pass-through invoices is right before it is coded.

- **Gaps:** — · **Theme:** SVC-08 · **Contexts:** docs only
- **Depends on:** LG-05 · **Flag:** none · **Requirement candidates:** —
- AC1 Given the brief, When the CA answers, Then there is a written answer on: electricity and water recovered at actual cost as pure agent (Circular 206/18/2023); s.9(5) and s.52 exposure of a directory; s.393(1) (formerly 194-O) including the direct-payment deeming; TDS receivable from banks and telcos; RCM on security services; L5 vendor income outside mutuality and the GST registration threshold of associations; s.9(5) local delivery (R1-F20).
- **Tests:** `(none)`
- **DoD:** Recorded decision or document; no code.

#### SV-W0-04 · Owner rulings V1-V21 recorded · P0 · pre-R1 · no code
*As an* **owner**, *I want* each decision V1-V21 ruled and recorded as an open-question resolution, *so that* engineering never chooses silently between binding sources (CLAUDE.md §0).

- **Gaps:** — · **Theme:** SVC-18 · **Contexts:** docs only
- **Depends on:** SV-W0-02, SV-W0-03 · **Flag:** none · **Requirement candidates:** —
- AC1 Given V9 (offline guard) and V12 (gate options), When the owner rules, Then SV-GTL and SV-GTE-11 are either unblocked or removed from the plan.
- AC2 Given V8 (ratings), V13 (platform profiles), V17 (association fees), V18 (vendor-firm workspace), V21 (telecom), When ruled, Then the matching stories (SV-XCT-04, SV-VND-17, SV-INC-10, SV-INC-03) carry the ruling reference.
- AC3 Given the rulings, When recorded, Then they go to docs/OPEN_QUESTIONS.md only after MVP launch (R3 §5.4).
- **Tests:** `(none)`
- **DoD:** Recorded decision or document; no code.

#### SV-W0-05 · Discovery: guard-device field study and gate-lite validation · P0 · pre-R1 · no code
*As a* **product lead**, *I want* evidence from 3-5 societies on guard devices, networks, languages and shift patterns, *so that* the gate design (online vs offline, V9; gate-lite vs coexistence, V12) rests on observed conditions.

- **Gaps:** — · **Theme:** SVC-03 · **Contexts:** docs only
- **Depends on:** none · **Flag:** none · **Requirement candidates:** —
- AC1 Given 3-5 societies, When the study ends, Then it reports device models and RAM, network quality at the gate at 06:30-09:30, languages, shared-device practice and peak entries per hour.
- AC2 Given the findings, When V9 is ruled, Then the NFR-33 peak and the throttled-3G profile are confirmed or adjusted.
- **Tests:** `(none)`
- **DoD:** Recorded decision or document; no code.

#### SV-W0-06 · Discovery: willingness to pay and design partners per pack · P0 · pre-R1 · no code
*As a* **commercial lead**, *I want* 2-3 design partners per segment pack and willingness-to-pay data against free incumbents, *so that* packs are chosen by pilot segment (Q-06), not by guess.

- **Gaps:** — · **Theme:** SVC-18 · **Contexts:** docs only
- **Depends on:** V14 · **Flag:** none · **Requirement candidates:** BR-VND-03
- AC1 Given each pack (handover, managed residential, club, commercial, utilities, institution), When discovery ends, Then each pack has signed LOIs from at least 2 design partners or is deferred.
- AC2 Given pricing hypotheses, When tested, Then no meter varies with resident-vendor transactions or property vendor income (BR-VND-03).
- **Tests:** `(none)`
- **DoD:** Recorded decision or document; no code.

#### SV-W0-07 · DPIA-style assessment template for the gate · P1 · pre-R1 · no code
*As a* **DPO**, *I want* a voluntary DPIA-style template for gate and worker data, *so that* each property can assess its own fiduciary duties before enabling the gate.

- **Gaps:** — · **Theme:** SVC-16 · **Contexts:** docs only
- **Depends on:** SV-W0-02 · **Flag:** none · **Requirement candidates:** —
- AC1 Given the template, When a pilot property fills it, Then it names purposes, data classes (R3 §4), retention and the worker notice language.
- **Tests:** `(none)`
- **DoD:** Recorded decision or document; no code.

#### SV-W0-08 · MVP hygiene: nothing vendor-shaped in I7/I8 · P0 · MVP · no code
*As a* **delivery lead**, *I want* I7 and I8 reviews to refuse vendor tables, roles, enums or flags, *so that* MVP stays inside the BRD (NN 1) and later vocabularies stay data, not closed enums.

- **Gaps:** — · **Theme:** SVC-18 · **Contexts:** docs only
- **Depends on:** none · **Flag:** none · **Requirement candidates:** —
- AC1 Given an I7 or I8 slice, When the architect review runs, Then any vendor table, role, enum value or module flag is a finding that blocks the slice.
- AC2 Given published contracts in I8, When reviewed, Then no new closed vocabulary enum is added that a later vendor category or rule kind would have to widen (R3 §6.4).
- **Tests:** `(none: review checklist item)`
- **DoD:** Recorded decision or document; no code.

---

<a id="sv-grd"></a>
## SV-GRD — Guard rules G1-G8 (money boundary)

- **Goal.** Make P2 mechanically enforced before any vendor code exists: no vendors/visitors/integrations/estate-ops code can reach Receivables money commands, gateways or ledgers, and the schema cannot grow vendor money columns.
- **Lane / pack.** All lanes (precondition) · Common slice
- **Contexts.** platform CI, receivables, composition roots
- **ADR drafts.** SV-02 (guard rules)
- **Flags.** never flagged (a control)
- **Depends on.** BRD revision (SV-W0-01)
- **Size.** 0.85 TI over 7 stories; target 0.5–1 TI (§12.2 step G).
- **Epic DoD.** Guards are controls: never behind a flag. Each guard has a failing fixture proving it bites.

#### SV-GRD-01 · G1 and G3: no Receivables imports from vendor contexts; one composition file per context · P0 · R1 · S (0.15 TI)
*As an* **architect**, *I want* dependency-cruiser and a source-scan test to forbid any vendor-context import of Receivables, *so that* consumer-to-vendor money cannot creep in through a convenient import (T-V23).

- **Gaps:** REG-G18 · **Theme:** SVC-18 · **Contexts:** platform CI; apps/*/src/composition
- **Depends on:** SV-W0-01 · **Flag:** none · **Requirement candidates:** BR-VND-02
- AC1 Given a fixture file in packages/application/vendors importing application-receivables, When pnpm arch:check runs, Then the build fails naming rule G1.
- AC2 Given composition/{vendors,visitors,integrations}.ts, When the binding test runs, Then none imports application-receivables and composition/estate-ops.ts binds only AccountStandingQuery from public.ts (G3).
- AC3 Given the existing receivables-boundary.test.ts, When cloned for the four new contexts, Then it runs in pnpm test.
- **Tests:** `BR-VND-02 (G1): vendor-context import of receivables fails arch:check`; `BR-VND-02 (G3): estate-ops composition binds only AccountStandingQuery`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-GRD-02 · G2: split Receivables public surface into public.ts (queries) and public-commands.ts (allowlisted) · P0 · R1 · S (0.15 TI)
*As an* **architect**, *I want* Receivables queries and money commands published from separate files with an importer allowlist, *so that* a published query can be used widely while money commands stay reachable only from bookings checkout.

- **Gaps:** REG-G18 · **Theme:** SVC-18 · **Contexts:** receivables, platform CI
- **Depends on:** SV-GRD-01 · **Flag:** none · **Requirement candidates:** BR-VND-02
- AC1 Given the split, When any composition other than composition/bookings.ts (api and worker) imports public-commands, Then arch:check fails (G2).
- AC2 Given existing MVP consumers, When the split lands, Then all existing tests pass unchanged (no behaviour change).
- **Tests:** `BR-VND-02 (G2): public-commands importer allowlist`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-GRD-03 · G4: Receivables consumer table as a declared event-type to effect-class map · P0 · R1 · S (0.1 TI)
*As an* **architect**, *I want* every event Receivables consumes declared with its effect class, *so that* no vendors.*, visitors.* or integrations.* event can ever cause a money effect.

- **Gaps:** REG-G18 · **Theme:** SVC-18 · **Contexts:** receivables, worker
- **Depends on:** SV-GRD-02 · **Flag:** none · **Requirement candidates:** BR-VND-02
- AC1 Given the worker registration, When a consumer for a vendors.*, visitors.* or integrations.* type is registered in Receivables, Then the contract test fails.
- AC2 Given estate-ops.permit.approved.v1, When declared, Then its class is draft_or_autopost_by_receivables_rule and a handler with any other effect fails the test.
- **Tests:** `BR-VND-02 (G4): forbidden event families fail the consumer-map test`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-GRD-04 · G5: gateway order creation referenced only from online-payments and booking-checkout · P0 · R1 · S (0.05 TI)
*As an* **architect**, *I want* a source scan that pins PaymentGateway.createOrder and the gateway vault to two files, *so that* no new flow can create a gateway order for a vendor (P2).

- **Gaps:** REG-G18 · **Theme:** SVC-18 · **Contexts:** receivables, platform CI
- **Depends on:** SV-GRD-01 · **Flag:** none · **Requirement candidates:** BR-VND-02, BR-VND-05
- AC1 Given a fixture referencing createOrder from any other file, When the scan runs, Then it fails naming G5.
- **Tests:** `BR-VND-02 (G5): createOrder referenced only from allowed files`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-GRD-05 · G6 and G7: schema pins for payment purpose, collecting-entity relationship and money columns · P0 · R1 · S (0.15 TI)
*As an* **architect**, *I want* SQL catalogue tests pinning payment.purpose, collecting_entity.relationship_code and series kinds, and forbidding gateway/payout/commission/settlement/wallet columns outside receivables, *so that* a vendor can never become a collecting entity and no context outside Receivables can hold money state.

- **Gaps:** REG-G18, VBL-G10 · **Theme:** SVC-18 · **Contexts:** receivables, platform test:int
- **Depends on:** SV-GRD-01, VX-RCV-06 (relationship_code column) · **Flag:** none · **Requirement candidates:** BR-VND-02, BR-VND-06, BIL-42
- AC1 Given the live schema, When the catalogue test runs, Then payment.purpose is exactly {invoices, booking} and collecting_entity.relationship_code has no vendor value (G6).
- AC2 Given a migration that widens either CHECK, When the test runs, Then it fails unless the migration header cites an approved ADR.
- AC3 Given information_schema, When a table outside receivables has a column matching gateway_|order_id|payout|commission|settlement|wallet, or an amount column not named recorded_*_minor, Then the test fails (G7).
- **Tests:** `BR-VND-06 (G6): relationship_code never vendor`; `BR-VND-02 (G7): no money columns outside receivables`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-GRD-06 · G8: OpenAPI lint for vendor-facing tags · P0 · R1 · S (0.1 TI)
*As an* **architect**, *I want* an oasdiff companion lint over vendors, visitors and integrations tags, *so that* no vendor-facing API ever gains checkout, order or pay semantics or returns a credential.

- **Gaps:** REG-G18 · **Theme:** SVC-18 · **Contexts:** packages/contracts, CI
- **Depends on:** SV-GRD-01 · **Flag:** none · **Requirement candidates:** BR-VND-02, BR-VND-05
- AC1 Given an operation tagged vendors with a path or operationId containing checkout, order or pay, When pnpm openapi:diff runs, Then the lint fails.
- AC2 Given a vendor payment-handle schema with any *AmountMinor field, When linted, Then it fails (BR-VND-05).
- **Tests:** `BR-VND-05 (G8): payment handle schema has no amount`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-GRD-07 · Fail-closed invoice_guard (allowlist of settlement columns) · P0 · R1 · S (0.15 TI)
*As an* **accountant**, *I want* the posted-invoice guard to freeze every column except an allowlist of settlement columns, *so that* new invoice columns added for vendors or tax documents are immutable after posting by default (BR-MNY-03).

- **Gaps:** REG-G18 · **Theme:** SVC-18 · **Contexts:** receivables
- **Depends on:** SV-GRD-05; lands before VX-RCV-03 and VX-TAX-02 columns · **Flag:** none · **Requirement candidates:** BR-VND-02
- AC1 Given a posted invoice, When any column outside the settlement allowlist is updated, Then the trigger raises and the transaction rolls back.
- AC2 Given a schema test, When a new invoice column is added, Then it is frozen without editing the trigger.
- AC3 [conc] Given 20 concurrent allocations on posted invoices, When run, Then settlement columns update and the ledger recomputation equals the stored balance (BR-MNY-04).
- **Tests:** `BR-MNY-03 (R2-F08): unknown invoice column is frozen after posting`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

---

<a id="sv-pmt"></a>
## SV-PMT — Permit v0 (move-in, move-out, renovation) on built code

- **Goal.** A resident requests a move or renovation permit and the property approves it under its own rules, reusing bookings (BKG-12 day deposit), AccountStanding, ad-hoc invoices and ADR-0018 notices. Opens the estate-ops context and the shared approval policy.
- **Lane / pack.** Lane B (operations) · Common slice
- **Contexts.** estate-ops (new), bookings, receivables (via outbox), communications
- **ADR drafts.** SV-03, SV-04 (permit process manager)
- **Flags.** `permits` (module, off by default)
- **Depends on.** SV-GRD-*
- **Size.** 2.85 TI over 10 stories; target 2–3 TI (§12.2 permit v0 (R3 §5.3)).
- **Epic DoD.** E2E-SV01 green. Isolation on every endpoint and on the fee-event consumer.

#### SV-PMT-01 · estate-ops context skeleton · P0 · R1 · M (0.5 TI)
*As an* **architect**, *I want* the estate_ops schema, three packages, RLS, outbox/inbox/idempotency tables and public.ts, *so that* permits, inspections, work orders and registers have a home that obeys the context rules.

- **Gaps:** — · **Theme:** SVC-05 · **Contexts:** estate-ops
- **Depends on:** SV-GRD-01 · **Flag:** `permits` · **Requirement candidates:** PMT-01
- AC1 Given migration 00xx_estate_ops, When applied, Then every table has ENABLE and FORCE RLS with the tenant policy and the restrictive property policy, and the pg_namespace-derived isolation suite picks the schema up (OQ-344).
- AC2 Given packages/{domain,application,infrastructure}/estate-ops, When arch:check runs, Then layer and context rules pass and G1/G3 apply.
- AC3 [iso] Given tenant B's permit id, When tenant A reads it, Then 404 and the attempt is logged.
- **Tests:** `NFR-08: estate_ops tables join the cross-tenant suite`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-PMT-02 · Permit kinds and rules as data · P0 · R1 · M (0.25 TI)
*As a* **property manager**, *I want* to configure permit kinds (move-in, move-out, renovation) with allowed hours, notice days, fee head, deposit amenity and approval chain, *so that* each property applies its own bye-laws without a code change (NN 12).

- **Gaps:** HRS-G07 · **Theme:** SVC-05 · **Contexts:** estate-ops
- **Depends on:** SV-PMT-01 · **Flag:** `permits` · **Requirement candidates:** PMT-01, BR-PMT-04
- AC1 Given seeded defaults for Green Meadows, When a manager edits renovation hours to 10:00-18:00, Then a request outside the window is refused with 422 PERMIT_OUTSIDE_HOURS.
- AC2 Given a rule version in use by an open permit, When edited, Then a new version is created and the open permit keeps its version (optimistic version; stale edit 409 VERSION_CONFLICT).
- AC3 [perm] Given FRONT_DESK, When they edit rules, Then 403.
- AC4 [clock] Given a window 22:00-02:00 in the property timezone, When requests are checked at 01:30 IST, Then they are inside the window (BR-PMT-04).
- **Tests:** `PMT-01: rules are versioned data`; `BR-PMT-04: windows across midnight use the property timezone`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-PMT-03 · Permit request and process-manager state machine · P0 · R1 · M (0.4 TI)
*As a* **resident**, *I want* to request a move or renovation permit with dates, crew count and the contractor's business name, *so that* the property can plan lift use and security without collecting worker personal data.

- **Gaps:** HRS-G01 · **Theme:** SVC-05 · **Contexts:** estate-ops
- **Depends on:** SV-PMT-02 · **Flag:** `permits` · **Requirement candidates:** PMT-02, PMT-09
- AC1 Given an active occupant, When they POST /properties/{propertyId}/permits with Idempotency-Key, Then the permit is requested and estate-ops.permit.requested.v1 is in the outbox in the same transaction.
- AC2 Given the permit state machine, When any transition outside requested→approved→active→completed→closed (plus rejected, suspended, cancelled, needs_reschedule) is attempted, Then 409 INVALID_STATE; one test per legal and illegal transition.
- AC3 Given a request body with a worker name or phone field, When validated, Then 400 (no worker PII in v0).
- AC4 [perm] Given a consumer without occupancy on the unit, When they request, Then 404.
- AC5 [iso] Given tenant B's unit id, When tenant A's resident requests, Then 404.
- **Tests:** `PMT-02: every legal and illegal permit transition`; `PMT-02: same Idempotency-Key returns the first permit`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-PMT-04 · Dues check snapshot for move-out NOC · P0 · R1 · S (0.15 TI)
*As a* **property manager**, *I want* the move-out permit to carry an AccountStanding snapshot taken at approval, *so that* the NOC decision is evidenced without Estate-ops reading Receivables tables.

- **Gaps:** — · **Theme:** SVC-05 · **Contexts:** estate-ops, receivables (published query)
- **Depends on:** SV-PMT-03, SV-GRD-02 · **Flag:** `permits` · **Requirement candidates:** PMT-03, BR-PMT-02, BR-VIS-01
- AC1 Given a unit with overdue invoices, When a move-out permit is approved, Then the stored standing_snapshot holds ids, dates and flags only and the approver sees 'dues outstanding'.
- AC2 Given the same unit, When a renovation crew or a daily-help pass is evaluated, Then standing is never consulted (BR-VIS-01).
- AC3 Given Receivables is unavailable, When the query fails, Then the approval is refused with 503 and nothing changes (caller tolerates failure, CLAUDE.md §5).
- **Tests:** `BR-PMT-02: dues check applies to NOC permits only`; `BR-VIS-01: no gate path references account standing`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-PMT-05 · Shared approval policy and single-step maker-checker · P0 · R1 · M (0.3 TI)
*As a* **committee member**, *I want* a permit approved only by someone other than the requester, with the decision audited, *so that* no one approves their own permit, and the same policy later serves refunds and procurement.

- **Gaps:** VRT-G20 · **Theme:** SVC-05 · **Contexts:** domain/shared-kernel/approval, estate-ops
- **Depends on:** SV-PMT-03 · **Flag:** `permits` · **Requirement candidates:** PMT-04, BR-PMT-01
- AC1 Given the pure policy module in domain/shared-kernel/approval, When unit-tested, Then thresholds, steps and quorum are inputs and it has no I/O.
- AC2 Given a permit requested by user U, When U approves it, Then 422 SELF_APPROVAL_FORBIDDEN.
- AC3 [conc] Given two approvers acting at once, When both submit, Then one transition commits and the other gets 409 VERSION_CONFLICT.
- AC4 Given an approval, When committed, Then an audit row records actor, decision, reason code and rule version.
- **Tests:** `BR-PMT-01: requester cannot approve`; `BR-PMT-01: two concurrent approvers leave one transition`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-PMT-06 · Permit-linked lift or loading-bay booking · P0 · R1 · M (0.35 TI)
*As a* **resident**, *I want* the lift slot for my move held as soon as I request the permit, *so that* two moves never collide in the service lift.

- **Gaps:** DLS-G21 · **Theme:** SVC-10 · **Contexts:** bookings, estate-ops
- **Depends on:** SV-PMT-03 · **Flag:** `permits` · **Requirement candidates:** PMT-05, BR-PMT-01
- AC1 Given estate-ops.permit.requested.v1, When Bookings consumes it, Then a pending_approval booking with approval_source = permit and origin_ref = permitId is created and covered by the exclusion constraint.
- AC2 Given the slot is taken, When Bookings replies bookings.booking.rejected.v1, Then the permit moves to needs_reschedule.
- AC3 Given a staff user, When they approve a permit-linked booking directly, Then 409 INVALID_STATE (only the permit approves it).
- AC4 [conc] Given 50 clients requesting the same lift slot (E2E-07 harness), When run, Then exactly one booking holds it.
- AC5 Given the same event delivered twice, When consumed, Then one booking exists (inbox, partial unique on origin_ref).
- **Tests:** `PMT-05: 50 parallel permit bookings, one winner`; `PMT-05: duplicate permit event creates one booking`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-PMT-07 · Permit fee and day deposit via outbox; settled and reopened events · P0 · R1 · M (0.35 TI)
*As an* **accountant**, *I want* the move fee drafted by Receivables from the permit event with an origin key, *so that* permit money never bypasses the ledger and never posts twice.

- **Gaps:** — · **Theme:** SVC-05 · **Contexts:** receivables, estate-ops
- **Depends on:** SV-PMT-05, SV-GRD-03 · **Flag:** `permits` · **Requirement candidates:** PMT-06, BR-PMT-03
- AC1 Given estate-ops.permit.approved.v1, When Receivables consumes it, Then it drafts an ad-hoc invoice keyed (estate-ops, permitId, fee); auto-post follows Receivables' own stored setting.
- AC2 Given the same event twice, When consumed, Then one invoice exists (partial unique origin key).
- AC3 Given the invoice is settled, When Receivables emits receivables.invoice.settled.v1, Then the permit activates; on receivables.invoice.reopened.v1 (bounce) the permit is suspended.
- AC4 Given a cancelled permit before activation, When processed, Then the fee is cancelled or credit-noted, never deleted (BR-MNY-03).
- AC5 [iso] Given a permit event with tenant A, When the consumer runs, Then it opens its transaction with tenant A's RLS context and touches nothing of tenant B.
- **Tests:** `BR-PMT-03: permit fee drafted once per origin key`; `BR-PMT-03: bounce suspends the permit`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-PMT-08 · Permit notices · P0 · R1 · S (0.1 TI)
*As a* **resident**, *I want* to be told when my permit is approved, rejected or due tomorrow, *so that* I and my contractor arrive at the right time.

- **Gaps:** — · **Theme:** SVC-14 · **Contexts:** estate-ops, communications
- **Depends on:** SV-PMT-03 · **Flag:** `permits` · **Requirement candidates:** PMT-07
- AC1 Given approval, When committed, Then estate-ops.notification.requested.v1 is in the outbox (ADR-0018 request) and the notice reaches the resident through COM rules.
- AC2 [clock] Given a permit starting tomorrow 09:00 IST, When the simulated clock reaches the configured reminder time, Then one reminder is queued; re-running the job queues nothing more.
- **Tests:** `PMT-07: day-before reminder on the simulated clock`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-PMT-09 · Front-desk today's permits and printable permit with UUID QR · P0 · R1 · M (0.25 TI)
*As a* **front-desk guard**, *I want* a read-only list of today's permits and a printed permit with a QR, *so that* I can admit the right crew without a gate app.

- **Gaps:** — · **Theme:** SVC-05 · **Contexts:** estate-ops, worker
- **Depends on:** SV-PMT-07 · **Flag:** `permits` · **Requirement candidates:** PMT-08
- AC1 Given active permits, When FRONT_DESK opens today's list, Then it shows unit code, kind, window and contractor business name; no resident phone or email.
- AC2 Given an approved permit, When the PDF is rendered by the worker, Then the QR encodes the permit UUID only (NN 8) and is served by a short-lived signed URL.
- AC3 [perm] Given a CONSUMER, When they open today's list, Then 403.
- AC4 [iso] Given a front-desk user of Green Meadows, When they request Meadows Club's list, Then 404.
- **Tests:** `PMT-08: permit QR carries the UUID only`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-PMT-10 · Permit liveness sweeper and module dependencies · P0 · R1 · S (0.2 TI)
*As a* **support engineer**, *I want* an alert when a permit is stuck in a waiting step, and module disable refused while permits are live, *so that* no permit silently hangs and no module switch strands money.

- **Gaps:** — · **Theme:** SVC-05 · **Contexts:** estate-ops, tenancy, worker
- **Depends on:** SV-PMT-07 · **Flag:** `permits` · **Requirement candidates:** PMT-09
- AC1 [clock] Given a permit in approved waiting for settlement past its stored SLA, When the sweeper runs, Then an alert fires with ids only.
- AC2 Given a property with live permits, When a manager disables `permits`, Then 409 with code MODULE_IN_USE.
- AC3 [iso] Given the sweeper fans out on ps_system, When it runs, Then it only enumerates tenants and each job opens its own RLS context (isolation test per path).
- **Tests:** `PMT-09: stuck permit alerts on the simulated clock`; `NFR-08: sweeper fan-out isolation`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

---

<a id="sv-gtl"></a>
## SV-GTL — Gate-lite (optional, V12-b): pre-approvals and daily-help passes on any phone

- **Goal.** A guard checks household pre-approvals and daily-help passes in the PWA, online only. Validated in discovery before build; it is the seed of the visitors context.
- **Lane / pack.** Lane B (operations) · Common slice (optional)
- **Contexts.** visitors (new)
- **ADR drafts.** SV-03, SV-05 (pass tokens), SV-06 (worker data)
- **Flags.** `gate` (module, off by default; gate-lite profile)
- **Depends on.** SV-W0-04 (V9, V12), SV-W0-05
- **Size.** 1.55 TI over 5 stories; target 1–2 TI (§12.2 gate-lite +1-2 TI).
- **Epic DoD.** No gate sale is promised from gate-lite; NFR-32 applies to the full gate only.

#### SV-GTL-01 · visitors context skeleton · P0 · R1 · M (0.4 TI)
*As an* **architect**, *I want* the visitors schema with pass_holder, household_link, pass and gate_event tables (monthly partitions), *so that* worker person records live outside residency and can be swept by retention.

- **Gaps:** — · **Theme:** SVC-03 · **Contexts:** visitors (new)
- **Depends on:** SV-GRD-01, SV-W0-04 · **Flag:** `gate` · **Requirement candidates:** VIS-06
- AC1 Given migration 00xx_visitors, When applied, Then RLS ENABLE/FORCE with tenant and property policies, and gate_event is range-partitioned by month.
- AC2 Given the isolation suite, When run, Then the visitors schema is included automatically.
- AC3 [iso] Given tenant B's pass id, When tenant A reads it, Then 404.
- **Tests:** `NFR-08: visitors tables in the cross-tenant suite`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-GTL-02 · Minimal daily-help pass holder and household link · P0 · R1 · M (0.4 TI)
*As a* **resident**, *I want* to add my maid with her trade and schedule and get a pass for her, *so that* the guard recognises her without me being called every morning.

- **Gaps:** DLS-G01, DLS-G02 · **Theme:** SVC-03 · **Contexts:** visitors
- **Depends on:** SV-GTL-01 · **Flag:** `gate` · **Requirement candidates:** VIS-06, VIS-07, BR-VND-10, BR-VIS-04
- AC1 Given a household, When it adds a worker with display name, trade code and schedule, Then a pass_holder (name sealed under a per-tenant subject) and a household_link owned by the household are created.
- AC2 Given a text field holding a 12-digit Aadhaar-shaped value, When submitted, Then 422 AADHAAR_NOT_ALLOWED (VB-09).
- AC3 Given the household revokes the link, When committed, Then the pass stops validating at the next check.
- AC4 [perm] Given another household in the same tower, When it reads the link, Then 404.
- AC5 Given the worker notice, When the pass is first issued, Then the household attests the notice was given in the worker's language (stored as attestation code and language).
- **Tests:** `BR-VND-10: Aadhaar-shaped value refused`; `BR-VIS-04: household link readable only by its owner and staff`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-GTL-03 · Household pre-approval of an expected visitor or delivery · P0 · R1 · M (0.3 TI)
*As a* **resident**, *I want* to pre-approve a delivery or guest for a time window, *so that* the guard admits them without phoning me.

- **Gaps:** DLS-G04 · **Theme:** SVC-03 · **Contexts:** visitors
- **Depends on:** SV-GTL-01 · **Flag:** `gate` · **Requirement candidates:** VIS-09, BR-VIS-03
- AC1 Given a window and kind, When the household pre-approves, Then a pass with an opaque ≥128-bit CSPRNG token stored hashed and a ≥6-digit code is issued; the code reaches the household through SecretMessageCommand.
- AC2 [clock] Given the window ends, When the clock passes it, Then the pass reads expired.
- AC3 Given logs, traces and Sentry, When the pass is issued, Then neither the token nor the code appears (redaction test).
- **Tests:** `BR-VIS-03: pass token ≥128 bits and stored hashed`; `BR-VIS-03: code absent from logs`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-GTL-04 · Guard check in the PWA (online) · P0 · R1 · M (0.35 TI)
*As a* **security guard**, *I want* to scan or type a code on any phone and see valid or invalid with unit code and first name, *so that* I can admit people quickly without seeing residents' details.

- **Gaps:** DLS-G03, DLS-G22 · **Theme:** SVC-03 · **Contexts:** visitors
- **Depends on:** SV-GTL-02, SV-GTL-03 · **Flag:** `gate` · **Requirement candidates:** VIS-10, BR-VIS-03, BR-VIS-04
- AC1 Given a valid pass, When the guard checks it, Then the result shows unit code, first name and pass kind and a gate_event is appended with guard and device ids.
- AC2 Given 5 wrong codes from one device in a minute, When a sixth arrives, Then 429 and an alert (T-V02).
- AC3 Given the guard role, When it calls a resident search endpoint, Then 403 (T-V06).
- AC4 [iso] Given a guard of Green Meadows, When they check a Meadows Club pass, Then 'invalid' and no data of the other property.
- **Tests:** `BR-VIS-03 (T-V02): code brute force hits 429`; `BR-VIS-04 (T-V06): guard cannot search residents`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-GTL-05 · Essential-access and emergency rules · P0 · R1 · S (0.1 TI)
*As an* **association member**, *I want* a guarantee that maids, deliveries and medical visits are never blocked for dues, *so that* gate access is never used to coerce payment.

- **Gaps:** — · **Theme:** SVC-16 · **Contexts:** visitors (domain)
- **Depends on:** SV-GTL-01 · **Flag:** never flagged (a control) · **Requirement candidates:** VIS-11, BR-VIS-01, BR-VIS-02
- AC1 Given the access-rule kinds in the domain, When unit-tested, Then no rule kind can reference account standing (T-V19).
- AC2 Given an emergency-vehicle entry recorded by the guard, When logged, Then it needs no pass and is recorded as kind emergency.
- **Tests:** `BR-VIS-01 (T-V19): no rule kind references standing`; `BR-VIS-02: emergency entry needs no pass`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

---

<a id="sv-hnd"></a>
## SV-HND — Developer handover pack: full permits, deposits, passes, inspections, snagging

- **Goal.** Handover-year operations for developers and management companies: long-lived fit-out deposits, multi-step approvals, crew and goods passes, inspections with photos, an association-owned snag workspace and tenant move-in permits.
- **Lane / pack.** Lane B (+ Lane A deposits) · Developer handover
- **Contexts.** estate-ops, visitors, bookings, receivables
- **ADR drafts.** SV-04, earlier VX-10a
- **Flags.** `permits` (+ `gate` for passes)
- **Depends on.** SV-PMT-*, VX-DEP-01 (VX-10a), document pipeline SV-XCT-02
- **Size.** 4.05 TI over 10 stories; target 4–6 TI (§12.3 developer handover 4-6 TI (+3-4 if refunds are not already built by VX-DEP-03..05)).
- **Epic DoD.** E2E-SV02 green; deposit caches covered by nightly reconciliation.

#### SV-HND-01 · Long-lived permit deposit held on the account · P0 · R1 · M (0.4 TI)
*As a* **developer's facility manager**, *I want* a renovation deposit held for the whole fit-out period, *so that* damage can be recovered weeks later without a day-slot deposit.

- **Gaps:** HRS-G02 · **Theme:** SVC-09 · **Contexts:** estate-ops, receivables
- **Depends on:** SV-PMT-07, VX-DEP-01 (VX-10a) · **Flag:** `permits` · **Requirement candidates:** PMT-11, BR-PMT-03
- AC1 Given an approved renovation permit with deposit tier T, When Receivables consumes the event, Then it drafts a deposit demand keyed (estate-ops, permitId, deposit) whose charge head nature = deposit.
- AC2 Given the deposit invoice is settled, When processed, Then deposit_balance_minor rises, a deposit_held ledger entry is written in the same transaction and the permit activates.
- AC3 Given the nightly reconciliation, When it runs, Then the deposit cache equals the ledger recomputation (BR-MNY-04 as amended).
- AC4 [iso] Given tenant B's account, When the consumer runs for tenant A, Then nothing of B changes.
- **Tests:** `BR-MNY-04 (amended): deposit cache equals ledger`; `BR-PMT-03: deposit demand once per origin key`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-HND-02 · Multi-step approval chain with reasons · P1 · R1 · M (0.3 TI)
*As a* **committee member**, *I want* renovations to need owner consent, then committee, then manager approval, with reasons, *so that* structural or facade work is never approved by one person.

- **Gaps:** HRS-G04 · **Theme:** SVC-05 · **Contexts:** estate-ops
- **Depends on:** SV-PMT-05 · **Flag:** `permits` · **Requirement candidates:** PMT-10, BR-PMT-01
- AC1 Given a chain defined as data for kind facade, When the owner consents and the committee approves, Then the permit waits for the manager; each step records actor, reason code and time.
- AC2 Given a committee member who declared an interest in the contractor, When they try to approve, Then 422 CONFLICTED_APPROVER.
- AC3 [perm] Given a tenant (renter) occupant, When they give owner consent, Then 403.
- **Tests:** `PMT-10: chain order enforced`; `BR-PMT-01: conflicted approver refused`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-HND-03 · Crew and goods passes issued on permit activation · P0 · R2 · M (0.5 TI)
*As a* **security guard**, *I want* crew and goods passes created automatically for an active permit and revoked if it is suspended, *so that* only the permitted crew enters, and only during the permit window.

- **Gaps:** HRS-G03, UTL-G14 · **Theme:** SVC-03 · **Contexts:** visitors, estate-ops
- **Depends on:** SV-HND-01, SV-GTL-01 (or SV-GTE-03) · **Flag:** `permits`, `gate` · **Requirement candidates:** PMT-12, VIS-08
- AC1 Given estate-ops.permit.activated.v1, When visitors consumes it, Then passes keyed (permitId, kind) are issued (crew recurring, goods-in, goods-out) valid only inside the permit window.
- AC2 Given estate-ops.permit.suspended.v1 (bounce), When consumed, Then the passes are revoked and the next check reads invalid.
- AC3 Given out-of-order delivery (suspended before activated), When consumed, Then permitVersion ordering keeps the passes revoked.
- AC4 [iso] Given the consumer job, When it runs, Then it opens the payload tenant and property context first.
- **Tests:** `PMT-12: passes follow permit version, not arrival order`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-HND-04 · Inspection checklist with photo evidence · P1 · R1 · M (0.4 TI)
*As a* **facility manager**, *I want* to record a completion inspection with a coded checklist and photos, *so that* damage claims against the deposit are evidenced.

- **Gaps:** HRS-G11 · **Theme:** SVC-05 · **Contexts:** estate-ops
- **Depends on:** SV-HND-01, SV-XCT-02 · **Flag:** `permits` · **Requirement candidates:** PMT-13
- AC1 Given a completed permit, When an inspector records items with result codes and uploads photos, Then photos pass the document pipeline (AV scan, EXIF strip) before they are viewable.
- AC2 Given an AV test signature file, When uploaded, Then the evidence is rejected and the inspection cannot close.
- AC3 [perm] Given a resident, When they read their own permit's inspection, Then they see results; another unit's → 404.
- **Tests:** `PMT-13: evidence released only after scan`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-HND-05 · Deposit decision: deduction by a second approver, release or refund to source · P0 · R1 · M (0.5 TI)
*As an* **accountant**, *I want* deductions decided by someone other than the inspector and the balance released or refunded, *so that* deposit money-out is controlled and recomputable.

- **Gaps:** HRS-G05 · **Theme:** SVC-09 · **Contexts:** estate-ops, receivables
- **Depends on:** SV-HND-04, VX-DEP-02, VX-DEP-03, VX-DEP-04 · **Flag:** `permits` · **Requirement candidates:** PMT-11, BR-PMT-03
- AC1 Given an inspection with a damage code, When a second approver decides a deduction, Then estate-ops.permit.deposit-decided.v1 leads Receivables to post an ad-hoc damage invoice settled from the deposit.
- AC2 Given the remaining deposit, When released, Then it becomes advance credit or a refund request under the earlier VX-DEP-03 refund aggregate (maker-checker, reservation).
- AC3 [conc] Given two release attempts at once, When run, Then one money-out exists.
- AC4 Given the inspector, When they approve their own deduction, Then 422 SELF_APPROVAL_FORBIDDEN.
- **Tests:** `BR-PMT-03: deduction is an invoice settled by deposit`; `BR-PAY-10 (earlier draft): one money-out under concurrency`
- **DoD:** If VX-DEP-03..05 are not built, add 3-4 TI (R3 §5.2).

#### SV-HND-06 · Snag and defect-liability workspace owned by the association · P1 · R1 · L (0.8 TI)
*As an* **association secretary**, *I want* unit and common-area snag lists with evidence and a response clock, owned by the association, *so that* defects are tracked through the RERA defect-liability period even when the developer is the PropSquare customer.

- **Gaps:** HRS-G10 · **Theme:** SVC-11 · **Contexts:** estate-ops
- **Depends on:** SV-HND-04, SV-XCT-02 · **Flag:** `permits` · **Requirement candidates:** PMT-16, BR-VND-04
- AC1 Given a snag list, When created, Then its owner is the association role; the developer role can respond but cannot close or delete items.
- AC2 [clock] Given a configured 30-day response window, When it elapses without a response, Then the item is flagged and a notice requested.
- AC3 Given the developer is the tenant (customer), When it tries to change the owner, Then 403 (BR-VND-04 related party).
- AC4 [iso] Given another property's snag id, When read, Then 404.
- **Tests:** `BR-VND-04: developer cannot administer claims against itself`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-HND-07 · Tenant move-in permit and owner-delegate register · P2 · R2 · M (0.4 TI)
*As an* **owner living abroad**, *I want* to authorise my broker with an expiry and record my tenant's police-verification status, *so that* move-ins of renters are controlled without storing their documents.

- **Gaps:** — · **Theme:** SVC-05 · **Contexts:** estate-ops, visitors
- **Depends on:** SV-PMT-03, SV-GTL-01 · **Flag:** `permits` · **Requirement candidates:** PMT-14, PMT-17, BR-VND-10
- AC1 Given an owner, When they authorise a delegate with expiry, Then viewing passes may be requested by the delegate until expiry only.
- AC2 Given a tenant move-in permit, When police verification is recorded, Then only status, date and issuer code are stored; a document upload is refused by default.
- AC3 [clock] Given the delegate authorisation expires, When the clock passes it, Then new viewing-pass requests are 403.
- **Tests:** `BR-VND-10: verification status only`; `PMT-17: delegate expiry on the simulated clock`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-HND-08 · Non-member booker for the lift (incoming tenant, mover company) · P1 · R1 · S (0.2 TI)
*As a* **packers-and-movers supervisor**, *I want* the lift booked in the incoming tenant's name before they become a member, *so that* move-in day works before onboarding is complete.

- **Gaps:** HRS-G06 · **Theme:** SVC-10 · **Contexts:** bookings
- **Depends on:** VX-BKG-05, SV-PMT-06 · **Flag:** `permits` · **Requirement candidates:** PMT-05, BKG-23
- AC1 Given a permit for an incoming tenant who is not yet a member, When the permit-linked booking is created, Then booker_kind = non_member with the permit as authority.
- AC2 [perm] Given a non-member, When they try to book any other amenity, Then 403.
- **Tests:** `PMT-05: non-member booker only through a permit`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-HND-09 · More permit kinds as data: interior, facade, EV charger, CCTV, technician, shoots, camps · P1 · R1 · M (0.4 TI)
*As a* **property manager**, *I want* further permit kinds configured as data, including EV-charger load approval at an allotted bay, *so that* each new permission is a configuration, not a release.

- **Gaps:** HRS-G01, UTL-G15, UTL-G14 · **Theme:** SVC-05 · **Contexts:** estate-ops, property-registry
- **Depends on:** SV-PMT-02 · **Flag:** `permits` · **Requirement candidates:** PMT-14
- AC1 Given seeded kinds (interior, facade, ev_charger, cctv, technician_rooftop, technician_ht_room, location_shoot, camp, civic_requisition), When a manager enables one, Then its rules, chain and fee head come from data.
- AC2 Given an ev_charger permit on parking space P, When approved, Then the charger is recorded as a space attribute with sanctioned load; a second charger permit on P while one is active → 409.
- AC3 Given a civic_requisition, When approved, Then the linked booking has zero tariff.
- **Tests:** `PMT-14: new kind needs no code change`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-HND-10 · Unit service history · P2 · R2 · S (0.15 TI)
*As a* **flat owner**, *I want* to see permits, inspections and defects recorded for my flat, *so that* I know what was done in my flat when I buy, sell or let it.

- **Gaps:** HRS-G17 · **Theme:** SVC-11 · **Contexts:** estate-ops
- **Depends on:** SV-HND-04 · **Flag:** `permits` · **Requirement candidates:** PMT-15
- AC1 Given a unit, When the current owner opens its history, Then permits, inspections and snag items appear with dates and codes; no contractor personal data.
- AC2 [perm] Given a former occupant, When they open it, Then 404 (BR-ACC-02).
- **Tests:** `PMT-15: history scoped to current owner`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

---

<a id="sv-vnd"></a>
## SV-VND — Vendor and compliance register (L1-L2)

- **Goal.** Property-curated vendor register: categories and required documents as data, tenant-scoped vendors with per-property approval, documents with expiry, due-process suspension, related-party disclosure, a resident directory with no ranking, and vendor roles that sign in.
- **Lane / pack.** Lane B (+ Lane C identity) · Managed residential
- **Contexts.** vendors (new), identity, communications
- **ADR drafts.** SV-01, SV-03, earlier VX-17
- **Flags.** `vendors` (+ `vendors.individual_documents`, `vendors.cross_tenant_copy`)
- **Depends on.** SV-GRD-*, earlier CAP-01 vocabularies (VX-TPL-02), VX-IAM-05 for roles
- **Size.** 4.7 TI over 17 stories; target 3–6 TI (§12.3 register 3-4 TI minimal → 4-6 full).
- **Epic DoD.** E2E-SV07 and E2E-SV08 green; ratings deferred to SV-XCT-04.

#### SV-VND-01 · vendors context skeleton · P0 · R2 · M (0.5 TI)
*As an* **architect**, *I want* the vendors schema and packages with RLS and outbox/inbox, *so that* vendor organisations have one owner context that never touches money.

- **Gaps:** VBL-G01 · **Theme:** SVC-01 · **Contexts:** vendors (new)
- **Depends on:** SV-GRD-01 · **Flag:** `vendors` · **Requirement candidates:** VND-02
- AC1 Given migration 00xx_vendors, When applied, Then vendor has tenant-only RLS and property_approval has tenant and property policies.
- AC2 Given G7, When the schema test runs, Then no vendors table has a money column other than recorded_*_minor.
- AC3 [iso] Given tenant B's vendor id, When tenant A reads it, Then 404.
- **Tests:** `NFR-08: vendors tables in the cross-tenant suite`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-VND-02 · Categories and required document types as data · P0 · R2 · M (0.3 TI)
*As a* **platform admin**, *I want* vendor categories with required document types as platform rows that tenants may override, *so that* PSARA, FSSAI or lift-licence requirements are configuration, not code (NN 12).

- **Gaps:** REG-G02 · **Theme:** SVC-01 · **Contexts:** vendors
- **Depends on:** SV-VND-01, VX-TPL-02 (registry pattern) · **Flag:** `vendors` · **Requirement candidates:** VND-01
- AC1 Given NULL-tenant platform rows (security_agency requires psara_licence), When a tenant overrides a category, Then its override row is tenant-scoped and platform rows stay read-only to tenants.
- AC2 Given a category flagged sensitive (home nurse, physiotherapist), When it is shown to a guard, Then the label is 'personal visitor' (T-V20).
- AC3 Given published contracts, When oasdiff runs, Then category codes are strings, never z.enum (R3 §6.4).
- AC4 [perm] Given TENANT_ADMIN, When they write a platform row, Then 403.
- **Tests:** `VND-01: category requirements are data`; `BR-VIS-04 (T-V20): sensitive category shown as personal visitor`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-VND-03 · Vendor organisation register · P0 · R2 · M (0.4 TI)
*As a* **facility manager**, *I want* to register a vendor firm with legal name, constitution, GSTIN and a contact person, *so that* every vendor working at my properties is known once per tenant.

- **Gaps:** VBL-G01, REG-G01, VRT-G01, FEL-G01, UTL-G10 · **Theme:** SVC-01 · **Contexts:** vendors
- **Depends on:** SV-VND-02 · **Flag:** `vendors` · **Requirement candidates:** VND-02, BR-VND-10
- AC1 Given a vendor with GSTIN, When created, Then the GSTIN is validated for format (15 chars, state code), PAN is sealed and never returned, the contact person's name is sealed under a per-tenant subject.
- AC2 Given the status machine draft→active⇄suspended→archived, When an illegal transition is attempted, Then 409 INVALID_STATE (one test per transition).
- AC3 Given a stale version, When updated, Then 409 VERSION_CONFLICT.
- AC4 [perm] Given RESIDENT, When they create a vendor, Then 403.
- AC5 Given the write, When committed, Then vendors.vendor.registered.v1 is emitted and an audit row written.
- **Tests:** `VND-02: vendor state machine`; `VND-02: PAN never returned`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-VND-04 · Per-property approval with validity and allowed services · P0 · R2 · M (0.3 TI)
*As a* **property manager**, *I want* to approve a vendor for my property for a period and for named services, *so that* approval at one property does not imply approval at another.

- **Gaps:** DLS-G12, HRS-G08 · **Theme:** SVC-01 · **Contexts:** vendors
- **Depends on:** SV-VND-03 · **Flag:** `vendors` · **Requirement candidates:** VND-03
- AC1 Given an approval for Green Meadows valid 1 Jan-31 Dec, When a second overlapping live approval is inserted, Then the exclusion constraint rejects it (409).
- AC2 Given an approval at Green Meadows, When staff of Meadows Club query approvals, Then the vendor shows as not approved there.
- AC3 [iso] Given a property-scoped staff token for Meadows Club, When it reads Green Meadows' approval, Then 404.
- **Tests:** `VND-03: one live approval per vendor and property`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-VND-05 · Vendor documents with validity and verification method · P0 · R2 · M (0.35 TI)
*As a* **compliance officer**, *I want* to attach licences and insurance with validity and how they were verified, *so that* I can prove the security agency's PSARA licence was valid on any date.

- **Gaps:** VRT-G02, HRS-G08 · **Theme:** SVC-01 · **Contexts:** vendors
- **Depends on:** SV-VND-02, SV-XCT-02 · **Flag:** `vendors` · **Requirement candidates:** VND-04
- AC1 Given a document with type psara_licence and validity, When uploaded, Then the object key is a UUID, the file is quarantined until the AV scan releases it and it is downloaded only through a short-lived signed URL.
- AC2 Given an identity-document type, When `vendors.individual_documents` is off, Then the upload is refused 422.
- AC3 Given a superseded document, When a new one is approved, Then the old row keeps type, validity and status after its object is deleted at end of retention.
- **Tests:** `VND-04: evidence released only after scan`; `BR-VND-10: identity uploads refused by default`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-VND-06 · Document expiry reminders and lapse warnings · P0 · R2 · M (0.25 TI)
*As a* **compliance officer**, *I want* reminders before a vendor document expires and a warning when it lapses, *so that* no vendor works on an expired licence unnoticed.

- **Gaps:** VBL-G06 · **Theme:** SVC-01 · **Contexts:** vendors, worker, communications
- **Depends on:** SV-VND-05 · **Flag:** `vendors` · **Requirement candidates:** VND-05
- AC1 [clock] Given offsets −60/−30/−7 days as settings, When the simulated clock crosses each, Then one vendors.document.expiring.v1 per offset is emitted; re-runs emit nothing new.
- AC2 [clock] Given the expiry day passes, When the job runs, Then vendors.document.expired.v1 and the approval shows 'lapsed document'.
- AC3 [iso] Given the scheduler fans out on ps_system, When run, Then each tenant job opens its own RLS context.
- **Tests:** `VND-05: reminders at configured offsets`; `NFR-08: reminder fan-out isolation`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-VND-07 · Suspension with due process · P0 · R2 · M (0.3 TI)
*As a* **committee member**, *I want* to suspend a vendor with a reason code and a review date, and the vendor to be able to reply, *so that* suspensions are fair, reviewable and never leak to other tenants.

- **Gaps:** REG-G06 · **Theme:** SVC-16 · **Contexts:** vendors
- **Depends on:** SV-VND-04 · **Flag:** `vendors` · **Requirement candidates:** VND-06, BR-VND-09
- AC1 Given a suspension without a review date, When submitted, Then 422 (T-V18).
- AC2 Given a tenant-wide suspension, When submitted by one approver, Then it waits for a second approver.
- AC3 Given a narrative, When stored, Then it is C4 (restricted role, encrypted, every read audited); reason codes are visible to the property staff.
- AC4 [iso] Given tenant B, When it lists vendors, Then nothing of tenant A's suspension is visible.
- **Tests:** `BR-VND-09: review date required`; `BR-VND-09: tenant B cannot see A's suspension`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-VND-08 · Related-party flag and disclosure · P0 · R2 · S (0.15 TI)
*As an* **association member**, *I want* vendors related to the customer or the platform owner disclosed and unbadged unless we approve, *so that* the management company cannot quietly favour its own manpower firm.

- **Gaps:** REG-G15 · **Theme:** SVC-01 · **Contexts:** vendors
- **Depends on:** SV-VND-03 · **Flag:** `vendors` · **Requirement candidates:** VND-07, BR-VND-04
- AC1 Given a vendor marked related_party with relation code, When residents view the directory, Then a disclosure label is shown and the 'approved' badge is absent until an association-role approval is recorded.
- AC2 Given a related-party vendor, When sort order is computed, Then it is never placed first by any automatic rule (no self-preferencing).
- **Tests:** `BR-VND-04: related-party badge needs association approval`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-VND-09 · Display-only vendor payment handle · P1 · R2 · S (0.1 TI)
*As a* **resident**, *I want* to see the vendor's own UPI id, QR or link, *so that* I pay the vendor directly, outside PropSquare.

- **Gaps:** REG-G07, REG-G01 · **Theme:** SVC-15 · **Contexts:** vendors
- **Depends on:** SV-VND-03, SV-GRD-06 · **Flag:** `vendors` · **Requirement candidates:** VND-08, BR-VND-05
- AC1 Given a handle, When stored, Then it is display text only: no amount, no status, no order, no 'mark paid' action.
- AC2 Given the OpenAPI document, When linted (G8), Then the handle schema has no amount field and no pay operation.
- AC3 Given any vendor flow, When run in an integration test, Then no receivables row and no payment row is written.
- **Tests:** `BR-VND-05: handle has no amount and creates no payment row`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-VND-10 · Resident directory with deep links and available-providers page · P0 · R2 · M (0.3 TI)
*As a* **resident**, *I want* a property-curated list of approved vendors and providers with deep links to their apps or portals, *so that* I find trusted help and ISPs without PropSquare taking orders.

- **Gaps:** DLS-G12, FEL-G18, VBL-G18, HRS-G12, UTL-G19, UTL-G10 · **Theme:** SVC-15 · **Contexts:** vendors
- **Depends on:** SV-VND-04 · **Flag:** `vendors` · **Requirement candidates:** VND-09, BR-VND-01, BR-VND-07
- AC1 Given approved vendors, When a resident opens the directory, Then entries show category, business contact and deep link, ordered by the property's chosen order or alphabetically; no paid ranking.
- AC2 Given a deep link, When opened, Then it is a plain configured URL; no prefilled order, price or schedule is sent (BR-VND-01).
- AC3 Given the 'available providers' page, When a resident taps 'request service', Then they reach the provider's own channel; PropSquare stores no request.
- **Tests:** `BR-VND-01: directory sends no order`; `BR-VND-07: order is property-chosen, never paid`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-VND-11 · Emergency and civic directory, free in every plan · P0 · R1 · S (0.1 TI)
*As a* **resident**, *I want* fire, police, ambulance, hospitals, DISCOM fault and gas-leak numbers for my property, *so that* I find help fast in an emergency.

- **Gaps:** — · **Theme:** SVC-15 · **Contexts:** vendors (or tenancy settings)
- **Depends on:** SV-W0-04 (V20) · **Flag:** never gated by plan · **Requirement candidates:** VND-10
- AC1 Given any plan, When a resident opens the emergency directory, Then it is available without the `vendors` module.
- AC2 Given an emergency entry, When listed, Then it is never promoted or sponsored.
- **Tests:** `VND-10: available on every plan`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-VND-12 · Verification status for individual vendors and workers · P0 · R2 · S (0.15 TI)
*As a* **property manager**, *I want* to record that police verification or a background check was done, with date and issuer, *so that* we know who was checked without keeping identity documents.

- **Gaps:** DLS-G14, REG-G03 · **Theme:** SVC-16 · **Contexts:** vendors, visitors
- **Depends on:** SV-VND-03 · **Flag:** `vendors` · **Requirement candidates:** VND-11, BR-VND-10
- AC1 Given a verification, When recorded, Then only status code, date, issuer code and an optional reference are stored.
- AC2 Given a 12-digit Aadhaar-shaped reference, When submitted, Then 422.
- **Tests:** `BR-VND-10: verification stores status only`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-VND-13 · Vendor external roles: organisation-scoped, expiring grants, MFA, platform suspend · P0 · R2 · L (0.6 TI)
*As a* **security-agency supervisor**, *I want* to sign in with a vendor role limited to my organisation and expiring automatically, *so that* I can manage my staff's requests without seeing anything else of the tenant.

- **Gaps:** VBL-G02, VBL-G03, VBL-G04, VRT-G12, DLS-G13 · **Theme:** SVC-02 · **Contexts:** identity
- **Depends on:** VX-IAM-05 (IAM-14 earlier draft) · **Flag:** `vendors` · **Requirement candidates:** IAM-14, IAM-16
- AC1 Given ExternalRoles (vendor_admin, vendor_supervisor), When granted, Then expires_at and subject_org_id are required and the grant is excluded from staff audiences, plan limits and /me.
- AC2 Given a vendor user with grants in two tenants, When they sign in, Then MFA is required (IAM-08 extended).
- AC3 [clock] Given a grant expiring at 18:00 IST, When the clock passes it, Then the next request is 401 and identity.role-assignment.expired.v1 is emitted.
- AC4 Given a vendor user of org X, When they read org Y's records, Then 404 with audit.
- AC5 [iso] Given grants in tenants A and B, When in B's context, Then nothing of A is visible in API, notifications, search or exports (T-V12).
- **Tests:** `IAM-16: external roles not counted as staff`; `IAM-14: grant expiry on simulated clock`; `NFR-08 (T-V12)`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-VND-14 · Vendor portal: documents and approval status per tenant · P1 · R2 · M (0.4 TI)
*As a* **vendor admin**, *I want* to upload my firm's documents for each customer and see approval status, *so that* properties stop chasing paper.

- **Gaps:** VRT-G13 · **Theme:** SVC-02 · **Contexts:** vendors, identity
- **Depends on:** SV-VND-13, SV-VND-05 · **Flag:** `vendors` · **Requirement candidates:** VND-12
- AC1 Given a vendor admin, When they upload a document, Then it enters the property's review queue; it is never active until staff verify it.
- AC2 [perm] Given a vendor admin, When they try to approve their own document, Then 403.
- AC3 [iso] Given grants in two tenants, When uploading in tenant A, Then the document never appears in B.
- **Tests:** `VND-12: vendor uploads await staff verification`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-VND-15 · Directory terms, privacy notice, grievance officer and takedown SOP · P0 · R2 · S (0.05 TI)
*As a* **compliance counsel**, *I want* directory terms and a grievance contact published before the directory goes live, *so that* listing and takedown duties are met.

- **Gaps:** REG-G09 · **Theme:** SVC-16 · **Contexts:** web, docs
- **Depends on:** SV-W0-02 · **Flag:** `vendors` · **Requirement candidates:** VND-13
- AC1 Given the directory, When opened, Then links to terms, privacy notice and the grievance officer are visible.
- AC2 Given a takedown request, When logged, Then the SOP clock starts and the listing can be hidden by staff.
- **Tests:** `VND-13: grievance contact visible`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-VND-16 · Licence look-up links per document type · P2 · R2 · S (0.05 TI)
*As a* **compliance officer**, *I want* a link to the public register for each document type, *so that* I can check a PSARA or GSTIN quickly.

- **Gaps:** VRT-G21 · **Theme:** SVC-01 · **Contexts:** vendors
- **Depends on:** SV-VND-02 · **Flag:** `vendors` · **Requirement candidates:** VND-14
- AC1 Given a document type with a configured look-up URL, When viewed, Then the link opens the public register; no automated scraping or adapter is built (F4).
- **Tests:** `VND-14: look-up link is configuration`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-VND-17 · Compliance passport: copy documents to another tenant on the vendor's consent · P2 · R3 · M (0.4 TI)
*As a* **vendor admin**, *I want* to share my firm's verified documents with another customer when I consent, *so that* I upload once and properties still verify.

- **Gaps:** — · **Theme:** SVC-02 · **Contexts:** vendors, platform ps_system
- **Depends on:** SV-VND-14, SV-W0-04 (V18) · **Flag:** `vendors.cross_tenant_copy` · **Requirement candidates:** VND-15
- AC1 Given consent recorded by the vendor admin, When the ps_system copy job runs, Then it copies to the named tenant only and the copy starts unverified.
- AC2 Given no consent, When the job runs, Then nothing is copied (negative isolation test).
- AC3 [iso] Given tenants A and B, When the job copies A→B, Then no other tenant sees anything.
- **Tests:** `NFR-08: copy-on-consent two-tenant test`
- **DoD:** Built only if V18 pulls it forward (IFM or security-agency channel).

---

<a id="sv-gte"></a>
## SV-GTE — Gate and daily help (full gate)

- **Goal.** Full gate built on gate-lite: complete pass-holder records, household links with schedules, pass kinds, access rules as data, guard devices, attendance, delivery rules, restrictions, supervisor requests, offline (if V9), partner requests, analytics and operations readiness.
- **Lane / pack.** Lane B (operations) · Managed residential
- **Contexts.** visitors, integrations, identity
- **ADR drafts.** SV-05, SV-06
- **Flags.** `gate` (+ `gate.offline_queue`, `gate.worker_photo`, `gate.aggregator_requests`)
- **Depends on.** SV-GTL-*, VX-CNS-01 (consent ledger), VX-SCL-03 (99.9%), V9, V12; no gate sale before NFR-32
- **Size.** 9.1 TI over 18 stories; target 6–11 TI (§12.3 gate 6-8 → 8-11 TI with mailroom (SV-MLR); aggregator requests +2-3 TI in R3).
- **Epic DoD.** E2E-SV03..SV06, SV14, SV15 green; O-01..O-16 checklist items for pilot and GA.

#### SV-GTE-01 · Full pass-holder record with worker notice and per-tenant subject · P0 · R2 · L (0.6 TI)
*As a* **property manager**, *I want* complete worker records with trade, optional vendor, verification status and notice attestation, *so that* worker data is held for entry and safety only and can be erased.

- **Gaps:** DLS-G01, DLS-G14, DLS-G15, REG-G03 · **Theme:** SVC-03 · **Contexts:** visitors
- **Depends on:** SV-GTL-02, VX-CNS-01 · **Flag:** `gate` · **Requirement candidates:** VIS-06, BR-VIS-04, BR-VND-10
- AC1 Given a worker, When created, Then the name is sealed under a per-tenant worker subject; the same person at another tenant is a different record with no link (T-V13).
- AC2 Given the notice, When attested, Then language code and time are stored and the worker's rights route through the property.
- AC3 Given erasure, When processed, Then the subject key is shredded; gate events keep ids; audit rows are unchanged (OQ-16).
- AC4 [iso] Given tenant B, When searching by any field, Then A's workers are invisible.
- **Tests:** `BR-VIS-04 (T-V13): no cross-tenant worker linking`; `VIS-06: erasure shreds the subject key`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-GTE-02 · Household links with schedules, property approval and revocation · P0 · R2 · M (0.5 TI)
*As a* **resident**, *I want* one maid linked to my flat and her other flats, each link mine to schedule and revoke, *so that* I control my own help without seeing other households.

- **Gaps:** DLS-G02 · **Theme:** SVC-03 · **Contexts:** visitors
- **Depends on:** SV-GTE-01 · **Flag:** `gate` · **Requirement candidates:** VIS-07
- AC1 Given a worker linked to units A-101 and B-204, When A-101 reads the worker, Then it sees only its own link.
- AC2 Given a property rule 'links need approval', When a household adds a link, Then it is pending until staff approve.
- AC3 [conc] Given the household revokes while a guard checks in, When both commit, Then the check-in after revocation commit reads invalid.
- **Tests:** `VIS-07: household sees only its own link`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-GTE-03 · Pass kinds including vendor visits, technicians, vehicles and caregivers · P0 · R2 · M (0.5 TI)
*As a* **security guard**, *I want* distinct pass kinds (worker, vendor visit, delivery, technician, vehicle and driver, caregiver), *so that* each visitor type follows the right rule.

- **Gaps:** FEL-G14, REG-G04, VBL-G05 · **Theme:** SVC-03 · **Contexts:** visitors
- **Depends on:** SV-GTE-01, SV-VND-04 · **Flag:** `gate` · **Requirement candidates:** VIS-08, BR-VIS-04
- AC1 Given a tutor pass, When shown to the guard, Then no child name appears and no roster is retrievable (T-V21).
- AC2 Given a vendor-visit pass tied to vendor V and unit U, When V's approval is revoked, Then the pass is revoked.
- AC3 Given a home-nurse pass (sensitive category), When shown, Then it reads 'personal visitor' and its retention is 30 days after expiry.
- **Tests:** `BR-VIS-04 (T-V21): no child data on passes`; `VIS-08: pass revoked with vendor approval`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-GTE-04 · Access rules as data (hours, delivery modes, quiet periods) · P0 · R2 · M (0.35 TI)
*As a* **property manager**, *I want* worker hours, delivery modes and quiet periods as configurable rules, *so that* the gate follows our bye-laws and never our dues ledger.

- **Gaps:** DLS-G08, HRS-G07 · **Theme:** SVC-03 · **Contexts:** visitors
- **Depends on:** SV-GTL-05 · **Flag:** `gate` · **Requirement candidates:** VIS-11, BR-VIS-01
- AC1 Given 'workers 06:00-20:00', When a worker checks in at 21:00 IST, Then the guard sees 'outside hours' and may override with a reason code (audited).
- AC2 Given the rule-kind registry, When a new kind is added, Then a domain test proves it cannot reference standing.
- AC3 [clock] Given a quiet period crossing midnight, When evaluated, Then property-timezone boundaries apply.
- **Tests:** `BR-VIS-01: rule registry has no standing predicate`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-GTE-05 · Guard device registration, shift PIN, remote revoke, language packs · P0 · R2 · L (0.6 TI)
*As a* **head of security**, *I want* registered gate devices with a per-guard shift PIN and remote revoke, *so that* every entry is attributable and a lost phone is harmless.

- **Gaps:** DLS-G22 · **Theme:** SVC-03 · **Contexts:** visitors, identity
- **Depends on:** SV-GTL-04, VX-PRT-03 (languages) · **Flag:** `gate` · **Requirement candidates:** VIS-12
- AC1 Given a device credential for Green Meadows, When used on Meadows Club, Then 404 (property RLS from the device).
- AC2 Given a revoked device, When it calls, Then 401 and its cache key is not reissued (T-V04).
- AC3 Given a shared device, When two guards work a shift, Then each gate event records guard id and device id (T-V05).
- AC4 Given Hindi selected, When the guard UI loads, Then all strings come from the language pack.
- **Tests:** `VIS-12 (T-V04): revoked device 401`; `VIS-12 (T-V05): audit carries guard and device`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-GTE-06 · Check-in/out events and attendance · P0 · R2 · L (0.6 TI)
*As a* **resident**, *I want* to see when my help came and left, *so that* I have a record without calling the gate.

- **Gaps:** DLS-G03, VBL-G05 · **Theme:** SVC-03 · **Contexts:** visitors
- **Depends on:** SV-GTE-05 · **Flag:** `gate` · **Requirement candidates:** VIS-13, BR-VIS-06
- AC1 Given a check-in, When posted with client_event_id, Then a repeat post adds nothing (unique).
- AC2 [conc] Given the same pass checked in at two gates at once, When both arrive, Then one check-in event and the second flagged.
- AC3 Given gate_event, When an update or delete is attempted by ps_app, Then permission denied (append-only).
- AC4 [clock] Given 90-day retention, When the sweeper runs, Then partitions older than the period are dropped.
- **Tests:** `BR-VIS-06: gate events append-only`; `VIS-13: concurrent double check-in flagged`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-GTE-07 · Delivery auto-approval rules · P1 · R2 · M (0.4 TI)
*As a* **resident**, *I want* to auto-approve deliveries from chosen platforms during set hours, *so that* riders are not stopped while I am in a meeting.

- **Gaps:** DLS-G04 · **Theme:** SVC-03 · **Contexts:** visitors
- **Depends on:** SV-GTL-03 · **Flag:** `gate` · **Requirement candidates:** VIS-14
- AC1 Given a rule 'platform codes X,Y 09:00-21:00', When a rider declares platform X at 10:00, Then the guard sees auto-approved and an entry is logged with platform code and unit only.
- AC2 [clock] Given delivery logs, When 30 days pass, Then they are deleted.
- **Tests:** `VIS-14: auto-approval within window`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-GTE-08 · Restrictions with due process · P0 · R2 · M (0.35 TI)
*As a* **committee member**, *I want* to restrict a worker's pass with a reason code, review date and appeal, *so that* safety incidents are handled fairly.

- **Gaps:** DLS-G16, REG-G06 · **Theme:** SVC-16 · **Contexts:** visitors
- **Depends on:** SV-GTE-01 · **Flag:** `gate` · **Requirement candidates:** VIS-15, BR-VND-09
- AC1 Given a restriction without review date, When submitted, Then 422.
- AC2 [clock] Given the review date passes, When the job runs, Then staff are reminded to review.
- AC3 Given another property of the same tenant, When it reads the worker, Then the restriction is not shown unless a tenant-wide restriction was approved by a second approver.
- **Tests:** `BR-VND-09: restriction needs review date`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-GTE-09 · Vendor supervisors request passes; property or household approves · P1 · R2 · M (0.3 TI)
*As a* **vendor supervisor**, *I want* to request passes for my riders or cleaners, *so that* my staff can work without each household chasing them.

- **Gaps:** DLS-G13 · **Theme:** SVC-03 · **Contexts:** visitors, identity
- **Depends on:** SV-VND-13, SV-GTE-03 · **Flag:** `gate` · **Requirement candidates:** VIS-16, BR-VIS-07
- AC1 Given a supervisor, When they POST an active pass, Then 403 (T-V11); a request is created pending approval.
- AC2 Given a per-vendor cap of 20 active passes, When the 21st is approved, Then 422 VENDOR_PASS_CAP.
- **Tests:** `BR-VIS-07 (T-V11): supervisor cannot issue`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-GTE-10 · Lock-out authorisation log · P2 · R2 · S (0.15 TI)
*As a* **front-desk guard**, *I want* to record who authorised a locksmith and how identity was checked, *so that* lock-outs are not a route for burglary.

- **Gaps:** HRS-G15 · **Theme:** SVC-03 · **Contexts:** visitors
- **Depends on:** SV-GTE-03 · **Flag:** `gate` · **Requirement candidates:** VIS-17
- AC1 Given a lock-out, When logged, Then authoriser member id, check method code and locksmith pass are recorded; no ID document image.
- **Tests:** `VIS-17: lock-out record has no document image`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-GTE-11 · Offline gate: signed short-lived tokens and idempotent event batch · P1 · R2 · L (1.5 TI)
*As a* **security guard**, *I want* to keep checking passes when the network drops, *so that* the morning peak does not stop at the gate.

- **Gaps:** DLS-G03, DLS-G22 · **Theme:** SVC-03 · **Contexts:** visitors, web (service worker)
- **Depends on:** SV-GTE-06, SV-W0-04 (V9 = yes), ADR draft SV-05 · **Flag:** `gate.offline_queue` · **Requirement candidates:** VIS-18, BR-VIS-06
- AC1 Given Ed25519 per-property keys with kid and short validity, When the device verifies a token offline, Then it checks signature and window only; no PII in the token.
- AC2 Given a queued batch, When posted to /properties/{propertyId}/gate-events:batch with Idempotency-Key, Then the server re-evaluates each event and stamps offline_revoked_late where the pass was revoked.
- AC3 Given the same batch resent online, When processed, Then nothing duplicates (T-V03).
- AC4 Given an event older than the maximum offline age, When received, Then it is flagged, not applied silently.
- **Tests:** `BR-VIS-06 (T-V03): replayed batch changes nothing`; `VIS-18: revoked-late events flagged`
- **DoD:** Not built unless V9 rules offline; otherwise removed.

#### SV-GTE-12 · Worker photo (off by default) · P2 · R2 · M (0.25 TI)
*As a* **property manager**, *I want* an optional worker photo thumbnail for the guard, *so that* the guard can match a face without biometrics.

- **Gaps:** — · **Theme:** SVC-16 · **Contexts:** visitors
- **Depends on:** SV-GTE-01, SV-XCT-02 · **Flag:** `gate.worker_photo` · **Requirement candidates:** VIS-19
- AC1 Given the flag off, When a photo is uploaded, Then 422.
- AC2 Given the flag on, When uploaded, Then EXIF is stripped, no face matching runs, device cache ≤ shift (T-V16).
- **Tests:** `VIS-19 (T-V16): stored image has no EXIF`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-GTE-13 · Tenant-scoped partner connections for aggregators · P2 · R3 · L (0.8 TI)
*As an* **integration engineer**, *I want* per-tenant partner connections with signed, replay-protected webhooks and quotas, *so that* quick-commerce and help platforms can request passes safely.

- **Gaps:** VBL-G17, DLS-G07 · **Theme:** SVC-15 · **Contexts:** integrations (new)
- **Depends on:** VX-INT-01, VX-INT-03, VX-INT-04 · **Flag:** `gate.aggregator_requests` · **Requirement candidates:** INT-07, BR-VIS-05
- AC1 Given /webhooks/partners/{provider}/{tenantId}/{connectionId}, When the HMAC over timestamp and nonce fails, Then 401 and an alert (T-V09).
- AC2 Given a replay inside the window, When received, Then no new request is created.
- AC3 Given a burst over the per-partner quota, When received, Then 429 and other properties are unaffected (T-V10).
- AC4 Given the payload, When stored, Then PII goes only to visitors and the allowlist lint passes.
- **Tests:** `BR-VIS-05 (T-V09): bad signature 401`; `BR-VIS-05 (T-V10): quota per partner`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-GTE-14 · Aggregator pass requests confirmed by the household · P2 · R3 · L (0.6 TI)
*As a* **resident**, *I want* a helper booked on a platform to appear as a pending pass that I confirm, *so that* no platform can open my door on its own.

- **Gaps:** DLS-G07 · **Theme:** SVC-03 · **Contexts:** visitors, integrations
- **Depends on:** SV-GTE-13 · **Flag:** `gate.aggregator_requests` · **Requirement candidates:** VIS-20, BR-VIS-05
- AC1 Given integrations.pass-request.received.v1, When visitors consumes it, Then a pending pre-approval exists until the household confirms or an auto-approval rule allows it.
- AC2 [clock] Given no confirmation by the window start, When the clock passes it, Then the request expires.
- AC3 Given the same partner request id twice, When consumed, Then one pass.
- **Tests:** `BR-VIS-05: unconfirmed request never becomes a pass`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-GTE-15 · Gate and delivery analytics (aggregate only) · P2 · R2 · M (0.3 TI)
*As a* **property manager**, *I want* volumes by hour and gate and attendance trends without per-unit detail, *so that* I plan staffing without profiling households.

- **Gaps:** DLS-G18 · **Theme:** SVC-17 · **Contexts:** reporting
- **Depends on:** SV-GTE-06 · **Flag:** `gate` · **Requirement candidates:** VIS-23
- AC1 Given a visitors.rpt_gate_volume view, When reporting reads it, Then counts are by property, gate and hour only.
- AC2 Given a cohort below the threshold, When queried, Then the cell is suppressed (T-V22).
- AC3 [perm] Given staff, When they ask for per-unit delivery counts, Then no such report exists.
- **Tests:** `VIS-23 (T-V22): small cohorts suppressed`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-GTE-16 · Bulk worker onboarding and migration from an incumbent gate app · P1 · R2 · M (0.4 TI)
*As a* **facility manager**, *I want* to import workers by CSV with notice attestation and print QR cards, *so that* a 1,000-unit society goes live in days.

- **Gaps:** — · **Theme:** SVC-03 · **Contexts:** visitors, worker
- **Depends on:** SV-GTE-01 · **Flag:** `gate` · **Requirement candidates:** VIS-22
- AC1 Given a CSV of 2,000 workers, When previewed, Then invalid rows and Aadhaar-shaped values are listed and nothing is written until accepted.
- AC2 Given the accepted file, When re-imported, Then nothing duplicates (batch hash).
- AC3 Given an incumbent export, When imported, Then each household link requires the household's consent before it is active.
- **Tests:** `VIS-22: import idempotent by batch hash`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-GTE-17 · Gate readiness: paper fallback, backfill and capacity · P0 · R2 · L (0.6 TI)
*As a* **site reliability engineer**, *I want* a tested paper-fallback runbook with backfill and k6 profiles passing, *so that* a gate outage never leaves a society without a safe procedure.

- **Gaps:** — · **Theme:** SVC-03 · **Contexts:** visitors, ops
- **Depends on:** SV-GTE-06, VX-SCL-03 · **Flag:** never flagged (a control) · **Requirement candidates:** VIS-25
- AC1 Given the k6 profile of 2,000 entries an hour with 5/s bursts, When run on staging, Then check-in p95 < 300 ms server-side (NFR-33).
- AC2 Given a paper log after an outage, When backfilled, Then events carry source = paper and observed times and are idempotent.
- AC3 Given a game-day drill at a pilot society, When run, Then outage → paper → backfill completes and is recorded (O-13).
- **Tests:** `NFR-33: 2,000 entries/hour profile`; `VIS-25: backfill idempotent`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-GTE-18 · Worker data-principal requests through the property · P0 · R2 · M (0.3 TI)
*As a* **worker**, *I want* to ask the property for my attendance records or erasure, *so that* my rights under DPDP work even though I am not a user.

- **Gaps:** — · **Theme:** SVC-16 · **Contexts:** visitors
- **Depends on:** SV-GTE-01, SV-XCT-05 · **Flag:** `gate` · **Requirement candidates:** VIS-24
- AC1 Given a request logged by staff, When an export is made, Then it contains only that worker's attendance, is purpose-coded, audited and delivered by signed URL.
- AC2 Given erasure, When executed, Then the key is shredded and the request record is kept 3 years.
- **Tests:** `VIS-24: export purpose-coded and audited`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

---

<a id="sv-mlr"></a>
## SV-MLR — Mailroom and lockers

- **Goal.** Parcel intake, notification, single-use handover codes, proxy collection, ageing, key holding; locker provider events later.
- **Lane / pack.** Lane B (operations) · Managed residential
- **Contexts.** visitors, communications, integrations
- **ADR drafts.** SV-05
- **Flags.** `mailroom` (+ integrations for lockers)
- **Depends on.** SV-GTL-01
- **Size.** 1.6 TI over 6 stories; target 1–2 TI (inside §12.3 gate 6-8 → 8-11 TI).
- **Epic DoD.** E2E-SV06 green; codes absent from every table and log.

#### SV-MLR-01 · Parcel intake · P0 · R2 · M (0.35 TI)
*As a* **front-desk guard**, *I want* to log a parcel with carrier, size, shelf and unit, *so that* parcels are traceable from the moment they arrive.

- **Gaps:** DLS-G05 · **Theme:** SVC-04 · **Contexts:** visitors
- **Depends on:** SV-GTL-01 · **Flag:** `mailroom` · **Requirement candidates:** MLR-01, BR-MLR-01
- AC1 Given an intake, When saved, Then visitors.parcel.received.v1 is in the outbox with ids only.
- AC2 Given intake and handover events, When an update or delete is attempted, Then permission denied (T-V08).
- AC3 [iso] Given a parcel id of another property, When read, Then 404.
- **Tests:** `BR-MLR-01 (T-V08): parcel events immutable`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-MLR-02 · Notify and single-use handover code · P0 · R2 · M (0.4 TI)
*As a* **resident**, *I want* a code to collect my parcel, *so that* only my household can take it.

- **Gaps:** DLS-G05 · **Theme:** SVC-04 · **Contexts:** visitors, communications
- **Depends on:** SV-MLR-01 · **Flag:** `mailroom` · **Requirement candidates:** MLR-02, BR-VIS-03, BR-MLR-01
- AC1 Given intake, When notified, Then a 6-digit code bound to the parcel is sent via SecretMessageCommand and stored hashed only.
- AC2 [conc] Given 10 parallel clients with wrong codes, When run, Then the parcel locks at exactly 5 attempts.
- AC3 [conc] Given two handovers at once with the right code, When run, Then one succeeds and the other gets 409 INVALID_STATE.
- AC4 Given logs, tables and traces, When searched, Then the code never appears.
- **Tests:** `BR-VIS-03: handover code locks after 5 wrong attempts`; `BR-MLR-01: one handover per parcel`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-MLR-03 · Designated household collector · P1 · R2 · S (0.15 TI)
*As a* **resident**, *I want* to let a family member or my maid collect parcels, *so that* parcels do not pile up when I travel.

- **Gaps:** DLS-G05 · **Theme:** SVC-04 · **Contexts:** visitors
- **Depends on:** SV-MLR-02 · **Flag:** `mailroom` · **Requirement candidates:** MLR-03
- AC1 Given a designated collector, When they present the code, Then the handover records the collector's id.
- **Tests:** `MLR-03: proxy recorded`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-MLR-04 · Parcel ageing escalation and return · P1 · R2 · S (0.15 TI)
*As a* **front-desk guard**, *I want* reminders for old parcels and a return-to-carrier step, *so that* the mailroom shelf does not overflow.

- **Gaps:** DLS-G05 · **Theme:** SVC-04 · **Contexts:** visitors, worker
- **Depends on:** SV-MLR-02 · **Flag:** `mailroom` · **Requirement candidates:** MLR-04
- AC1 [clock] Given a parcel 3 days old, When the job runs, Then one reminder; at 7 days staff see 'return due'.
- **Tests:** `MLR-04: ageing on simulated clock`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-MLR-05 · Key holding and lost-and-found custody log · P2 · R2 · S (0.15 TI)
*As a* **front-desk guard**, *I want* a custody log for keys left with us and found items, *so that* custody disputes have a record.

- **Gaps:** — · **Theme:** SVC-04 · **Contexts:** visitors
- **Depends on:** SV-MLR-01 · **Flag:** `mailroom` · **Requirement candidates:** MLR-05
- AC1 Given a key deposited by a household, When released, Then the release needs the household's code and is logged.
- **Tests:** `MLR-05: key release needs code`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-MLR-06 · Locker provider events · P2 · R3 · M (0.4 TI)
*As a* **resident**, *I want* smart-locker deposits and collections to show in my parcel list, *so that* locker parcels and front-desk parcels are in one place.

- **Gaps:** DLS-G06 · **Theme:** SVC-04 · **Contexts:** integrations, visitors
- **Depends on:** SV-GTE-13 · **Flag:** `mailroom` · **Requirement candidates:** MLR-06, INT-07
- AC1 Given a signed locker event, When received, Then a parcel record is created idempotently on the provider event id.
- AC2 Given a locker pass code, When delivered, Then it goes through SecretMessageCommand only.
- **Tests:** `MLR-06: locker event idempotent`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

---

<a id="sv-stf"></a>
## SV-STF — Property's own staff: register and shift attendance

- **Goal.** The property's directly employed staff (not vendors) get a register, passes and shift attendance; payroll stays out of scope (export only).
- **Lane / pack.** Lane B (operations) · Managed residential
- **Contexts.** visitors, identity
- **ADR drafts.** SV-06
- **Flags.** `gate`
- **Depends on.** SV-GTE-05, SV-GTE-06
- **Size.** 0.85 TI over 3 stories; target 0.5–1 TI (part of the managed-residential pack).
- **Epic DoD.** BRD R2 'staff attendance' retagged here.

#### SV-STF-01 · Own-staff register · P1 · R2 · M (0.3 TI)
*As a* **facility manager**, *I want* a register of our watchmen, lift operators, plumbers and gardeners, *so that* staff and vendor workers are distinguished at the gate.

- **Gaps:** — · **Theme:** SVC-03 · **Contexts:** visitors
- **Depends on:** SV-GTE-01 · **Flag:** `gate` · **Requirement candidates:** VIS-21
- AC1 Given a staff member, When registered, Then holder kind = own_staff, optional link to an identity user if they sign in, and no salary data.
- AC2 [iso] Given another tenant, When it lists staff, Then nothing appears.
- **Tests:** `VIS-21: own-staff register`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-STF-02 · Shift roster and attendance by device and guard · P1 · R2 · M (0.4 TI)
*As a* **facility manager**, *I want* shift rosters with attendance from the gate device, *so that* I see who is on duty, including certified lifeguards.

- **Gaps:** — · **Theme:** SVC-03 · **Contexts:** visitors, estate-ops (certificates)
- **Depends on:** SV-STF-01 · **Flag:** `gate` · **Requirement candidates:** VIS-21
- AC1 Given a roster, When staff check in, Then attendance records roster slot, device and guard.
- AC2 Given a lifeguard post requiring a certificate, When the certificate in the register has lapsed, Then the roster shows a warning.
- **Tests:** `VIS-21: attendance against roster`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-STF-03 · Attendance export for payroll (outside PropSquare) · P2 · R2 · S (0.15 TI)
*As an* **accountant**, *I want* a monthly attendance export, *so that* payroll runs in our payroll tool, not here.

- **Gaps:** — · **Theme:** SVC-12 · **Contexts:** visitors
- **Depends on:** SV-STF-02 · **Flag:** `gate` · **Requirement candidates:** VIS-21
- AC1 Given a month, When exported, Then the file has staff ids, days and hours only; it is audited and expires in 7 days.
- **Tests:** `VIS-21: export audited and short-lived`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

---

<a id="sv-vbk"></a>
## SV-VBK — Vendor bookings and concession pack (club)

- **Goal.** Trainers, coaches, stall holders and event vendors book the property's space as vendor bookers under caps that protect residents' prime time; property-run classes; event-vendor panels; interest lists.
- **Lane / pack.** Lane C (bookings and identity) · Club
- **Contexts.** bookings, receivables, communications
- **ADR drafts.** earlier VX-14
- **Flags.** none new (bookings features)
- **Depends on.** VX-BKG-01, VX-BKG-04, VX-BKG-05; SV-VND-04; SV-INC-01 for invoices to vendors
- **Size.** 2.5 TI over 10 stories; target 1–2.5 TI (§12.3 club 1-1.5 → 1.5-2.5 TI (bookings); concession income in SV-INC).
- **Epic DoD.** E2E-SV13 green. Child-facing classes blocked on VX-CNS-02 and counsel.

#### SV-VBK-01 · Vendor booker kind with vendor rate group and eligibility · P0 · R1 · M (0.35 TI)
*As a* **club manager**, *I want* approved trainers to book rooms at a vendor rate where the amenity allows vendors, *so that* trainers stop being faked as members.

- **Gaps:** FEL-G05, VBL-G08 · **Theme:** SVC-10 · **Contexts:** bookings, vendors (published query)
- **Depends on:** VX-BKG-05, SV-VND-04 · **Flag:** none · **Requirement candidates:** BKG-23
- AC1 Given an amenity with eligibility 'vendors allowed' and a vendor rate group, When an approved vendor books, Then booker_kind = vendor and the vendor rate applies; the payee is still the property's collecting entity.
- AC2 Given a vendor without a live approval, When booking, Then 403.
- AC3 [iso] Given a vendor approved only at Meadows Club, When it books at Green Meadows, Then 404.
- **Tests:** `BKG-23: vendor rate applied, payee unchanged`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-VBK-02 · Vendor share caps for prime time · P1 · R1 · M (0.25 TI)
*As a* **club member**, *I want* a cap on how much prime-time inventory vendors can hold, *so that* members still get courts in the evening.

- **Gaps:** FEL-G07 · **Theme:** SVC-10 · **Contexts:** bookings
- **Depends on:** SV-VBK-01 · **Flag:** none · **Requirement candidates:** BKG-24
- AC1 Given a 30% vendor cap on 18:00-21:00, When vendors already hold 30%, Then a further vendor booking → 422 VENDOR_CAP_REACHED.
- AC2 [conc] Given 20 vendor requests at the cap boundary, When run, Then the cap is never exceeded (per-amenity lock).
- **Tests:** `BKG-24: cap holds under concurrency`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-VBK-03 · Stall and bay booking by vendors (multi-resource) · P1 · R1 · M (0.3 TI)
*As an* **association**, *I want* vendors to book haat stalls, car-wash bays or groomer slots, *so that* weekly markets run without spreadsheets.

- **Gaps:** DLS-G11, FEL-G08 · **Theme:** SVC-10 · **Contexts:** bookings
- **Depends on:** VX-BKG-04, SV-VBK-01 · **Flag:** none · **Requirement candidates:** BKG-25
- AC1 Given a stall area with 20 numbered stalls as resources, When a vendor books stall 7 for Sunday, Then stall 7 is exclusive and the others stay free.
- AC2 [conc] Given 50 clients for stall 7, When run, Then one winner (E2E-07 pattern).
- **Tests:** `BKG-25: one winner per stall`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-VBK-04 · Recurring batch series for trainers · P1 · R1 · S (0.15 TI)
*As a* **yoga trainer**, *I want* a weekly room series for a term, *so that* my batch has a fixed room.

- **Gaps:** FEL-G06 · **Theme:** SVC-10 · **Contexts:** bookings
- **Depends on:** VX-BKG-01, SV-VBK-01 · **Flag:** none · **Requirement candidates:** BKG-23
- AC1 Given a 12-week series, When created, Then each occurrence is checked against caps and conflicts and a conflict report lists skipped dates.
- **Tests:** `BKG-23: series respects vendor caps`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-VBK-05 · Room-rental invoice to the vendor · P1 · R2 · S (0.2 TI)
*As an* **accountant**, *I want* trainers' room rent invoiced to the vendor's account, *so that* rent from trainers is tax-invoiced to the right party.

- **Gaps:** — · **Theme:** SVC-06 · **Contexts:** receivables, bookings
- **Depends on:** SV-INC-01, SV-VBK-04 · **Flag:** `vendor_income` · **Requirement candidates:** BIL-39
- AC1 Given a month of vendor bookings, When the run previews, Then one invoice to the vendor account with GSTIN and place of supply.
- AC2 [conc] Given the run is re-run and resumed after a crash, When complete, Then no duplicates and series stay gapless (BR-BIL-01, BR-MNY-05).
- **Tests:** `BR-BIL-01: vendor rent invoiced once per period`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-VBK-06 · Event-vendor panel per amenity, declaration and outside-caterer levy · P1 · R1 · M (0.35 TI)
*As a* **banquet manager**, *I want* a panel of approved caterers and decorators per hall, and a levy when a booker brings an outsider, *so that* events are safe and the property is paid for outside vendors.

- **Gaps:** FEL-G10 · **Theme:** SVC-10 · **Contexts:** bookings, vendors
- **Depends on:** SV-VND-04, SV-VBK-01 · **Flag:** none · **Requirement candidates:** BKG-26
- AC1 Given a hall panel, When a booker declares a panel caterer, Then no levy; a non-panel caterer adds the configured levy line to the booking price.
- AC2 Given the declaration, When stored, Then it names the vendor org only, never the vendor's staff.
- **Tests:** `BKG-26: levy only for non-panel vendors`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-VBK-07 · Property-run class plans (counts only to trainers; children gated) · P2 · R2 · M (0.3 TI)
*As a* **club manager**, *I want* session packs and rosters for property-run classes, *so that* the club sells classes without trainers seeing member lists.

- **Gaps:** FEL-G09, FEL-G15 · **Theme:** SVC-10 · **Contexts:** bookings, residency
- **Depends on:** SV-VBK-04, VX-CNS-02 (for child classes) · **Flag:** none · **Requirement candidates:** BKG-27, BR-VIS-04
- AC1 Given a class, When a trainer views it, Then they see counts and first names of adult participants only.
- AC2 Given a child-facing class, When enrolment is attempted before the consent capability is live, Then 422 CHILD_ENROLMENT_UNAVAILABLE; afterwards only a guardian can enrol (T-V21).
- **Tests:** `BKG-27: trainer sees counts only`; `BR-VIS-04: guardian-only enrolment`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-VBK-08 · Interest-list audiences · P1 · R1 · M (0.25 TI)
*As a* **club manager**, *I want* opt-in interest lists (yoga updates, summer camp), *so that* notices reach interested members without demographic targeting.

- **Gaps:** FEL-G16 · **Theme:** SVC-14 · **Contexts:** communications, residency
- **Depends on:** VX-CNS-01 · **Flag:** none · **Requirement candidates:** COM-21
- AC1 Given an interest list, When a member opts in, Then a consent row for that purpose is recorded; opt-out stops future sends at send time.
- AC2 Given a list, When used as an audience, Then no age or gender filter is available.
- **Tests:** `COM-21: interest list honours opt-out at send time`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-VBK-09 · Fitness-aggregator check-in reconciliation · P2 · R2 · M (0.25 TI)
*As a* **club accountant**, *I want* aggregator visits multiplied by the agreed rate invoiced to the aggregator, *so that* pass-through visits are paid for.

- **Gaps:** FEL-G22 · **Theme:** SVC-07 · **Contexts:** receivables, integrations
- **Depends on:** SV-INC-01 · **Flag:** `vendor_income` · **Requirement candidates:** BIL-46
- AC1 Given an imported visit count for the month, When invoiced, Then one invoice to the aggregator's vendor account = visits × rate, integer paise, rounded half-up per line.
- **Tests:** `BR-MNY-02: aggregator invoice rounding`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-VBK-10 · Zero-tariff civic and camp bookings · P2 · R1 · S (0.1 TI)
*As an* **association secretary**, *I want* to book the hall at zero tariff for a polling station or blood-donation camp, *so that* civic requisitions are recorded without fake prices.

- **Gaps:** — · **Theme:** SVC-10 · **Contexts:** bookings
- **Depends on:** SV-HND-09 · **Flag:** none · **Requirement candidates:** BKG-28
- AC1 Given a civic requisition permit, When the booking is made, Then price is zero and no invoice is drafted.
- AC2 Given a camp booking, When stored, Then it holds no health data of participants.
- **Tests:** `BKG-28: zero tariff creates no invoice`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

---

<a id="sv-inc"></a>
## SV-INC — Property income from vendors and premises (L5)

- **Goal.** The vendor becomes a billable party: licences and concessions (kiosks, laundry, car-wash, canteen, towers, ISP racks), revenue share with minimum guarantee, TDS receivable, GST-threshold monitor, premises commercial income, association vendor fees and recharges. Rides the Receivables lane after the earlier W1-W3a.
- **Lane / pack.** Lane A (Receivables) · Commercial / premises income
- **Contexts.** receivables, leasing (later), property-registry, estate-ops
- **ADR drafts.** earlier VX-05, VX-06, VX-11, VX-12
- **Flags.** `vendor_income` (+ `bil.vendor_party` migration flag)
- **Depends on.** VX-RCV-01..04, VX-RCV-06, VX-TAX-01..03, VX-TAX-05, VX-LSE-01/02, VX-RAT-01; SV-VND-03
- **Size.** 2.9 TI over 12 stories; target 1.5–3 TI (§12.3 commercial 1.5-2.5 → 2-3 TI).
- **Epic DoD.** E2E-SV09 and E2E-SV10 green; nightly reconciliation includes vendor accounts.

#### SV-INC-01 · Vendor as billable party · P0 · R2 · M (0.5 TI)
*As an* **accountant**, *I want* to invoice a vendor organisation, not a fake member, *so that* licence fees reach the right party and resident lists stay clean.

- **Gaps:** VBL-G09, FEL-G02, DLS-G09, REG-G11 · **Theme:** SVC-06 · **Contexts:** receivables
- **Depends on:** VX-RCV-02, SV-VND-03, SV-GRD-07 · **Flag:** `vendor_income`, `bil.vendor_party` · **Requirement candidates:** BIL-39, BR-VND-02
- AC1 Given migration N, When applied, Then billable_account.vendor_id exists with CHECK num_nonnulls(unit_id, member_id, vendor_id) = 1 added NOT VALID then VALIDATEd, and writes stay behind `bil.vendor_party` until every pod runs N.
- AC2 Given a vendor account, When payments allocate, Then lock order is gate → accounts (ascending id) → invoices → number_series (ADR-0015).
- AC3 Given vendor V, When V pays online, Then the gateway credential is the property's collecting entity's; nothing is paid to V (BR-VND-02).
- AC4 [iso] Given tenant B's vendor account, When tenant A reads it, Then 404.
- **Tests:** `BIL-39: one party per account`; `BR-MNY-04: vendor account balance equals ledger`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-INC-02 · B2B recipient snapshot on vendor invoices · P0 · R2 · S (0.15 TI)
*As an* **accountant**, *I want* the vendor's legal name, GSTIN and place of supply printed on its tax invoice, *so that* the vendor can claim input tax credit.

- **Gaps:** VBL-G11 · **Theme:** SVC-06 · **Contexts:** receivables
- **Depends on:** VX-RCV-03, VX-TAX-03, SV-INC-01 · **Flag:** `vendor_income` · **Requirement candidates:** BIL-39
- AC1 Given a vendor in another state, When invoiced, Then IGST applies and the recipient snapshot is frozen at posting (fail-closed guard).
- **Tests:** `BIL-39: recipient snapshot frozen after posting`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-INC-03 · Licence and concession agreements for vendors (non-exclusive telecom by default) · P0 · R2 · M (0.35 TI)
*As a* **property manager**, *I want* licence agreements for kiosks, laundry, car-wash, canteen, towers and ISP racks publishing schedules, *so that* licence fees and escalations bill themselves.

- **Gaps:** DLS-G10, FEL-G04, UTL-G11, UTL-G10 · **Theme:** SVC-07 · **Contexts:** leasing, receivables
- **Depends on:** VX-LSE-01, VX-LSE-02, SV-INC-01 · **Flag:** `vendor_income` · **Requirement candidates:** BIL-40, BR-VND-12
- AC1 Given an agreement with 5% annual escalation, When published, Then Receivables receives effective-dated plan changes; leasing never posts.
- AC2 Given a telecom or ISP licence, When saved, Then exclusive = false unless a committee reason and approval are recorded (V21).
- AC3 [clock] Given renewal 60 days out, When the clock reaches it, Then a renewal alert is requested.
- **Tests:** `BR-VND-12: telecom exclusivity needs committee reason`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-INC-04 · Space inventory for risers, rack units and rooftop zones · P1 · R2 · M (0.25 TI)
*As a* **facility manager**, *I want* riser, rack-unit and rooftop zones as allottable spaces, *so that* I know which provider holds which space and what it pays.

- **Gaps:** UTL-G13 · **Theme:** SVC-07 · **Contexts:** property-registry
- **Depends on:** SV-INC-03 · **Flag:** `vendor_income` · **Requirement candidates:** PRP-19
- AC1 Given a rooftop zone, When allotted to provider P, Then a database constraint allows one active allotment per zone.
- AC2 [conc] Given two allotments of rack U12 at once, When run, Then one commits.
- **Tests:** `PRP-19: one active allotment per space`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-INC-05 · Revenue share and minimum guarantee from immutable declarations · P0 · R2 · M (0.3 TI)
*As a* **club accountant**, *I want* concessionaire turnover declarations to drive invoices for the higher of share and guarantee, *so that* concession income is correct and tamper-evident.

- **Gaps:** FEL-G03, VRT-G16 · **Theme:** SVC-07 · **Contexts:** receivables
- **Depends on:** VX-RAT-01, SV-INC-03 · **Flag:** `vendor_income` · **Requirement candidates:** BIL-40
- AC1 Given a declaration approved by maker-checker, When invoiced, Then amount = max(share × turnover, MG), integer paise.
- AC2 Given a declaration used by a posted invoice, When edited, Then 409 INVALID_STATE (T-V28); corrections are new versions and credit notes.
- **Tests:** `BIL-40 (T-V28): used declaration is immutable`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-INC-06 · TDS receivable on vendor and bank payments · P0 · R2 · S (0.1 TI)
*As an* **accountant**, *I want* TDS deducted by a bank or telco recorded as a TDS receivable, *so that* the invoice settles fully and Form 16A can be tracked.

- **Gaps:** UTL-G12 · **Theme:** SVC-09 · **Contexts:** receivables
- **Depends on:** VX-TAX-05, SV-INC-01 · **Flag:** `vendor_income` · **Requirement candidates:** BIL-39
- AC1 Given an invoice of ₹50,000 and a receipt of ₹45,000 with ₹5,000 TDS, When recorded, Then the invoice is paid and a TDS receivable of ₹5,000 is ledgered; no receipt for the TDS part.
- **Tests:** `BR-MNY-04 (amended): TDS settled in recomputation`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-INC-07 · GST-threshold monitor and mutuality warning · P1 · R2 · S (0.2 TI)
*As an* **association treasurer**, *I want* a running total of vendor and licence income per collecting entity against the GST threshold, *so that* the association knows before it must register.

- **Gaps:** — · **Theme:** SVC-07 · **Contexts:** receivables, reporting
- **Depends on:** SV-INC-01 · **Flag:** `vendor_income` · **Requirement candidates:** BIL-41
- AC1 Given a configured threshold, When rolling 12-month taxable plus exempt turnover crosses 80%, Then the treasurer is alerted.
- AC2 Given L5 income is enabled, When the module is switched on, Then a mutuality warning is shown and acknowledged.
- **Tests:** `BIL-41: alert at configured share of threshold`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-INC-08 · Collecting-entity relationship code; vendor never a collecting entity · P0 · R1 · S (0.2 TI)
*As a* **platform admin**, *I want* every collecting entity to carry a relationship code from a closed list that excludes vendors, *so that* consumer→vendor money can never ride on a property merchant account.

- **Gaps:** UTL-G05 · **Theme:** SVC-07 · **Contexts:** receivables
- **Depends on:** VX-RCV-06, SV-GRD-05 · **Flag:** never flagged (a control) · **Requirement candidates:** BIL-42, BR-VND-06
- AC1 Given a new entity, When created, Then relationship_code ∈ {owner_association, developer_agency, institution, affiliate_counsel_approved}; any other value → 422.
- AC2 Given charge heads for pass-through and maintenance, When routed, Then each goes to its own entity by route (VX-RCV-06).
- AC3 Given the G6 schema test, When run, Then it pins the list.
- **Tests:** `BR-VND-06: vendor relationship refused`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-INC-09 · Premises commercial income: activations, shoots, hoardings · P1 · R2 · M (0.3 TI)
*As an* **association secretary**, *I want* brand activations, film shoots and hoardings priced from a published rate card with committee approval, *so that* the property earns from its space without selling residents' attention.

- **Gaps:** — · **Theme:** SVC-07 · **Contexts:** estate-ops, receivables
- **Depends on:** SV-HND-09, SV-INC-01 · **Flag:** `vendor_income` · **Requirement candidates:** BIL-43, BR-VND-07
- AC1 Given a location_shoot permit, When approved by the committee, Then the fee comes from the published rate card and Receivables drafts the invoice to the agency's vendor account.
- AC2 Given an activation, When configured, Then it cannot target minors and receives no resident data.
- **Tests:** `BR-VND-07: activations receive no resident data`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-INC-10 · Association vendor fees (off by default for domestic workers) · P2 · R2 · S (0.15 TI)
*As an* **association treasurer**, *I want* registration fees for car cleaners or delivery hubs, capped and published, *so that* regular commercial vendors contribute fairly.

- **Gaps:** — · **Theme:** SVC-06 · **Contexts:** receivables, vendors
- **Depends on:** SV-INC-01, SV-W0-02 (state law) · **Flag:** `vendor_income` · **Requirement candidates:** VND-18, BR-VND-11
- AC1 Given category domestic_worker, When a fee is configured, Then 422 unless explicitly enabled with a recorded reason.
- AC2 Given a fee above the configured cap, When saved, Then 422.
- AC3 Given residents, When they view vendor fees, Then the published schedule is visible.
- **Tests:** `BR-VND-11: off by default for domestic workers`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-INC-11 · Festival-committee stall receipting · P2 · R2 · S (0.15 TI)
*As a* **festival committee treasurer**, *I want* stall fees receipted under the association's collecting entity, *so that* festival income is gapless and audited.

- **Gaps:** FEL-G19 · **Theme:** SVC-06 · **Contexts:** receivables, bookings
- **Depends on:** SV-VBK-03, SV-INC-01 · **Flag:** `vendor_income` · **Requirement candidates:** BIL-45
- AC1 Given stall bookings during a festival, When paid, Then receipts come from the association entity's series; donations stay out (80G is F4).
- **Tests:** `BR-MNY-05: festival receipts gapless`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-INC-12 · Recharge of vendor costs to accounts as drafts · P1 · R2 · M (0.25 TI)
*As an* **accountant**, *I want* a vendor bill or ticket marked rechargeable to become a draft invoice to the right accounts, *so that* repair levies and DG pass-through reach residents without double entry.

- **Gaps:** VRT-G15 · **Theme:** SVC-06 · **Contexts:** receivables, vendors, estate-ops
- **Depends on:** SV-PRC-03, VX-MNT-08 · **Flag:** `vendor_income` · **Requirement candidates:** BIL-44, BR-PRC-01
- AC1 Given vendors.bill.recharge-requested.v1, When consumed, Then Receivables drafts invoices keyed by origin; staff post them; the vendor bill itself never enters the ledger.
- AC2 Given the same event twice, When consumed, Then one draft per account.
- **Tests:** `BIL-44: recharge drafted once per origin`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

---

<a id="sv-mtr"></a>
## SV-MTR — Metered utilities and pass-through (BIL-18)

- **Goal.** Meters, readings, CSV import, metered plan lines with tariffs as data, quantity and rate on lines, pure-agent treatment, cost statement and no-profit-no-loss report, common-cost allocation; meal counts; AMR, prepaid and EV adapters later.
- **Lane / pack.** Lane A (Receivables) · Utilities-heavy
- **Contexts.** receivables, integrations
- **ADR drafts.** earlier VX-07, VX-11
- **Flags.** `metering` (+ `metering.adapters`)
- **Depends on.** VX-RCV-04 (schedule re-key at its contract release), VX-RAT-02, VX-TAX-01/02, SV-W0-03 (pure agent), R1-F17 watch
- **Size.** 4.55 TI over 11 stories; target 2.5–7 TI (§12.3 utilities 2.5-3.5 → 3-4.5 TI (+1.5-2.5 adapters)).
- **Epic DoD.** E2E-SV11 green; T-V29 controls tested; draft Electricity Rules 2026 re-checked before design.

#### SV-MTR-01 · Meters with accuracy, calibration and seal attributes · P0 · R2 · M (0.4 TI)
*As a* **facility manager**, *I want* electricity, water and gas sub-meters registered per unit with calibration due dates, *so that* readings come from known, calibrated meters.

- **Gaps:** UTL-G01, UTL-G21 · **Theme:** SVC-08 · **Contexts:** receivables
- **Depends on:** VX-RAT-02 · **Flag:** `metering` · **Requirement candidates:** MTR-01
- AC1 Given a meter, When created, Then kind, unit, multiplier, accuracy class, calibration due date and seal number are stored.
- AC2 [clock] Given calibration due in 30 days, When the job runs, Then an alert is requested.
- **Tests:** `MTR-01: calibration alert on simulated clock`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-MTR-02 · Reading CSV import with preview, idempotency and anomaly holds · P0 · R2 · M (0.5 TI)
*As an* **accountant**, *I want* to import a month's readings with a preview and partial accept, *so that* wrong readings are caught before they bill anyone.

- **Gaps:** UTL-G08 · **Theme:** SVC-08 · **Contexts:** receivables, worker
- **Depends on:** SV-MTR-01 · **Flag:** `metering` · **Requirement candidates:** MTR-02, MTR-03, BR-MTR-02, BR-MTR-03
- AC1 Given a file, When previewed, Then negative consumption, rollbacks and spikes above the threshold are held as exceptions (T-V29).
- AC2 [conc] Given the same file imported twice concurrently, When run, Then one batch (batch hash, unique (meter, period)).
- AC3 Given an accepted batch, When a reading is corrected, Then a superseding reading is appended; the old is never edited.
- AC4 Given maker-checker, When the importer accepts their own batch for billing, Then 422.
- **Tests:** `BR-MTR-03: one accepted reading per meter and period`; `BR-MTR-02 (T-V29): negative consumption held`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-MTR-03 · Metered plan line with tariffs as data and missing-reading policy · P0 · R2 · M (0.5 TI)
*As an* **accountant**, *I want* a metered plan line priced by slab tariffs stored as data, *so that* tariff changes are configuration and each bill is reproducible.

- **Gaps:** UTL-G02 · **Theme:** SVC-08 · **Contexts:** receivables
- **Depends on:** VX-RCV-04 (contract release), SV-MTR-02 · **Flag:** `metering` · **Requirement candidates:** MTR-04
- AC1 Given slabs in milli-paise with a stated rounding point, When a consumption of 312 kWh is priced, Then the line is integer paise, rounded half-up once (BR-MNY-02).
- AC2 Given a missing reading and policy 'estimate from 3-month average', When the run previews, Then the line is marked estimated; policy 'hold' lists an exception.
- AC3 Given the run snapshot, When readings change after preview, Then the posted invoice uses the snapshot.
- **Tests:** `BR-MNY-02: slab pricing rounding`; `MTR-04: missing-reading policy`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-MTR-04 · Quantity, unit, rate and readings on invoice lines · P0 · R2 · M (0.3 TI)
*As a* **resident**, *I want* to see units consumed, rate and opening and closing readings on my bill, *so that* I can check my electricity charge.

- **Gaps:** UTL-G03 · **Theme:** SVC-08 · **Contexts:** receivables, worker (PDF)
- **Depends on:** SV-MTR-03, SV-GRD-07 · **Flag:** `metering` · **Requirement candidates:** MTR-05
- AC1 Given a metered line, When posted, Then quantity_milli, uom_code, unit_rate_milli_paise and reading ids are frozen and printed on the PDF.
- **Tests:** `MTR-05: line shape frozen after posting`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-MTR-05 · Pure-agent per-line tax treatment and property-supplied services · P0 · R2 · S (0.2 TI)
*As an* **accountant**, *I want* pass-through electricity at actual cost marked pure agent and society-run services as charge heads, *so that* GST is right per line.

- **Gaps:** UTL-G04, REG-G13 · **Theme:** SVC-08 · **Contexts:** receivables
- **Depends on:** VX-TAX-01, VX-TAX-02, SV-W0-03 · **Flag:** `metering` · **Requirement candidates:** MTR-06
- AC1 Given a charge head with treatment pure_agent, When invoiced, Then no GST is computed on that line and the document kind follows VX-TAX-02.
- AC2 Given a society-run laundry head, When invoiced, Then it is taxable per its configured treatment.
- **Tests:** `MTR-06: pure-agent line has no GST`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-MTR-06 · Cost statement and no-profit-no-loss report · P0 · R2 · M (0.4 TI)
*As an* **association treasurer**, *I want* to enter the bulk DISCOM bill and diesel costs and see recovery versus cost, *so that* we comply with single-point supply rules.

- **Gaps:** UTL-G06 · **Theme:** SVC-08 · **Contexts:** receivables, reporting
- **Depends on:** SV-MTR-03 · **Flag:** `metering` · **Requirement candidates:** MTR-07, BR-MTR-01
- AC1 Given a cost statement and a posted run, When the report runs, Then billed and cost per period are shown with the difference.
- AC2 Given billed exceeds cost by more than the configured tolerance, When the run is posted, Then posting needs a recorded reason and a second approver.
- **Tests:** `BR-MTR-01: over-recovery needs reason and second approver`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-MTR-07 · Common-cost allocation line · P1 · R2 · M (0.3 TI)
*As an* **accountant**, *I want* common-area or DG cost allocated by area, units or sub-meter share, *so that* shared costs are split by a stated basis.

- **Gaps:** UTL-G07 · **Theme:** SVC-08 · **Contexts:** receivables
- **Depends on:** SV-MTR-06 · **Flag:** `metering` · **Requirement candidates:** MTR-08
- AC1 Given ₹1,00,000 split by area over 3 units, When allocated, Then lines are rounded half-up per line and any paise remainder is assigned by a stated deterministic rule; the sum equals the cost.
- **Tests:** `MTR-08: allocation sums to cost`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-MTR-08 · Consumption-data privacy · P0 · R2 · S (0.15 TI)
*As a* **resident**, *I want* my readings used only for billing and seen only by billing roles, *so that* nobody infers when my flat is empty.

- **Gaps:** UTL-G20 · **Theme:** SVC-16 · **Contexts:** receivables, reporting
- **Depends on:** SV-MTR-02, SV-XCT-01 · **Flag:** never flagged (a control) · **Requirement candidates:** MTR-09
- AC1 Given interval reads, When 13 months old, Then the sweeper aggregates them to periods.
- AC2 [perm] Given FRONT_DESK, When reading per-unit consumption, Then 403.
- AC3 Given a report below the cohort threshold, When queried, Then suppressed (T-V22).
- **Tests:** `MTR-09 (T-V22): small cohorts suppressed`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-MTR-09 · Mess charge from meal counts and rebates as credit notes · P2 · R2 · S (0.2 TI)
*As a* **hostel accountant**, *I want* meal counts imported as numbers and rebates for approved leave as credit notes, *so that* mess billing is fair without recording what anyone ate.

- **Gaps:** FEL-G12, FEL-G11 · **Theme:** SVC-08 · **Contexts:** receivables
- **Depends on:** VX-RAT-04, VX-ADJ-01 · **Flag:** `metering` · **Requirement candidates:** MTR-10
- AC1 Given a count import, When a column with item names is present, Then 400 (counts only).
- AC2 Given approved leave of 6 days, When the rebate rule runs, Then a credit note is drafted with no reason text.
- **Tests:** `MTR-10: counts only`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-MTR-10 · AMR and prepaid-meter adapters (view-only balances) · P2 · R3 · L (1 TI)
*As a* **facility manager**, *I want* readings pulled from AMR systems and prepaid balances shown read-only, *so that* no one types readings by hand.

- **Gaps:** UTL-G09 · **Theme:** SVC-08 · **Contexts:** integrations, receivables
- **Depends on:** SV-GTE-13 (connections), SV-MTR-02 · **Flag:** `metering.adapters` · **Requirement candidates:** MTR-11, BR-MTR-04
- AC1 Given an adapter pull, When readings arrive, Then they enter the same import path (preview, anomaly holds).
- AC2 Given a prepaid meter, When a balance is shown, Then it is read-only; any recharge instruction goes to the provider on the association's own account; PropSquare holds no balance (BR-MTR-04).
- **Tests:** `BR-MTR-04: no prepaid balance held`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-MTR-11 · EV charging session import billed per kWh · P2 · R3 · L (0.6 TI)
*As a* **resident with an EV**, *I want* my charging sessions billed per kWh on my maintenance invoice, *so that* shared chargers are fair.

- **Gaps:** UTL-G16 · **Theme:** SVC-08 · **Contexts:** integrations, receivables
- **Depends on:** SV-MTR-03, SV-HND-09 · **Flag:** `metering.adapters` · **Requirement candidates:** MTR-12
- AC1 Given a CSV or CPO export, When imported, Then sessions map to accounts by charger and RFID mapping; duplicates by session id are ignored.
- AC2 Given a CPO that bills consumers directly, When configured, Then no EV line is billed by the property.
- **Tests:** `MTR-12: session import idempotent`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

---

<a id="sv-prc"></a>
## SV-PRC — Procurement, contracts and payables register (record only)

- **Goal.** The property's own purchases: contracts and AMCs, vendor-bill register, approvals with separation of duties, Tally/Zoho export, quotes and award, three-way match, TDS/RCM flags, principal-employer checklist, capex projects. Recorded and exported, never paid by PropSquare (V6).
- **Lane / pack.** Lane B (operations) · Institution / estate ops
- **Contexts.** vendors (procurement module), estate-ops, visitors (attendance counts)
- **ADR drafts.** SV-03
- **Flags.** `procurement`
- **Depends on.** SV-VND-03, SV-PMT-05 (approval policy), VX-INT-06 (export), V19 (D5)
- **Size.** 4.5 TI over 14 stories; target 3–6 TI (§12.3 institution 3-4 → 4-6 TI).
- **Epic DoD.** E2E-SV12 green; no receivables row and no payment row from any procurement flow.

#### SV-PRC-01 · Procurement module flag and separation-of-duties matrix · P0 · R2 · S (0.2 TI)
*As an* **association treasurer**, *I want* requester, approver and bill passer to be different people, *so that* no one raises, approves and passes their own bill.

- **Gaps:** — · **Theme:** SVC-12 · **Contexts:** vendors
- **Depends on:** SV-VND-01, SV-PMT-05 · **Flag:** `procurement` · **Requirement candidates:** PRC-03, BR-PRC-02
- AC1 Given the SoD matrix as data, When the same user attempts two incompatible steps on one bill, Then 422 SOD_VIOLATION (T-V30); one test per transition.
- **Tests:** `BR-PRC-02 (T-V30): SoD per transition`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-PRC-02 · Contracts and AMCs with rate models as data · P0 · R2 · M (0.5 TI)
*As a* **facility manager**, *I want* AMC and manpower contracts with rate models (lump sum, man-month by role and shift, per visit), *so that* bills can be checked against what we agreed.

- **Gaps:** VRT-G04, VBL-G13 · **Theme:** SVC-12 · **Contexts:** vendors
- **Depends on:** SV-PRC-01 · **Flag:** `procurement` · **Requirement candidates:** PRC-01
- AC1 Given a security contract at ₹X per guard-shift, When saved, Then rate lines are data and SLA rules are jsonb data.
- AC2 [clock] Given renewal in 60 days, When the clock reaches it, Then vendors.contract.renewal-due.v1 is emitted once.
- **Tests:** `PRC-01: renewal event once`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-PRC-03 · Vendor-bill register (recorded, never paid) · P0 · R2 · M (0.5 TI)
*As an* **accountant**, *I want* vendor bills captured with recorded amounts and a recorded paid date from our bank, *so that* the committee sees what we owe and paid without PropSquare moving money.

- **Gaps:** VBL-G13, REG-G14 · **Theme:** SVC-12 · **Contexts:** vendors
- **Depends on:** SV-PRC-02 · **Flag:** `procurement` · **Requirement candidates:** PRC-02, BR-PRC-01
- AC1 Given a bill, When saved, Then amounts are recorded_*_minor; the vendor's bill number is a display field, never a key; no number_series row is used.
- AC2 Given recorded_paid_at and external_ref, When entered, Then no receivables or payment row exists (integration test).
- AC3 [iso] Given tenant B, When it lists bills, Then A's are invisible.
- **Tests:** `BR-PRC-01: bill flow writes nothing in receivables`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-PRC-04 · Bill approvals with thresholds and quorum · P0 · R2 · S (0.2 TI)
*As a* **committee member**, *I want* bills above a threshold approved by the committee quorum, *so that* large spends are collectively decided.

- **Gaps:** — · **Theme:** SVC-12 · **Contexts:** vendors
- **Depends on:** SV-PRC-03 · **Flag:** `procurement` · **Requirement candidates:** PRC-03, BR-PRC-02
- AC1 Given a threshold of ₹50,000 and quorum 2, When one approval is recorded, Then the bill stays pending; at 2 it is approved and vendors.bill.approved.v1 is emitted.
- AC2 [conc] Given two approvers at once, When both commit, Then the vote count is exact (no lost update).
- **Tests:** `BR-PRC-02: quorum counted exactly`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-PRC-05 · Tally and Zoho export of purchase vouchers and vendor masters · P0 · R2 · M (0.35 TI)
*As an* **accountant**, *I want* approved bills exported to Tally or Zoho Books, *so that* the books of account stay in our accounting system.

- **Gaps:** VRT-G10, REG-G14 · **Theme:** SVC-12 · **Contexts:** vendors, worker
- **Depends on:** VX-INT-06, SV-PRC-04 · **Flag:** `procurement` · **Requirement candidates:** PRC-04
- AC1 Given approved bills, When exported, Then the file is idempotent by content hash (export_batch) and audited; the signed URL expires in 7 days.
- AC2 Given sealed bank details, When exported, Then they appear only in the export file, never in any API response.
- **Tests:** `PRC-04: export idempotent`; `PRC-13: bank details never returned`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-PRC-06 · Purchase request, quotes, award with interest declarations · P1 · R2 · M (0.5 TI)
*As an* **association member**, *I want* major purchases to need minimum quotes and published selection, with interests declared, *so that* vendor choice is transparent and protects the committee.

- **Gaps:** VRT-G05, REG-G15 · **Theme:** SVC-12 · **Contexts:** vendors
- **Depends on:** SV-PRC-04 · **Flag:** `procurement` · **Requirement candidates:** PRC-05, BR-PRC-02, BR-PRC-03
- AC1 Given a threshold requiring 3 quotes, When an award is attempted with 2, Then 422 (BR-PRC-03).
- AC2 Given a member who declared an interest in a quoting vendor, When they vote, Then 422 CONFLICTED_APPROVER.
- AC3 Given an award, When published, Then residents see vendor, amount and reason.
- **Tests:** `BR-PRC-03: minimum quotes`; `BR-PRC-02: conflicted voter refused`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-PRC-07 · Three-way match (contract or PO, attendance or work orders, bill) · P1 · R2 · M (0.4 TI)
*As an* **accountant**, *I want* a manpower bill matched to the contract rate and the attendance recorded at the gate, *so that* we pay for guards who actually came.

- **Gaps:** VRT-G08 · **Theme:** SVC-12 · **Contexts:** vendors, visitors (published query), estate-ops (published query)
- **Depends on:** SV-PRC-02, SV-PRC-10 · **Flag:** `procurement` · **Requirement candidates:** PRC-06
- AC1 Given a bill for 60 guard-shifts, When visitors.attendanceCounts returns 57, Then match_state = variance with the difference shown; approval needs a reason.
- AC2 Given published queries fail, When matching, Then match_state = pending and the bill cannot be passed.
- **Tests:** `PRC-06: variance needs reason`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-PRC-08 · TDS section and RCM flags on vendor bills · P1 · R2 · S (0.2 TI)
*As an* **accountant**, *I want* TDS section code, rate and RCM flag recorded per bill, *so that* the export carries the tax facts our CA needs.

- **Gaps:** VRT-G09 · **Theme:** SVC-12 · **Contexts:** vendors
- **Depends on:** SV-PRC-03, SV-W0-03 · **Flag:** `procurement` · **Requirement candidates:** PRC-07
- AC1 Given a security agency not a body corporate, When a bill is captured, Then RCM is suggested from the vendor's constitution code and the user confirms.
- AC2 Given TDS codes, When stored, Then they are data (s.393 table rows), not enums.
- **Tests:** `PRC-07: RCM suggested from constitution`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-PRC-09 · Principal-employer monthly checklist per contractor · P1 · R2 · M (0.35 TI)
*As an* **estate officer**, *I want* a monthly checklist of wage proof and EPF/ESI challans per contractor, *so that* the property limits its principal-employer liability.

- **Gaps:** VRT-G11 · **Theme:** SVC-12 · **Contexts:** vendors
- **Depends on:** SV-PRC-02, SV-XCT-02 · **Flag:** `procurement` · **Requirement candidates:** PRC-08
- AC1 Given a contractor, When the month closes, Then the checklist lists required evidence items; missing items block bill passing if the setting says so.
- AC2 Given a per-worker UAN list upload, When attempted, Then refused (aggregate challans only).
- **Tests:** `PRC-08: aggregate evidence only`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-PRC-10 · Contract-staff deployment and attendance import · P1 · R3 · M (0.4 TI)
*As an* **estate officer**, *I want* agency deployment per post and shift imported by CSV or API, *so that* attendance from the agency's own system counts in matching.

- **Gaps:** VRT-G07 · **Theme:** SVC-12 · **Contexts:** vendors, integrations
- **Depends on:** SV-PRC-02 · **Flag:** `procurement` · **Requirement candidates:** PRC-09
- AC1 Given an import, When accepted, Then deployments record post, shift and counts; worker names are not required.
- AC2 Given the same import twice, When run, Then idempotent.
- **Tests:** `PRC-09: deployment import idempotent`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-PRC-11 · Capex projects with general-body approval and special-levy draft · P1 · R2 · M (0.35 TI)
*As an* **association secretary**, *I want* lift modernisation or repainting run as a project with quotes, general-body approval and a levy, *so that* capital works are approved and funded transparently.

- **Gaps:** — · **Theme:** SVC-12 · **Contexts:** vendors, receivables (via outbox)
- **Depends on:** SV-PRC-06 · **Flag:** `procurement` · **Requirement candidates:** PRC-10
- AC1 Given a project with a recorded general-body resolution reference, When a levy is requested, Then Receivables drafts a one-off levy run by origin key; staff post it.
- AC2 Given no resolution, When a levy is requested, Then 422.
- **Tests:** `PRC-10: levy needs resolution`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-PRC-12 · Mess per-head counts feeding caterer bill verification · P2 · R2 · S (0.15 TI)
*As a* **hostel warden**, *I want* caterer bills checked against daily head counts, *so that* we pay for meals actually served.

- **Gaps:** VRT-G19 · **Theme:** SVC-12 · **Contexts:** vendors
- **Depends on:** SV-PRC-07, SV-MTR-09 · **Flag:** `procurement` · **Requirement candidates:** PRC-11
- AC1 Given counts for the month, When the caterer bill is matched, Then variance is shown per day.
- **Tests:** `PRC-11: count variance per day`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-PRC-13 · Payee bank details sealed, export only · P1 · R2 · S (0.1 TI)
*As an* **accountant**, *I want* vendor bank details stored encrypted and write-only, *so that* bank details cannot be read or changed silently.

- **Gaps:** — · **Theme:** SVC-12 · **Contexts:** vendors
- **Depends on:** SV-PRC-03 · **Flag:** `procurement` · **Requirement candidates:** PRC-13
- AC1 Given bank details, When saved, Then they are envelope-encrypted and never returned; a change notifies the previous vendor contact and is audited.
- **Tests:** `PRC-13: bank details never returned`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-PRC-14 · Inward e-invoice QR verification · P2 · R3 · M (0.3 TI)
*As an* **accountant**, *I want* the signed QR on a vendor's e-invoice verified offline, *so that* fake invoices are caught.

- **Gaps:** VRT-G22 · **Theme:** SVC-12 · **Contexts:** vendors
- **Depends on:** SV-PRC-03 · **Flag:** `procurement` · **Requirement candidates:** PRC-12
- AC1 Given a QR image, When verified with the published public key, Then GSTIN, IRN, date and total are compared with the captured bill; mismatch is flagged. IRN status look-up is an F4 adapter, not built here.
- **Tests:** `PRC-12: QR mismatch flagged`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

---

<a id="sv-eop"></a>
## SV-EOP — Work orders, PPM and statutory registers (estate ops)

- **Goal.** Tickets with reclassification, work orders to vendor technicians, PPM for AMCs, the statutory register, waste and BMW logs, school transport compliance, connectivity evidence, service drives, scorecards. Supersedes the facility-only parts of the earlier VX-MNT and VX-CMP stories where they overlap.
- **Lane / pack.** Lane B (operations) · Institution / estate ops
- **Contexts.** estate-ops, visitors, reporting
- **ADR drafts.** SV-03, earlier VX-15
- **Flags.** `procurement` (work orders) and `permits` (register shares estate-ops)
- **Depends on.** VX-MNT-01/03/04/05, VX-CMP-01/02/05, SV-VND-04, SV-GTE-03
- **Size.** 3.75 TI over 11 stories; target 3–4 TI (§12.3 work orders and PPM +3-4 TI).
- **Epic DoD.** Scorecards visible to the association; no per-person performance data.

#### SV-EOP-01 · Ticket reclassification unit ↔ common ↔ neighbour with who-pays · P1 · R2 · M (0.5 TI)
*As a* **facility manager**, *I want* to reclassify a leak from a flat to common area or a neighbour and record who pays, *so that* cost disputes have a record.

- **Gaps:** HRS-G09 · **Theme:** SVC-11 · **Contexts:** estate-ops
- **Depends on:** VX-MNT-01 · **Flag:** `procurement` · **Requirement candidates:** MNT-11
- AC1 Given a ticket, When reclassified, Then the change records from/to scope, payer code and reason; history is kept.
- AC2 Given payer = neighbour unit, When a recharge is requested, Then estate-ops.ticket.recharge-requested.v1 is emitted and Receivables drafts (SV-INC-12).
- **Tests:** `MNT-11: reclassification history kept`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-EOP-02 · Work orders to vendor technicians with check-in, photos and checklists · P1 · R3 · L (0.7 TI)
*As a* **vendor technician**, *I want* work orders assigned to me with a pass, a checklist and photo evidence, *so that* the property sees the job done and I am paid on proof.

- **Gaps:** VBL-G07, VRT-G06 · **Theme:** SVC-11 · **Contexts:** estate-ops, visitors, identity
- **Depends on:** VX-MNT-03, SV-VND-13, SV-GTE-03 · **Flag:** `procurement` · **Requirement candidates:** MNT-12
- AC1 Given a work order, When assigned to vendor V, Then a technician pass is requested in visitors keyed by work order id.
- AC2 Given completion, When the technician submits, Then checklist codes and photos (scanned) are stored and estate-ops.work-order.completed.v1 is emitted with ids only.
- AC3 Given a completion note, When saved, Then it carries no amount (no reported payment to the vendor, option a′).
- AC4 [iso] Given a technician with grants in two tenants, When listing work orders in B, Then A's are invisible.
- **Tests:** `MNT-12: completion note has no amount`; `NFR-08: multi-tenant technician`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-EOP-03 · PPM schedules for vendor AMCs (incl. tank, duct, solar cleaning) · P1 · R3 · M (0.4 TI)
*As a* **facility manager**, *I want* preventive schedules that create work orders for AMC vendors, *so that* statutory and safety cleaning is never missed.

- **Gaps:** VRT-G06 · **Theme:** SVC-11 · **Contexts:** estate-ops
- **Depends on:** VX-MNT-05, SV-EOP-02, SV-PRC-02 · **Flag:** `procurement` · **Requirement candidates:** MNT-13
- AC1 [clock] Given a quarterly tank-cleaning schedule, When the date arrives in the property timezone, Then one work order is created for the contracted vendor; re-runs create none.
- **Tests:** `MNT-13: PPM creates one work order per occurrence`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-EOP-04 · Owner-side statutory register linked to vendors and assets · P1 · R2 · M (0.4 TI)
*As an* **estate officer**, *I want* fire NOC, lift licence, CTO and insurance in one register with the responsible vendor, *so that* expiry and renewal ownership are clear.

- **Gaps:** VRT-G03 · **Theme:** SVC-13 · **Contexts:** estate-ops
- **Depends on:** VX-CMP-01, VX-CMP-02 · **Flag:** `permits` · **Requirement candidates:** CMP-08
- AC1 Given a register item with subject_kind vendor, When the vendor's approval is revoked, Then the item shows 'responsible vendor missing'.
- AC2 [clock] Given expiry, When reminders run, Then offsets follow the earlier CMP-02 defaults.
- **Tests:** `CMP-08: register item links a vendor`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-EOP-05 · Waste and recycling (SWM) log · P2 · R2 · M (0.25 TI)
*As a* **facility manager**, *I want* daily wet, dry and sanitary quantities and vendor pickups, *so that* bulk-generator obligations are evidenced.

- **Gaps:** DLS-G17 · **Theme:** SVC-13 · **Contexts:** estate-ops
- **Depends on:** SV-EOP-04 · **Flag:** `permits` · **Requirement candidates:** CMP-09
- AC1 Given a log entry, When saved, Then quantities by category code in integer grams; no personal data.
- AC2 Given a month, When summarised, Then totals per category and vendor pickups.
- **Tests:** `CMP-09: integer quantities`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-EOP-06 · BMW manifest log with CBWTF agreement link · P2 · R3 · M (0.25 TI)
*As a* **hospital estate officer**, *I want* bio-medical waste handovers logged by colour category with manifest references, *so that* BMW Rules compliance is evidenced without patient data.

- **Gaps:** VRT-G17 · **Theme:** SVC-13 · **Contexts:** estate-ops
- **Depends on:** VX-CMP-05, SV-EOP-04 · **Flag:** `permits` · **Requirement candidates:** CMP-05
- AC1 Given a handover, When logged, Then category code, weight, barcode reference and vendor; any free-text field is refused (BR-SCP-01 earlier draft).
- **Tests:** `BR-SCP-01: BMW log has no free text`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-EOP-07 · School transport contractor compliance · P2 · R3 · M (0.3 TI)
*As a* **school estate officer**, *I want* vehicle fitness, permits and driver verification status per contractor, *so that* transport safety is evidenced without tracking children.

- **Gaps:** VRT-G18 · **Theme:** SVC-13 · **Contexts:** estate-ops, vendors
- **Depends on:** SV-EOP-04, SV-VND-12 · **Flag:** `permits` · **Requirement candidates:** CMP-10
- AC1 Given a vehicle, When its fitness certificate lapses, Then the item is flagged; driver verification is status only.
- AC2 Given any request for child pickup tracking, When designed, Then it is out of scope (no child tracking).
- **Tests:** `CMP-10: lapse flagged`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-EOP-08 · Connectivity-rating evidence pack · P2 · R2 · S (0.2 TI)
*As a* **facility manager**, *I want* provider presence and infrastructure inventory compiled for a TRAI connectivity rating, *so that* the property can apply for a rating easily.

- **Gaps:** UTL-G18 · **Theme:** SVC-13 · **Contexts:** estate-ops, property-registry
- **Depends on:** SV-INC-04 · **Flag:** `permits` · **Requirement candidates:** CMP-11
- AC1 Given providers with licences and allotted spaces, When the pack is generated, Then it lists providers, spaces and uploaded survey documents.
- **Tests:** `CMP-11: pack lists providers and spaces`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-EOP-09 · Society-wide service drive billed per unit with opt-in · P2 · R2 · M (0.25 TI)
*As an* **association secretary**, *I want* a pest-control drive with notice, opt-in and a per-unit charge, *so that* drives are organised and billed fairly.

- **Gaps:** HRS-G14 · **Theme:** SVC-11 · **Contexts:** estate-ops, receivables (via outbox), communications
- **Depends on:** SV-EOP-02 · **Flag:** `procurement` · **Requirement candidates:** BIL-47
- AC1 Given a drive, When residents opt in by the deadline, Then only opted-in units get a draft charge via outbox (origin key per unit).
- AC2 [clock] Given the deadline passes, When late opt-in is attempted, Then 409 INVALID_STATE.
- **Tests:** `BIL-47: only opted-in units charged`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-EOP-10 · Vendor scorecards and rpt_* views visible to the association · P1 · R2 · M (0.35 TI)
*As an* **association member**, *I want* vendor scorecards on SLA, attendance, complaints and document lapses, *so that* the association can judge vendors, including the management company's own.

- **Gaps:** VRT-G14 · **Theme:** SVC-17 · **Contexts:** reporting, vendors, estate-ops
- **Depends on:** SV-EOP-02, SV-PRC-07 · **Flag:** `procurement` · **Requirement candidates:** RPT-14, BR-VND-04
- AC1 Given vendors.rpt_vendor_scorecard and estate_ops.rpt_work_order_sla, When reporting reads them, Then it reads versioned views only, on the replica.
- AC2 Given a related-party vendor, When the scorecard is shown, Then association roles can see it (BR-VND-04).
- **Tests:** `BR-VND-04: association sees related-party scorecards`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-EOP-11 · Rechargeable ticket to Receivables draft · P1 · R2 · S (0.15 TI)
*As an* **accountant**, *I want* a rechargeable repair to become a draft invoice to the responsible account, *so that* damage costs are recovered through the ledger.

- **Gaps:** — · **Theme:** SVC-11 · **Contexts:** estate-ops, receivables
- **Depends on:** VX-MNT-08, SV-EOP-01 · **Flag:** `procurement` · **Requirement candidates:** BIL-44
- AC1 Given the recharge event twice, When consumed, Then one draft per origin key.
- **Tests:** `BIL-44: recharge idempotent`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

---

<a id="sv-cms"></a>
## SV-CMS — Communications for the vendor layer

- **Goal.** Promotional category with its own consent purpose, the vendor-content policy, organisation recipients, outage notices by structure node, and a dark-pattern self-audit.
- **Lane / pack.** Cross-cutting · Cross-cutting
- **Contexts.** communications, residency
- **ADR drafts.** earlier VX-04
- **Flags.** none (communications features)
- **Depends on.** VX-CNS-01, VX-CNS-03
- **Size.** 1 TI over 5 stories; target 0.5–1.5 TI (not separately sized in R3 §5.2; lands inside the club and utilities packs).
- **Epic DoD.** BR-COM-01 amended (earlier draft A-9) is honoured at send time.

#### SV-CMS-01 · Promotional category with a separate consent purpose and quota · P0 · R2 · M (0.35 TI)
*As a* **resident**, *I want* promotions to reach me only if I opted in to promotions separately, *so that* property notices never become advertising.

- **Gaps:** REG-G08, VBL-G14 · **Theme:** SVC-14 · **Contexts:** communications, residency
- **Depends on:** VX-CNS-01, VX-CNS-03 · **Flag:** none · **Requirement candidates:** COM-18, BR-VND-13
- AC1 Given category promotional, When sent, Then the send-time check requires a consent row for purpose promotional; transactional consent does not count.
- AC2 Given a per-property promotional quota, When exceeded, Then further sends are refused 422.
- AC3 Given an announcement flagged sponsored, When rendered, Then a 'sponsored' label is shown.
- **Tests:** `BR-VND-13: promotional needs its own consent`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-CMS-02 · Vendor-content policy and blocked categories · P0 · R2 · S (0.2 TI)
*As a* **compliance counsel**, *I want* only property-authored notices, a sponsored flag and blocked categories (financial products, junk food to schools), *so that* the property is not a channel for solicitation.

- **Gaps:** FEL-G17 · **Theme:** SVC-14 · **Contexts:** communications
- **Depends on:** SV-CMS-01 · **Flag:** none · **Requirement candidates:** COM-19, BR-VND-13
- AC1 [perm] Given a vendor user, When it creates an announcement, Then 403.
- AC2 Given a notice tagged with a blocked category, When scheduled, Then 422 CONTENT_CATEGORY_BLOCKED.
- **Tests:** `BR-VND-13: vendors cannot author notices`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-CMS-03 · Organisation recipient kind · P1 · R2 · S (0.2 TI)
*As a* **facility manager**, *I want* to send a notice to a vendor organisation, *so that* vendors receive compliance reminders even when staff change.

- **Gaps:** VBL-G15 · **Theme:** SVC-14 · **Contexts:** communications, vendors
- **Depends on:** SV-VND-03 · **Flag:** none · **Requirement candidates:** COM-20
- AC1 Given recipient kind organisation with vendor id, When sent, Then it reaches the vendor's registered business contact; no resident data is included.
- **Tests:** `COM-20: organisation recipient`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-CMS-04 · Outage and shutdown notices by structure node, provider-authored and moderated · P1 · R2 · S (0.2 TI)
*As a* **resident**, *I want* a water or power shutdown notice for my tower only, *so that* I am not spammed about other towers.

- **Gaps:** UTL-G17 · **Theme:** SVC-14 · **Contexts:** communications, property-registry
- **Depends on:** SV-VND-03 · **Flag:** none · **Requirement candidates:** COM-22
- AC1 Given a provider draft, When staff approve it, Then it goes to units under the chosen node; unapproved drafts are never sent.
- **Tests:** `COM-22: provider drafts need staff approval`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-CMS-05 · Dark-pattern self-audit in the release checklist · P1 · R2 · S (0.05 TI)
*As a* **product lead**, *I want* a dark-pattern checklist run on consent screens, directory and any featured element, *so that* we stay within the 2023 guidelines.

- **Gaps:** REG-G10 · **Theme:** SVC-16 · **Contexts:** web, docs
- **Depends on:** none · **Flag:** none · **Requirement candidates:** ADM-13
- AC1 Given a release touching consent or directory screens, When the checklist runs, Then each item is recorded pass/fail and a fail blocks release.
- **Tests:** `ADM-13: checklist recorded`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

---

<a id="sv-xct"></a>
## SV-XCT — Cross-cutting: retention, documents, redaction, exports, ratings

- **Goal.** Platform capabilities the vendor layer needs: retention sweeper with worker subjects, document pipeline with AV, log redaction and PII allowlist, purpose-coded exports, ratings when ruled, context scaffolding.
- **Lane / pack.** Cross-cutting · Cross-cutting
- **Contexts.** platform, all new contexts
- **ADR drafts.** SV-06
- **Flags.** never flagged except ratings
- **Depends on.** VX-CNS-04 (retention sweeper), approved download for the AV engine
- **Size.** 4.1 TI over 6 stories; target 3–5 TI (§12.3 cross-cutting 3-5 TI).
- **Epic DoD.** Controls are never behind flags (R3 §5.6).

#### SV-XCT-01 · Retention sweeper with vendor and worker data classes · P0 · R2 · L (1 TI)
*As a* **DPO**, *I want* each vendor and worker data class swept on its own period with legal hold respected, *so that* personal data is not kept longer than needed.

- **Gaps:** DLS-G15 · **Theme:** SVC-16 · **Contexts:** platform, vendors, visitors, estate-ops
- **Depends on:** VX-CNS-04 · **Flag:** never flagged (a control) · **Requirement candidates:** ADM-10, NFR-40
- AC1 Given the R3 §4 classes as platform seeds, When the sweeper runs on the simulated clock, Then gate events older than 90 days are dropped by partition, delivery logs after 30 days, worker records 90 days after the last link ends (key shredded, ids kept).
- AC2 Given a legal hold on a property, When the sweeper runs, Then nothing under hold is touched.
- AC3 [iso] Given ps_system fan-out, When it runs, Then each job opens its tenant's context; one isolation test per path.
- AC4 Given financial records, When swept, Then they are never deleted (NN 6); only names are shredded.
- **Tests:** `ADM-10: worker de-link + 90 days shreds`; `NFR-08: sweeper isolation`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-XCT-02 · Document pipeline: quarantine, AV scan, type allowlist, EXIF strip · P0 · R2 · L (0.8 TI)
*As a* **security engineer**, *I want* every upload quarantined and scanned before anyone can download it, *so that* malicious files never reach staff devices.

- **Gaps:** — · **Theme:** SVC-16 · **Contexts:** platform (infrastructure/platform)
- **Depends on:** approved download (AV engine) · **Flag:** never flagged (a control) · **Requirement candidates:** ADM-11, NFR-43
- AC1 Given an EICAR-style test file, When uploaded, Then status rejected and no signed URL is issued (T-V14).
- AC2 Given an SVG or HTML file, When uploaded, Then refused by MIME allowlist plus magic bytes.
- AC3 Given a JPEG with GPS EXIF, When released, Then the stored object has no EXIF.
- AC4 Given downloads, When served, Then Content-Disposition is attachment and URLs are short-lived.
- **Tests:** `ADM-11 (T-V14): AV test file rejected`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-XCT-03 · Log redaction and PII allowlist extension · P0 · R2 · M (0.35 TI)
*As a* **security engineer**, *I want* pass tokens, handover codes, worker names and photos redacted everywhere, *so that* secrets and worker PII never leak to logs, traces or Sentry.

- **Gaps:** — · **Theme:** SVC-16 · **Contexts:** platform, contracts
- **Depends on:** SV-GTL-01, SV-VND-01 · **Flag:** never flagged (a control) · **Requirement candidates:** NFR-41, BR-VIS-03
- AC1 Given a redaction test per new context, When a log line includes a token, code, worker name or mobile, Then the emitted line is redacted (T-V24).
- AC2 Given event and webhook schemas of vendors, visitors and integrations, When the allowlist lint runs, Then any field outside the allowlist (which gains *Qty and *Units) fails.
- **Tests:** `BR-VIS-03 (T-V24): codes redacted`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-XCT-04 · Ratings: private feedback by default, public business ratings after the SOP · P2 · R3 · L (1.5 TI)
*As a* **resident**, *I want* to give private feedback after a recorded visit, *so that* the property learns about vendors without public shaming of individuals.

- **Gaps:** HRS-G13, REG-G05, VBL-G16 · **Theme:** SVC-16 · **Contexts:** vendors, visitors
- **Depends on:** SV-GTE-06, SV-W0-04 (V8) · **Flag:** `vendors.ratings` · **Requirement candidates:** VND-16, VND-17, BR-VND-08
- AC1 Given no recorded visit, When a rating is submitted, Then 422 (T-V17).
- AC2 Given a second rating for the same visit, When submitted, Then 409.
- AC3 Given a vendor read, When it fetches feedback, Then the reviewer is omitted.
- AC4 Given an individual (non-business) vendor, When public display is requested, Then it is refused; public ratings only for business vendors after the moderation SOP, with right of reply.
- **Tests:** `BR-VND-08 (T-V17): rating needs a visit`; `BR-VND-08: individuals never rated publicly`
- **DoD:** Deferred until V8 is ruled and the moderation SOP exists.

#### SV-XCT-05 · Purpose-coded exports of worker and gate data · P0 · R2 · M (0.3 TI)
*As a* **DPO**, *I want* exports of worker and gate data only with permission, purpose code and audit, *so that* bulk worker data cannot leave casually.

- **Gaps:** — · **Theme:** SVC-16 · **Contexts:** platform, visitors, vendors
- **Depends on:** SV-GTE-01 · **Flag:** never flagged (a control) · **Requirement candidates:** ADM-12
- AC1 Given no export permission, When an export is requested, Then 403 (T-V26).
- AC2 Given an export, When produced, Then an audit row with purpose code exists, rows are capped and the URL is short-lived.
- **Tests:** `ADM-12 (T-V26): export without permission 403`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

#### SV-XCT-06 · Context scaffolding generator · P2 · R1 · S (0.15 TI)
*As an* **architect**, *I want* a generator for schema, RLS, outbox/inbox, public.ts and isolation discovery, *so that* each new context costs about 0.5 TI less.

- **Gaps:** — · **Theme:** SVC-18 · **Contexts:** tools
- **Depends on:** none · **Flag:** none · **Requirement candidates:** —
- AC1 Given the generator, When run for a new context, Then arch:check, isolation and migration lint pass with no manual edits.
- **Tests:** `(tooling) generated context passes arch:check`
- **DoD:** CLAUDE.md §16: ID-named tests incl. permission and isolation; OpenAPI with examples; audit on writes; outbox where another context reacts; UI 360/1280 px, strings externalised; changelog with the approved ID.

---

<a id="coverage"></a>
## Appendix A — Gap coverage (all 144 gaps in 02-capability-gap-matrix.csv)

**Result:** 131 gaps covered by at least one story; 13 gaps without a story, each with a recorded disposition (8 rejected, 5 deferred). VBL-G10 is both rejected as a money flow and enforced by a guard story. No gap is unplaced.

| Theme | Gap | Verdict (matrix) | Stories | Disposition |
|---|---|---|---|---|
| SVC-01 | DLS-G12 | F3 (`visitors` or `maintenance` vendor directory) | SV-VND-04, SV-VND-10 | covered |
| SVC-01 | DLS-G14 | F3 + F4 | SV-VND-12, SV-GTE-01 | covered |
| SVC-01 | FEL-G01 | F3 | SV-VND-03 | covered |
| SVC-01 | FEL-G18 | F3 | SV-VND-10 | covered |
| SVC-01 | HRS-G08 | F3 `maintenance` | SV-VND-04, SV-VND-05 | covered |
| SVC-01 | REG-G01 | F3 (new aggregate; likely a `vendors`/estate-operations cont | SV-VND-03, SV-VND-09 | covered |
| SVC-01 | REG-G02 | F1 (data) on top of G01 | SV-VND-02 | covered |
| SVC-01 | UTL-G10 | F3 | SV-VND-03, SV-VND-10, SV-INC-03 | covered |
| SVC-01 | VBL-G01 | F3 | SV-VND-01, SV-VND-03 | covered |
| SVC-01 | VBL-G06 | F3 | SV-VND-06 | covered |
| SVC-01 | VRT-G01 | F3 | SV-VND-03 | covered |
| SVC-01 | VRT-G02 | F3 | SV-VND-05 | covered |
| SVC-01 | VRT-G21 | F4 → adapter | SV-VND-16 | covered |
| SVC-02 | DLS-G13 | F2 identity | SV-VND-13, SV-GTE-09 | covered |
| SVC-02 | REG-G17 | F3 (product line) | — | deferred (M3 vendor-firm workspace, R3; V18 may pull SV-VND-17 forward) |
| SVC-02 | VBL-G02 | F2 | SV-VND-13 | covered |
| SVC-02 | VBL-G03 | F2 | SV-VND-13 | covered |
| SVC-02 | VBL-G04 | F2 | SV-VND-13 | covered |
| SVC-02 | VBL-G20 | F2 (platform) | — | deferred (platform-wide vendor registry needs V2/V13 and counsel; changes ADR-0012) |
| SVC-02 | VRT-G12 | F2 | SV-VND-13 | covered |
| SVC-02 | VRT-G13 | F3 | SV-VND-14 | covered |
| SVC-03 | DLS-G01 | F3 `visitors` | SV-GTL-02, SV-GTE-01 | covered |
| SVC-03 | DLS-G02 | F3 | SV-GTL-02, SV-GTE-02 | covered |
| SVC-03 | DLS-G03 | F3 | SV-GTL-04, SV-GTE-06, SV-GTE-11 | covered |
| SVC-03 | DLS-G04 | F3 | SV-GTL-03, SV-GTE-07 | covered |
| SVC-03 | DLS-G08 | F1 on DLS-G01..05 | SV-GTE-04 | covered |
| SVC-03 | DLS-G16 | F3 | SV-GTE-08 | covered |
| SVC-03 | DLS-G22 | F2 web/PWA | SV-GTL-04, SV-GTE-05, SV-GTE-11 | covered |
| SVC-03 | FEL-G14 | F3 | SV-GTE-03 | covered |
| SVC-03 | HRS-G03 | F3 `visitors` | SV-HND-03 | covered |
| SVC-03 | HRS-G07 | F2 | SV-PMT-02, SV-GTE-04 | covered |
| SVC-03 | HRS-G15 | F3 visitors | SV-GTE-10 | covered |
| SVC-03 | REG-G04 | F2 (R2 visitor management) | SV-GTE-03 | covered |
| SVC-03 | UTL-G14 | F3 | SV-HND-03, SV-HND-09 | covered |
| SVC-03 | VBL-G05 | F3 | SV-GTE-03, SV-GTE-06 | covered |
| SVC-04 | DLS-G05 | F3 | SV-MLR-01, SV-MLR-02, SV-MLR-03, SV-MLR-04 | covered |
| SVC-04 | DLS-G06 | F4 via `integrations` | SV-MLR-06 | covered |
| SVC-05 | HRS-G01 | F3 (inside `maintenance` or a small `permits` module) | SV-PMT-03, SV-HND-09 | covered |
| SVC-05 | HRS-G04 | F2 | SV-HND-02 | covered |
| SVC-05 | HRS-G11 | F3 (shared with helpdesk / compliance) | SV-HND-04 | covered |
| SVC-05 | UTL-G15 | F2 | SV-HND-09 | covered |
| SVC-05 | VRT-G20 | F2/F3 | SV-PMT-05 | covered |
| SVC-06 | DLS-G09 | F2 Receivables | SV-INC-01 | covered |
| SVC-06 | FEL-G02 | F2 | SV-INC-01 | covered |
| SVC-06 | FEL-G19 | F2 | SV-INC-11 | covered |
| SVC-06 | REG-G11 | F2 (Receivables; VX-05 payer model) | SV-INC-01 | covered |
| SVC-06 | VBL-G09 | F2 | SV-INC-01 | covered |
| SVC-06 | VBL-G11 | F2 | SV-INC-02 | covered |
| SVC-06 | VRT-G15 | F2 | SV-INC-12 | covered |
| SVC-07 | DLS-G10 | F2/F3 (`leasing`) | SV-INC-03 | covered |
| SVC-07 | FEL-G03 | F2 | SV-INC-05 | covered |
| SVC-07 | FEL-G04 | F2/F3 | SV-INC-03 | covered |
| SVC-07 | FEL-G13 | F2 | — | deferred (L7, R2-F02: a caterer is never a collecting entity; SV-INC-08 enforces) |
| SVC-07 | FEL-G22 | F2 | SV-VBK-09 | covered |
| SVC-07 | UTL-G05 | F2 | SV-INC-08 | covered |
| SVC-07 | UTL-G11 | F2 | SV-INC-03 | covered |
| SVC-07 | UTL-G13 | F2 | SV-INC-04 | covered |
| SVC-07 | VRT-G16 | F2 | SV-INC-05 | covered |
| SVC-08 | FEL-G12 | F2 | SV-MTR-09 | covered |
| SVC-08 | REG-G13 | F1 for principal (existing charge heads); F2 for pure-agent  | SV-MTR-05 | covered |
| SVC-08 | UTL-G01 | F2 | SV-MTR-01 | covered |
| SVC-08 | UTL-G02 | F2 | SV-MTR-03 | covered |
| SVC-08 | UTL-G03 | F2 | SV-MTR-04 | covered |
| SVC-08 | UTL-G04 | F2 | SV-MTR-05 | covered |
| SVC-08 | UTL-G06 | F2 | SV-MTR-06 | covered |
| SVC-08 | UTL-G07 | F2 | SV-MTR-07 | covered |
| SVC-08 | UTL-G08 | F2 | SV-MTR-02 | covered |
| SVC-08 | UTL-G09 | F3 | SV-MTR-10 | covered |
| SVC-08 | UTL-G16 | F2/F3 | SV-MTR-11 | covered |
| SVC-08 | UTL-G21 | F1 | SV-MTR-01 | covered |
| SVC-09 | FEL-G11 | F2 | SV-MTR-09 | covered |
| SVC-09 | HRS-G02 | F2 receivables | SV-HND-01 | covered |
| SVC-09 | HRS-G05 | F2 | SV-HND-05 | covered |
| SVC-09 | UTL-G12 | F2 | SV-INC-06 | covered |
| SVC-10 | DLS-G11 | F2 Bookings | SV-VBK-03 | covered |
| SVC-10 | DLS-G21 | F2 Bookings (resource kind) | SV-PMT-06 | covered |
| SVC-10 | FEL-G05 | F2 | SV-VBK-01 | covered |
| SVC-10 | FEL-G06 | F2 | SV-VBK-04 | covered |
| SVC-10 | FEL-G07 | F2 | SV-VBK-02 | covered |
| SVC-10 | FEL-G08 | F2 | SV-VBK-03 | covered |
| SVC-10 | FEL-G09 | F2 | SV-VBK-07 | covered |
| SVC-10 | FEL-G10 | F2 | SV-VBK-06 | covered |
| SVC-10 | HRS-G06 | F2 | SV-HND-08 | covered |
| SVC-10 | VBL-G08 | F2 | SV-VBK-01 | covered |
| SVC-11 | HRS-G09 | F3 helpdesk | SV-EOP-01 | covered |
| SVC-11 | HRS-G10 | F3 helpdesk + R1 handover | SV-HND-06 | covered |
| SVC-11 | HRS-G14 | F1–F2 (ad-hoc invoice run + COM) | SV-EOP-09 | covered |
| SVC-11 | HRS-G17 | F2 / F3 | SV-HND-10 | covered |
| SVC-11 | VBL-G07 | F3 | SV-EOP-02 | covered |
| SVC-11 | VBL-G21 | F2 | — | rejected (option a′): no reported-payment record for vendor-collected money; SV-EOP-02 allows a no-amount note only |
| SVC-11 | VRT-G06 | F3 | SV-EOP-02, SV-EOP-03 | covered |
| SVC-12 | REG-G14 | F4 → Tally/Zoho (R2 export); R3 vendor contracts | SV-PRC-03, SV-PRC-05 | covered |
| SVC-12 | REG-G15 | F2 (R1 association governance, RWA-02..06) | SV-VND-08, SV-PRC-06 | covered |
| SVC-12 | VBL-G13 | F3 (register) / F4 (pay) | SV-PRC-02, SV-PRC-03 | covered |
| SVC-12 | VRT-G04 | F3 | SV-PRC-02 | covered |
| SVC-12 | VRT-G05 | F3 | SV-PRC-06 | covered |
| SVC-12 | VRT-G07 | F3 | SV-PRC-10 | covered |
| SVC-12 | VRT-G08 | F3 + BRD amendment | SV-PRC-07 | covered |
| SVC-12 | VRT-G09 | F3 | SV-PRC-08 | covered |
| SVC-12 | VRT-G10 | F2 | SV-PRC-05 | covered |
| SVC-12 | VRT-G11 | F3 | SV-PRC-09 | covered |
| SVC-12 | VRT-G19 | F3 | SV-PRC-12 | covered |
| SVC-12 | VRT-G22 | F4 → adapter | SV-PRC-14 | covered |
| SVC-13 | DLS-G17 | F3 `compliance`/`maintenance` | SV-EOP-05 | covered |
| SVC-13 | UTL-G18 | F2 | SV-EOP-08 | covered |
| SVC-13 | VRT-G03 | F3 | SV-EOP-04 | covered |
| SVC-13 | VRT-G17 | F3 | SV-EOP-06 | covered |
| SVC-13 | VRT-G18 | F3 | SV-EOP-07 | covered |
| SVC-14 | FEL-G16 | F2 | SV-VBK-08 | covered |
| SVC-14 | FEL-G17 | F2 (policy + small UI) | SV-CMS-02 | covered |
| SVC-14 | REG-G08 | F2 (VX-04 consent ledger) | SV-CMS-01 | covered |
| SVC-14 | UTL-G17 | F1/F2 | SV-CMS-04 | covered |
| SVC-14 | VBL-G14 | F2 | SV-CMS-01 | covered |
| SVC-14 | VBL-G15 | F2 | SV-CMS-03 | covered |
| SVC-15 | DLS-G07 | F4 via `integrations` | SV-GTE-13, SV-GTE-14 | covered |
| SVC-15 | HRS-G12 | F1 (link) / F3 (`integrations` webhooks) | SV-VND-10 | covered |
| SVC-15 | REG-G07 | F2 (UI + vendor field) | SV-VND-09 | covered |
| SVC-15 | REG-G16 | F3 (telephony provider) or F4 (defer; resident shares own nu | — | deferred (masked contact relay, R3-F24 / T-V27: cost and privacy; not in any first slice) |
| SVC-15 | UTL-G19 | F1/F2 | SV-VND-10 | covered |
| SVC-15 | VBL-G17 | F3 | SV-GTE-13 | covered |
| SVC-15 | VBL-G18 | F1 | SV-VND-10 | covered |
| SVC-16 | DLS-G15 | F2 identity/audit + F3 | SV-GTE-01, SV-XCT-01 | covered |
| SVC-16 | FEL-G15 | F2 | SV-VBK-07 | covered |
| SVC-16 | HRS-G13 | F3 + regulatory | SV-XCT-04 | covered |
| SVC-16 | REG-G03 | F2 (residency/visitor or vendor context) | SV-VND-12, SV-GTE-01 | covered |
| SVC-16 | REG-G05 | F2 | SV-XCT-04 | covered |
| SVC-16 | REG-G06 | F2 (helpdesk R2) + platform policy | SV-VND-07, SV-GTE-08 | covered |
| SVC-16 | REG-G09 | F1 (policy/content) + small admin tooling | SV-VND-15 | covered |
| SVC-16 | REG-G10 | F1 (process) | SV-CMS-05 | covered |
| SVC-16 | UTL-G20 | F2 | SV-MTR-08 | covered |
| SVC-16 | VBL-G16 | F3 | SV-XCT-04 | covered |
| SVC-16 | VBL-G19 | — (legal) | SV-W0-02 | covered |
| SVC-17 | DLS-G18 | F2 reporting (read model of `visitors`) | SV-GTE-15 | covered |
| SVC-17 | VRT-G14 | F3 | SV-EOP-10 | covered |
| SVC-18 | DLS-G19 | Out of scope (payroll; competitor feature) | — | rejected (F4): household-side worker ledger; domestic-worker payroll is out (report §1) |
| SVC-18 | DLS-G20 | Out of scope (BRD §3; RBI PA) | — | rejected (F4): consumer ordering, subscriptions, marketplace checkout (P1, V2) |
| SVC-18 | FEL-G20 | F4 (rejected) | — | rejected (F4): meal wallet, café ordering, vendor split (P2, PPI) |
| SVC-18 | FEL-G21 | F4 (rejected) | — | rejected (F4): home-health booking (boundary; passes only via SV-GTE-03) |
| SVC-18 | HRS-G16 | F4 (do not build) | — | rejected (F4): consumer-to-vendor payment, escrow, warranty (P2) |
| SVC-18 | REG-G12 | F3 + counsel gate | — | deferred (L7 split settlement, counsel-gated, V5; LG-01 would reopen) |
| SVC-18 | REG-G18 | F2 (tests/rules) | SV-GRD-01, SV-GRD-02, SV-GRD-03, SV-GRD-04, SV-GRD-05, SV-GRD-06, SV-GRD-07 | covered |
| SVC-18 | REG-G19 | F4 (do not build) | — | rejected (F4): commission, lead fees, ads, data products, wallet (P3) |
| SVC-18 | VBL-G10 | F4 (or F3 + legal) | SV-GRD-05 | rejected (F4): no payee other than the collecting entity is correct; enforced by SV-GRD-05 |
| SVC-18 | VBL-G12 | F4 / out of scope | — | rejected (F4): PropSquare billing vendors for commission or listing (P3) |

## Appendix B — Requirement candidates → stories

IDs are proposals from [brd-amendment-draft.md](brd-amendment-draft.md); renumbered at the BRD revision.

| Candidate ID | Stories |
|---|---|
| ADM-10 | SV-XCT-01 |
| ADM-11 | SV-XCT-02 |
| ADM-12 | SV-XCT-05 |
| ADM-13 | SV-CMS-05 |
| BIL-39 | SV-VBK-05, SV-INC-01, SV-INC-02, SV-INC-06 |
| BIL-40 | SV-INC-03, SV-INC-05 |
| BIL-41 | SV-INC-07 |
| BIL-42 | SV-GRD-05, SV-INC-08 |
| BIL-43 | SV-INC-09 |
| BIL-44 | SV-INC-12, SV-EOP-11 |
| BIL-45 | SV-INC-11 |
| BIL-46 | SV-VBK-09 |
| BIL-47 | SV-EOP-09 |
| BKG-23 | SV-HND-08, SV-VBK-01, SV-VBK-04 |
| BKG-24 | SV-VBK-02 |
| BKG-25 | SV-VBK-03 |
| BKG-26 | SV-VBK-06 |
| BKG-27 | SV-VBK-07 |
| BKG-28 | SV-VBK-10 |
| CMP-05 | SV-EOP-06 |
| CMP-08 | SV-EOP-04 |
| CMP-09 | SV-EOP-05 |
| CMP-10 | SV-EOP-07 |
| CMP-11 | SV-EOP-08 |
| COM-18 | SV-CMS-01 |
| COM-19 | SV-CMS-02 |
| COM-20 | SV-CMS-03 |
| COM-21 | SV-VBK-08 |
| COM-22 | SV-CMS-04 |
| IAM-14 | SV-VND-13 |
| IAM-16 | SV-VND-13 |
| INT-07 | SV-GTE-13, SV-MLR-06 |
| MLR-01 | SV-MLR-01 |
| MLR-02 | SV-MLR-02 |
| MLR-03 | SV-MLR-03 |
| MLR-04 | SV-MLR-04 |
| MLR-05 | SV-MLR-05 |
| MLR-06 | SV-MLR-06 |
| MNT-11 | SV-EOP-01 |
| MNT-12 | SV-EOP-02 |
| MNT-13 | SV-EOP-03 |
| MTR-01 | SV-MTR-01 |
| MTR-02 | SV-MTR-02 |
| MTR-03 | SV-MTR-02 |
| MTR-04 | SV-MTR-03 |
| MTR-05 | SV-MTR-04 |
| MTR-06 | SV-MTR-05 |
| MTR-07 | SV-MTR-06 |
| MTR-08 | SV-MTR-07 |
| MTR-09 | SV-MTR-08 |
| MTR-10 | SV-MTR-09 |
| MTR-11 | SV-MTR-10 |
| MTR-12 | SV-MTR-11 |
| NFR-40 | SV-XCT-01 |
| NFR-41 | SV-XCT-03 |
| NFR-43 | SV-XCT-02 |
| PMT-01 | SV-PMT-01, SV-PMT-02 |
| PMT-02 | SV-PMT-03 |
| PMT-03 | SV-PMT-04 |
| PMT-04 | SV-PMT-05 |
| PMT-05 | SV-PMT-06, SV-HND-08 |
| PMT-06 | SV-PMT-07 |
| PMT-07 | SV-PMT-08 |
| PMT-08 | SV-PMT-09 |
| PMT-09 | SV-PMT-03, SV-PMT-10 |
| PMT-10 | SV-HND-02 |
| PMT-11 | SV-HND-01, SV-HND-05 |
| PMT-12 | SV-HND-03 |
| PMT-13 | SV-HND-04 |
| PMT-14 | SV-HND-07, SV-HND-09 |
| PMT-15 | SV-HND-10 |
| PMT-16 | SV-HND-06 |
| PMT-17 | SV-HND-07 |
| PRC-01 | SV-PRC-02 |
| PRC-02 | SV-PRC-03 |
| PRC-03 | SV-PRC-01, SV-PRC-04 |
| PRC-04 | SV-PRC-05 |
| PRC-05 | SV-PRC-06 |
| PRC-06 | SV-PRC-07 |
| PRC-07 | SV-PRC-08 |
| PRC-08 | SV-PRC-09 |
| PRC-09 | SV-PRC-10 |
| PRC-10 | SV-PRC-11 |
| PRC-11 | SV-PRC-12 |
| PRC-12 | SV-PRC-14 |
| PRC-13 | SV-PRC-13 |
| PRP-19 | SV-INC-04 |
| RPT-14 | SV-EOP-10 |
| VIS-06 | SV-GTL-01, SV-GTL-02, SV-GTE-01 |
| VIS-07 | SV-GTL-02, SV-GTE-02 |
| VIS-08 | SV-HND-03, SV-GTE-03 |
| VIS-09 | SV-GTL-03 |
| VIS-10 | SV-GTL-04 |
| VIS-11 | SV-GTL-05, SV-GTE-04 |
| VIS-12 | SV-GTE-05 |
| VIS-13 | SV-GTE-06 |
| VIS-14 | SV-GTE-07 |
| VIS-15 | SV-GTE-08 |
| VIS-16 | SV-GTE-09 |
| VIS-17 | SV-GTE-10 |
| VIS-18 | SV-GTE-11 |
| VIS-19 | SV-GTE-12 |
| VIS-20 | SV-GTE-14 |
| VIS-21 | SV-STF-01, SV-STF-02, SV-STF-03 |
| VIS-22 | SV-GTE-16 |
| VIS-23 | SV-GTE-15 |
| VIS-24 | SV-GTE-18 |
| VIS-25 | SV-GTE-17 |
| VND-01 | SV-VND-02 |
| VND-02 | SV-VND-01, SV-VND-03 |
| VND-03 | SV-VND-04 |
| VND-04 | SV-VND-05 |
| VND-05 | SV-VND-06 |
| VND-06 | SV-VND-07 |
| VND-07 | SV-VND-08 |
| VND-08 | SV-VND-09 |
| VND-09 | SV-VND-10 |
| VND-10 | SV-VND-11 |
| VND-11 | SV-VND-12 |
| VND-12 | SV-VND-14 |
| VND-13 | SV-VND-15 |
| VND-14 | SV-VND-16 |
| VND-15 | SV-VND-17 |
| VND-16 | SV-XCT-04 |
| VND-17 | SV-XCT-04 |
| VND-18 | SV-INC-10 |
| BR-MLR-01 | SV-MLR-01, SV-MLR-02 |
| BR-MTR-01 | SV-MTR-06 |
| BR-MTR-01..04 | SV-W0-01 |
| BR-MTR-02 | SV-MTR-02 |
| BR-MTR-03 | SV-MTR-02 |
| BR-MTR-04 | SV-MTR-10 |
| BR-PMT-01 | SV-PMT-05, SV-PMT-06, SV-HND-02 |
| BR-PMT-01..04 | SV-W0-01 |
| BR-PMT-02 | SV-PMT-04 |
| BR-PMT-03 | SV-PMT-07, SV-HND-01, SV-HND-05 |
| BR-PMT-04 | SV-PMT-02 |
| BR-PRC-01 | SV-INC-12, SV-PRC-03 |
| BR-PRC-01..03 | SV-W0-01 |
| BR-PRC-02 | SV-PRC-01, SV-PRC-04, SV-PRC-06 |
| BR-PRC-03 | SV-PRC-06 |
| BR-VIS-01 | SV-PMT-04, SV-GTL-05, SV-GTE-04 |
| BR-VIS-01..07 | SV-W0-01 |
| BR-VIS-02 | SV-GTL-05 |
| BR-VIS-03 | SV-GTL-03, SV-GTL-04, SV-MLR-02, SV-XCT-03 |
| BR-VIS-04 | SV-GTL-02, SV-GTL-04, SV-GTE-01, SV-GTE-03, SV-VBK-07 |
| BR-VIS-05 | SV-GTE-13, SV-GTE-14 |
| BR-VIS-06 | SV-GTE-06, SV-GTE-11 |
| BR-VIS-07 | SV-GTE-09 |
| BR-VND-01 | SV-VND-10 |
| BR-VND-01..13 | SV-W0-01 |
| BR-VND-02 | SV-GRD-01, SV-GRD-02, SV-GRD-03, SV-GRD-04, SV-GRD-05, SV-GRD-06, SV-GRD-07, SV-INC-01 |
| BR-VND-03 | SV-W0-06 |
| BR-VND-04 | SV-HND-06, SV-VND-08, SV-EOP-10 |
| BR-VND-05 | SV-GRD-04, SV-GRD-06, SV-VND-09 |
| BR-VND-06 | SV-GRD-05, SV-INC-08 |
| BR-VND-07 | SV-VND-10, SV-INC-09 |
| BR-VND-08 | SV-XCT-04 |
| BR-VND-09 | SV-VND-07, SV-GTE-08 |
| BR-VND-10 | SV-GTL-02, SV-HND-07, SV-VND-03, SV-VND-12, SV-GTE-01 |
| BR-VND-11 | SV-INC-10 |
| BR-VND-12 | SV-INC-03 |
| BR-VND-13 | SV-CMS-01, SV-CMS-02 |

## Appendix C — E2E journeys (R3 §7) → stories

Proposed BRD numbering continues after the earlier draft's E2E-11..25 (see brd-amendment-draft.md §7).

| R3 ID | Proposed ID | Journey | Stories exercised | Release |
|---|---|---|---|---|
| E2E-SV01 | E2E-26 | Move-in permit on built code | SV-PMT-01..10 | R1 |
| E2E-SV02 | E2E-27 | Renovation permit with long-lived deposit, inspection, deduction, refund | SV-HND-01, 02, 04, 05 | R1 |
| E2E-SV03 | E2E-28 | Daily-help onboarding, gate entry, de-link, shred | SV-GTL-02, SV-GTE-01, 02, 05, 06, SV-XCT-01 | R2 |
| E2E-SV04 | E2E-29 | Offline gate (only if V9 = yes) | SV-GTE-11 | R2 |
| E2E-SV05 | E2E-30 | Delivery pre-approval and aggregator request | SV-GTL-03, SV-GTE-07, 13, 14 | R3 |
| E2E-SV06 | E2E-31 | Parcel handover with lockout and ageing | SV-MLR-01..04 | R2 |
| E2E-SV07 | E2E-32 | Vendor register, document expiry, suspension, appeal | SV-VND-03..07, SV-XCT-02 | R2 |
| E2E-SV08 | E2E-33 | Multi-tenant vendor user, MFA, request-only, grant expiry, platform suspend | SV-VND-13, SV-GTE-09 | R2 |
| E2E-SV09 | E2E-34 | Kiosk licence invoice to a vendor payer with TDS | SV-INC-01..03, 06 | R2 |
| E2E-SV10 | E2E-35 | Revenue-share concession with locked declaration | SV-INC-05 | R2 |
| E2E-SV11 | E2E-36 | Metered electricity bill and no-profit-no-loss statement | SV-MTR-01..06 | R2 |
| E2E-SV12 | E2E-37 | AMC bill register, three-way match, SoD, export; no receivables row | SV-PRC-01..05, 07 | R2 |
| E2E-SV13 | E2E-38 | Trainer recurring batch with cap and room-rental invoice; child count only | SV-VBK-01, 02, 04, 05, 07 | R1/R2 |
| E2E-SV14 | E2E-39 | Cross-tenant vendor isolation (worker side, `ps_system` paths, copy-on-consent) | SV-VND-06, 17, SV-XCT-01, SV-GTE-13 | R2/R3 |
| E2E-SV15 | E2E-40 | Worker data-principal request and erasure | SV-GTE-18, SV-XCT-01, 05 | R2 |

## Appendix D — Operational readiness (R3 §8) → stories

| Item | Gate | Covered by |
|---|---|---|
| O-01 runbooks (gate outage, device loss, partner outage, AV backlog, sweeper failure, meter anomaly, permit and parcel disputes) | P | SV-GTE-17, SV-XCT-01/02, SV-MTR-02, SV-PMT-10 (runbook text is ops work, not a story) |
| O-02 vendor-misconduct incident runbook | P | SV-VND-07, SV-GTE-08 |
| O-03 lawful-request runbook | P | SV-XCT-05 |
| O-04 breach runbook for non-user workers | P | SV-W0-02 (counsel), SV-GTE-18 |
| O-05 alerts | P | NFR-42 (brd-amendment-draft.md §8); each story emits its metric |
| O-06 SLOs, O-12 capacity, O-13 game day | GA / P | SV-GTE-17, NFR-32..35 |
| O-07 on-call for 06:00–10:00 | GA | ops (not a story) |
| O-08 onboarding at scale | P | SV-GTE-16 |
| O-09 support model, O-10 vendor onboarding, O-11 directory terms | P / GA | SV-VND-14, SV-VND-15 |
| O-14 retention configured and verified | P | SV-XCT-01 |
| O-15 flag rollout and kill switch | P | §0.4; each module flag |
| O-16 staging gate PI-01..16 and LG-01..05 closed | P | precondition of SV-W0-01 |

## Appendix E — Earlier-study stories superseded or narrowed

| Earlier story | Effect | Replaced by |
|---|---|---|
| VX-MNT-07 Vendor directory, AMC contracts and work permits (1.5 TI) | Superseded | SV-VND (register), SV-PRC-02 (contracts), SV-PMT/SV-HND (permits) |
| VX-MNT-03 Technician assignment incl. vendor technicians | Narrowed to staff technicians | SV-EOP-02 for vendor technicians |
| VX-VIS-01 Visitor passes with host by reference | Folded into the visitors context design | SV-GTL-03, SV-GTE-03 (hospital attendant and child-pickup stories VX-VIS-02/03 unchanged) |
| VX-CMP-01 Permit and certificate register | Extended (subject kind `vendor`) | SV-EOP-04 |
| VX-IAM-05 Time-boxed vendor grants, MFA, platform suspend | Extended (organisation scope, ExternalRoles not counted as staff) | SV-VND-13 |
| VX-15 context draft (`maintenance`, `compliance`, `visitors`) | Re-mapped to `estate-ops` + `visitors`; directory moves to `vendors` | SV-PMT-01, SV-GTL-01, SV-VND-01 |

*End of epics and stories.*
