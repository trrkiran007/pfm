# Risk register — vertical expansion

2026-12-13 · research artifact · **descriptive, non-binding**

> Risks of extending PropSquare to hospitals and educational institutions under the reviewed plan
> ([01](../01-consolidated-report.md) as revised by [03](../03-cross-functional-review.md)). Owner roles are
> proposals. Findings: R1-Fxx ([R1](../reviews/R1-business-product-compliance.md)), R2-Fxx
> ([R2](../reviews/R2-architecture.md)), R3-Fxx ([R3](../reviews/R3-security-delivery-qa.md)). Threats T01–T23 and
> controls are in [security-privacy-model.md](security-privacy-model.md); OQC ids in
> [open-question-candidates.md](open-question-candidates.md).

**Decisions referenced (01 §12, revised):** D1 estate-and-housing only · D2 wedge order (1a adult housing → 2
institutional housing → 3 hospital estate → 4 school fees → 5 university; 1b after CAP-03) · D3 start after MVP
launch and LG-01/04/05 · D4 lease billing schedules in, CRM out · D5 estate-ops partner-led, compliance register
only with a wedge-3 partner · D6 no patient appointments · D7 tuition via ERP partner only · D8 public API and
custom roles only with a wedge-3 partner · D9 pricing meters with Q-02 · D10 counsel and CA now, bundled with
LG-04/05 · D11 no public/PPP · D12 triage H2 · D13 payout truth · D14 channel model · D15 commercial floor · D16
adults-first 1a vs 1b · D17 design-partner and paid-pilot terms · D18 brand and positioning · D19 support hours.

**Scales.** Likelihood (L) and Impact (I): **H** high, **M** medium, **L** low. Score order: H/H first.

**Owner roles.** Owner · Product · GTM · CFO · Counsel (external) · CA (external) · DPO · CISO · Architect · EM
(engineering manager) · QA · SRE.

---

## 1. Register

| ID | Risk | Category | L | I | Owner | Mitigation | Trigger / indicator | Findings | Decisions |
|---|---|---|---|---|---|---|---|---|---|
| RR-01 | DPDP obligations already in force (12-month compression notified) while the residential MVP holds minors without consent, notices or breach procedure | Regulatory | M | H | Owner + Counsel | Gazette check before circulation; fold children's data, breach notification and log retention into LG-04 now (OQC-05) | Gazette notification found; LG-04 still open at launch planning | R1-F01, R3-F05, R3-F19 | D3, D10 |
| RR-02 | Children's data mishandled: guardian impersonation, separated parents seeing each other's data, guardian access after 18 | Security | M | H | DPO + Architect | CH-01..CH-13; 1b only after CAP-03 and counsel sign-off; custody 404 test matrix | Any self-service guardian link path; custody complaint from a customer | R3-F01, R2-F03 | D16, D2 |
| RR-03 | Money-out fraud: payee bank change before a refund, insider self-approval, altered batch file, duplicate payout | Security | M | H | CISO + CFO | SoD matrix, cooling-off, previous-contact notice, batch hash, idempotent payout (security model §4) | Bank-detail change anomaly alert; SoD bypass attempts > 0; hash mismatch | R3-F02, R1-F15 | D13 |
| RR-04 | Payout truth unresolved: ledger shows a refund paid that the bank never executed, or a payout duplicated | Technical | M | H | Owner + Architect | Ruling D13 under NN9 (OQC-10); refund `paid` only on verified confirmation; reservation entry | Payout confirmation lag; reconciliation mismatch | R3-F02, R2 design (e) | D13 |
| RR-05 | Payment-aggregator exposure through payout facilitation or collecting third-party funds (doctor fees, outlet sales) | Regulatory | L | H | Counsel | Customer-executed payouts only; gateway refunds within window; collect only for collecting entities with own credentials (VB-12); LG-01 closed first | A feature request for platform-initiated payouts or split settlements | R1-F15, R3 T22 | D13, D6, D3 |
| RR-06 | 12A applied wrongly: early exit before 90 days or bundled meals makes stays taxable retrospectively; exempt rent on a 0% tax invoice instead of a bill of supply | Regulatory | H | M | CA + Product | CA opinion before BRD revision (OQC-11); bill of supply and early-exit supplementary document in wedge 1a scope; rates as configuration | CA cannot give a 12A position; customer asks for per-customer tax code | R1-F02, R1-F12, R2 H14 | D10 |
| RR-07 | 0% used for every non-taxable case already affects RWA maintenance in the MVP | Regulatory | M | M | CA | LG-05 extension (OQC-04) | CA flags exempt RWA lines needing a bill of supply | R3 §4.4 item 3, R2 H14 | D10 |
| RR-08 | Non-creditable 18% GST on our subscription makes the effective price 1.18× for exempt buyers (hospitals, schools, colleges, unregistered PGs) | Commercial | H | M | CFO | GST-inclusive price testing in discovery; meters decided with Q-02 | Price objections citing GST in interviews | R1-F06 | D9, D15 |
| RR-09 | Wedge 1a market smaller than assumed; ARPA too low to carry assisted onboarding; CAC payback > 18 months | Commercial | M | H | GTM + CFO | Bottom-up SAM and 15–20 interviews; commercial floor (~150 beds or minimum fee); channel model | Fewer than 3 LOIs after discovery; projected payback > 18 months | R1-F03, R1-F04, R1-F10, R1-F11 | D14, D15, D17 |
| RR-10 | PG operator churn above target (> 2% logo churn per month) | Commercial | M | M | GTM | Annual contracts after pilot; operator-chain focus; onboarding quality | Pilot churn; support tickets per 100 beds rising | R1 §4 skeleton, R1-F24 | D15, D17 |
| RR-11 | Effort understated; Receivables critical path (≈ 11–16 TI) serialises the money themes | Delivery | H | H | EM | TI estimates and critical path in the plan; one Receivables stream; parallel streams elsewhere; advisers engaged early | Any Receivables theme overrunning its TI range by > 30% | R3-F14, R1-F02, R2-F05 | D2, D3 |
| RR-12 | Distraction from MVP: expansion work delays I8, staging, PI-01..16 and launch | Delivery | H | H | Owner + EM | Nothing builds before launch; pre-launch list limited to OQs, adviser briefs and design hygiene | Any expansion code on an MVP branch; I8 exit slipping | R3-F03, R3 §4.4, R2 §5 | D3, D12 |
| RR-13 | Two competing roadmaps (waves vs R1–R3) | Delivery | M | M | Product | Re-express waves as amendments to R1–R3 in the BRD revision | Iteration plans citing wave ids instead of requirement ids | R3-F15 | D2 |
| RR-14 | BRD §7 conflicts built around instead of ruled: BR-BIL-02/OQ-63/OQ-72, BR-RWA-01/03, BR-ACC-02, OQ-102 | Delivery | M | H | Owner + Product | OQC-06..09; BRD amendments before design ADRs | ADR proposes behaviour contrary to a §7 rule without a ruling | R2-F01..F04 | D2 |
| RR-15 | Vertical code branches ("if school then …") erode NN12 | Technical | M | H | Architect | Capability flags and registries (VX-02); lint banning literal vocabulary comparisons; opaque codes in bookings | A PR comparing a template or kind code outside provisioning | R2-F10, R2 design (g) | D1 |
| RR-16 | Contract breakage when vocabularies widen (response enums) | Technical | M | M | Architect | Companion `…Code` fields; or the owner opens response enums before external consumers (OQC-03) | oasdiff failure on a response enum | R3-F03, R2-F14 | D8 |
| RR-17 | H2 defect: a template change or settings patch silently changes live property behaviour | Technical | M | M | Architect | OQC-01 triage; read from property copy; guard `hasUnits` edits; typed settings patch | Template version or in-place template migration | R2 H2 | D12 |
| RR-18 | A bed let twice: non-primary overlap allowed; room/bed double counting; guest-house room both bookable and occupiable | Technical | M | H | Architect | `exclusive_per_unit` exclusion; container flag; single inventory mode per space (VX-14) | Double-let incident in pilot; reconciliation of beds vs occupancies | R2-F09, R2-F12 | D2 |
| RR-19 | Parent-unit cycle (A→B→A) corrupts structure traversal | Technical | L | M | Architect | Cycle and depth guard trigger (OQC-02) | Cycle found by a validation query | R2-F18 | D12 |
| RR-20 | Health inference through estate data (attendant passes, ward labels, today board, attendant bookings) | Security | M | H | DPO | VB-01..VB-06, VB-11 recorded as business rules | Request to store admission or ward on a pass or booking | R3-F08, R1-F25 | D1, D6 |
| RR-21 | PII leak through integration payloads or webhooks | Security | M | H | CISO | Allowlist guard in CI and runtime; separate integration contract (VX-16) | PII-guard rejections > 0 | R3-F04, R2-F11 | D8 |
| RR-22 | SSO cross-tenant sign-in, token leak, SSRF via webhook URLs | Security | M | H | CISO | Security model §9; only with a wedge-3 partner | SSRF blocks; SCIM deprovision lag | R3-F11 | D8 |
| RR-23 | Stolen vendor technician device opens many tenants | Security | M | M | CISO | MFA for multi-tenant users; grant expiry; platform suspend | Multi-tenant user without MFA | R3-F12 | D5 |
| RR-24 | Sensitive eligibility attributes (category, income, disability) stored or reported | Regulatory | M | H | DPO | Coded flags only; aggregate-only reporting (VB-04) | Schema with a reason or document field for eligibility | R3-F09 | D2 |
| RR-25 | Erasure impossible for dependents, or shreds the wrong person | Regulatory | M | M | DPO + Architect | Member-id subject; per-person keys per name field (security model §8) | Erasure request for a dependent fails in test | R3-F06 | D16 |
| RR-26 | Data kept beyond purpose (passes, child bookings, consent after withdrawal) | Regulatory | M | M | DPO | Retention policy as data; sweeper (security model §7) | Sweeper skips; data-class without a period | R3-F07 | D10 |
| RR-27 | Breach not notified within DPDP / CERT-In / contract timelines | Operational | L | H | CISO + Counsel | Breach runbook, contact register, tabletop, log retention (security model §11) | Incident without a named commander within 1 h | R3-F05 | D10 |
| RR-28 | Payer spoofing on "received on behalf of" receipts; sponsor seeing others' beneficiaries | Security | M | M | CISO | Verified vs declared labels; earmark-scoped reads | Customer dispute over receipt payer | R3-F10 | D2 |
| RR-29 | Public verification page widened or exposes a sensitive property name | Security | L | H | CISO | Frozen payload; neutral display name (VB-05) | Contract snapshot change on the public endpoint | R3-F13 | D18 |
| RR-30 | Grouped order partially posted (some of N payments missing) or duplicated on webhook retry | Technical | L | H | Architect | One transaction for N; group-level idempotency (VX-09) | Grouped-order partial posting alert | R2-F04, R2 design (b) | D2 |
| RR-31 | Academic-year billing breaks FY numbering or GST FY | Regulatory | M | M | CA + Architect | FY from issue or posting day (VX-08); CA confirmation (OQC-11) | Invoice whose series year differs from issue FY | R2 design (d) | D10 |
| RR-32 | Operators store Aadhaar numbers through free text or uploads | Regulatory | M | M | DPO | VB-09; validation and upload-kind allowlist | Aadhaar-shaped value detected in data scan | R1-F14 | D16 |
| RR-33 | Model Tenancy Act or State deposit caps apply to PG licences; deposit configuration non-compliant | Regulatory | M | M | Counsel | Legal brief (OQC-12); caps as per-State configuration | Counsel opinion | R1-F14 | D10 |
| RR-34 | State coaching laws and UGC refund variants differ from seeded rules | Regulatory | M | M | Counsel + Product | Refund rules per institution and State as configuration (NN12) | Customer contract refund clause outside configuration | R1-F13, R1-F22 | D2, D16 |
| RR-35 | Coaching-hub hostel segment shrinking and under regulatory pressure | Commercial | H | M | GTM | Dropped as lead segment; revisit with evidence after CAP-03 | Re-entry proposal without new evidence | R1-F05 | D2, D16 |
| RR-36 | Student-as-unit school pilot creates immutable wrong financial history | Delivery | M | H | Product | No live-money pilot on that mapping; shadow or discovery only | Any school asks for live collections before W2/W3b | R1 §5 | D2, D17 |
| RR-37 | Hospital deals take 6–12+ months with CIO veto; buyers expect NABH/FM | Commercial | H | M | GTM | Design-partner only; never claim NABH compliance; counsel reviews claims | Sales material mentions NABH compliance | R1-F19 | D5, D18 |
| RR-38 | Operations cannot support hostels (evenings, weekends) or 24x7 FM | Operational | M | M | SRE + Ops | Support model costed (D19); FM only after 99.9% measured for a quarter and on-call exists | Support tickets outside hours unanswered; FM sales enquiry before R2 99.9% | R3-F17, R1-F27 | D5, D19 |
| RR-39 | 30k property degrades other tenants (noisy neighbour); invoice runs serialise on the series lock | Technical | M | M | SRE + Architect | k6 30k profile; per-route series; snapshot paging; RLS plan checks | k6 regression; NFR-01 p95 breach under load | R2 design (h) | D2 |
| RR-40 | Messaging to residents and guardians doubles volume; infra cost per property above NFR-20 | Commercial | M | M | CFO + SRE | Pass-through pricing for messaging; PI-13 measured; cost per bed in model | Cost per bed above model target | R1-F03 | D9, D15 |
| RR-41 | Partner dependency (ERP for universities and tuition, IFM for FM) delays or blocks wedges 4–5 and W5 | Commercial | M | M | GTM | Channel model per wedge; partner margin assumptions; partner-neutral integration contract | No signed partner by planned wedge start | R1-F10, R2-F07 | D5, D7, D14 |
| RR-42 | Design partners demand custom code or per-customer tax logic (breaks NN12) | Delivery | M | M | Product | Paid pilot terms with no custom code commitments; stop criterion in the pilot plan | Change request that is a code branch per customer | R1 §8 | D17 |
| RR-43 | Brand confusion: residential brand sold into institutions | Commercial | M | L | GTM | Positioning decision (sub-brand or not) | Prospects misread the product | R1-F27 | D18 |
| RR-44 | Pressure to pursue public or PPP institutions (procurement, Samarth, BMMP) | Commercial | L | M | Owner | D11 "no" recorded; revisit only with a separate GTM decision | Tender enquiry | R1 §4 | D11 |
| RR-45 | Counsel, CA and owner-ruling lead times sit on the critical path | Delivery | H | M | Owner | Engage now, bundled with LG-04/05 (D10); briefs OQC-11, OQC-12 | Adviser answer outstanding > 4 weeks | R1-F18, R3 §4.3 | D10, D3 |
| RR-46 | Scope creep into clinical or academic features (appointments, tuition, attendance) | Delivery | M | H | Product | Boundary principle as a BRD business rule; D6, D7 | Feature request crossing the boundary | R1 §4, R3 §1 | D1, D6, D7 |
| RR-47 | Evidence drift: report cites stale status or overstated claims (H1, bed-as-unit, "70%") | Delivery | L | L | Product | Corrected per C8; status from git tags | New circulation without re-verification | R1-F16, R1-F23, R2-F14, R3-F21 | — |

---

## 2. Heat map (47 risks)

| | Impact H | Impact M | Impact L |
|---|---|---|---|
| **Likelihood H** | RR-11, RR-12 | RR-06, RR-08, RR-35, RR-37, RR-45 | — |
| **Likelihood M** | RR-01, RR-02, RR-03, RR-04, RR-09, RR-14, RR-15, RR-18, RR-20, RR-21, RR-22, RR-24, RR-36, RR-46 | RR-07, RR-10, RR-13, RR-16, RR-17, RR-23, RR-25, RR-26, RR-28, RR-31, RR-32, RR-33, RR-34, RR-38, RR-39, RR-40, RR-41, RR-42 | RR-43 |
| **Likelihood L** | RR-05, RR-27, RR-29, RR-30 | RR-19, RR-44 | RR-47 |

## 3. Review cadence

- Before circulation to the business: RR-01 (Gazette check) and RR-12.
- At each go/no-go gate ([discovery-pilot-and-economics.md](discovery-pilot-and-economics.md) §8): all
  commercial and regulatory risks.
- At each iteration plan of an expansion theme: technical, security and delivery risks touching that theme.
- A risk closes only with evidence (ruling, opinion, test, metric), recorded against its ID.
