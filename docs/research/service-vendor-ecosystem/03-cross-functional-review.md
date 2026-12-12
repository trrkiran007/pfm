# Cross-functional review: dispositions

**Service-vendor ecosystem study** · 2026-12-13 · descriptive, non-binding

Three review boards examined [01-consolidated-report.md](01-consolidated-report.md) (first draft), the gap matrix
and the seven tracks:

| Board | Panel | Findings | Report |
|---|---|---|---|
| R1 | Product head, commercial lead, RWA committee member, club/commercial property manager, institution estate officer, compliance counsel | 23 (1 Critical, 12 Major, 10 Minor) + 31 missing vendor types + 13 decision changes | [reviews/R1-business-product-compliance.md](reviews/R1-business-product-compliance.md) |
| R2 | Architecture | 22 (2 Critical, 12 Major, 8 Minor) + final context map, schema sketch, event catalogue, guard rules G1–G8 | [reviews/R2-architecture.md](reviews/R2-architecture.md) |
| R3 | Security and privacy, delivery, QA, operations and support | 28 (4 Critical, 19 Major, 5 Minor) + threats T-V01..T-V30, retention table, effort per offer, E2E-SV01..SV15, ops checklist | [reviews/R3-security-delivery-qa.md](reviews/R3-security-delivery-qa.md) |

**Totals:** 73 findings, 7 of them Critical.

- **Accepted:** 71, of which 69 are accepted as written and 2 accepted with modification (R1-F10, R2-F12).
- **Accepted as questions for advisers:** 2 (R1-F20, R3-F28).
- **Rejected:** none.

The report was revised in place; its revision box lists the changes. The artifacts in [artifacts/](artifacts/README.md)
are built on the revised report.

**Where boards disagreed:**

- **Context naming.** R2 proposes merging `maintenance` and `compliance` into **`estate-ops`** and folding
  `procurement` into `vendors` as a module. R3 sized offers against the unmerged names. **Resolution: adopt R2's
  map** (four new contexts now, `leasing` later). R3's effort figures stand: they were sized per offer, not per
  context.
- **Effort.** R2 gives 27–40 TI and R3 gives 28–44 TI for the full vendor layer, both on top of the Receivables
  foundation. **Resolution: report 28–44 TI**, the wider range, with R3's per-offer table.
- **Gate offline.** R2 designs signed short-lived pass tokens and an idempotent gate-event batch. R3 asks for an
  owner ruling and a field study first. **Resolution: both.** The design goes into an ADR draft (SV-05); building it
  waits for decision V9 and discovery.

---

## R1: business, product, commercial and compliance

| ID | Sev | Finding (short) | Disposition | Change made |
|---|---|---|---|---|
| R1-F01 | Critical | V1 says "never earns revenue tied to vendors", which contradicts M3/M10 and is untestable | **Accepted** | §3 and V1 redrafted as three testable prohibitions: (P1) no order-taking, pricing or worker allocation for third-party supplies; (P2) no handling or instruction of third-party consideration; (P3) no revenue that varies with resident–vendor transactions or with resident attention. Flat B2B SaaS from vendor firms is allowed in principle (counsel-gated), and so is property-side income tooling. Adds P4: no self-preferencing of the platform owner (OMHOME Services) or its affiliates |
| R1-F02 | Major | RBI PA MD para 10(b) binds payment aggregators, not marketplaces; it was misused as the reason | **Accepted** | §1 and §9 now give the real reasons: NN 9 and LG-01 (holding or routing money) and ECO, aggregator and marketplace duties (order-taking). Para 10(b) appears only under option (c), "become a PA" |
| R1-F03 | Major | No merged roadmap with the earlier study; conflicts with D5 | **Accepted** | §12 merged with the earlier wedges and lanes; new decision V19 confirms or amends D5. The register is unblocked from the hospital design partner because residential and club demand exists |
| R1-F04 | Major | Buyer mismatch: Q-11 makes the management company the customer | **Accepted** | §10 positioning rewritten for the buyer (developer, management company, club, institution; self-managed RWA only if Q-11 is extended); new decision V14 |
| R1-F05 | Major | Neutrality when the customer is also the vendor | **Accepted** | New §3 rule P4 (related party); SVC-01 gains a related-party flag and disclosure; risk row in §13; decision V15 |
| R1-F06 | Major | Sequence not segmented; MVP clubs under-served | **Accepted** | §12 is now a common minimal slice followed by segment packs (developer handover, managed residential, club, commercial, institution, utilities-heavy markets) |
| R1-F07 | Major | "Highest fit with built code" overstates permit readiness | **Accepted** | §7 and §12 state the true dependency set; permit v0 defined (R3 §5.3) |
| R1-F08 | Major | Gate interop assumption untested | **Accepted** | V12 now has options: finance-only, gate-lite (in the minimal slice), full gate (R2). Gate-lite is validated in discovery |
| R1-F09 | Major | Property's physical commercial income missing | **Accepted** | New taxonomy family "Premises commercial income" (activations, sponsorship, hoardings and screens, film shoots, ATM, vending, coin laundry, water ATM, battery swap) mapped to SVC-07/10; V16 defines "ad-free" |
| R1-F10 | Major | Vendor fees charged by the association not addressed | **Accepted with modification** | Allowed as L5 under V17: off by default for individual domestic workers, capped and published. Counsel and state-law check |
| R1-F11 | Major | L5 tax burden on associations unflagged | **Accepted** | Offer "Property income" gains a GST-threshold monitor per collecting entity, a separate entity per tax profile (earlier CAP-10) and a mutuality warning. Added to the CA brief |
| R1-F12 | Major | The property's own employees are missing | **Accepted** | New family "Property's own staff" (staff register, passes, shift attendance; payroll F4); mapped to SVC-03 (BRD R2 "staff attendance") |
| R1-F13 | Major | Telecom exclusivity | **Accepted** | §9 row added; provider licences default to non-exclusive; exclusivity needs a recorded committee reason (V21) |
| R1-F14 | Minor | Emergency and civic directory missing | **Accepted** | Added as an L1 non-commercial directory, free in every tier, plus an emergency-vehicle gate rule (V20, SVC-15) |
| R1-F15 | Minor | Owner delegates and rental agents; tenant police verification | **Accepted** | Family added; "tenant move-in" permit type with a verification status field only |
| R1-F16 | Minor | Capital projects and special levies | **Accepted** | Capex project sub-type in the procurement module plus an ad-hoc levy run (SVC-12 with receivables) |
| R1-F17 | Minor | Draft Electricity (Rights of Consumers) Amendment Rules 2026 | **Accepted** | Watch note in §9; re-check before SVC-08 design |
| R1-F18 | Minor | DPDP dates inconsistent in Track G | **Accepted** | §9 aligned: Rules notified 13 Nov 2025; Rule 4 from 13 Nov 2026; most obligations from 13 May 2027. "Verify in Gazette" (LG-04) kept |
| R1-F19 | Minor | Social Security Code aggregator rate not notified | **Accepted** | §9 hedge added |
| R1-F20 | Minor | GST s.9(5) local delivery via ECO (56th Council, recollection) | **Accepted as an adviser question** | Added to the CA brief (OQ candidate) |
| R1-F21 | Minor | State domestic-worker laws | **Accepted** | Watch row in §9; counsel question on welfare-board data duties |
| R1-F22 | Minor | Ratings risk for individuals | **Accepted** | V8 redrafted: private feedback to the property by default; public ratings only for business vendors, after the moderation SOP |
| R1-F23 | Minor | Metering is already BIL-18 (R2) | **Accepted** | §1 and §12 note BIL-18; metering sits in the utilities pack, which may come early for NCR or single-point pilots |
| R1 §3 | — | 31 missing vendor types | **Accepted** | All 31 are folded into §4 as new families or rows and mapped to existing themes; no new SVC theme (R1's optional SVC-19 to SVC-21 are covered by SVC-03, SVC-15 and SVC-07) |

## R2: architecture

| ID | Sev | Finding (short) | Disposition | Change made |
|---|---|---|---|---|
| R2-F01 | Critical | dependency-cruiser cannot see the risky imports; Receivables' `public.ts` mixes queries and money commands | **Accepted** | REG-G18 replaced by guard rules G1–G8 (§3, ADR draft SV-02): split `public.ts` (queries) from `public-commands.ts` (importer allowlist), one composition file per context, consumer effect-class map, schema and information_schema tests, OpenAPI lint. Guard work comes **before any vendor code** (0.5–1 TI) |
| R2-F02 | Critical | "Caterer as a second collecting entity" leaks consumer→vendor money through Receivables | **Accepted** | `collecting_entity.relationship_code` (owner association, developer agency, institution, affiliate counsel-approved); **a vendor is never a collecting entity**. FEL-G13 moved to L7 (counsel-gated). Pinned by guard G6 |
| R2-F03 | Major | Over-split (15 contexts) | **Accepted** | Final map: four new contexts now (`vendors` with a procurement module; `estate-ops` = maintenance + compliance + permits; `visitors`; `integrations`) and `leasing` later. The earlier VX-15's three contexts become `estate-ops` and `visitors` |
| R2-F04 | Major | Two owners of the worker person record | **Accepted** | `visitors.pass_holder` owns the person; `vendors` owns the organisation; pass holder carries an optional `vendor_id` |
| R2-F05 | Major | No organisation scope on grants | **Accepted** | `role_assignment.subject_org_id` plus an `own_vendor` qualifier; cross-vendor read returns 404 with audit |
| R2-F06 | Major | Vendor roles must not count as staff | **Accepted** | Separate `ExternalRoles` class excluded from staff audiences, plan limits and `/me` |
| R2-F07 | Major | Payer options in the earlier study are wrong for vendors | **Accepted** | `billable_account.vendor_id` party kind with a `num_nonnulls(...) = 1` CHECK; staged expand/contract behind flag `bil.vendor_party` |
| R2-F08 | Major | `invoice_guard` freezes a listed set of columns | **Accepted** | Fail-closed guard rewrite (allowlist of settlement columns) **before** the VX-05 and VX-11 columns land; schema test. Raised to the Receivables foundation (it also protects the earlier study) |
| R2-F09 | Major | Metered lines collide with per-period uniqueness | **Accepted** | Metering depends on the VX-07 schedule dimension; readings enter the run snapshot; a missing-reading policy per line |
| R2-F10 | Major | Permit flow under-specified | **Accepted** | The permit is a process manager in `estate-ops`, with the step table, compensations, aggregate versions and a liveness sweeper (ADR draft SV-04). New events `receivables.invoice.settled.v1` and `receivables.invoice.reopened.v1` |
| R2-F11 | Major | Event names use underscores | **Accepted** | All names kebab-case in the artifacts; the earlier VX-15/16/17 drafts are flagged for correction in the artifacts README |
| R2-F12 | Major | Gate offline vs MVP connectivity; interop PII | **Accepted with modification** | Signed short-lived pass tokens and an idempotent gate-event batch go into ADR draft SV-05. Building waits for V9 and discovery. Interop is pull-by-id with a DPA, never PII push |
| R2-F13 | Major | Permits depend on unbuilt deposits and passes | **Accepted** | VX-10a carved out (deposit liability only, no refund, no D13); permit v0 uses a printable permit QR and needs no `visitors` context |
| R2-F14 | Minor | CHECK widenings validate under ACCESS EXCLUSIVE | **Accepted** | Migration pattern NOT VALID → VALIDATE plus a migration lint (schema deltas) |
| R2-F15 | Minor | Event-drafted invoices lack a business key | **Accepted** | `origin_context`, `origin_ref` and `origin_purpose` with a partial unique key on invoices, bookings and passes |
| R2-F16 | Minor | Platform-wide vendor profile needs a new write surface | **Accepted** | Categories and document types as NULL-tenant platform rows; no profile until V2/V13 and counsel |
| R2-F17 | Major | Partner webhooks need tenant-scoped connections | **Accepted** | ADR-0016 shape: `/webhooks/partners/{provider}/{tenantId}/{connectionId}`; PII to `visitors` only; allowlist gains `*Qty` and `*Units` |
| R2-F18 | Minor | Shared approval engine as a hub | **Accepted** | Pure policy module in `domain/shared-kernel/approval`; each context persists its own approvals |
| R2-F19 | Minor | ps_system paths multiply | **Accepted** | Enumerate and fan out only; one isolation test per path |
| R2-F20 | Minor | Module dependencies | **Accepted** | `ModuleDependencies` extended; disabling a module that has live permits or deposits returns 409 |
| R2-F21 | Minor | Recorded vs collected money in procurement | **Accepted** | `recorded_*_minor` naming; no ledger, series or gateway; idempotent exports |
| R2-F22 | Minor | Reference drift | **Accepted** | dependency-cruiser path corrected to `.dependency-cruiser.cjs`; credential uniqueness cited as `0046:42-43`; links resolve now that the artifacts exist |

## R3: security, privacy, delivery, QA and operations

| ID | Sev | Finding (short) | Disposition | Change made |
|---|---|---|---|---|
| R3-F01 | Critical | No threat model for vendor actors | **Accepted** | Threats T-V01..T-V30 summarised in §13; full model in [artifacts/security-privacy-model.md](artifacts/security-privacy-model.md) |
| R3-F02 | Critical | Pass and handover codes are undesigned bearer credentials | **Accepted** | Design rules in §13 and ADR draft SV-05: CSPRNG tokens, stored hashed, attempt limits, single use for handover codes, short validity, a revocation propagation target, signed offline events; codes treated as secrets in logs |
| R3-F03 | Critical | Worker data for people who are not users is undefined | **Accepted** | Worker subject model: a per-tenant pass-holder id (no cross-tenant linking), crypto-shredding subject per holder, notice in the worker's language at the gate, rights exercised through the property, retention per class (ADR draft SV-06) |
| R3-F04 | Critical | No effort sizing; hidden dependencies | **Accepted** | §12 carries R3's TI table and three lanes; roll-up 28–44 TI full scope, about 21–36 TI net of the earlier W5 |
| R3-F05 | Major | Document uploads | **Accepted** | Document pipeline: AV scan before release, type allowlist, EXIF strip, identity documents refused by default (no Aadhaar copies). Needs an approved download (AV engine) |
| R3-F06 | Major | Worker photos are near-biometric | **Accepted** | Photos off by default (`gate.worker_photo`), EXIF stripped, no face matching, never cached on devices beyond the token's validity |
| R3-F07 | Major | Guard-device model undesigned | **Accepted** | Device registration, per-guard PIN on shared devices, attendance by device plus guard, language packs; V9 ruling |
| R3-F08 | Major | Vendor supervisors issuing physical access | **Accepted** | Supervisors may *request* passes; the property or household approves; caps per vendor; organisation-scoped grants (R2-F05) |
| R3-F09 | Major | Aggregator pass requests trigger physical access | **Accepted** | Request is a pending pre-approval that only the household confirms or auto-approval rule allows; signed, replay-protected, rate-limited per connection |
| R3-F10 | Major | Ratings abuse | **Accepted** | Merged with R1-F22 into V8 |
| R3-F11 | Major | Suspensions and incident records need due process | **Accepted** | Reason codes, not narratives; review date; right of reply; never shared across properties without decision V13 |
| R3-F12 | Major | Children gaps | **Accepted** | Child-facing classes blocked on CAP-03; pass for a tutor/coach/nanny shows no child data; no roster on guard devices |
| R3-F13 | Major | Health inference through vendor category | **Accepted** | Health-adjacent categories are flagged *sensitive*: shown to the guard as "visitor", never as the trade; no analytics by category |
| R3-F14 | Major | Consumption and delivery data reveal behaviour | **Accepted** | Aggregate-only analytics; interval data retention short; no per-unit delivery analytics for staff |
| R3-F15 | Major | Codes and worker PII leak into logs | **Accepted** | Redaction list extended (pass tokens, handover codes, worker names, photos); metrics by property only |
| R3-F16 | Major | No retention per data class | **Accepted** | Retention table (20+ classes) in the security model artifact |
| R3-F17 | Major | REG-G18 underspecified | **Accepted** | Merged with R2-F01: guards G1–G8 |
| R3-F18 | Major | Access used as coercion against defaulting households | **Accepted** | New boundary rule: **no gate rule may depend on account standing** (essential services). Added to §3 and V1 |
| R3-F19 | Major | Staffing and skills | **Accepted** | §12 lists skills (field UX, offline PWA, integrations, device lab, field support) |
| R3-F20 | Major | No minimal slice, flags or W0 list | **Accepted** | Permit v0, module and sub-feature flags, W0 list in §12 |
| R3-F21 | Major | No test strategy | **Accepted** | [artifacts/test-strategy.md](artifacts/test-strategy.md), with E2E-SV01..SV15 |
| R3-F22 | Major | Gate availability vs SLO | **Accepted** | No gate sale before 99.9% is measured for a quarter, a paper-fallback runbook and a k6 load test of 2,000 entries per hour per society |
| R3-F23 | Major | No operational model | **Accepted** | Ops readiness checklist in the risk register artifact |
| R3-F24 | Minor | Masked relay is costly | **Accepted** | Deferred; not in any first slice |
| R3-F25 | Minor | E2E ID collision | **Accepted** | E2E-SV01..SV15 |
| R3-F26 | Minor | Broken links | **Accepted** | Resolved by this revision and the artifacts |
| R3-F27 | Minor | V13 changes ADR-0012 | **Accepted** | Noted in V13 |
| R3-F28 | Minor | Breach notification for workers who are not users | **Accepted as an adviser question** | Counsel question: notifying non-user principals through the property; ops runbook item |

**Further adviser questions raised inside accepted findings** (added to [artifacts/open-question-candidates.md](artifacts/open-question-candidates.md)):

- R1-F10: whether association vendor fees are lawful under state co-operative law.
- R1-F21: welfare-board data duties.
