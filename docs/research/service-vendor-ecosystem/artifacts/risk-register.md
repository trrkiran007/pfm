# Risk register — service-vendor ecosystem

2026-12-13 · research artifact · **descriptive, non-binding**

> Risks of adding the vendor layer under the revised report ([01](../01-consolidated-report.md), Revision 2) as
> dispositioned in [03](../03-cross-functional-review.md). Owner roles are proposals. Findings: R1-Fxx
> ([R1](../reviews/R1-business-product-compliance.md)), R2-Fxx ([R2](../reviews/R2-architecture.md)), R3-Fxx
> ([R3](../reviews/R3-security-delivery-qa.md)). Threats T-V01..T-V30 and rules (PT-, GD-, WK-, DOC-, DP-, CQ-SV)
> are in [security-privacy-model.md](security-privacy-model.md); tests (CC-SV, CLK-SV, PERF-SV, E2E-SV) in
> [test-strategy.md](test-strategy.md). The earlier study's
> [risk-register.md](../../vertical-expansion/artifacts/risk-register.md) (RR-01..RR-47) stays in force; IDs here
> are **RR-V01..** and do not collide. Where a risk is shared, the earlier id is cited instead of duplicated.

**Decisions referenced (01 §14):** V1 P1–P4 + essential access as BRD §7 rules · V2 no consumer→vendor
transactions · V3 sequence (guards, permit v0, then packs) · V4 revenue model · V5 split settlement deferred · V6
payables record/export only · V7 pass-only workers · V8 ratings · V9 offline guard · V10 promotional messages · V11
counsel and CA brief · V12 gate options · V13 platform-wide profiles · V14 buyer · V15 related party · V16 "ad-free" ·
V17 association vendor fees · V18 vendor-firm workspace · V19 merged roadmap / D5 · V20 emergency directory · V21
telecom exclusivity. Earlier-study decisions D1–D19 as listed there.

**Scales.** Likelihood (L) and Impact (I): **H** high, **M** medium, **L** low. Rows are grouped by category.

**Owner roles.** Owner · Product · GTM · CFO · Counsel (external) · CA (external) · DPO · CISO · Architect · EM ·
QA · SRE · Support lead.

---

## 1. Register

### 1.1 Regulatory and legal

| ID | Risk | Category | L | I | Owner | Mitigation | Trigger / indicator | Findings | Decisions |
|---|---|---|---|---|---|---|---|---|---|
| RR-V01 | Order-taking or ranking features make PropSquare an e-commerce operator, intermediary or aggregator (GST s.9(5)/s.52, TDS s.393(1), Code on Social Security) even with no money | Regulatory | M | H | Owner + Counsel + CA | P1 as a BRD §7 rule; no booking of third-party supplies; directory terms; CQ-SV01; CA brief | Any feature request with "book", "order", "schedule the vendor"; counsel opinion adverse | R1-F02, R1-F20, R3-F17 | V1, V2, V11 |
| RR-V02 | Consumer→vendor money enters a gateway order or the ledger (vendor as collecting entity, amount on a payment handle) | Regulatory / NN 9 | M | H | Architect + CISO | P2; guards G1–G8 before any vendor code; `relationship_code` pinned (G6); handle is VPA/URL only (G8) | Guard test red; PR touching `public-commands.ts` importers; product ask for "pay vendor" | R2-F01, R2-F02, R3-F17 | V1, V2, V5 |
| RR-V03 | Worker data processed without a valid lawful basis or notice; consent as a condition of work held invalid | Privacy | M | H | DPO + Counsel | WK-04/05 notice and attestation with basis code; CQ-SV03 before gate design; purpose lock (WK-10) | Counsel opinion; regulator guidance on RWA surveillance; worker complaint | R3-F03 | V7, V11 |
| RR-V04 | DPDP main obligations (13 May 2027 per Track G, Gazette to verify) arrive before the vendor model has rights, notice and retention in place | Regulatory | M | H | Owner + DPO | Fold vendor classes into LG-04; retention table (§13 of the model) as seeds; non-user rights path (model §15) | Gazette check; pilot date later than May 2027 without LG-04 closed | R1-F18, R3-F16 | V11 |
| RR-V05 | Aadhaar copies or numbers stored "because the form allowed a file" | Regulatory | H | H | DPO + Architect | `vendors.individual_documents` off; Aadhaar-shaped values refused (VB-09); masked attestation; DOC-07 | Upload of an ID-type document in a pilot; free-text audit finds 12-digit values | R3-F05 | V7 |
| RR-V06 | Ratings or incident records lead to defamation or livelihood claims; intermediary duties (IT Rules) missed | Legal | M | H | Counsel + Product | Ratings deferred (`vendors.ratings` off); DP-01..08; CQ-SV10; takedown runbook before any rating ships | Customer request for public ratings; first appeal; legal notice | R3-F10, R3-F11, R1-F22 | V8 |
| RR-V07 | Gate rules used to block maids or deliveries for defaulting households (coercion; contested legality) | Legal / abuse | H | M | Owner + Product | Essential-access rule as BRD §7; closed rule kinds with no standing predicate; `visitors` binds no `AccountStandingQuery` (G3 test) | Customer asks for "block help of defaulters"; RWA bye-law references | R3-F18 | V1 |
| RR-V08 | Children's data reaches vendors (rosters, names on passes) or minors are tracked at the gate; POCSO duties for clubhouse classes | Privacy (children) | M | H | DPO + Counsel | CHV-01..06; child-facing features blocked on CAP-03 and CQ-SV06 | Club pack pilot with classes for minors; vendor asks for a roster | R3-F12 | V11; earlier D16 |
| RR-V09 | Health conditions inferred from vendor categories (home nurse, counsellor) by guards, committees or reports | Privacy | M | M | DPO + Product | `sensitive` category flag; "personal visitor" label; short retention; no analytics (HV-01..05) | New category without the flag reviewed; report request by category | R3-F13 | — |
| RR-V10 | Promotional vendor content sent through the property's channels without marketing consent (TCCCPR, DPDP, dark-patterns) | Regulatory | M | M | Product + Counsel | Property-authored only; `promotional` category with separate consent; labelled; no paid ranking | Vendor asks to broadcast; template marked transactional but promotional | Track G §6.2 | V10, V16 |
| RR-V11 | State domestic-worker welfare laws (Karnataka draft 2025) create reporting or cess duties for RWAs or platforms | Regulatory | L | M | Counsel | Watch item; no cess collection; at most export counts; CQ-SV12 | Bill enacted; pilot in Karnataka | R1-F21 | V11 |
| RR-V12 | Association vendor fees (L5) or telecom exclusivity held unlawful under state co-operative or telecom rules | Legal | M | M | Counsel + Owner | V17 off by default for individual domestic workers, capped, published; V21 non-exclusive default | Counsel opinion; customer dispute | R1-F10, R1-F13 | V17, V21 |
| RR-V13 | L5 property income pushes an association over the GST threshold or breaks mutuality without the customer noticing | Tax | M | M | CA + Product | GST-threshold monitor per collecting entity; separate entity per tax profile; mutuality warning | Income crosses a configured fraction of the threshold | R1-F11 | V4, V17 |

### 1.2 Security and privacy

| ID | Risk | Category | L | I | Owner | Mitigation | Trigger / indicator | Findings | Decisions |
|---|---|---|---|---|---|---|---|---|---|
| RR-V14 | Pass tokens or handover codes guessed, forwarded or replayed; someone enters or takes a parcel | Security (physical) | M | H | CISO + Architect | PT-01..12; CC-SV01..05; anomaly alerts | Brute-force alert; double check-in spike; parcel dispute | R3-F02 | V9 |
| RR-V15 | Offline gate devices accept revoked or forged passes; offline events replayed | Security | M | H | Architect | Opaque default; signed tokens only under V9 with `kid`, max age, revocation deltas; server re-evaluation (`offline_revoked_late`) | V9 = offline; `offline_revoked_late` rate above baseline | R2-F12, R3-F07 | V9 |
| RR-V16 | Lost or stolen guard device exposes a roster; shared login defeats attribution | Security | H | M | CISO + SRE | GD-01..08: property-scoped device credential, guard PIN, per-shift cache key, remote revoke | Device last-seen gap during shift; device-loss report | R3-F07 | V9 |
| RR-V17 | Guard or staff insider browses residents, phones or household composition | Privacy | M | M | DPO | GD-03/04 least privilege, audited and rate-limited lookups, anomaly alert | Lookup volume anomaly | R3-F07 | — |
| RR-V18 | Cross-tenant leak through multi-tenant vendors or the same worker in many tenants | Security / NN 3 | M | H | Architect + QA | Per-tenant `pass_holder`; org-scoped grants (`subject_org_id`); isolation suite and twin records; `ps_system` path tests | Any red `@isolation` test (release blocker); support ticket "I see another society's worker" | R2-F04, R2-F05, R2-F19, R3-F08 | V7, V13 |
| RR-V19 | Vendor supervisor issues physical access for unvetted people | Security | M | H | Product + CISO | Supervisors request only; household/property approves; per-vendor caps | Supervisor request volume anomaly | R3-F08 | V7 |
| RR-V20 | Aggregator webhooks spoofed, replayed or flooded; rider PII stored | Security | M | M | Architect | ADR-0016 shape, HMAC + timestamp + nonce, replay window, quotas, household confirmation, opaque rider token | Signature-failure or quota-hit alerts | R2-F17, R3-F09 | V12 |
| RR-V21 | Malicious uploads (malware, polyglot PDF, SVG) reach staff devices | Security | M | M | CISO | Document pipeline DOC-01..10, fail closed; AV engine as an approved download | AV detections; quarantine backlog | R3-F05 | — |
| RR-V22 | Worker photos used for face matching or leak home location (EXIF) | Privacy | L | H | DPO | Photo off by default, EXIF strip, thumbnails only, no face recognition | Customer asks for face recognition; flag enabled broadly | R3-F06 | — |
| RR-V23 | Codes, tokens or worker PII leak into logs, traces, Sentry, outbox or messages | Privacy | H | M | CISO + EM | Redaction keys (model §14), `SecretMessageCommand`, allowlist tests per context | Redaction test red; log scan hit | R3-F15 | — |
| RR-V24 | Bulk export of gate or worker data used for profiling or disclosed without process | Privacy | M | M | DPO | Export permission, purpose code, caps, audit; lawful-request runbook O-03 | Export volume anomaly | R3-F23 | — |
| RR-V25 | Delivery or meter data reveals routines ("flat is empty") | Privacy | M | M | DPO | CD-01..06: 30-day delivery logs, aggregated interval reads, cohort ≥ 5 | Report request at unit level | R3-F14 | — |
| RR-V26 | Breach involving non-user workers who cannot be reached in the app | Privacy | L | H | DPO + Counsel | Model §16: property-led SMS or printed notice; affected list by property; CQ-SV08 | Incident with `visitors` data | R3-F28 | V11 |
| RR-V27 | Platform-wide vendor profiles (V13) make PropSquare a fiduciary and enable cross-tenant enumeration | Privacy / architecture | L | M | Owner + Architect | Not built until V2/V13, ADR-0012 amendment and counsel; categories as NULL-tenant rows only | Sales ask for a "verified vendor network" | R2-F16, R3-F27 | V13 |
| RR-V28 | Procurement fraud: one person raises, approves and passes a bill; related-party vendor favoured | Fraud | M | M | CFO + Product | SoD matrix per transition; interest declarations; P4 related-party flag; three quotes as data | SoD exception requests; related-party approvals | R1-F05, T-V30 | V6, V15 |
| RR-V29 | Self-preferencing of the platform owner's affiliates erodes customer trust | Commercial / trust | L | H | Owner | P4; disclosure; no badge without association approval; neutral sort | Affiliate vendor appears in a pilot | R1-F05 | V15 |

### 1.3 Architecture and data integrity

| ID | Risk | Category | L | I | Owner | Mitigation | Trigger / indicator | Findings | Decisions |
|---|---|---|---|---|---|---|---|---|---|
| RR-V30 | Receivables extensions (vendor party, recipient snapshot, origin keys) leave new invoice columns mutable after posting | Integrity / NN 6 | M | H | Architect | Fail-closed `invoice_guard` before VX-05/VX-11 columns; schema test that every column is frozen or allowlisted | Migration adds an invoice column without the guard test | R2-F08 | V19 |
| RR-V31 | Permit saga loses the lift slot, double-drafts fees, or acts on stale events (bounce after activation) | Integrity | M | M | Architect | Permit process manager (SV-04); `invoice.settled`/`reopened` events; aggregate versions; origin keys; liveness sweeper | Permit stuck alert; duplicate-draft test red | R2-F10, R2-F15 | V3 |
| RR-V32 | Metered lines collide with per-period invoice uniqueness; one missing reading holds the maintenance invoice | Integrity | M | M | Architect | VX-07 schedule dimension first; readings in the run snapshot; missing-reading policy per line | Utilities pack scheduled before VX-07 | R2-F09 | V19 |
| RR-V33 | Context sprawl or a shared approval "hub" creates a distributed monolith | Architecture | L | M | Architect | Four new contexts only; approval as pure shared-kernel policy; module dependencies declared | Proposal for a new context or a synchronous approval service | R2-F03, R2-F18, R2-F20 | V19 |
| RR-V34 | Event names or vocabularies break contracts (underscores, `z.enum` for tenant codes) | Contract | M | L | Architect | Kebab-case catalogue; vocabularies as data; oasdiff gate | `EVENT_TYPE_RE` failure; oasdiff break on a code addition | R2-F11 | — |
| RR-V35 | Hot-table CHECK widenings lock `ledger_entry`/`invoice` under ACCESS EXCLUSIVE in production | Ops / integrity | M | M | Architect + SRE | NOT VALID → VALIDATE pattern; migration lint | Migration review finds DROP/ADD on hot tables | R2-F14 | — |

### 1.4 Delivery and scope

| ID | Risk | Category | L | I | Owner | Mitigation | Trigger / indicator | Findings | Decisions |
|---|---|---|---|---|---|---|---|---|---|
| RR-V36 | Vendor tables, roles or flags creep into I7/I8 and delay MVP | Scope / NN 1 | M | H | EM + Owner | "Nothing in I8"; W0 is no-code; BRD amendment first | Any vendor migration or enum in an MVP PR | R3-F20 | V3, V19 |
| RR-V37 | Effort under-estimated (28–44 TI ±30%); packs on the Receivables lane wait for W1–W3a | Delivery | H | M | EM | Three lanes; permit v0 first; offers 4 and 5 marked as Receivables riders; re-size after permit v0 actuals | Permit v0 > 3 TI; W1 slips | R3-F04, R1-F03 | V3, V19 |
| RR-V38 | Missing skills: field UX for guards, offline PWA, integrations, device lab, field support | Delivery | H | M | EM + Product | Staffing table (report §12); without them cap scope at permits and register | Gate pack planned with no field-UX hire | R3-F19 | V9, V12 |
| RR-V39 | Guard UX fails in the field (literacy, languages, low-end devices); guards revert to paper | Product | M | H | Product + QA | Field study in 3–5 societies; device lab; language packs; usability exit criterion (test-strategy §10) | Pilot check-in time > 10 s; paper usage persists | R3-F19, R1-F08 | V9, V12 |
| RR-V40 | Incumbent gate apps do not share APIs; interop needs PII push contrary to the ids-only contract | Product / privacy | H | M | Product + Architect | V12-b gate-lite validated in discovery; interop only pull-by-id with a DPA | Partner refuses pull-by-id | R1-F08, R2-F12 | V12 |
| RR-V41 | Buyer mismatch: vendor layer sold to self-managed RWAs outside Q-11 | Commercial | M | M | GTM + Owner | V14 buyer = tenant; self-managed RWAs only with Q-02 | Pipeline dominated by self-managed RWAs | R1-F04 | V14 |
| RR-V42 | Willingness to pay low against free, ad-funded incumbents; "ad-free" positioning unproven | Commercial | H | M | GTM | Discovery WTP study; V16 definition; segment packs priced with Q-02 | Discovery shows < target WTP | R1-F06 | V4, V16 |
| RR-V43 | Earlier study's D5 (estate-ops partner-led) conflicts with the merged roadmap | Governance | M | M | Owner | V19 confirms or amends D5 before any BRD amendment | BRD amendment drafted without V19 | R1-F03 | V19 |

### 1.5 Operations

| ID | Risk | Category | L | I | Owner | Mitigation | Trigger / indicator | Findings | Decisions |
|---|---|---|---|---|---|---|---|---|---|
| RR-V44 | Gate availability below a physical-control need (NFR-04 99.5% with maintenance windows); unsafe paper fallback | Ops / safety | H | H | SRE + Owner | No gate sale before 99.9% measured for a quarter; no maintenance 05:00–23:00 property time; paper fallback runbook and game day (§2) | Monthly availability < 99.9%; incident during 06:00–10:00 | R3-F22 | V12 |
| RR-V45 | Morning peak overload (2,000 entries/hour/society; 300 societies) | Ops / performance | M | H | SRE + QA | PERF-SV01..05 on staging; `gate_event` monthly partitions; gate events as domain rows, not outbox | p95 > 300 ms at peak; outbox lag growth | R3-F22 | — |
| RR-V46 | Onboarding at scale (1,500–3,000 daily-help links per 1,000 units; 200+ guards and staff) overwhelms customers and support | Ops | H | M | Support lead + Product | Bulk import with notice attestation; QR printing; training kit; go-live checklist (§2 O-08) | Onboarding > planned days per society; import error rate | R3-F23 | — |
| RR-V47 | Support load from gate disputes ("my help was turned away") lands on PropSquare | Ops | H | M | Support lead | L1 at the property, L2 PropSquare; macros; tickets per 1,000 units measured in pilot | Tickets per 1,000 units above plan | R3-F23 | — |
| RR-V48 | Vendor misconduct incidents handled ad hoc; evidence mishandled; police referral by PropSquare | Ops / legal | M | H | Support lead + Counsel | Misconduct runbook O-02; C4 evidence handling; police referral is the property's or resident's act | First incident in a pilot | R3-F11, R3-F23 | V8 |
| RR-V49 | Law-enforcement or court requests answered directly by PropSquare staff | Legal | M | M | Counsel + DPO | Lawful-request runbook O-03; refer to fiduciary; audited purpose-coded export | Request received at PropSquare | R3-F23 | — |
| RR-V50 | Retention sweeper fails silently; worker data kept past its period | Privacy / ops | M | M | SRE + DPO | Sweeper alert on failure or skip; summary audit per run; CLK-SV10 | Missing summary audit for a day | R3-F16 | — |
| RR-V51 | AV scanner outage blocks all document releases (fail closed) and stalls compliance | Ops | M | L | SRE | Backlog alert; runbook; secondary engine option; users told "scanning" | Quarantine age > SLA | R3-F05 | — |
| RR-V52 | Partner outage (aggregator) stops delivery approvals at peak | Ops | M | M | SRE + Product | Manual pre-approval path always available; partner-outage runbook | Partner error rate alert | R3-F09 | V12 |

---

## 2. Operational readiness checklist

Extends R3 §8 (O-01..O-16). Gate: **P** = before pilot, **GA** = before general availability. A pack may not start a
pilot or GA until its items are done. The staging gate PI-01..16 and LG-01..05 are preconditions for everything.

### 2.1 Runbooks (write in `docs/runbooks/`, which today holds only `release-i5.md`)

| # | Runbook | Must cover | Gate | Pack |
|---|---|---|---|---|
| O-01a | Gate outage and paper fallback | Detection (alert or guard call), switch to the printed register template, guard script in regional languages, household approvals by phone through the front desk, **backfill** with `source = manual_backfill` and the entering staff as actor, reconciliation report, post-incident review | P | G |
| O-01b | Guard-device loss or theft | Revoke device credential, rotate offline signing key if relevant, wipe confirmation, incident record, re-enrol | P | G |
| O-01c | Aggregator partner outage | Manual pre-approval path, partner contact, quota reset, backlog drain | P | G |
| O-01d | AV-scanner backlog or outage | Fail closed, user messaging, failover, backlog drain, no manual release | P | R, DH |
| O-01e | Retention-sweeper failure | Re-run per tenant, legal-hold check, audit summary | P | R, G |
| O-01f | Meter-import anomaly | Hold lines, maker-checker review, re-import, `PREVIEW_STALE` handling | P | U |
| O-01g | Permit dispute | Evidence retrieval (UUID keys), deposit decision review, SoD | P | P, DH |
| O-01h | Parcel dispute | Event trail (intake, notification, handover, device, guard), resolution codes | P | G |
| O-01i | Mass credential exposure | Revoke all passes and devices for affected properties, re-issue through `SecretMessageCommand`, guard-verified entry meanwhile | P | G |
| O-02 | **Vendor misconduct** | Intake (resident, guard or staff) → immediate pass restriction with reason code and review date (never auto-block of essential access) → notify the property's committee or manager → evidence handled as C4 (sealed narrative, restricted roles) → police referral is the property's or resident's act, PropSquare never refers → right of reply and appeal → closure with outcome code → never shared across tenants | P | R, G |
| O-03 | **Lawful requests** (police, court, regulator) | Log and acknowledge → refer to the property (fiduciary) and counsel → property produces a scoped, purpose-coded (`lawful_request`), audited export → legal hold on the scope → no direct disclosure by PropSquare unless counsel confirms a direct legal duty (CQ-SV09) | P | R, G |
| O-04 | Breach (non-user extension) | Model §16: affected list by property, SMS or printed notice by the property, partner notification, credential rotation | P | G |

### 2.2 Alerts (added to NFR-13 routing, CLAUDE.md §10 style)

| Alert | Signal | Suggested threshold (proposal) | Pack |
|---|---|---|---|
| Gate check-in error rate | 5xx and timeouts on check-in | > 0.5% over 5 min at any property | G |
| Gate check-in latency | p95 server-side | > 300 ms for 10 min during 05:00–23:00 | G |
| Device silent during shift | Last-seen gap for an enrolled device during its shift | > 10 min | G |
| Offline-queue backlog | Events observed but not received | > 15 min age or > 500 events per device | G |
| Revocation propagation lag | Time from revoke to device acknowledgement | > configured freshness | G |
| `offline_revoked_late` rate | Share of offline events stamped late | Above baseline × 3 | G |
| Pass brute-force pattern | Keypad failures per device or per pass | Lockout triggered | G |
| Handover-code lockout spike | Locked parcels per property | > 3 per hour | G |
| Guard lookup anomaly | Lookups per device per shift | Above baseline × 3 | G |
| Partner signature failures | Webhook verification failures per connection | Any burst ≥ 5 in 5 min | G |
| Partner quota hits | 429s per connection | Sustained 5 min | G |
| AV quarantine backlog / failures | Oldest quarantined object age; scan errors | > 15 min; any engine error | R, DH |
| Document-reminder job failure | Dead letters for reminder jobs | Any | R |
| Permit stuck | Permit in a waiting step past its SLA | Any | P, DH |
| Retention sweep failure or skip | No summary audit for a tenant-day | Any | all |
| Export volume anomaly | Rows exported per user per day for C3/C4 classes | Above cap × 0.8 | R, G |
| Meter-import anomaly | Negative consumption, spikes beyond threshold | Any batch held | U |
| Data-principal request overdue | Requests past their SLA | Any | all |
| Outbox lag, dead-letter growth (existing) | As NFR-13 | Existing | all |

No alert, metric label or log line carries a worker name, phone, token or code (model §14).

### 2.3 Gate availability SLO and paper fallback

| Item | Proposal | Gate |
|---|---|---|
| SLO | Gate check-in 99.9% monthly; p95 < 300 ms; mailroom notification queued < 5 s; revocation effective at the next online check-in | GA (measured for one quarter on production-like load) |
| Maintenance | No planned maintenance on gate endpoints 05:00–23:00 property time; deploys of gate paths outside the morning peak | P |
| On-call | Rotation covering 06:00–10:00 gate peak in every pilot timezone; alert routing decided (doc 04 G7) | GA |
| Paper fallback | Printed register template per gate (pass id, time, direction, guard initials); guard trained; backfill within 24 h with `manual_backfill` source | P |
| Game day | Outage drill and device-loss drill at a pilot society | GA |
| Capacity | PERF-SV01..05, 08, 09 pass on staging; `visitors.gate_event` partitioned monthly | P |

### 2.4 Onboarding at scale

| # | Item | Gate | Pack |
|---|---|---|---|
| O-08a | Bulk worker import: CSV with notice-attestation column, language, verification status codes; validation report; Aadhaar-shaped values refused; dry run | P | G |
| O-08b | QR card printing (batch PDF with UUID-bound tokens, delivered via signed URL, expiring) | P | G |
| O-08c | Guard training kit in regional languages; laminated quick card; video | P | G |
| O-08d | Society go-live checklist: gates and devices enrolled, guard PINs issued, household links reviewed, notice printed and displayed, grievance contact named, retention configured | P | G |
| O-08e | Migration from an incumbent gate app: export from the incumbent by the society, import with consent attestation; no scraping | P | G |
| O-10 | Vendor onboarding: self-service document upload by vendor supervisors (after org-scoped grants); property-side verification checklist per category; "verified means recorded by the property" wording check | P | R |
| O-11 | Directory terms, privacy notice, grievance officer and takedown SOP published (counsel) | GA | R |

### 2.5 Support tiers

| Tier | Who | Handles | Tools |
|---|---|---|---|
| L0 | Household self-service | Add or revoke own help, approve deliveries, see attendance, collect parcels | PWA |
| L1 | Property facility manager / front desk | Gate disputes, "my help was turned away", device resets, guard PINs, parcel disputes, worker rights requests intake | Console, macros, runbooks O-01g/h |
| L2 | PropSquare support | Defects, data-principal request tooling, bulk-import failures, partner connection issues | ADM-06 support session only (time-boxed, audited) |
| L3 | PropSquare engineering / SRE | Outages, security incidents, data integrity | On-call, runbooks |
| Measure | Tickets per 1,000 units per month in the pilot; first-response and resolution times by tier | | Pilot exit metric |

### 2.6 Other readiness items

| # | Item | Gate | Pack |
|---|---|---|---|
| O-14 | Retention configured per class and the sweeper verified on the simulated clock and on staging | P | R, G |
| O-15 | Feature-flag rollout per property; kill switch per sub-feature; rollback tested; **no flag disables a control** | P | all |
| O-16 | Staging gate PI-01..16 and LG-01..05 closed | P | all |
| O-17 | Counsel answers recorded for CQ-SV01..05 (gate and register), CQ-SV06 (club classes), CQ-SV10 (before any ratings) | P | per pack |
| O-18 | Device lab in place and guard flows passing on it | P | G |
| O-19 | DPIA-style assessment for the gate (template; voluntary for PropSquare, offered to the property) | P | G |

---

## 3. Heat map (52 risks)

| | Impact H | Impact M | Impact L |
|---|---|---|---|
| **Likelihood H** | RR-V05, RR-V44 | RR-V07, RR-V16, RR-V23, RR-V37, RR-V38, RR-V40, RR-V42, RR-V46, RR-V47 | — |
| **Likelihood M** | RR-V01, RR-V02, RR-V03, RR-V04, RR-V06, RR-V08, RR-V14, RR-V15, RR-V18, RR-V19, RR-V30, RR-V36, RR-V39, RR-V45, RR-V48 | RR-V09, RR-V10, RR-V12, RR-V13, RR-V17, RR-V20, RR-V21, RR-V24, RR-V25, RR-V28, RR-V31, RR-V32, RR-V35, RR-V41, RR-V43, RR-V49, RR-V50, RR-V52 | RR-V34, RR-V51 |
| **Likelihood L** | RR-V22, RR-V26, RR-V29 | RR-V11, RR-V27, RR-V33 | — |

---

## 4. Review cadence

- **Before the BRD amendment:** RR-V01, V02, V03, V07, V36, V43 (posture, essential access, NN 1, V19).
- **Before guard work (step G):** RR-V02, V30, V33, V34, V35.
- **Before each pack's iteration plan:** the technical, security and delivery rows tagged to that pack.
- **Before any gate pilot:** RR-V14..V20, V39, V44..V48 and every §2 item marked P for pack G.
- **Monthly during pilots:** operational rows (RR-V44..V52) with their indicators.
- A risk closes only with evidence (ruling, opinion, test, metric), recorded against its ID.
