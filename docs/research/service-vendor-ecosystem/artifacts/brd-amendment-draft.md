# BRD amendment draft — service-vendor ecosystem

2026-12-13 · research artifact

> **DRAFT · NON-BINDING · PROPOSED, NEEDS OWNER APPROVAL.** Every row in this document is a proposal for a BRD revision
> that the owner would approve only after MVP launch. It changes nothing in
> `docs/brd/PropSquare-BRD-v0.0.2.extracted.txt`, which stays the single source of truth. No commit, test, ADR or
> changelog may cite an ID below until the owner approves a BRD revision containing it (CLAUDE.md non-negotiable 1).
> IDs are proposals and may be renumbered. Legal and tax statements need the written counsel and CA opinions first
> (bundled with LG-01, LG-04 and LG-05; stories SV-W0-02 and SV-W0-03).

**Built from:** [01-consolidated-report.md](../01-consolidated-report.md) revision 2 (§3 P1–P4 and essential access,
§4 taxonomy, §5 ladder, §11 context map, §12 roadmap, §14 V1–V21),
[03-cross-functional-review.md](../03-cross-functional-review.md), reviews
[R1](../reviews/R1-business-product-compliance.md), [R2](../reviews/R2-architecture.md),
[R3](../reviews/R3-security-delivery-qa.md), and [epics-and-stories.md](epics-and-stories.md) (story IDs `SV-*` in the
last column of each table; Appendix B of that file maps every candidate ID to its stories). Style follows BRD v0.0.2
§3–§7, §9, §12 and §14.

**Numbering and the earlier draft.** The earlier
[vertical-expansion BRD draft](../../vertical-expansion/artifacts/brd-amendment-draft.md) already proposes IDs up to
ORG-15, IAM-15, PRP-18, BKG-22, BIL-38, PAY-20, COM-17, RPT-13, ADM-10, MNT-10, CMP-07, INT-06, VIS-05, E2E-25 and
NFR-31, and rules BR-SCP-01, BR-CHD-01..05, BR-ALC-01..02, BR-PAY-10. This draft continues after them so both can be
merged into one revision (decision V19). The new module prefixes are `VND`, `PMT`, `MLR`, `PRC`, `MTR`; `VIS`
continues the earlier draft's visitors module from VIS-06.

**Status markers used below.** Every row is **proposed**. "Amend" changes existing BRD text; "New" adds a row;
"Clarify" keeps the meaning and adds words.

---

## 1. Preconditions for approving this revision

| # | Precondition | Owner | Story |
|---|---|---|---|
| 1 | MVP launched; staging gate PI-01..16 and LG-01..05 closed | Owner | O-16 |
| 2 | Written counsel opinion: directory without ordering vs e-commerce entity/operator/aggregator; worker-data lawful basis and fiduciary split; DPDP role for platform-level vendor data; photos and masked-Aadhaar copies; POCSO reach for clubhouse classes; ratings and suspensions; IT Rules grievance and takedown; breach notice to non-user workers; association vendor fees; telecom exclusivity; state domestic-worker boards; withholding a move-out NOC for dues | Counsel | SV-W0-02 |
| 3 | Written CA opinion: pure agent for electricity and water; s.9(5), s.52 and s.393(1) exposure of a directory; TDS receivable; RCM on security services; L5 income and the association's GST registration threshold; s.9(5) local delivery | CA | SV-W0-03 |
| 4 | Owner rulings V1–V21 recorded, especially V1 (posture), V2 (no consumer→vendor transactions), V8 (ratings), V9 (offline guard), V12 (gate option), V14 (buyer), V19 (merged roadmap, D5) | Owner | SV-W0-04 |
| 5 | Discovery: guard-device field study in 3–5 societies; willingness to pay against free incumbents; 2–3 design partners per pack | Product, GTM | SV-W0-05, SV-W0-06 |
| 6 | Pricing (Q-02): no meter varies with resident–vendor transactions or with the property's vendor income (BR-VND-03) | CFO | SV-W0-06 |
| 7 | The earlier study's revision is merged in the same document (one roadmap) | Owner, BA | SV-W0-01 |

---

## 2. Changes to §3 Scope and release roadmap

### 2.1 Scope statement (add) — proposed

> **Vendor posture.** PropSquare owns the **property's side** of every vendor relationship: who the vendor is and
> whether it is approved and compliant; who may enter, where and when; what permission or deposit the property needs;
> what the property bills the vendor, or bills residents for a service the property itself supplies; and what the
> property buys from vendors (recorded and exported only). PropSquare never owns the **service transaction** between a
> consumer and a vendor: ordering, scheduling, pricing, payment, commission or advertising. Consumers pay vendors
> directly, outside PropSquare. (Business rules BR-VND-01..06, §4.)

### 2.2 Out of scope (amend) — proposed

| Current BRD text | Proposed text | Why |
|---|---|---|
| "Marketplace for third-party home services." | **Stays out of scope, clarified:** "Marketplace for third-party services: ordering, booking, scheduling, pricing, worker allocation, checkout, payment collection or splitting, wallets, commission, lead or listing fees, advertising, sponsored ranking and data products for any supply made by a third party to a consumer (BR-VND-01..03). **In scope instead:** a property-curated vendor directory with deep links, vendor compliance register, access passes for vendor workers, property permissions (permits), the property's own income from vendors and premises, and a record-only procurement register." | Keeps the BRD's line; makes it testable (report §3, R1-F01) |
| "Full double-entry accounting, expense management, payroll." | **Clarify:** "…payroll, **including payroll for domestic workers and for the property's own staff, vendor payments and payouts**. Vendor bills are recorded, approved and exported to Tally or Zoho Books, never paid by PropSquare (BR-PRC-01)." | V6; payables boundary |
| "Hardware integrations (boom barriers, turnstiles, biometric devices)." | Unchanged for R1–R2; still **R3** "access-control integrations". **Add:** "No biometrics or face matching for workers." | BR-VIS-04 |
| "Offline-first operation…" | **Clarify:** "…The gate may queue signed check-in events offline only if decision V9 allows it (VIS-18); everything else stays online." | V9, R2-F12 |
| — | **Add:** "Split settlement to vendors through the property's gateway (Route or Easy Split); vendors as collecting entities; home-health booking; household worker ledgers; platform-wide vendor profiles; masked call relay; B2B workspace for vendor firms (M3) except as decided under V18." | Report §5 L7–L8, F4 rows; V5, V13, V18 |

### 2.3 Release retagging (one roadmap, merged with the earlier draft) — proposed

| Release | BRD v0.0.2 today | Proposed additions from this draft | Gate on the path |
|---|---|---|---|
| **R1 (0.2.0)** | Mobile, memberships, late fees, credit notes, refunds, waitlists, recurring bookings, QR check-in; Commercial, Mall, Entertainment templates | Guard rules (no BRD row; SV-GRD); **permits** PMT-01..11, 13, 14, 16; **gate-lite** VIS-06, 07, 09, 10, 11 (only if V12 = b); emergency and civic directory VND-10; vendor bookings BKG-23..26, 28; interest lists COM-21; relationship code BIL-42 | W0 complete; earlier W1 (VX-10a deposit for PMT-11) |
| **R2 (0.3.0)** | Helpdesk, **visitor management**, **staff and vendor directory**, document store, polls, desktop, accounting export, tenant billing, languages | **Vendor register** VND-01..09, 11..14, 18; **full gate** VIS-06..19, 21..25; **mailroom** MLR-01..05; crew passes PMT-12, PMT-15, PMT-17; **vendor income** BIL-39..47, PRP-19; **metering** MTR-01..10 (BIL-18 made concrete); **procurement** PRC-01..08, 10, 11, 13 (**"vendor contracts" pulled from R3 to R2** for the record-only register); registers CMP-08, 09, 11; MNT-11; RPT-14; COM-18..20, 22; IAM-14 (extend), IAM-16; ADM-10 (extend), ADM-11..13; NFR-32..43 | Earlier W2 consent ledger; NFR-32 measured for a quarter before any gate sale; earlier W1–W3a before BIL-39 and MTR |
| **R3 (0.4.0)** | Assets and PPM, **vendor contracts**, access-control and IoT, public API and webhooks, white-label, analytics | Aggregator pass requests VIS-20, partner connections INT-07, locker events MLR-06; work orders and PPM for vendors MNT-12, 13; contract-staff import PRC-09; e-invoice QR PRC-12; AMR, prepaid and EV adapters MTR-11, 12; BMW and transport registers CMP-05 (extend), CMP-10; compliance passport VND-15; ratings VND-16, 17 | V8 and moderation SOP (ratings); V18 (passport); partner contracts |
| Not planned | — | Split settlement (L7), marketplace (L8) | Counsel, LG-01 reopened, design partner |

Release table cell text (proposed replacement for R2): "Helpdesk and complaints, visitor and gate management with
daily help and mailroom, staff attendance, **vendor and compliance register** (formerly 'staff and vendor
directory'), **property income from vendors**, **metered utilities**, **record-only procurement and vendor contracts**,
document store, polls and surveys, desktop apps, accounting export, tenant subscription billing, multi-language UI."

---

## 3. Changes to §4 Personas, roles and permissions — proposed

| Change | Proposed text | Stories |
|---|---|---|
| New role class **External roles** | `VENDOR_ADMIN` and `VENDOR_SUPERVISOR` belong to a separate class of external roles. They are scoped to one vendor organisation (`subject_org_id`), always carry an expiry, require MFA for a user with grants in two or more tenants, are never counted as staff (audiences, plan limits, `/me`) and never see residents' data beyond what a visit needs. | SV-VND-13 |
| Guard and gate device | `SECURITY_GUARD` (existing front-desk family) uses a registered gate device plus a personal shift PIN. A guard sees unit code, first name and pass kind only; no search of residents; no phones. | SV-GTE-05, SV-GTL-04 |
| Pass-only workers | Domestic workers, delivery riders and vendor staff are **not users** by default. They are pass-holder records in the visitors context, per tenant, with rights exercised through the property. | SV-GTE-01 |
| Association roles in vendor governance | Association roles approve related-party badges, see vendor scorecards and own the snag workspace. | SV-VND-08, SV-EOP-10, SV-HND-06 |

---

## 4. Proposed changes to §7 Business rules

All rows are **proposed, need owner approval**. Each new rule needs at least one automated test named after its ID.

### 4.1 Vendor posture and neutrality (BR-VND)

| ID | Rule (proposed) | Source | Stories |
|---|---|---|---|
| **BR-VND-01** (New) — P1 | PropSquare takes no order, booking request, price, schedule or worker allocation for any supply made by a third party to a consumer. A directory entry may show a vendor's own contact and a deep link; following the link sends no order, price or schedule. | Report §3 P1; V1, V2 | SV-VND-10 |
| **BR-VND-02** (New) — P2 | PropSquare never handles, holds, routes or instructs the split of consideration for a third party's supply: no gateway order, no `payment` row, no split instruction, no ledger entry. Money from a vendor **to the property** (licences, rent, fees) and money from residents for a service **the property itself supplies** flow only through Receivables on the collecting entity's own gateway credential. Enforced by guard rules G1–G8. | P2; NN 9; Q-13 | SV-GRD-01..07, SV-INC-01 |
| **BR-VND-03** (New) — P3 | PropSquare earns no revenue that varies with resident–vendor transactions or with residents' attention: no commission, lead fee, listing fee, advertising, sponsored ranking or data sale. Flat subscriptions from vendor firms are allowed only after counsel approval (V4b). Tooling for the property's own income is allowed. | P3; V4, V16 | SV-W0-06 |
| **BR-VND-04** (New) — P4 | A vendor related to the customer (the tenant itself, an affiliate, the developer, or a committee member's declared interest) or to the platform owner and its affiliates must be flagged and disclosed wherever it is listed. It gets no approval badge and no automatic preference unless an association role approves it. A developer never administers defect claims against itself. | P4; V15; R1-F05 | SV-VND-08, SV-HND-06, SV-EOP-10 |
| **BR-VND-05** (New) | A vendor payment handle (UPI id, QR, payment link) is **display-only**: no amount, no status, no "paid" action, no record of a payment to the vendor. | Option (a); REG-G07 | SV-VND-09, SV-GRD-04/06 |
| **BR-VND-06** (New) | A vendor is never a collecting entity. Every collecting entity carries a relationship code from a closed list: owner association, developer agency, institution, or affiliate approved by counsel. | R2-F02; G6 | SV-INC-08, SV-GRD-05 |
| **BR-VND-07** (New) | Directory order is chosen by the property or alphabetical; it never depends on payment. "Ad-free" means PropSquare shows no digital advertising and sells no data; the property may license its own physical space under committee approval and a published rate card, with no resident data shared and nothing aimed at minors. | V16; R1-F09 | SV-VND-10, SV-INC-09 |
| **BR-VND-08** (New) | Feedback on vendors is private to the property by default. A rating needs a recorded visit, one per visit; the reviewer is hidden from the vendor; the vendor has a right of reply. Public ratings are shown only for business vendors, only after the moderation SOP exists; individuals are never rated publicly. | V8; R1-F22; T-V17 | SV-XCT-04 |
| **BR-VND-09** (New) | A suspension or restriction of a vendor or worker carries a reason code and a review date, allows a reply, needs a second approver to extend tenant-wide, and is never shared with another tenant. | R3-F11; T-V18 | SV-VND-07, SV-GTE-08 |
| **BR-VND-10** (New) | Verification of a vendor or worker is recorded as status, date, issuer and optional reference only. No Aadhaar number is stored; a 12-digit Aadhaar-shaped value is refused in any text field; identity-document uploads are off by default. | Report §3 data rules; T-V15 | SV-VND-05, 12, SV-GTL-02, SV-HND-07 |
| **BR-VND-11** (New) | Association fees charged to vendors (registration, pass or stall fees) are property income (L5). They are **off by default for individual domestic workers**, capped by a stored setting and published to residents. PropSquare takes no part of them. | V17; R1-F10 | SV-INC-10 |
| **BR-VND-12** (New) | Licences to telecom, ISP and in-building network providers are non-exclusive by default; exclusivity needs a recorded committee reason and approval. | V21; R1-F13 | SV-INC-03 |
| **BR-VND-13** (New) | Notices are authored by the property only; vendors cannot broadcast. A notice that promotes a third party is labelled "sponsored", uses the `promotional` category and goes only to recipients with a separate promotional consent. Financial-product solicitation and blocked categories (for example junk food to schools) are refused. | V10; TRAI TCCCPR; DPDP | SV-CMS-01, 02 |

### 4.2 Visitors, gate and mailroom (BR-VIS, BR-MLR)

| ID | Rule (proposed) | Source | Stories |
|---|---|---|---|
| **BR-VIS-01** (New) — essential access | No gate or pass rule may depend on a household's account standing. Daily help, deliveries, medical and emergency visits are never blocked for dues. Account standing gates amenity bookings only (BR-BKG-06) and, where counsel allows, a move-out NOC permit (BR-PMT-02). | Report §3; R3-F18; T-V19 | SV-GTL-05, SV-GTE-04, SV-PMT-04 |
| **BR-VIS-02** (New) | Emergency vehicles and services need no pass; their entry is recorded by kind. | V20; R1 §3 #2 | SV-GTL-05 |
| **BR-VIS-03** (New) | Pass tokens are at least 128 bits from a CSPRNG and stored hashed; gate codes and parcel handover codes are at least 6 digits, non-sequential, rate-limited per device and per pass, locked after 5 wrong attempts, short-lived, and single-use for handover. Tokens and codes never appear in logs, traces, events or error reports. | R3-F02; T-V01, T-V02, T-V07, T-V24 | SV-GTL-03, 04, SV-MLR-02, SV-XCT-03 |
| **BR-VIS-04** (New) | Worker data is minimised: one record per tenant with no cross-tenant linking; a guard sees unit code, first name and pass kind only; health-adjacent vendor categories are shown as "personal visitor"; no child names on passes and no rosters to vendors; worker photos are off by default, EXIF-stripped and never used for face matching. | R3-F03, F06, F12, F13; T-V06, T-V13, T-V16, T-V20, T-V21 | SV-GTE-01, 03, 12, SV-VND-02, SV-VBK-07 |
| **BR-VIS-05** (New) | A partner (aggregator) request is accepted only with a valid signature over timestamp and nonce, within a replay window, under a per-partner quota; it creates only a pending pre-approval that the household confirms or an auto-approval rule allows. | R3-F09; T-V09, T-V10 | SV-GTE-13, 14 |
| **BR-VIS-06** (New) | Gate events are append-only and idempotent on the client event id. Events captured offline are re-evaluated by the server; an event on a pass revoked before the event is stamped "revoked late", never silently applied. | R2-F12; T-V03 | SV-GTE-06, 11 |
| **BR-VIS-07** (New) | A vendor supervisor may request passes for its staff but never issue them; the property or household approves, within a per-vendor cap. | R3-F08; T-V11 | SV-GTE-09 |
| **BR-MLR-01** (New) | Parcel intake and handover events are immutable. A parcel is handed over at most once. | T-V07, T-V08 | SV-MLR-01, 02 |

### 4.3 Permits (BR-PMT)

| ID | Rule (proposed) | Source | Stories |
|---|---|---|---|
| **BR-PMT-01** (New) | A permit is approved only by a user other than its requester, through the approval chain stored for its kind; a member with a declared interest in the contractor cannot approve. A booking linked to a permit is approved only by the permit. | R2 §4; VRT-G20 | SV-PMT-05, 06, SV-HND-02 |
| **BR-PMT-02** (New) | A dues check (account standing snapshot) applies only to permit kinds marked as NOC kinds (for example move-out), is stored on the permit at approval, and never affects passes or gate entry (BR-VIS-01). | R3 §5.3; counsel question | SV-PMT-04 |
| **BR-PMT-03** (New) | Permit fees, deposits and deductions are drafted by Receivables from permit events under an origin key and follow BR-MNY-01..06. A deduction is an ad-hoc invoice settled from the deposit; nothing is deleted; a bounce suspends the permit. | R2 §4; NN 6, 11 | SV-PMT-07, SV-HND-01, 05 |
| **BR-PMT-04** (New) | Permit windows, working hours and reminders are evaluated in the property's timezone, including windows that cross midnight. | BR-MNY-06 pattern | SV-PMT-02 |

### 4.4 Procurement (BR-PRC)

| ID | Rule (proposed) | Source | Stories |
|---|---|---|---|
| **BR-PRC-01** (New) | Procurement records (contracts, purchase requests, quotes, POs, vendor bills, matches, exports) never move money and never write to Receivables: amounts are recorded values (`recorded_*_minor`), there is no ledger entry, no number series and no gateway call. A vendor's bill number is a display field, never a key. Exports are idempotent. A recharge to residents leaves as an event that Receivables turns into drafts. | V6; R2-F21 | SV-PRC-03, SV-INC-12 |
| **BR-PRC-02** (New) | Separation of duties: requester, approver and bill passer are different users; a member with a declared interest cannot vote; quorum and thresholds are stored settings. | T-V30; REG-G15 | SV-PRC-01, 04, 06 |
| **BR-PRC-03** (New) | Above a stored value threshold, an award needs at least the stored minimum number of quotes (default 3), and the selection is published to the association. | REG-G15; R1 §4.1 | SV-PRC-06 |

### 4.5 Metering and pass-through (BR-MTR)

| ID | Rule (proposed) | Source | Stories |
|---|---|---|---|
| **BR-MTR-01** (New) | Pass-through utility charges are recovered on a no-profit-no-loss basis: each run shows billed amount against recorded cost for the period; posting a run where billed exceeds cost by more than a stored tolerance needs a recorded reason and a second approver. | Electricity (Rights of Consumers) Amendment Rules 2024 (CA/counsel to confirm); watch the draft 2026 rules | SV-MTR-06 |
| **BR-MTR-02** (New) | Meter readings are append-only in integer register units; a correction is a superseding reading; a reading used by a posted invoice is never altered; negative consumption or a rollback without a replacement record is held as an exception. | T-V29 | SV-MTR-02 |
| **BR-MTR-03** (New) | At most one accepted reading set exists per meter and period; a reading import is idempotent; the invoice run uses the readings snapshotted at preview. | R2-F09; BR-BIL-01 pattern | SV-MTR-02, 03 |
| **BR-MTR-04** (New) | PropSquare holds no prepaid utility balance; prepaid meter balances are shown read-only and any recharge goes to the provider on the association's own account. | Report §8 Track C | SV-MTR-10 |

### 4.6 Existing rules amended or clarified

| # | Rule | Current text (BRD v0.0.2) | Proposed text | Stories |
|---|---|---|---|---|
| A-1 | **BR-BKG-06** (clarify) | Defaulter block on bookings. | Unchanged, plus: "Account standing gates amenity bookings only. It never gates passes or gate entry (BR-VIS-01)." | SV-GTL-05 |
| A-2 | **BR-RWA-01** (clarify, with earlier A-2) | Every invoice and receipt carries the collecting entity effective on its issue date… | …plus: "A collecting entity always has a relationship code (BR-VND-06); a vendor is never one." | SV-INC-08 |
| A-3 | **BR-MNY-04** (as earlier A-5) | …balance = opening balance + posted invoices − allocated payments − credit notes… | Earlier A-5 wording (deposit liability and TDS receivable as separate ledgered balances) is confirmed for **permit deposits** and **vendor TDS**; the nightly reconciliation covers balance, advance and deposit caches. | SV-HND-01, SV-INC-06 |
| A-4 | **BR-ACC-04** (as earlier A-12) | Records are soft-deleted… | Earlier A-12 retention-per-class wording extended to vendor and worker classes (R3 §4): worker records, gate events, delivery logs, parcels, passes, permits, ratings, incident records, interval meter reads. | SV-XCT-01 |
| A-5 | **BR-COM-01** (as earlier A-9) | A notification is sent only on channels that are enabled… | Earlier A-9 send-time consent check applies to the new `promotional` category with its own purpose (BR-VND-13). | SV-CMS-01 |

Unchanged and re-affirmed: BR-MNY-01..03, 05, 06 (vendor invoices use the same gapless series; permit QR carries
the UUID only, NN 8), BR-BIL-01..08 (licence runs with vendor accounts are idempotent and resumable), BR-PAY-01..09
(vendor payers pay the property online only through the property's gateway; no `payment.purpose` change, pinned by
G6), BR-BKG-01..09 (permit-linked bookings use the exclusion constraint while `pending_approval`).

---

## 5. Proposed §6 functional requirements

Columns follow BRD §6. Priority is within the release (P0 must, P1 should, P2 could); the Q-12 rule applies (P1/P2
are separate flagged slices that never block a P0). All rows **proposed, need owner approval**.

### 5.1 New modules

#### Permits (PMT) — module flag `permits`

| ID | Requirement | Priority | Release | Stories |
|---|---|---|---|---|
| PMT-01 | Permit kinds and rules are stored per property: allowed hours, notice days, fee head, deposit tier or amenity, approval chain, required fields; rule changes are versioned and open permits keep their version. | P0 | R1 | SV-PMT-01, 02 |
| PMT-02 | A resident or owner requests a move-in, move-out or renovation permit with dates, crew count and the contractor's business name; no worker personal data is collected. | P0 | R1 | SV-PMT-03 |
| PMT-03 | A move-out (NOC) permit stores an account-standing snapshot at approval. | P0 | R1 | SV-PMT-04 |
| PMT-04 | Approval by a user other than the requester, audited with reason codes; concurrent approvals leave one transition. | P0 | R1 | SV-PMT-05 |
| PMT-05 | A permit holds a lift or loading-bay slot as a pending booking at request; the permit alone approves it; a taken slot moves the permit to "needs reschedule". An incoming tenant or mover may be the booker only through a permit. | P0 | R1 | SV-PMT-06, SV-HND-08 |
| PMT-06 | Permit fees and day deposits are drafted by billing from permit events; settlement activates the permit and a bounce suspends it. | P0 | R1 | SV-PMT-07 |
| PMT-07 | Notices on approval, rejection and the day before the window. | P0 | R1 | SV-PMT-08 |
| PMT-08 | Front desk sees today's permits; a printable permit carries a QR with the permit's UUID only. | P0 | R1 | SV-PMT-09 |
| PMT-09 | Permit lifecycle (requested, approved, active, completed, closed; rejected, suspended, cancelled, needs reschedule); stuck permits alert; a module with live permits cannot be disabled. | P0 | R1 | SV-PMT-03, 10 |
| PMT-10 | Multi-step approval chains (owner consent → committee → manager) with reasons and conflict-of-interest refusal. | P1 | R1 | SV-HND-02 |
| PMT-11 | Long-lived permit deposit held on the account, decided by a second approver into deductions, release to advance credit or refund. | P0 | R1 | SV-HND-01, 05 |
| PMT-12 | Crew and goods passes issued on activation and revoked on suspension, ordered by permit version. | P0 | R2 | SV-HND-03 |
| PMT-13 | Completion inspection with coded checklist and scanned photo evidence. | P1 | R1 | SV-HND-04 |
| PMT-14 | Further permit kinds as data: interior, facade, EV charger (load approval at an allotted bay), CCTV, technician rooftop or HT room, location shoot, camp, civic requisition, tenant (renter) move-in with verification status only. | P1 | R1 (tenant move-in R2) | SV-HND-09, 07 |
| PMT-15 | Unit service history (permits, inspections, defects) for the current owner. | P2 | R2 | SV-HND-10 |
| PMT-16 | Snag and defect-liability workspace owned by the association, with evidence and response clocks; the developer may respond but not close. | P1 | R1 | SV-HND-06 |
| PMT-17 | Owner-delegate register (broker, agent, manager) with owner authorisation and expiry; viewing passes. | P2 | R2 | SV-HND-07 |

#### Vendor register (VND) — module flag `vendors`

| ID | Requirement | Priority | Release | Stories |
|---|---|---|---|---|
| VND-01 | Vendor categories with required document types are data: platform rows plus tenant overrides; categories can be flagged sensitive. | P0 | R2 | SV-VND-02 |
| VND-02 | Tenant-scoped vendor organisation with legal name, constitution, GSTIN, sealed PAN and a contact person; states draft, active, suspended, archived. | P0 | R2 | SV-VND-01, 03 |
| VND-03 | Per-property approval with validity and allowed services; one live approval per vendor and property. | P0 | R2 | SV-VND-04 |
| VND-04 | Vendor documents with type, validity, verification method and scanned evidence; superseded documents keep their register row. | P0 | R2 | SV-VND-05 |
| VND-05 | Document expiry reminders at stored offsets (default −60/−30/−7 days) and lapse warnings. | P0 | R2 | SV-VND-06 |
| VND-06 | Suspension with due process (BR-VND-09). | P0 | R2 | SV-VND-07 |
| VND-07 | Related-party flag, disclosure and badge rule (BR-VND-04). | P0 | R2 | SV-VND-08 |
| VND-08 | Display-only vendor payment handle (BR-VND-05). | P1 | R2 | SV-VND-09 |
| VND-09 | Resident-facing directory of approved vendors and providers with deep links and an "available providers" page; no ranking for payment. | P0 | R2 | SV-VND-10 |
| VND-10 | Emergency and civic directory available on every plan, never promoted. | P0 | R1 | SV-VND-11 |
| VND-11 | Verification status for individual vendors and workers (BR-VND-10). | P0 | R2 | SV-VND-12 |
| VND-12 | Vendor portal: a vendor admin uploads documents per tenant and sees approval status; uploads await staff verification. | P1 | R2 | SV-VND-14 |
| VND-13 | Directory terms, privacy notice, grievance officer and takedown process published before the directory goes live. | P0 | R2 | SV-VND-15 |
| VND-14 | Look-up link per document type to the public register. | P2 | R2 | SV-VND-16 |
| VND-15 | Compliance passport: copy verified documents to another tenant on the vendor's consent (copies start unverified). | P2 | R3 (or R2 under V18) | SV-VND-17 |
| VND-16 | Private, visit-linked feedback to the property (BR-VND-08). | P2 | R3 | SV-XCT-04 |
| VND-17 | Public ratings for business vendors only, after the moderation SOP, with right of reply. | P2 | R3 | SV-XCT-04 |
| VND-18 | Association vendor fees per category, capped and published, off by default for domestic workers (BR-VND-11). | P2 | R2 | SV-INC-10 |

#### Visitors and gate (VIS, continuing the earlier draft's VIS-01..05) — module flag `gate`

| ID | Requirement | Priority | Release | Stories |
|---|---|---|---|---|
| VIS-06 | Pass-holder (worker) record per tenant: sealed name, trade code, optional vendor, verification status, notice attestation in the worker's language; erasure shreds the record's key. | P0 | R1 (gate-lite subset) / R2 | SV-GTL-01, 02, SV-GTE-01 |
| VIS-07 | Household links: one worker linked to many units, each link owned by its household with a schedule, revocable, optionally approved by the property. | P0 | R1 / R2 | SV-GTL-02, SV-GTE-02 |
| VIS-08 | Pass kinds: recurring worker, vendor visit, delivery, technician, crew and goods, vehicle and driver, caregiver; sensitive categories shown neutrally. | P0 | R2 | SV-GTE-03, SV-HND-03 |
| VIS-09 | Household pre-approval of an expected visitor or delivery with a time-boxed pass. | P0 | R1 | SV-GTL-03 |
| VIS-10 | Guard check on any phone (online): code or QR → valid or invalid with unit code, first name and pass kind. | P0 | R1 | SV-GTL-04 |
| VIS-11 | Access rules as data (worker hours, delivery modes, quiet periods, emergency vehicles); no rule on account standing (BR-VIS-01). | P0 | R1 / R2 | SV-GTL-05, SV-GTE-04 |
| VIS-12 | Gate devices registered per property with a per-guard shift PIN, remote revoke and language packs. | P0 | R2 | SV-GTE-05 |
| VIS-13 | Check-in and check-out events and attendance; households see their own help's attendance. | P0 | R2 | SV-GTE-06 |
| VIS-14 | Delivery auto-approval rules by platform and window. | P1 | R2 | SV-GTE-07 |
| VIS-15 | Restrictions with due process (BR-VND-09). | P0 | R2 | SV-GTE-08 |
| VIS-16 | Vendor supervisors request passes; the property or household approves; per-vendor caps. | P1 | R2 | SV-GTE-09 |
| VIS-17 | Lock-out authorisation log. | P2 | R2 | SV-GTE-10 |
| VIS-18 | Offline gate with signed short-lived pass tokens and an idempotent event batch, only if V9 allows. | P1 | R2 | SV-GTE-11 |
| VIS-19 | Optional worker photo thumbnail, off by default. | P2 | R2 | SV-GTE-12 |
| VIS-20 | Aggregator pass requests through tenant-scoped partner connections, confirmed by the household. | P2 | R3 | SV-GTE-14 |
| VIS-21 | The property's own staff: register, shift roster, attendance and attendance export (no payroll). | P1 | R2 | SV-STF-01..03 |
| VIS-22 | Bulk worker onboarding by CSV, QR card printing and migration from another gate app with household consent. | P1 | R2 | SV-GTE-16 |
| VIS-23 | Gate and delivery analytics, aggregate only, with small cohorts suppressed. | P2 | R2 | SV-GTE-15 |
| VIS-24 | Worker data-principal requests handled through the property (access export, erasure). | P0 | R2 | SV-GTE-18 |
| VIS-25 | Paper fallback with idempotent backfill; capacity tested at the NFR-33 profile. | P0 | R2 | SV-GTE-17 |

#### Mailroom (MLR) — module flag `mailroom`

| ID | Requirement | Priority | Release | Stories |
|---|---|---|---|---|
| MLR-01 | Parcel intake with carrier, size, shelf and unit. | P0 | R2 | SV-MLR-01 |
| MLR-02 | Notification with a single-use handover code (BR-VIS-03). | P0 | R2 | SV-MLR-02 |
| MLR-03 | Designated household collectors. | P1 | R2 | SV-MLR-03 |
| MLR-04 | Ageing reminders and return to carrier. | P1 | R2 | SV-MLR-04 |
| MLR-05 | Key holding and lost-and-found custody log. | P2 | R2 | SV-MLR-05 |
| MLR-06 | Smart-locker deposit and collection events. | P2 | R3 | SV-MLR-06 |

#### Procurement and contracts (PRC) — module flag `procurement`

| ID | Requirement | Priority | Release | Stories |
|---|---|---|---|---|
| PRC-01 | Contracts and AMCs with rate models and SLA rules as data; renewal alerts. | P0 | R2 | SV-PRC-02 |
| PRC-02 | Vendor-bill register with recorded amounts and recorded payment facts; never paid by PropSquare (BR-PRC-01). | P0 | R2 | SV-PRC-03 |
| PRC-03 | Bill approvals with thresholds, quorum and separation of duties (BR-PRC-02). | P0 | R2 | SV-PRC-01, 04 |
| PRC-04 | Tally and Zoho Books export of purchase vouchers and vendor masters (extends RPT-11). | P0 | R2 | SV-PRC-05 |
| PRC-05 | Purchase request → quotes → award with minimum quotes, interest declarations and published selection (BR-PRC-03). | P1 | R2 | SV-PRC-06 |
| PRC-06 | Three-way match of contract or PO, attendance or completed work orders, and bill. | P1 | R2 | SV-PRC-07 |
| PRC-07 | TDS section and RCM flags on vendor bills. | P1 | R2 | SV-PRC-08 |
| PRC-08 | Principal-employer monthly checklist per contractor (aggregate evidence only). | P1 | R2 | SV-PRC-09 |
| PRC-09 | Contract-staff deployment and attendance import. | P1 | R3 | SV-PRC-10 |
| PRC-10 | Capex projects with general-body approval and a special-levy draft. | P1 | R2 | SV-PRC-11 |
| PRC-11 | Mess head counts feeding caterer bill verification. | P2 | R2 | SV-PRC-12 |
| PRC-12 | Offline verification of the signed QR on inward e-invoices. | P2 | R3 | SV-PRC-14 |
| PRC-13 | Payee bank details encrypted and write-only, used only in exports. | P1 | R2 | SV-PRC-13 |

#### Metering (MTR) — module flag `metering`; makes BIL-18 concrete

| ID | Requirement | Priority | Release | Stories |
|---|---|---|---|---|
| MTR-01 | Meters per unit or common area with multiplier, accuracy class, calibration due date and seal; calibration alerts. | P0 | R2 | SV-MTR-01 |
| MTR-02 | Append-only readings with rollover, replacement and superseding corrections (BR-MTR-02). | P0 | R2 | SV-MTR-02 |
| MTR-03 | Reading import by CSV with preview, partial accept, anomaly holds and maker-checker (BR-MTR-03). | P0 | R2 | SV-MTR-02 |
| MTR-04 | Metered plan line priced by tariffs stored as data (slabs, fixed, minimum, DG rate) with a missing-reading policy. | P0 | R2 | SV-MTR-03 |
| MTR-05 | Quantity, unit, rate and reading references on invoice lines and PDFs. | P0 | R2 | SV-MTR-04 |
| MTR-06 | Pure-agent treatment per line for pass-through recoveries; property-supplied services as charge heads. | P0 | R2 | SV-MTR-05 |
| MTR-07 | Cost statement and no-profit-no-loss report (BR-MTR-01). | P0 | R2 | SV-MTR-06 |
| MTR-08 | Common-cost allocation by a stated basis. | P1 | R2 | SV-MTR-07 |
| MTR-09 | Consumption-data privacy: role-limited access, interval reads aggregated after 13 months. | P0 | R2 | SV-MTR-08 |
| MTR-10 | Mess charge from meal counts and rebates as credit notes. | P2 | R2 | SV-MTR-09 |
| MTR-11 | AMR and prepaid-meter adapters; balances read-only (BR-MTR-04). | P2 | R3 | SV-MTR-10 |
| MTR-12 | EV charging sessions imported and billed per kWh. | P2 | R3 | SV-MTR-11 |

### 5.2 Extensions of existing modules (and of the earlier draft's modules)

| ID | Module | Requirement | Priority | Release | Stories |
|---|---|---|---|---|---|
| IAM-14 (extend earlier) | IAM | Vendor grants carry an organisation scope (`subject_org_id`); cross-organisation reads return 404. | P0 | R2 | SV-VND-13 |
| IAM-16 | IAM | External roles (vendor admin, vendor supervisor) are a separate class, never counted as staff, always expiring. | P0 | R2 | SV-VND-13 |
| PRP-19 | PRP | Space inventory for risers, rack units, rooftop zones and dish farms, with one active allotment per space. | P1 | R2 | SV-INC-04 |
| BKG-23 | BKG | Vendor booker kind with a vendor rate group and "vendors allowed" eligibility; payee stays the property. | P0 | R1 | SV-VBK-01, 04, SV-HND-08 |
| BKG-24 | BKG | Vendor share-of-inventory caps in prime time. | P1 | R1 | SV-VBK-02 |
| BKG-25 | BKG | Stall and bay booking by vendors with numbered resources. | P1 | R1 | SV-VBK-03 |
| BKG-26 | BKG | Event-vendor panel per amenity and category, booker declaration and outside-vendor levy. | P1 | R1 | SV-VBK-06 |
| BKG-27 | BKG | Property-run class plans; trainers see counts only; child enrolment only by a guardian after the consent capability. | P2 | R2 | SV-VBK-07 |
| BKG-28 | BKG | Zero-tariff civic and camp bookings. | P2 | R1 | SV-VBK-10 |
| BIL-39 | BIL | A vendor organisation is a billable party with recipient legal name, GSTIN and place of supply; TDS deducted by the payer is a TDS receivable. | P0 | R2 | SV-INC-01, 02, 06, SV-VBK-05 |
| BIL-40 | BIL | Licence and concession schedules for vendors from agreements (escalation, renewal), including revenue share with minimum guarantee from immutable declarations. | P0 | R2 | SV-INC-03, 05 |
| BIL-41 | BIL | GST-threshold monitor per collecting entity with a mutuality warning when vendor income is enabled. | P1 | R2 | SV-INC-07 |
| BIL-42 | BIL / RWA | Collecting-entity relationship code; a vendor is never a collecting entity (BR-VND-06). | P0 | R1 | SV-INC-08, SV-GRD-05 |
| BIL-43 | BIL | Premises commercial income (activations, shoots, hoardings, ATMs, vending) priced from a published rate card under committee approval. | P1 | R2 | SV-INC-09 |
| BIL-44 | BIL | Recharge requests from vendor bills and tickets become draft invoices under origin keys. | P1 | R2 | SV-INC-12, SV-EOP-11 |
| BIL-45 | BIL | Festival-committee stall receipting under the association's entity. | P2 | R2 | SV-INC-11 |
| BIL-46 | BIL | Fitness-aggregator visits × rate invoiced to the aggregator. | P2 | R2 | SV-VBK-09 |
| BIL-47 | BIL | Society-wide service drive billed only to opted-in units. | P2 | R2 | SV-EOP-09 |
| COM-18 | COM | `promotional` category with its own consent purpose and quota; sponsored label (BR-VND-13). | P0 | R2 | SV-CMS-01 |
| COM-19 | COM | Vendor-content policy: property-authored only; blocked categories. | P0 | R2 | SV-CMS-02 |
| COM-20 | COM | Organisation recipient (vendor organisation). | P1 | R2 | SV-CMS-03 |
| COM-21 | COM | Opt-in interest-list audiences. | P1 | R1 | SV-VBK-08 |
| COM-22 | COM | Outage and shutdown notices targeted by structure node; provider drafts need staff approval. | P1 | R2 | SV-CMS-04 |
| MNT-11 | MNT (earlier) | Ticket reclassification unit ↔ common ↔ neighbour with who-pays. | P1 | R2 | SV-EOP-01 |
| MNT-12 | MNT (earlier) | Work orders to vendor technicians with passes, checklists and photos; completion notes carry no amount. | P1 | R3 | SV-EOP-02 |
| MNT-13 | MNT (earlier) | Preventive schedules for vendor AMCs create work orders. | P1 | R3 | SV-EOP-03 |
| CMP-05 (extend earlier) | CMP | BMW log linked to the CBWTF agreement and vendor, codes only. | P2 | R3 | SV-EOP-06 |
| CMP-08 | CMP | Register items may name a responsible vendor. | P1 | R2 | SV-EOP-04 |
| CMP-09 | CMP | Waste and recycling (SWM) log. | P2 | R2 | SV-EOP-05 |
| CMP-10 | CMP | School transport contractor compliance (no child tracking). | P2 | R3 | SV-EOP-07 |
| CMP-11 | CMP | Digital-connectivity rating evidence pack. | P2 | R2 | SV-EOP-08 |
| RPT-14 | RPT | Vendor scorecards (SLA, attendance, complaints, document lapses) visible to association roles. | P1 | R2 | SV-EOP-10 |
| INT-07 | INT (earlier) | Tenant-scoped partner connections (provider, tenant, connection id; secret per connection; quotas) for aggregators, lockers and meters. | P2 | R3 | SV-GTE-13, SV-MLR-06 |
| ADM-10 (extend earlier) | ADM | Retention per data class covers vendor and worker classes (R3 §4). | P0 | R2 | SV-XCT-01 |
| ADM-11 | ADM | Uploads are quarantined, virus-scanned, type-checked and EXIF-stripped before release. | P0 | R2 | SV-XCT-02 |
| ADM-12 | ADM | Exports of worker and gate data need a permission and a purpose code, are audited and capped. | P0 | R2 | SV-XCT-05 |
| ADM-13 | ADM | Dark-pattern self-audit in the release checklist. | P1 | R2 | SV-CMS-05 |

---

## 6. Release roadmap retag — summary (for §3 and §13)

| Pack / slice | Proposed release | Exit evidence |
|---|---|---|
| W0 (no code) | Pre-R1 | Preconditions §1 |
| Guards G1–G8, permit v0, gate-lite (optional) | R1 | E2E-26; guard fixtures fail as designed |
| Developer handover (deposits, chains, inspections, snags) | R1 (crew passes R2) | E2E-27 |
| Club vendor bookings | R1 (room-rental invoices to vendors R2) | E2E-38 |
| Register, gate, mailroom, own staff | R2 | E2E-28, 31, 32, 33, 39, 40; NFR-32 measured a quarter |
| Commercial / premises income | R2 | E2E-34, 35 |
| Utilities (metering) | R2 (adapters R3) | E2E-36 |
| Procurement | R2 (contract-staff import, e-invoice QR R3) | E2E-37 |
| Work orders, PPM, aggregator requests, ratings, passport | R3 | E2E-29 (if V9), E2E-30 |

Iteration planning in each release follows CLAUDE.md §14 (iteration plan first, vertical slices Domain → Application →
Infrastructure → API, verification subagents per slice).

---

## 7. Proposed §12 E2E journeys

Existing E2E-01..10 stay; the earlier draft proposes E2E-11..25. R3's E2E-SV01..15 become E2E-26..40. All run on
synthetic seed data ("Demo Estates", "Green Meadows", "Meadows Club" plus synthetic vendors and workers, no real names
or numbers), at 360 and 1280 px, with axe and keyboard checks, and with a second tenant for isolation.

| Proposed ID | R3 ID | Name | Proves | Release |
|---|---|---|---|---|
| E2E-26 | E2E-SV01 | Move-in permit on built code | Reuse only; NN 11; isolation | R1 |
| E2E-27 | E2E-SV02 | Renovation permit with long-lived deposit, inspection, deduction and refund | BR-PMT-03, SoD, BR-MNY-04 | R1 |
| E2E-28 | E2E-SV03 | Daily-help onboarding, gate entry and shredding after de-link | BR-VIS-04, BR-VND-10, retention | R2 |
| E2E-29 | E2E-SV04 | Offline gate with a pass revoked meanwhile (only if V9 = yes) | BR-VIS-06 | R2 |
| E2E-30 | E2E-SV05 | Delivery pre-approval and aggregator request | BR-VIS-05 | R3 |
| E2E-31 | E2E-SV06 | Parcel handover with lockout and ageing | BR-VIS-03, BR-MLR-01 | R2 |
| E2E-32 | E2E-SV07 | Vendor register, document expiry, suspension and appeal | VND-04..06, BR-VND-09 | R2 |
| E2E-33 | E2E-SV08 | Multi-tenant vendor user: MFA, request-only passes, grant expiry, platform suspend | IAM-14, IAM-16, BR-VIS-07 | R2 |
| E2E-34 | E2E-SV09 | Kiosk licence invoice to a vendor payer with GSTIN and TDS receivable | BIL-39, BIL-40, BR-VND-02 | R2 |
| E2E-35 | E2E-SV10 | Revenue-share concession with a locked declaration | BIL-40 | R2 |
| E2E-36 | E2E-SV11 | Metered electricity bill and no-profit-no-loss statement | MTR-01..07, BR-MTR-01..03 | R2 |
| E2E-37 | E2E-SV12 | AMC bill register, three-way match, SoD, export; no receivables or payment row | BR-PRC-01, 02 | R2 |
| E2E-38 | E2E-SV13 | Trainer recurring batch with prime-time cap and room-rental invoice; child count only | BKG-23, 24, 27 | R1/R2 |
| E2E-39 | E2E-SV14 | Cross-tenant vendor isolation, worker side, incl. `ps_system` paths and copy-on-consent | NFR-08, BR-VIS-04 | R2/R3 |
| E2E-40 | E2E-SV15 | Worker data-principal request and erasure | VIS-24, OQ-16 | R2 |

Exit-criteria additions for §13 by release: **R1** E2E-26, 27, 38 (bookings part); **R2** E2E-28, 31..37, 39, 40
(E2E-29 only if V9 = yes); **R3** E2E-30, E2E-39 (passport part).

---

## 8. Proposed §9 non-functional requirements

Continues after the earlier draft's NFR-21..31. Its amendment of NFR-04 (99.9% from R2 without a fixed maintenance
window, measured for one quarter before any facility-management offer is sold) is confirmed and extended to the gate.

| ID | Area | Requirement (proposed) | Release |
|---|---|---|---|
| NFR-32 | Availability (gate) | Gate check-in API 99.9% monthly with no maintenance between 05:00 and 23:00 property time, **measured for one full quarter before any gate feature is sold**; a tested paper-fallback procedure with backfill. | R2 |
| NFR-33 | Performance (gate peak) | One large society: **2,000 entries per hour** (06:30–09:30) with bursts of 5 per second; check-in API p95 < 300 ms server-side; scan to result < 1.5 s on a throttled-3G low-end Android profile. | R2 |
| NFR-34 | Performance (platform gate peak) | 300 large societies at once: about 170 check-ins per second sustained and 500 per second burst; error rate < 0.1%; no outbox lag growth. | R2 |
| NFR-35 | Security | A pass revocation is effective at the next online check-in; offline devices within the maximum cache age. | R2 |
| NFR-36 | Performance (mailroom) | 500 parcel intakes per hour per society; notification queued in < 5 s. | R2 |
| NFR-37 | Compatibility (guard device) | Guard UI usable in < 3 s cold start on a 2–3 GB RAM Android device; regional-language packs (Hindi and Telugu first, with NFR-15). | R2 |
| NFR-38 | Batch (metering) | Reading import for 5,000 units in < 2 minutes, idempotent. | R2 |
| NFR-39 | Batch (billing) | Licence and metered invoice run for 5,000 units including vendor accounts within NFR-02 (< 10 minutes), resumable without duplicates. | R2 |
| NFR-40 | Privacy | Retention per data class for vendor and worker data as configuration (R3 §4 classes), applied by the per-tenant sweeper; gate events partitioned by month. | R2 |
| NFR-41 | Privacy / observability | Pass tokens, handover codes, worker names, photos and mobiles never appear in logs, traces, metrics, events or error reports; event and webhook schemas pass the PII allowlist (which gains `*Qty` and `*Units`). | R1 |
| NFR-42 | Observability | NFR-13 alerts extended: gate check-in error rate and p95 at peak; device last-seen gap during a shift; offline-queue backlog; handover lockout spikes; pass brute-force patterns; partner signature failures and quota hits; revocation lag; guard lookup anomalies; AV quarantine backlog; document-reminder and retention-sweep failures; export volume anomalies; meter-import anomalies; stuck permits. | R1–R3 |
| NFR-43 | Security | Every upload is quarantined and virus-scanned before release; SVG and HTML refused; downloads by short-lived signed URL with attachment disposition. | R2 |

---

## 9. Proposed §14 open questions

Mapped to the report's decisions V1–V21 and the adviser questions. To be recorded in `docs/OPEN_QUESTIONS.md` only
after MVP launch (R3 §5.4). Recommendations are the report's, not rulings. The `Q-SV-nn` ids below are BRD §14
placeholders; the detailed candidates, with source trace, are the `OQC-Vnn` rows in
[open-question-candidates.md](open-question-candidates.md), which win on any difference of wording.

| Proposed ID | Question | Maps to | Recommendation (report) | Blocks |
|---|---|---|---|---|
| Q-SV-01 | Adopt P1–P4 and the essential-access rule as BR-VND-01..04 and BR-VIS-01? | V1, V15 | Yes | Everything |
| Q-SV-02 | Will PropSquare ever facilitate consumer→vendor ordering or payment? | V2 (D-FEL-1) | No | BR-VND-01, 02 |
| Q-SV-03 | Sequence: guards and permit v0 first, then packs by pilot segment? | V3 | Yes | §6 |
| Q-SV-04 | Revenue model in three parts (attention/transactions reject; vendor-firm SaaS explore; property income adopt) | V4 | As stated | BR-VND-03 |
| Q-SV-05 | Split settlement for contracted vendors (L7)? | V5 | Defer; counsel-gated | Out-of-scope row |
| Q-SV-06 | Payables boundary: record, approve, export, never pay? | V6 | Yes | BR-PRC-01 |
| Q-SV-07 | Domestic workers as pass-only records, logins only for vendor supervisors? | V7 | Yes | VIS-06, IAM-16 |
| Q-SV-08 | Ratings: private by default; public for business vendors after the SOP? | V8 | Yes | BR-VND-08, VND-16/17 |
| Q-SV-09 | Guard device offline mode? | V9 | After the field study | VIS-18, E2E-29 |
| Q-SV-10 | Promotional messages: property-authored, labelled, separate consent; financial solicitation blocked? | V10 | Yes | BR-VND-13 |
| Q-SV-11 | Engage counsel and CA now with the bundled brief? | V11 | Now | §1 preconditions 2–3 |
| Q-SV-12 | Gate option: finance-only, gate-lite, or full gate? | V12 | Gate-lite, validated | VIS-09..11 in R1 |
| Q-SV-13 | Platform-wide vendor profiles? | V13 | Not until V2 and counsel (changes ADR-0012) | VBL-G20 deferred |
| Q-SV-14 | Who buys the vendor layer (tenant per Q-11; self-managed RWAs with Q-02)? | V14 | Tenant per Q-11 | Pricing |
| Q-SV-15 | Definition of "ad-free" | V16 | No digital ads or data sales; physical premises income allowed | BR-VND-07 |
| Q-SV-16 | Association vendor fees (lawful under state co-operative law?) | V17; R1-F10 | Allowed, capped, off for domestic workers; counsel | BR-VND-11 |
| Q-SV-17 | Vendor-firm workspace / compliance passport timing | V18 | Only with a channel partner; else R3 | VND-15 |
| Q-SV-18 | Merged roadmap with the earlier study; amend or confirm D5 | V19 | Required before the revision | Whole draft |
| Q-SV-19 | Emergency and civic directory free in every tier? | V20 | Yes | VND-10 |
| Q-SV-20 | Telecom exclusivity: non-exclusive default, committee reason otherwise; legality | V21 | Yes, with counsel | BR-VND-12 |
| Q-SV-21 | Is a directory with no ordering an e-commerce entity, operator or aggregator? | Counsel (Track G OQ-G03) | Counsel opinion | BR-VND-01 wording |
| Q-SV-22 | Lawful basis and fiduciary split (household vs property) for worker data; breach notice to non-user workers | Counsel; R3-F03, F28 | Counsel opinion | VIS-06, VIS-24 |
| Q-SV-23 | May a move-out NOC be withheld for dues? | Counsel | Counsel opinion | BR-PMT-02 |
| Q-SV-24 | Pure agent for electricity and water at actual cost; tolerance for BR-MTR-01; draft 2026 rules | CA; R1-F17 | CA opinion | MTR-06, 07 |
| Q-SV-25 | s.9(5) local delivery through an ECO; s.393(1) direct-payment deeming | CA; R1-F20 | CA opinion | BR-VND-01 |
| Q-SV-26 | State domestic-worker welfare-board data duties | Counsel; R1-F21 | Counsel opinion | VIS-06 |
| Q-SV-27 | Retention periods per class (R3 §4 suggestions) | Owner, counsel; Q-08, Q-09 | Fill in | NFR-40 |

---

## 10. Glossary additions — proposed

| Term | Meaning |
|---|---|
| Vendor | A business or individual that supplies goods or services at a property and is not the property's own staff. Tenant-scoped; approved per property. |
| Pass holder | A person (usually a worker) who may enter under a pass but is not a user. One record per tenant. |
| Permit | A property permission (move, renovation, interior, facade, EV charger, technician, shoot, camp) with rules, approvals, fees and passes. |
| Display-only payment handle | A vendor's own UPI id, QR or link shown to residents; PropSquare records no payment. |
| Related party | A vendor connected to the customer, its affiliates, the developer, a committee member, or the platform owner. |
| Pure agent | Recovery of a cost incurred on a resident's behalf at actual cost, outside the value of the property's own supply (CA to confirm). |
| Recorded amount | An amount in a procurement record (`recorded_*_minor`) that never posts to the ledger. |

---

## 11. Open items this draft does not decide

- Whether gate-lite ships in R1 at all (V12) and whether the offline queue is built (V9).
- The no-profit-no-loss tolerance and whether it blocks or warns (BR-MTR-01; CA and counsel).
- Whether a move-out NOC may depend on dues (BR-PMT-02; counsel).
- Whether "vendor contracts" moves from R3 to R2 in full or only as the record-only register (§2.3).
- Retention periods per data class (NFR-40).
- Final numbering after merging with the earlier draft (both continue from BRD v0.0.2).

*End of draft. Proposed, needs owner approval.*
