# Review R3 — Security, privacy, delivery, QA and operations

**2026-12-13** · reviewer seats: Security and privacy (CISO / DPO), Delivery (engineering manager), QA and
operations (QA lead, SRE) · **non-binding**

> This review comments on research. It creates no requirement, ruling or decision. Legal statements below
> (DPDP Rules, CERT-In directions) are review-level recall and **must be confirmed by counsel** together with
> LG-04, exactly like the report's own §8. Nothing here may be cited as a requirement.

**Reviewed:** `01-consolidated-report.md`, `02-capability-gap-matrix.md` (+ `.csv`, 101 rows, consistent with
the `.md`), `tracks/A`–`E`. **Context read:** CLAUDE.md §1, §6, §9–16; ADR-0004, 0010, 0013, 0014;
`docs/architecture/README.md` and `04-bigger-picture-readiness-and-gaps.md`; `docs/iterations/I7.md`;
`docs/OPEN_QUESTIONS.md` (Q-02, Q-08, Q-09, Q-13, LG-01..05, PI-01..16, OQ-78, OQ-330, OQ-341, OQ-344,
OQ-376, OQ-381).

**Current state used for this review** (git, not the architecture README, which is stale): I0–I6 tagged
(`v0.1.0-i6.1`, 2026-12-10); I7 in progress on `i7-communications` (slice 4 review-fix round; slices 5–9
open); I8 not started; staging not provisioned (no Dockerfiles, Helm, Terraform beyond a bucket template;
PI-01..16 all Open); LG-01..05 open; `docs/runbooks/` absent; alert routing undecided (doc 04 G7).

---

## 1. Verdict

**Accept the study's direction with major changes. Do not start any build before MVP launch.**

- The boundary principle (§3) is the right security control: no patient, clinical or academic record ever
  enters PropSquare. It removes most of the health-data risk at the design level.
- The report is **weak on security and privacy for the people it newly brings in**: children, guardians in
  dispute, sponsors, vendor technicians and refund payees. It mentions DPDP consent but has no threat model,
  no breach-notification duty, no retention-per-class, no custody semantics, no guardian-verification rule, no
  age-of-majority transition and no money-out fraud controls beyond "approval and separation of duties as
  PAY-07".
- **Sizes are understated** and the plan has no critical path. Seven of the 18 themes land in Receivables,
  which CLAUDE.md §3 keeps as one context with one lock order, so those themes serialise. My estimate is
  **about 23–32 team-iterations for W0–W4 + W6, plus 10–12 for W5**. Remaining MVP work is about 4–6.
- **W0 "while I8 touches them" conflicts with non-negotiable 1.** I8 may build only BRD-tagged MVP items.
- **Test and operations strategy is missing.** Section 13 says dev-ready test strategy and risk register are
  in `artifacts/`, but that folder is empty. `README.md` and `03-cross-functional-review.md` are also linked
  and do not exist.

---

## 2. Findings

Severity: **critical** = must change before the report goes to the business; **major** = must change before
any BRD revision; **minor** = editorial or follow-up.

| ID | Sev | Persona | Finding | Recommendation |
|---|---|---|---|---|
| R3-F01 | critical | Security/DPO | **Children's data has no threat model.** The report reduces DPDP for children to "consent ledger, guardian as consent-giver". It does not cover: who may become a guardian (guardian impersonation); custody restrictions and separated parents seeing each other's contact details, address, payments or receipts; a child turning 18 (consent and access must pass to the student, and guardian visibility must end or need the student's consent); or support-session and export access to child records. | Add a children's-data section with these controls: guardian links created only by the institution (staff-verified or ERP roster), never by self-service join request (the residency join flow must refuse dependents); visibility and custody flags per relationship, enforced in application use cases and returning 404, not 403; immediate session revocation when a link is revoked; no cross-guardian disclosure (payer name on a receipt is shown only to that payer and staff); a scheduled, simulated-clock-tested majority transition; ADM-06 support sessions need a stated purpose before they show child records. Hand it to counsel with LG-04. |
| R3-F02 | critical | Security | **Money-out fraud is unaddressed.** CAP-08 adds refund payouts and bank batch files. This is the first time PropSquare would move money **out**, and the first time it would store bank details of individuals (guardians, students). Today it stores only the collecting entity's details. Classic attacks: changing a payee's bank account before a deposit refund; one insider who both raises and approves a refund; editing the batch file between download and upload to the bank; duplicate payout on retry. | Prefer refund-to-source through the gateway (no payee bank data stored). Where a bank payout is unavoidable: payee bank details envelope-encrypted like `RECEIVABLES_KEK` data and write-only; bank-detail change followed by a cooling-off period, a notice to the **previous** contact and a fresh approval; name match or penny-drop verification through the customer's own provider; a three-way separation-of-duties matrix (detail editor ≠ requester ≠ approver, self-approval forbidden as today); per-day and per-payee limits; idempotency key per payout; batch file hash recorded and checked against the bank return. **Payout truth needs a ruling.** Non-negotiable 9 covers gateway-confirmed collections only; a bank-file payout is confirmed only by a bank statement (PAY-15 is R2). Until that ruling, a refund posts as "payout requested" and becomes final only on confirmation. |
| R3-F03 | major | Delivery | **W0 "write new enums as data while I8 touches them"** (§10) would put out-of-BRD work into an MVP iteration (non-negotiable 1). It also changes `z.enum`s in published contracts: oasdiff-breaking, 3–5 layers per enum. | Remove it from W0. Before launch, only the zero-code items in §5.3 below. **One option for the owner:** decide before external API consumers exist whether response enums for template code, unit kind and occupancy kind become open strings with documented known values. That is one breaking change now instead of a `/v2` later. It needs a BRD/owner ruling, not an engineering choice. |
| R3-F04 | major | Security | **The PII contract test is a denylist** ("rejects any integration payload schema that carries a name, UHID or diagnosis field", §3). OQ-341 already found that a key denylist leaked (`invoiceNo`, `phone`, `pan` passed) and replaced it with an allowlist by key suffix. | Integration and outbound-webhook payloads use the OQ-341/OQ-345 allowlist: `*Id` UUIDs, `*Minor`, `*At`, codes. Free text is banned. The CI lint walks the OpenAPI and event schemas under `contracts/integrations/**` and fails on any key outside the allowlist. |
| R3-F05 | major | Security/DPO | **No breach-notification duty.** Doc 04 already lists it as `[TBD / PENDING]`. Children's and guardian data raise the stakes. As I recall them (to confirm with counsel): DPDP Rules require notice to the Board and to affected principals without delay, with a detailed report within 72 hours; CERT-In's 2022 directions require incident reports within 6 hours and 180 days of logs kept in India. As a processor, PropSquare must also notify each fiduciary (tenant). | Add to §8 and §11: a breach runbook (detect → classify → notify tenant-fiduciaries → support their notices), processor-to-fiduciary terms in the customer agreement, and a log retention configuration that meets the confirmed period. It is an **MVP** need, so route it through LG-04, not the expansion. |
| R3-F06 | major | Security/DPO | **Crypto-shredding does not cover the new people.** ADR-0014 addendum A derives a subject id from the user id or from an HMAC of an email/mobile. A dependent child has neither. OQ-78 shreds the invoice bill-to name only; the report adds beneficiary and "received from X on behalf of Y" names, admission/enrolment numbers, PAN (80G donors, TDS lessees), and recipient GSTIN legal names of individuals. | Define the subject id for a dependent as its member id. Make the subject of each name field on financial documents explicit (bill-to, beneficiary, payer). Extend OQ-78 shredding to beneficiary and payer names. Add admission number, enrolment number, APAAR reference and PAN to the PII classification used by logs, Sentry scrubbing, the audit side-car and the OQ-341 guard. Erasing a guardian must not shred the child's key, and the reverse. |
| R3-F07 | major | Security/DPO | **No retention per data class.** The only retention mechanism today is audit partition drop (8 years), plus OQ-381's callback purge; soft delete is not erasure. New classes have different clocks: child profile (exit + X), consent records (life of consent + limitation period), attendant and visitor passes (days), anti-ragging undertakings (per session), BMW logs (5 years per Track B), child booking history (minimal). | Add a retention table per data class to the report (owner and counsel fill in the periods). Recommend a generic retention-policy-as-data mechanism with a `ps_system` sweeper that enumerates tenants and runs as `ps_app` per tenant, shreds instead of deleting where finance retention applies, and has isolation tests. |
| R3-F08 | major | Security | **Health inference survives opaque ids.** Opaque ids stop UHIDs leaking, but these still leak: (a) structure labels ("Oncology Ward", "De-addiction Unit") combined with attendant or visitor passes (name + mobile) disclose a patient's condition through a third party; (b) free-text helpdesk or housekeeping tickets fed by HIS "bed vacated" events; (c) the clinic "today board" shows doctor and speciality per chamber. | Attendant and visitor passes are never linked to bed, ward or admission token below the building level; the HIS sends a count-limited pass token only. No free text in HIS-sourced tickets (codes only). Speciality on the today board is a per-doctor opt-in. Add these to §3 as boundary rules. |
| R3-F09 | major | Security/DPO | **Sensitive attributes creep in through allocation and concessions.** Hostel pools (gender, year, **category**), concessions (need-based, RTE, staff ward) and accessible-room priority bring in caste category, family income and disability or medical status. The last is health data. | Store each pool or concession attribute as a coded eligibility flag that the institution asserts, never the underlying document or diagnosis. Medical priority is a boolean "priority granted" with no reason. Audit side-car PII covers these flags. Never expose them in reports below aggregate level. |
| R3-F10 | major | Security | **Third-party payer spoofing.** CAP-04 prints "received from Bank X / sponsor Y on behalf of student Z". For online payments the payer identity is self-asserted. A sponsor portal or statement could show one sponsor another sponsor's students. A PAY-12 payment link sent to a guardian exposes the child's dues to anyone who gets the link. | Payer party on a receipt is either verified (staff-recorded offline, or the payment came from a sponsor's authenticated service account) or labelled "paid online by payer-declared name". Sponsor reads are scoped to the earmarked accounts, with isolation tests. Payment links are short-lived, single-account, show the first name and amount only, and never carry the number (ADR-0008). |
| R3-F11 | major | Security | **SSO, SCIM and service accounts are listed as features with no threat analysis** (CAP-14, CAP-15). Risks: a tenant-A identity provider signing in a global user who also holds tenant-B grants; account linking by unverified email (pre-account takeover); SCIM and API tokens as new long-lived tenant credentials; deprovisioning lag; SSRF through customer-supplied outbound webhook URLs. | An SSO session is scoped to the tenant whose IdP asserted it; switching to another tenant (ADR-0013 `POST /auth/context`) needs that tenant's own authentication. Link accounts only on verified email. SCIM and API tokens: stored hashed, scoped to tenant (and property and permission set), rotatable, audited, rate-limited, never returned after creation. Deprovisioning revokes sessions within a stated SLO (IAM-09 path). Outbound webhook URLs: HTTPS only, resolved-IP denylist for private, link-local and metadata ranges, HMAC-signed, ids-only payload, auto-disabled after repeated failures. |
| R3-F12 | major | Security | **Vendor technicians across tenants** (§11, Track B R11): "global user with roles per tenant" is right, but a stolen technician phone then opens many hospitals. | Grants with an expiry for vendor staff. MFA (IAM-08) mandatory for any user with grants in two or more tenants. No cross-tenant inbox, search or notification aggregation. Each tenant revokes on its own, and a platform-level "suspend user" exists for vendor offboarding. Isolation test: a user with grants in A and B sees nothing of A while in B context (API, worker notifications, in-app centre). |
| R3-F13 | major | Security | **Public receipt verification** stays safe only if nobody widens it. ADR-0008 returns number, date, amount, property name and validity. The expansion wants beneficiary and payer names on documents, and a property name can itself be sensitive (a de-addiction centre, an IVF clinic, a girls' hostel). | Record in §11 that the public verification payload is frozen. Beneficiary, payer, child or patient names are never added. Tenants may set a neutral "verification display name" per property. QR receipts for minors carry no child name on the public page (already true; state it as a test). |
| R3-F14 | major | Delivery | **Sizes are understated and there is no critical path.** W1 is called "L" but holds six themes, three of them money-path (CAP-07, 08, 09, 10). Hostel/PG is "M" but needs consent (counsel-gated), guardian modelling, stay deposits and refunds: that is **L**. Receivables themes serialise (one context, one lock order, one posting path, migration contention). | Replace S/M/L with the team-iteration table in §4 below, mark the Receivables stream as the critical path, and name the external gates (counsel, CA, owner rulings on BR-BIL-01, BR-PAY-08, payout truth) as path items. |
| R3-F15 | major | Delivery | **Two roadmaps risk.** Waves W0–W6 overlap the BRD's own R1–R3 (BIL-15/16/17, PAY-13, BKG-13..16, IAM-10/11, ADM-09). A separate wave plan will compete with R1 planning. | Re-express the waves as **amendments to R1/R2/R3** in the BRD revision: each theme either joins an existing release or is a new tagged requirement. Waves stay a research view only. |
| R3-F16 | major | QA | **No test strategy, seed or E2E journeys** for any theme, although §10 claims "dev-ready … test strategy" in `artifacts/` (empty). | Adopt §5–6 of this review as the starting strategy. Require each theme's BRD requirement to name its concurrency, isolation and simulated-clock tests. |
| R3-F17 | major | Ops | **No operational model for the new risks.** FM sells 24x7, but NFR-04 is 99.5% with a 06:00–23:00 window, alert routing is undecided (G7) and there are no runbooks. Refunds, consent and compliance reminders add new failure modes. | Add the runbook, alert and SLO list in §7. Sell FM (CAP-16) only after R2's 99.9% is **measured** for at least one quarter and an on-call rotation exists. |
| R3-F18 | major | Security/DPO | **Processor and fiduciary roles are not stated per vertical.** Track D says the school is fiduciary and PropSquare a processor. That fails for third-party PG operators (no educational exemption, per the report) and for any feature PropSquare markets directly to guardians. | Add a role table (fiduciary / processor / consent manager, if any) per offer. Prohibit PropSquare-originated marketing to guardians or students. Flag consent-manager registration (reported as from Nov 2026) as out of scope unless counsel says otherwise. |
| R3-F19 | minor | DPO | The existing **residential** product already holds minors as `family` members (doc 04 G4). Children's-data duties are not only an expansion problem. | State it in §8 and fold children's data into the LG-04 brief now. That costs no engineering. |
| R3-F20 | minor | QA/DPO | Track D's point that SES open/click tracking (OQ-376) must be off for any child recipient did not reach the report. | Carry it into CAP-03 and §11; add a test (see §5, CAP-03). |
| R3-F21 | minor | Delivery | **Stale status source.** §4 says "Status per `docs/architecture/README.md`", which still shows I5 in progress. In fact I6 is released and I7 is in progress. | Cite git tags and `docs/iterations/I7.md`, or add an as-of note. |
| R3-F22 | minor | Delivery | **Broken links.** §13 links `README.md`, `03-cross-functional-review.md` and `artifacts/*`, which are missing or empty. §4 cites "the cross-functional review" as if it already existed. | Create them, or mark them "to be produced after review" and point §4 at the reviews folder. |
| R3-F23 | minor | QA | The matrix keeps raw effort in mixed units (slices, iterations, weeks). | Add a normalised team-iteration column after refinement (§4 gives first values per theme). |

---

## 3. Threat model (expansion delta)

STRIDE plus LINDDUN (privacy) view of what the expansion **adds** to doc 04 §3a. NN = CLAUDE.md
non-negotiable; § = CLAUDE.md section.

| # | Threat | Asset / actor | Category | Control required | Maps to | In report? |
|---|---|---|---|---|---|---|
| T01 | Adult claims to be a child's guardian (self-service join, forged relationship) | Child record, dues, receipts | Spoofing | Guardian link only by institution (staff or ERP roster through a service account). Join requests refuse dependents. Verification basis recorded in the consent ledger. | NN3 (404), §11 BR-ACC-01 in use cases | No |
| T02 | Separated parent sees the other's contact, address, payments, receipts or concessions | Guardian PII, financial data | Disclosure / linkability | Per-relationship visibility and custody flags. Payer-scoped receipt reads. Split-payer documents show only that payer's share. 404 on restricted records. | NN3, §11, ADR-0014 | No |
| T03 | Custody order not applied quickly | Child data, location of school | Disclosure | Staff "restrict guardian" action: revokes the link, revokes sessions, audited, takes effect on the next request (ADR-0013 session check) | IAM-09 path, ADM-01 | No |
| T04 | Child turns 18 and the guardian keeps access | Student data | Disclosure / non-compliance | Majority transition job (simulated clock); student consent re-captured; guardian visibility ends unless consented | §13 injected clock | No |
| T05 | Child tracked or profiled (open/click, engagement analytics, booking behaviour) | Child | Detectability / non-compliance | Children are never message recipients for non-transactional content. Open/click tracking off for child recipients (OQ-376). Child-level features excluded from reports and forecasting. | §10, BR-COM-05 | Partly (§8) |
| T06 | Health inference via attendant passes, ward labels or free-text tickets | Patients (third parties) | Disclosure / identifiability | Passes not linked below building. Codes only from HIS. No free text in integration payloads. | §3 boundary, §10 | Partly (opaque ids only) |
| T07 | PII in integration or webhook payloads | Students, guardians, doctors | Disclosure | Allowlist PII guard (OQ-341 pattern) on all integration and event schemas | §10, NN14 | Denylist only |
| T08 | Payee bank account changed before a refund | Deposits, refunds | Tampering / fraud | Write-only encrypted bank details, cooling-off, notice to old contact, re-approval, name match | NN6, NN9, §11 | No |
| T09 | Insider raises and approves own refund or write-off | Money-out, adjustments | Elevation / fraud | Separation-of-duties matrix (editor ≠ requester ≠ approver), limits, audit, daily payout report to the tenant admin | PAY-07 pattern, ADM-01 | One line (§11) |
| T10 | Batch payout file altered before bank upload; duplicate payout on retry | Money-out | Tampering | Hash recorded at generation, checked on bank return; idempotent payout id; payout final only on bank confirmation | NN6, NN9 (ruling needed) | No |
| T11 | Payer identity spoofed on a "received on behalf of" receipt | Receipts | Spoofing / repudiation | Verified versus declared payer labels; sponsor payments only through an authenticated sponsor account | NN6, RCT | No |
| T12 | Sponsor sees other sponsors' beneficiaries | Sponsor statements | Disclosure | Earmark-scoped reads, isolation tests | NN3 | No |
| T13 | Public verification page widened to show names; sensitive property names | Public endpoint | Disclosure | Frozen payload; neutral verification display name | NN8, ADR-0008, ADR-0017 | No |
| T14 | Tenant-A IdP signs a user into tenant B; unverified email account linking | Identity | Spoofing / elevation | SSO session scoped to the asserting tenant; re-authentication on context switch; verified-email linking only | NN3, ADR-0013 | No |
| T15 | Leaked SCIM or API token; deprovisioning lag | Tenant data | Spoofing / elevation | Hashed, scoped, rotatable tokens; audit; deprovision SLO; rate limits | §11, ADR-0010 | No |
| T16 | SSRF via customer webhook URL | Platform network, cloud metadata | Elevation | Egress denylist on resolved IPs, HTTPS only, egress proxy, no redirects | §11 | No |
| T17 | Vendor technician device stolen | Many tenants | Spoofing | MFA for multi-tenant users, grant expiry, platform suspend | NN3, IAM-08 | Partly |
| T18 | Sensitive eligibility attributes (category, income, disability) exposed | Students, staff | Disclosure / non-compliance | Coded flags, no documents or reasons, aggregate-only reporting, audit side-car PII | §10, ADR-0014 | No |
| T19 | Erasure of a dependent impossible, or shreds the wrong person | Child, guardian | Non-compliance | Member-id subject; per-person keys; tests that guardian and child erasure are independent | ADR-0014 | No |
| T20 | Data kept beyond purpose (passes, child bookings, consent after withdrawal) | All new classes | Non-compliance | Retention policy as data, `ps_system` sweeper with isolation tests | §6 roles, NN3 | No |
| T21 | Breach not notified in time (DPDP, CERT-In, fiduciary contract) | All | Non-compliance | Breach runbook, contacts, 6 h / 72 h clocks (counsel to confirm), log retention | NFR-10, §10 | No |
| T22 | Third-party funds collected (doctor fees) | Payments | Regulatory (PA) | Already covered: never collect for another entity without its own collecting entity and credential | NN9, Q-13 | Yes (§11) |
| T23 | Bulk export of student or guardian lists | Exports | Disclosure | Export permission, audit (already ADM-01), row cap or async export with signed URL, watermark | ADM-01, API-07 | No |

---

## 4. Delivery estimate

**Unit: team-iteration (TI)** = one iteration in the current workflow: plan, owner approval, about 8–10
vertical slices with architect, security, tenancy and contract-tester reviews and fix rounds, then sign-off.
Calibration from git: I5 took about 4 calendar days (tagged 2026-11-29) and I6 about 11 (2026-12-10), and I7
has run 3 days and is in slice 4 of 10. So **1 TI ≈ 1–2.5 calendar weeks at today's pace**, or 2–3 weeks for a
conventional 5–6 engineer team.

**Assumptions:**

1. One Receivables stream at a time (single context, lock order in CLAUDE.md §7, migration contention on the
   posting path).
2. Up to two other streams in parallel in other contexts. The owner's review and approval capacity, not
   engineering, is the real limit on parallelism.
3. Counsel, CA and owner-ruling lead times are **outside** the TI numbers and sit on the critical path.
4. Estimates include tests, OpenAPI, seed, web screens at 360 and 1280 px, and changelog (CLAUDE.md §16).
5. Ranges are ±30% research-grade.

### 4.1 Remaining MVP (for comparison)

| Item | TI | Notes |
|---|---|---|
| I7 slices 5–9 | 0.5–0.7 | In progress |
| I8 (reports, hardening, all NFRs, deferred registry/residency screens, API-08 `fields` on 39 reads, ADM-03/06, ORG-05–07, IAM-08) | 1.5–2 | Largest remaining iteration |
| Staging and production infrastructure (Dockerfiles, Terraform, Helm, vault, PI-01..16 evidence, restore drill) | 1–1.5 | Can run in parallel with I7/I8; every "on staging" exit depends on it |
| Security assurance (threat model, ASVS L2, pen test, fixes) | 0.5–1 | I8 exit "no high findings" |
| Runbooks, alert routing, on-call | 0.3–0.5 | Doc 04 §6, G7 |
| **Total remaining MVP** | **≈ 3.8–5.7** | Plus external LG-01..05 |

### 4.2 Expansion waves

| Wave | Themes (TI each) | TI total | Report's size | Streams | External gates on the path |
|---|---|---|---|---|---|
| W0 | CAP-01 registries and `hasUnits` from the property copy (0.7–1) | **0.7–1** | S–M | tenancy + registry + residency + bookings contracts | BRD revision; contract-version decision (oasdiff) |
| W1 | CAP-10 multi-entity (1), CAP-09 GST/TDS/bill of supply (1–1.5), CAP-07 adjustments (1–1.5), CAP-08 deposits/refunds/money-out (1.5–2), CAP-12 booking extensions (1.5–2), CAP-14 custom roles (+SSO 0.5) (1–1.5) | **7–9.5** | L | Receivables ×4 serial; bookings and identity parallel | CA (LG-05 extended); payout-truth ruling; SoD matrix |
| W2 | CAP-02 person model (1.5–2), CAP-03 consent (1–1.5), CAP-04 payer model (1.5–2) | **4–5.5** | L | residency/identity + communications parallel; CAP-04 in Receivables | Counsel on children (LG-04 extended); BR-PAY-08 ADR (family payment) |
| W3 | CAP-05 billing calendar and instalments (2–3), CAP-06 rating bases (1–1.5), CAP-11 lease schedules (1.5–2) | **4.5–6.5** | L–XL | Receivables serial; leasing context parallel if F3 | BR-BIL-01 amendment (BRD §7); numbering-FY ruling (CA) |
| W4 | CAP-13 allocation engine (1.5–2), CAP-15 integration platform (2–3) | **3.5–5** | L | parallel to W3 (no Receivables) | Partner ERP contract; PII allowlist |
| W5 | CAP-16: compliance register (1–1.5), helpdesk (3), assets/PPM (3–4), vendors (1.5), visitors (1.5–2) | **10–12** | XL | new contexts, parallel | Product-line funding decision (D5); IFM partner |
| W6 | CAP-17 portfolio and comms scale-out (1.5–2), CAP-18 scale and 99.9% (2–3, mostly infra/perf) | **3.5–5** | L | infra/perf stream | R2 99.9% target, zero-downtime deploys proven |
| **Sum** | | **W0–W4 + W6: 23–32.5; W5: 10–12** | | | |

### 4.3 Critical path

**Receivables stream (serial, about 11–16 TI):** CAP-10 → CAP-09 → CAP-07 → CAP-08 → CAP-04 → CAP-05 →
CAP-06. Every step changes the posting path, ledger entry kinds or number series, and each one reopens the
BR-MNY concurrency suite.

**Gates on the path:**

- MVP launch;
- BRD revision;
- CA ruling (exempt and bill-of-supply lines, TDS, numbering FY);
- counsel ruling (children, processor role);
- owner rulings (BR-BIL-01, BR-PAY-08, payout truth).

**Shortest path to the first wedge (Hostel/PG):** W0 (0.7–1) → CAP-02-lite (guardian occupancy, member
attributes, dependent without contact: 1–1.5) ∥ CAP-03 (1–1.5) → CAP-08 stay deposit and refunds (1.5–2) →
CAP-09 subset (exempt accommodation line, bill of supply: 0.5–1) → hostel template, seed, E2E-V01/V02 (0.5).
That is **≈ 5–7 TI after launch, plus counsel**. The report says M.

**Runs in parallel with the Receivables stream:**

- CAP-12 bookings;
- CAP-14 identity;
- CAP-13 allocation;
- CAP-15 integration;
- CAP-16 estate operations;
- CAP-18 performance.

**Must wait for MVP launch:** everything that builds. The concrete waits:

- CAP-18 needs staging and production metrics;
- W5 needs 99.9% measured;
- CAP-08 needs I5–I6 payments in production use first, so that refund flows extend proven code.

### 4.4 What should happen before MVP launch (and nothing else)

None of these items builds out-of-BRD code:

1. **Triage H2** (`hasUnits` from the live template) through `docs/OPEN_QUESTIONS.md`. It may be an MVP defect
   against BRD §5. If it is, fix it inside I8 as a defect, not as W0.
2. **Fold children's data and the processor role into the LG-04 counsel brief** (already needed: residential
   family members include minors, doc 04 G4). Add the breach-notification and log-retention questions (R3-F05).
3. **Fold exempt or bill-of-supply lines and the IGST question into the LG-05 CA brief.** H14 (0% stands for
   every non-taxable case) may already matter for RWA maintenance.
4. **Owner decision (optional):** open response enums before external API consumers exist (R3-F03).
5. **Design hygiene, no code:** I7/I8 reviewers do not add new closed vocabulary enums to published contracts
   where a reference-data table already exists.

**Distraction risk: high.** I7 has needed several review-fix rounds per slice. I8 is the largest remaining
iteration. Staging, 16 PI gates, 5 launch gates and all runbooks are open. Any wave work before launch would
push the I8 exit ("all E2E on staging") further out. The report's D3 ("after MVP launch") is right; its W0
wording undercuts it.

---

## 5. Test strategy per theme

Applies CLAUDE.md §13 unchanged:

- every test name starts with the new requirement ID once assigned;
- Vitest domain tests at ≥ 80% line coverage;
- Testcontainers integration tests with real Postgres and Redis;
- isolation tests for every endpoint, worker job and `ps_system` path;
- an injected clock for every time rule;
- synthetic data only.

Until IDs exist, the placeholders below use the theme id.

| Theme | Unit (domain, pure) | Integration and isolation | Concurrency harness (`pnpm test:concurrency`) | Simulated clock | Contract / privacy |
|---|---|---|---|---|---|
| CAP-01 | Registry validation; template copy immutability | Template change does not alter an existing property (`hasUnits` from the copy); registry rows tenant-scoped or platform-read-only | — | — | oasdiff: open-enum behaviour; unknown kind round-trips |
| CAP-02 | Relationship rules, custody visibility function, dependent without contact | Restricted guardian gets 404 on child, invoices, receipts; join request for a dependent refused; cross-guardian receipt read 404 | Two staff linking the same guardian concurrently: one link | Majority transition at 00:00 property time on the 18th birthday | Dependent has no mobile/email fields in `/me` payloads |
| CAP-03 | Consent state machine per purpose and version | No announcement or WhatsApp without consent; withdrawal stops queued non-transactional messages (`cancelled`); child never a promotional recipient | Withdrawal racing a fan-out: no send after the withdrawal commit | Consent expiry and re-consent reminders | Open/click tracking off for child recipients (OQ-376); consent ledger append-only (no UPDATE/DELETE grant test) |
| CAP-04 | Multi-account allocation order; split-payer shares | Sponsor scoped to earmarked accounts; family payment across siblings | **Two guardians paying overlapping sibling sets at once**; duplicate webhook for a family order (BR-PAY-02); lock order ascending account id | — | Payer label verified/declared on the receipt; numbers never in links |
| CAP-05 | Term, instalment and academic-year calendars; pro-rata per period | Several concurrent schedules per account; numbering stays per FY | **Two instalment runs on overlapping schedules**: no duplicate demand (BR-BIL-01 as amended); crash mid-run resumes | AY ≠ FY rollover (April numbering, June academic start); instalment due dates | — |
| CAP-06 | Revenue share / minimum guarantee, slabs, meters | Turnover declaration audited | Late declaration racing an invoice run | Declaration deadline | — |
| CAP-07 | Late fee variants, concessions, credit notes | Approval SoD; credit note never edits a posted invoice (NN6) | Concession approval racing a run | **Late fee day boundary in property timezone**; waiver window | — |
| CAP-08 | Deposit liability, deductions, refund slabs (UGC, 10-day coaching) | Payee bank data write-only; SoD matrix; payout final only on confirmation | **Double-approve and retry: one payout**; refund racing a deposit deduction; batch generation twice: one file | Cooling-off after bank-detail change; refund SLA timers | Payee details never in logs or Sentry (scrub test); hash check on bank return |
| CAP-09 | IGST vs CGST/SGST, place of supply, bill of supply, TDS receivable | Exempt and taxable lines split documents correctly | — | FY boundary for TDS certificates | PAN classified as PII |
| CAP-10 | Entity selection by charge head | Series per entity; gateway credential per entity; webhook resolves the right credential | **Concurrent postings to two entities' series: gapless each** (BR-MNY-05) | — | — |
| CAP-11 | Escalation and lock-in schedule | Leasing publishes schedules; only Receivables posts | — | Escalation and expiry alerts | Outbox event schema additive |
| CAP-12 | Recurrence expansion, composite all-or-nothing, nightly ranges | Bill-to-account rolls into the next run | **Recurring series vs single booking for the same slot**; composite chamber + equipment against two bookers; **nightly stays across midnight with hold expiry** (E2E-07 style, 50 clients) | Series end dates; hold expiry | — |
| CAP-13 | Seeded ordering, pools, groups, offer/accept/lapse | Confirmed run immutable; auditable seed | **Two offers racing for the last bed; accept racing lapse at the deadline**; two staff confirming one round | Offer lapse at the deadline | Eligibility flags coded, no reasons |
| CAP-14 | Permission catalogue composition | Custom role cannot exceed the creator's level (`below_own_level`); SSO session tenant-scoped; vendor user with A and B grants isolated | SCIM deprovision racing a refresh: session dead | Grant expiry | SCIM and API tokens hashed, never returned |
| CAP-15 | Webhook signing, retry policy | Service-account tenant resolution; inbound roster sync idempotent | Duplicate and reordered roster events | Subscriber auto-disable | **Allowlist PII guard on every integration and event schema** (R3-F04); SSRF tests on private, metadata and redirect targets |
| CAP-16 | Register expiry, PPM schedules | New contexts in the isolation suite (auto from `pg_namespace`, OQ-344) | Ticket assignment race | **Compliance-register expiry reminders** | No free text from HIS |
| CAP-17 | Group/region aggregation | Region admin sees only its properties | — | — | Regional templates render all merge fields |
| CAP-18 | — | — | — | — | **k6 at 30,000 persons**, below |

**`ps_system` isolation additions** (each named, each with an explicit tenant, NN3):

- instalment and term schedulers;
- allotment round scheduler;
- consent-expiry and majority-transition sweepers;
- retention sweeper;
- compliance-reminder scheduler;
- payout-confirmation poller;
- SCIM endpoint tenant resolution;
- inbound integration webhook tenant lookup;
- outbound webhook relay.

**k6 and scale (CAP-18).** New seed "Meadows University" with 30,000 members, 12,000 beds and 4 entities.
Targets are proposals for the BRD revision:

| Workload | Target |
|---|---|
| Invoice or instalment run, 30,000 accounts | Under 45 min, resumable, no duplicates (NFR-02 extrapolated) |
| Announcement fan-out to 30,000 recipients | Resumes after a crash with no duplicates (I7 slice 7 pattern at 6×) |
| Allotment round, 10,000 applicants | Under 5 min |
| Term-start fee rush | 2,000 concurrent payers for 30 min at NFR-01 p95 |
| RLS query plans | Captured at this size |

**Seed per new template** (synthetic only, all under the existing seed's tenant plus a second tenant for
isolation):

| Property | Template | Contents |
|---|---|---|
| Meadows Student Residency | Hostel/PG | 40 rooms × 3 beds; 2 minors with guardians, 1 with custody restriction |
| Meadows Medical Plaza | MOB | 12 chambers, 2 equipment amenities, 1 lessee organisation with a TDS-deducting flag |
| Meadows Hospital Campus | Hospital estate | 2 collecting entities, 4 outlets with revenue share, staff quarters, guest house |
| Meadows Public School | School | 300 students, sibling families, an RTE sponsor, a split-payer pair |
| Meadows University | University | The k6 scale property above |

All identifiers (PAN, GSTIN, admission numbers) are generated from a reserved, documented test pattern.
They are never copied from real entities.

---

## 6. Proposed E2E journeys

Existing journeys E2E-01..10 and OPS-01..05 stay as they are. The new IDs below are proposals, renumbered at
BRD revision.

| ID | Journey | Proves | Wave |
|---|---|---|---|
| E2E-V01 | Hostel onboarding: template → rooms → beds (bulk) → guardian linked by staff → consent recorded → student check-in | CAP-01/02/03; no bed let twice (`0011` exclusion) | W0–W2 |
| E2E-V02 | Hostel month and exit: rent + mess run → payment → check-out inspection → deposit deduction → refund requested, approved by a second user, confirmed | CAP-08 SoD, NN6, payout truth | W1 |
| E2E-V03 | MOB chamber: weekly recurring series (one conflict reported) → bill-to-account → monthly invoice with IGST and recipient GSTIN → payment net of TDS → TDS receivable | CAP-09/12 | W1 |
| E2E-V04 | Hospital campus multi-entity: outlet turnover declaration → revenue-share invoice (entity A) and quarters licence fee (entity B), separate gapless series and gateways | CAP-06/10 | W1–W3 |
| E2E-V05 | Guest house nightly stay: 50 parallel clients, multi-night ranges across midnight, one winner, holds expire | CAP-12, E2E-07 pattern | W1 |
| E2E-V06 | School term: instalment demand for siblings → one family payment → one or N receipts per the ADR → late fee on the simulated clock → concession credit note with approval | CAP-04/05/07 | W2–W3 |
| E2E-V07 | Separated parents: split payer by head, each sees only their own share and receipts; custody restriction applied → restricted parent gets 404 and their sessions end | CAP-02, T02/T03 | W2 |
| E2E-V08 | Child lifecycle: consent withdrawal stops non-transactional messages → 18th birthday transition (simulated clock) → erasure request shreds the child's key only | CAP-03, ADR-0014 | W2 |
| E2E-V09 | Hostel allotment round: applications, pools, seeded order, offer → accept / lapse → waitlist promotion; seed reproduces the result | CAP-13 | W4 |
| E2E-V10 | ERP integration: service account syncs the roster (opaque ids) → outbound webhook (signed, ids only) → PII allowlist contract test green | CAP-15 | W4 |
| E2E-V11 | SSO and SCIM: IdP sign-in scoped to tenant A; context switch to B needs B auth; SCIM deprovision ends sessions within the SLO | CAP-14 | W1 |
| E2E-V12 | Vendor technician in two hospital tenants: tickets, inbox and search never cross; grant expiry ends access | CAP-14/16, NN3 | W5 |
| E2E-V13 | Compliance register: fire NOC expiry → reminders at −60/−30/−7 days (simulated clock) → renewal evidence uploaded through a signed URL | CAP-16 | W5 |
| E2E-V14 | University scale (k6): 30,000-account run, 30,000-recipient fan-out, allotment of 10,000 | CAP-18 | W6 |
| E2E-V15 | Sponsor payer: RTE or bank sponsor pays a cohort claim through its service account → receipts "received from sponsor on behalf of" → sponsor statement scoped | CAP-04, T11/T12 | W2 |

---

## 7. Runbooks, alerts and SLOs

**Precondition:** these depend on the MVP items still open: `docs/runbooks/`, alert routing (G7) and the
breach runbook.

### 7.1 Runbooks

| Runbook | Trigger | Key steps |
|---|---|---|
| Refund payout failure or bank return | Payout not confirmed by T+N days; bank return file | Never re-issue without a new approval; reverse the "payout requested" ledger entry; contact payee through verified channel only |
| Payee bank-detail change review | Change during cooling-off; more than N changes per tenant per day | Notify the previous contact; hold payouts; tenant-admin review |
| Batch file hash mismatch | Bank return does not match the generated hash | Freeze the batch; security incident triage |
| Consent backlog and expiry | Dependents pending consent beyond X days; consent expiring | Tenant notification; no processing beyond the permitted purpose |
| Majority transition failures | Job errors; transitions not applied | Re-run idempotently; access review |
| Custody restriction (support procedure) | Court order received by the tenant | Tenant applies the restriction (never platform staff without ADM-06); verify session revocation |
| Data-principal requests | Access, correction or erasure for a dependent | Route to the fiduciary (tenant); SLA tracking |
| Breach notification | Any personal-data incident | Severity → tenant-fiduciary notice → regulator clocks (counsel-confirmed) → evidence pack |
| Compliance-register reminder job failure | Job missed or failed | Customer-facing reminders are business data; a failed job is an ops alert |
| Integration subscriber failure | Webhook subscriber failing | Auto-disable, notify the tenant, replay from outbox by event id |
| Roster sync drift | ERP and PropSquare disagree | Diff report; no auto-delete of members |
| SSO and SCIM | IdP certificate expiry; SCIM error storm | Break-glass local admin; deprovision backlog |
| Term-start capacity | Known fee-rush dates per tenant | Pre-scale, pause non-urgent jobs, watch payment failure rate |
| FM 24x7 on-call | Only when FM is sold | Rotation, paging tool (G7), severity matrix, escalation to IFM partner |

### 7.2 Alerts

Additions to the NFR-13 list:

- payout failure rate;
- payout confirmation lag;
- bank-detail change anomalies;
- SoD bypass attempts (self-approval refused counts);
- consent-pending backlog age;
- majority-transition job failures;
- retention sweeper failures or skips;
- PII-guard rejections on integration payloads (should be 0);
- outbound webhook disablements;
- SSRF blocks;
- SCIM deprovision lag;
- allotment-round stuck;
- compliance-reminder job misses;
- cross-tenant access attempts by multi-tenant users (already in ADR-0010; add a per-user breakdown).

### 7.3 SLOs (proposals)

| SLO | MVP today | Proposal for the expansion |
|---|---|---|
| Availability | 99.5% monthly, maintenance 23:00–06:00 | 99.5% for estate and money offers; **99.9%, no fixed window** before any FM sale (R2 target, measured one quarter) |
| RPO / RTO | 15 min / 4 h | Unchanged for estate and money; RTO 1 h considered for FM |
| Invoice/instalment run | 5,000 units < 10 min | 30,000 accounts < 45 min |
| Fan-out | 5,000 (I7 slice 7) | 30,000 recipients, resumable, no duplicates |
| Deprovisioning (SCIM or guardian restriction) | Next request (session check) | ≤ 5 min from the IdP event to session revocation |
| Consent withdrawal effect | — | No non-transactional send after the commit |
| Refund payout | — | Business SLA per rule (coaching 10 days, configurable), tracked and alerted at 70% of the window |
| Receipt | 60 s (RCT-01) | Unchanged at term-start peak |

---

## 8. Changes the report must make

1. **Add a "Security and privacy" section** carrying the threat model in §3 (at least T01–T04, T06–T11, T13–T16,
   T19–T21). In §11, add rows for custody, majority transition, payout fraud, SSO scoping, SSRF and breach
   notification. (R3-F01, F02, F05, F08, F10, F11, F13)
2. **Replace the denylist PII contract test** in §3 with the OQ-341 allowlist and ban free text in integration
   payloads. (R3-F04)
3. **Extend §8:** processor or fiduciary role per offer; breach-notification duties (DPDP and CERT-In, counsel
   to confirm); note that the residential MVP already holds minors; carry Track D's OQ-376 point. (R3-F05,
   F18, F19, F20)
4. **Add a retention-per-data-class table** and a crypto-shredding subject model for dependents and document
   names, extending OQ-78. (R3-F06, F07)
5. **Add boundary rules to §3:** passes never linked below building; codes only from HIS; sensitive
   eligibility attributes as coded flags; frozen public-verification payload. (R3-F08, F09, F13)
6. **Expand CAP-08** with the money-out controls (separation-of-duties matrix, bank-detail change controls,
   batch hash, idempotent payout) and add D13 to §12: a ruling on payout truth under non-negotiable 9. (R3-F02)
7. **Correct sizes:**
   - W1 → XL (7–9.5 TI);
   - Hostel/PG → L (5–7 TI after launch);
   - add the team-iteration table, the Receivables critical path and the external gates on the path.
   (R3-F14, F23)
8. **Delete "while I8 touches them" from W0.** Replace it with the pre-launch list in §4.4. Re-express waves as
   amendments to R1–R3. (R3-F03, F15)
9. **Add a test-strategy, seed and E2E-V section** (or a populated `artifacts/test-strategy.md`) based on §5–6,
   and an operations section from §7. (R3-F16, F17)
10. **Fix the document map and status source:** create or mark the missing `README.md`,
    `03-cross-functional-review.md` and `artifacts/*`; cite git tags and `I7.md` for current progress.
    (R3-F21, F22)
