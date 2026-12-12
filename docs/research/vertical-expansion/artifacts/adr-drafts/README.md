# ADR drafts for the vertical expansion (VX-01 to VX-18)

2026-12-13 · research artifact · source list: [R2 §6](../../reviews/R2-architecture.md); dispositions:
[03-cross-functional-review.md](../../03-cross-functional-review.md)

> **Status of every draft: Proposed. Research draft, not in `docs/adr/`, not binding.**
>
> These drafts create no requirement, ruling or decision. The binding sources are BRD §7 > owner rulings (ADRs and
> `docs/OPEN_QUESTIONS.md`) > the rest of the BRD > CLAUDE.md, and nothing here overrides them. A draft gets a real ADR
> number (`docs/adr/NNNN-…`, per ADR-0000) only **after**:
>
> 1. the BRD revision tags the requirement;
> 2. any BRD §7 amendment or owner ruling it needs is recorded; and
> 3. the owner approves the ADR.
>
> Until then, nothing in this folder may be cited as a decision, and no code is built from it (D3: after MVP launch;
> **W0 has no code**).

## Conventions

- **Wave**: as accepted in 03:
  - **W0**: no code. OQs, counsel and CA briefs, design hygiene.
  - **W1**: opens with the Receivables foundation programme (routes, schedule dimension, account key, billing profile),
    then CAP-10, CAP-09, CAP-07, CAP-08, CAP-12, and CAP-14 if gated in.
  - **W2**: people, consent, payer.
  - **W3a**: rating and leasing. **W3b**: calendars and instalments.
  - **W4**: allocation and integration.
  - **W5**: estate operations.
  - **W6**: scale.
- Waves are a research view only. At the BRD revision they become **amendments to R1–R3** (03 C3).
- **Test names**: drafts use placeholders `CAP-nn.m` (or an existing BRD id where one applies). Each is replaced by the
  BRD requirement id once assigned (CLAUDE.md §13).
- **OQC-nn** refers to entries in [../open-question-candidates.md](../open-question-candidates.md). **D-nn** refers to
  decisions in [01 §12](../../01-consolidated-report.md).
- **Evidence** is `path:line` on branch `i7-communications`, checked when these drafts were written.

## Index

| # | Title | Decision question | Recommended option | BRD §7 / owner ruling or adviser needed | Wave | Depends on |
|---|---|---|---|---|---|---|
| [VX-01](VX-01-property-settings-authoritative-copy.md) | Property settings are the authoritative copy | Where does live behaviour read template-derived settings? | Read `property.settings` (the copy). Typed settings PATCH. `hasUnits` editable only with no units, members or accounts | Owner ruling **OQC-01** (H2 as an MVP defect against BRD §5 / ORG-03). No §7 change | **W0** (OQ only; fix in I8 as a defect if ruled) | — |
| [VX-02](VX-02-vocabulary-registries-and-extensible-contracts.md) | Vocabulary registries and extensible contracts | How do kinds become data with integrity, keeping oasdiff green? | Platform lookup tables with capability flags. FK replaces CHECK. Companion `…Code` fields. Events `.v2`. Bookings treats occupancy kinds as opaque | BRD revision (NN1). Optional owner option **OQC-03** (open response enums now) | W1 (W0: design hygiene only) | VX-01 |
| [VX-03](VX-03-person-relationships-and-dependents.md) | Person relationships and dependents | Where do guardians and dependents live? | Residency `person_relationship`. Dependent members with `contact_mode = via_guardian`. Institution-created links only. 404 on custody restriction. Majority transition | **BR-ACC-02 amendment (OQC-08)**. Counsel LG-04 / **OQC-05** | W2 (CAP-02-lite on the 1a path; 1b needs VX-04 + counsel) | VX-02 |
| [VX-04](VX-04-consent-ledger.md) | Consent ledger | Owner and enforcement point of consent | Residency append-only ledger. Communications enforces at fan-out **and** dispatch. Withdrawal → `queued → cancelled` | Counsel LG-04 / **OQC-05**. DPDP Gazette check (03 §4) | W2 | VX-03 |
| [VX-05](VX-05-payer-model-billable-account-key-and-billing-profile.md) | Payer model, billable-account key and billing profile | Payer ≠ beneficiary; organisation payer; account key | Account per (party, **route**), with account ids and every FK unchanged. Receivables billing profile. Effective-dated `account_payer` | **BR-ACC-02 amendment (OQC-08)**. BR-MNY-04 meaning of "account" restated. OQ-78 extended | **W1** (key, profile) + **W2** (payer) | VX-06; VX-03 for W2 |
| [VX-06](VX-06-collection-routes-and-multiple-collecting-entities.md) | Collection routes and multiple collecting entities | Entity per property, plan or charge head? | Entity per **collection route**, fixed per plan. Exclusion re-keyed per route. Single posting gate kept | **BR-RWA-01/03 amendment (OQC-07)**. ADR-0015 OQ-67 and OQ-86 re-scoped per route | **W1** (foundation; first on the critical path) | co-designed with VX-05, VX-07 |
| [VX-07](VX-07-billing-schedules-stored-calendars-and-instalments.md) | Billing schedules, stored calendars and instalments | Concurrency of recurring streams | `billing_schedule` dimension. Stored `billing_period` with shares. Re-key the assignment uniqueness and the OQ-72 exclusion per schedule. Keep `invoice_recurring_once` | **BR-BIL-02 amendment (OQC-06)**. **OQ-63 superseded**. **OQ-72 re-scoped**. BR-BIL-01 unchanged | **W1** (dimension) + **W3b** (stored calendars, instalments) | VX-08, VX-06 |
| [VX-08](VX-08-numbering-fy-independent-of-billing-calendar.md) | Numbering FY independent of the billing calendar | Which date decides the series year? | Issue or posting day (already the code path, `posting.ts:272`). Schedules carry their own anchor. Period FY label removed | **CA (LG-05 ext.)**. BR-MNY-05/06 kept. Extends ADR-0015 addendum E | W1 (rule) / W3b (exercised) | — |
| [VX-09](VX-09-grouped-gateway-orders.md) | Grouped gateway orders | Family or sponsor payment shape | `payment_group` fan-out to N payments and N receipts in one capture transaction. BR-PAY-08 literal | **OQ-102 amendment (OQC-09)** (owner) | W2 | VX-05, VX-06 |
| [VX-10](VX-10-money-out-deposits-refunds-and-credit-notes.md) | Money out: deposits, refunds and credit notes | Ledger and truth model for outflows | Deposit liability cache. Refund aggregate with reservation at approval and three-way SoD. `paid` only on verified confirmation. **PropSquare never moves money**. Credit notes and refunds as new gapless series | **D13 payout truth under non-negotiable 9 (OQC-10)** (owner). CA on deposits and credit notes. PAY-13 and BIL-16 pulled in | W1 (after launch, on the critical path) | VX-05, VX-08, VX-11 |
| [VX-11](VX-11-tax-document-model.md) | Tax document model | Exempt, IGST, place of supply, bill of supply, TDS | `tax_treatment` per head and line. `document_kind`. `igst_minor` + new split CHECK. Discount lines. **TDS as a settlement instrument** (no receipt) | **CA (LG-05 ext., OQC-04, OQC-11)**: 12A, bill of supply, IGST, s.393 TDS. **BR-MNY-04 amendment** for TDS settlements | W1 | VX-05, VX-06, VX-08 |
| [VX-12](VX-12-leasing-boundary.md) | Leasing boundary | Inside Receivables or a new context? | New `leasing` context. **Never posts**. Emits `leasing.agreement.*.v1`. Receivables owns pricing, deposits and postings | **D4** (BRD §3 scope: lease billing schedules in, leasing CRM out) | W3a | VX-07, VX-10, VX-11, VX-05, VX-14 |
| [VX-13](VX-13-allocation-context-and-pure-seeded-library.md) | Allocation context and pure seeded library | Registry, residency or a new context? | New `allocation` context plus an allowlisted pure library. Residency `CreateOccupancyFromOffer` is the arbiter. Parking unchanged | New BRD requirements. BR-PRK-01..09 untouched. Allowlist ADR (ADR-0000). Counsel on eligibility codes | W4 | VX-02, VX-03 |
| [VX-14](VX-14-booking-time-models-and-inventory-exclusivity.md) | Booking time models and inventory exclusivity | Nightly stays; bookable vs occupiable | `time_model = night` on the existing exclusion. One inventory mode per space with a two-phase switch. `booker_kind`. Limits as settings | BRD requirements (nightly stays, non-member bookers; BKG-15/MEM-11 pulled in). BR-BKG-01/02 unchanged | W1 (bookings stream, parallel) | VX-01, VX-02 |
| [VX-15](VX-15-estate-operations-context-map.md) | Estate-operations context map | How many contexts? | Three: `compliance`, `maintenance` (helpdesk + PPM + vendor directory), `visitors` | **D5** (product line). Counsel on retention. NFR 99.9% measured first | W5 | VX-17, VX-16, VX-02 |
| [VX-16](VX-16-integration-events-and-outbound-webhooks.md) | Integration events and outbound webhooks | Expose internal events? | A separate `ext.*` contract plus an `integrations` context (anti-corruption layer). **Allowlist** PII guard. SSRF controls. Service accounts | **D8 as amended** (signed wedge-3 partner, or the school wedge). ADM-09 pulled in. OQ-341 pattern | W4 (school-wedge prerequisite) | VX-17 |
| [VX-17](VX-17-custom-roles-scopes-and-federated-identity.md) | Custom roles, scopes and federated identity | Permission catalogue as data; node scope; SSO/SCIM | Roles as data in identity, loaded per request. Node-subtree scope in use cases. RLS unchanged. Tenant-scoped SSO. Hashed SCIM tokens. Vendor grant expiry. MFA for multi-tenant users | **D8 as amended**. IAM-10/11 re-tagged. IAM-08 mandatory for multi-tenant users | W1 nominal, **gated** on a signed wedge-3 design partner (wedges 1–2 use role labels) | — |
| [VX-18](VX-18-scale-envelope-30k.md) | Scale envelope (30k) | Targets and mechanisms for 30,000 persons | Measured k6 profile. Per-route series. Snapshot paging. RLS plan checks. Explicit `property_id` predicates | New BRD NFRs (proposals). Q-02 meters. PI-13 FinOps | W6 | VX-06, VX-07 |

## Rulings and gates by source

| Source | Drafts that need it |
|---|---|
| **BRD §7 amendments** | BR-BIL-02 (VX-07); BR-RWA-01/03 (VX-06); BR-ACC-02 (VX-03, VX-05); BR-MNY-04 wording for TDS (VX-11) and the "(party, route)" account (VX-05) |
| **Owner rulings to amend or supersede** | OQ-63 superseded, OQ-72 re-scoped (VX-07); OQ-102 amended (VX-09); OQ-67 and OQ-86 scoped per route (VX-06); OQC-01 H2 (VX-01); OQC-03 optional open enums (VX-02) |
| **New owner decisions** | **D13 payout truth under non-negotiable 9** (VX-10); D4 leasing scope (VX-12); D5 estate operations (VX-15); D8 as amended (VX-16, VX-17) |
| **Counsel (LG-04 extended, OQC-12; MVP part OQC-05)** | VX-03, VX-04, VX-13 (eligibility codes), VX-15 (retention), VX-12 (deposit caps) |
| **CA (LG-05 extended, OQC-11; MVP part OQC-04)** | VX-08, VX-10, VX-11, VX-06 (shared GSTIN), VX-07 (pro-rata on stored periods) |
| **Non-negotiables touched** | 1 (all: BRD-driven); 3 (VX-03, VX-05, VX-15, VX-16, VX-17); 5 and 6 (VX-05, VX-09, VX-10, VX-11); 7 (VX-06, VX-08, VX-09, VX-10, VX-18); 8 (VX-09, VX-10, VX-16); **9** (VX-09, **VX-10**); 10 (VX-14); 11 (VX-04, VX-12, VX-13, VX-16); 12 (VX-02, VX-07, VX-11); 14 (VX-16) |

## Dependency order (Receivables critical path in bold)

```
W0  VX-01 (OQ only)
W1  **VX-06 ⇄ VX-05(key, profile) ⇄ VX-07(dimension)** + VX-08  →  **VX-11**  →  **VX-10**
    VX-02, VX-14 (parallel streams); VX-17 only if gated in
W2  VX-03 → VX-04;  **VX-05(payer)** → **VX-09**
W3a VX-12 (+ rating bases, no ADR yet)      W3b **VX-07(stored calendars, instalments)**
W4  VX-13, VX-16           W5 VX-15            W6 VX-18
```

The serial Receivables stream (03 C2, about 11–16 TI): foundation → CAP-10 → CAP-09 → CAP-07 → CAP-08 → CAP-04 →
CAP-05 → CAP-06.

## Gaps found while drafting

- **Rating bases (CAP-06)** have no ADR in R2's list. Revenue share, minimum guarantee, turnover declarations and
  metered lines are referenced from VX-12 and schema delta V9. A dedicated draft is recommended before W3a.
- **Adjustments (CAP-07)** beyond credit notes and discount lines (rule-based concessions with approval, late fees,
  waivers, write-offs) have no ADR. Late fees and credit notes are BRD R1 (BIL-15/16/17). A draft is recommended
  alongside VX-10 and VX-11.
- **Portfolio layer (CAP-17)**, a group or region between tenant and property, has no ADR. It is noted as tenancy delta
  T4.

## Related artifacts

- [../schema-deltas.md](../schema-deltas.md): every delta with ID, constraint replaced, expand/migrate/contract, wave and
  risk.
- [../context-map.md](../context-map.md): current and proposed contexts, published queries and commands, events,
  diagram.
- [../security-privacy-model.md](../security-privacy-model.md) and [../test-strategy.md](../test-strategy.md): controls
  and tests these drafts reference.
