# ADR drafts for the service-vendor ecosystem (SV-01 to SV-12)

2026-12-13 · research artifact · source: [01-consolidated-report.md](../../01-consolidated-report.md) (revision 2,
authoritative), [03-cross-functional-review.md](../../03-cross-functional-review.md),
[R2](../../reviews/R2-architecture.md), [R3](../../reviews/R3-security-delivery-qa.md)

> **Status of every draft: Proposed — research draft, not accepted.** Not in `docs/adr/`, not binding.
>
> These drafts create no requirement, ruling or decision. BRD §7 > owner rulings (ADRs, `docs/OPEN_QUESTIONS.md`) >
> the rest of the BRD > CLAUDE.md, and nothing here overrides them. The BRD lists the third-party marketplace as out of
> scope, visitor management and the vendor directory as R2, vendor contracts as R3. A draft gets a real ADR number only
> after (1) the BRD revision tags the requirement, (2) any BRD §7 amendment or owner ruling it needs is recorded
> (V1–V21), and (3) the owner approves it. **No code in I8 or any MVP iteration** (NN 1; W0 is no-code).

## Conventions

- **Lanes** (01 §12.2–12.3): **G** = guard step before any vendor code; **A** = Receivables; **B** = operations
  (permits, register, gate, procurement); **C** = bookings and identity. Waves W0–W6 refer to the earlier study.
- **Test names** use candidate BRD IDs with the proposed prefixes `VND`, `VIS`, `MLR`, `PMT`, `PRC`, `MTR` (and
  `BR-<prefix>-nn` for business rules). They are placeholders, replaced by the BRD IDs at the revision (CLAUDE.md §13).
  Research IDs (SVC, DLS, REG, T-V) appear only in parentheses.
- **Events** are kebab-case per segment and must match `EVENT_TYPE_RE`
  (`packages/contracts/src/events/envelope.ts:8`); payloads are ids, codes, `*At`, `*Date`, `*Minor` (paise digit
  strings, OQ-341/345), `*Count`/`*Qty`/`*Units` (non-negative integers).
- **Money** is integer paise (`bigint`); tariff rates are integer milli-paise; ids are UUID v7; human-visible numbers
  (invoice, receipt, vendor bill, PO, meter serial) are never identifiers (ADR-0008).
- **Evidence** is `path:line` on branch `i7-communications`, checked when these drafts were written.

## Index

| # | Title | Status | Depends on | Amends earlier drafts | Wave / lane |
|---|---|---|---|---|---|
| [SV-01](SV-01-vendor-ecosystem-posture.md) | Vendor-ecosystem posture as business rules (P1–P4, essential access, display-only handle, money-flow verdicts) | Proposed — research draft | — | — (restates boundary rules) | W0 (BRD §7, counsel/CA) |
| [SV-02](SV-02-money-boundary-guard-rules.md) | Money-boundary guard rules G1–G8 | Proposed — research draft | SV-01 | ADR-0005 (surface split); VX-06 (`relationship_code`) | **G** (0.5–1 TI, first) |
| [SV-03](SV-03-context-map-vendors-estate-ops-visitors-integrations.md) | Context map: `vendors`, `estate-ops`, `visitors`, `integrations`; `leasing` later | Proposed — research draft | SV-01, SV-02 | **VX-15 superseded**; VX-16, VX-17, VX-12 amended | B (scaffold 0.5–1 TI per context) |
| [SV-04](SV-04-permit-process-manager-and-deposit-liability.md) | Permit process manager (v0 and full) and VX-10a deposit liability | Proposed — research draft | SV-01..03; VX-10a and SV-05 for full | **VX-10 (carve-out VX-10a)**; ADR-0006 premise | B (v0 2–3 TI) + A (VX-10a 1–1.5 TI) |
| [SV-05](SV-05-passes-gate-events-and-handover-codes.md) | Passes, gate events, handover codes, guard devices, offline tokens | Proposed — research draft; **gated on V9** | SV-01, SV-03, SV-06, SV-10 | VX-15 (`visitors`) | B (gate-lite +1–2; gate 6–8 → 8–11 TI) |
| [SV-06](SV-06-worker-data-principal-privacy-model.md) | Privacy model for workers who are not users | Proposed — research draft; counsel | SV-03, ADR-0014 | VX-15 (retention); ADR-0014 addendum A (subject) | cross-cutting (1–1.5 TI + pipeline) |
| [SV-07](SV-07-vendor-receivables-party-and-vendor-income.md) | Vendor as a Receivables party; vendor income; fail-closed invoice guard | Proposed — research draft; CA | SV-01, SV-02, VX-05, VX-06, VX-11 | **VX-05** (vendor party kind), VX-06, VX-11 | A (guard in G; income 1.5–2.5 → 2–3 TI) |
| [SV-08](SV-08-metered-utilities-on-receivables.md) | Metered utilities and pass-through billing | Proposed — research draft; CA | VX-07, VX-11, VX-06, SV-07 | VX-11 (`pure_agent`), VX-07 (`utility` schedule) | A (2.5–3.5 → 3–4.5 TI) |
| [SV-09](SV-09-procurement-module-and-payables-boundary.md) | Procurement module and payables boundary | Proposed — research draft; V6, V19 | SV-02, SV-03, SV-04 (approval policy) | VX-15; VX-10 (no D13 needed) | B (3–4 → 4–6 TI) |
| [SV-10](SV-10-external-roles-and-organisation-scoped-grants.md) | External roles and organisation-scoped grants | Proposed — research draft | VX-17, SV-03 | **VX-17** (`subject_org_id`, expiry required) | C (2–3 TI) |
| [SV-11](SV-11-partner-integrations-for-vendors.md) | Partner integrations for vendors | Proposed — research draft; V12 | SV-03, SV-05, SV-06, SV-08, VX-16 | **VX-16** (inbound connections, `*Qty`/`*Units`) | with first adapter (3–4 TI + ~1/adapter) |
| [SV-12](SV-12-promotional-communications-and-vendor-content.md) | Promotional communications and vendor content | Proposed — research draft; counsel | SV-01, VX-04, ADR-0018 | **VX-04** (purpose `promotional_vendor_offers`) | C (1–1.5 TI) |

## Reading order

1. **SV-01** (what is allowed) → **SV-02** (how CI enforces it) → **SV-03** (where things live).
2. Lane B first slice: **SV-04** (permit v0 needs only SV-02 and the `estate-ops` skeleton).
3. Privacy and access before any gate: **SV-06** → **SV-10** → **SV-05**.
4. Lane A riders on the Receivables foundation: **SV-07** (its guard rewrite belongs to step G) → **SV-08**.
5. **SV-09** (procurement), **SV-11** (partners), **SV-12** (promotional).

```
W0   SV-01 (BRD §7, V1–V21, counsel and CA)
G    SV-02  (+ SV-07 decision 6: fail-closed invoice_guard)
B    SV-03 scaffold → SV-04 v0 → vendor register → [V9, V12, 99.9% measured] SV-06 + SV-10 + SV-05 → SV-09
A    earlier W1 (VX-06 ⇄ VX-05 ⇄ VX-07, VX-11) → VX-10a (SV-04 D) → W2 payer → SV-07 → [VX-07 contract] SV-08
C    VX-17 → SV-10 ; bookings vendor packs ; SV-12 (after VX-04)
```

## Required corrections to the earlier VX drafts

These are noted here only; the earlier drafts are not edited by this study.

1. **Kebab-case event names** (`EVENT_TYPE_RE`, `packages/contracts/src/events/envelope.ts:8`). Found by search on
   2026-12-13:
   - VX-12 lines 53, 55: `leasing.agreement.escalation_due.v1` → `leasing.agreement.escalation-due.v1`;
     `leasing.agreement.notice_given.v1` → `leasing.agreement.notice-given.v1`.
   - VX-14 line 56: `property_registry.unit.inventory_mode_changed.v1` →
     `property-registry.unit.inventory-mode-changed.v1` (the context segment is kebab-case too).
   - VX-15 line 58: `maintenance.ticket.recharge_requested.v1` → `estate-ops.ticket.recharge-requested.v1` (context
     renamed by SV-03); VX-15 lines 52–53 `compliance.item.{expiring,expired,renewed}.v1` →
     `estate-ops.register-item.{expiring,expired,renewed}.v1`.
   - R2-F11 and 01 §11 also name VX-16 and VX-17 for correction (`identity.role_assignment.granted.v1`,
     `receivables.credit_note.posted.v1`); **no such strings exist in the current VX-16, VX-17 or VX-10 text**. Their
     events, when written, must be `identity.role-assignment.granted.v1` and `receivables.credit-note.posted.v1`.
     Table and column names (`role_assignment`, `credit_note`) stay snake_case.
2. **VX-15** is superseded by SV-03 (`estate-ops` + `visitors`; directory → `vendors`); its "never below building level"
   rule is restricted to hospital and institutional campuses (R3-F13).
3. **VX-05**: a vendor is a party kind (`billable_account.vendor_id`), not an organisation residency member (SV-07).
4. **VX-06**: add `collecting_entity.relationship_code`; a vendor is never a collecting entity (SV-02 G6, SV-07).
5. **VX-10**: carve out VX-10a (deposit liability only). Ledger and origin names must not collide with the built
   booking-deposit names (`deposit_released`, origin `deposit_release`, `0109`/`0111`): use `security_deposit_held`,
   `security_deposit_released`, origin `security_deposit_release` (SV-04 D).
6. **VX-11**: `tax_treatment` gains `pure_agent` (SV-08); the recipient snapshot covers vendor parties (SV-07).
7. **VX-16**: tenant-scoped inbound partner connections; allowlist adds `*Qty`, `*Units`; VX-16 decision 2 describes
   `*Minor` as "integer paise" while the accepted OQ-341/345 allowlist uses canonical paise **digit strings** — align to
   OQ-345.
8. **VX-17**: `subject_org_id`, `ExternalRoles` not staff, `expires_at` required for every external role (SV-10).
9. **VX-04**: purpose `promotional_vendor_offers` (SV-12).
10. **Shared approval engine**: a pure policy module in `domain/shared-kernel/approval`; each context persists its own
    approvals (SV-03 decision 5).

## Inconsistencies found while drafting

- **`invoice_guard` location.** R2-F08 cites `0031_receivables_invoices.sql:96-137`, but the guard was redefined in
  `0037`, `0041` and `0095` (live: `0095_receivables_booking_invoice.sql:26`). R2's settlement allowlist omits the
  render columns written after numbering (`pdf_key`, possibly `document_template_version`); a rewrite from R2's list
  would break invoice PDFs (SV-07 decision 6).
- **Settlement event.** R2 proposes new `receivables.invoice.settled.v1` / `reopened.v1`, but
  `receivables.invoice.settlement-changed.v1` already exists (`packages/contracts/src/events/receivables.ts:64-78`)
  with `cause` fixed to `credit_reversal`. SV-04 proposes a `.v2` with a widened cause instead; owner to choose.
- **Essential access vs move-out dues.** 01 §3 forbids gate rules on standing, while permit v0 uses `AccountStanding`
  for move-out; permit activation issues crew/goods passes. SV-01 decision 3 and SV-04 scope the dues check to the
  permit and its own passes only; counsel should confirm a move-out NOC may be refused for dues at all.
- **Public surface line numbers.** R2-F01 cites `public.ts:15-39`; the live file is `:5-47` and also exports I7's
  notice display queries.
- **Presentation imports.** `apps/worker/src/bookings/notification-attempts.ts:2` and `apps/worker/src/render/qr.ts:1`
  import the receivables package root, not `public.ts`; dependency-cruiser does not scan `apps/**`. G1/G3 need these
  resolved or listed (SV-02).
- **G1 vs event contracts.** A literal "no import matching `receivables`" rule would block `estate-ops` from consuming
  Receivables' published event schemas; SV-02 G1 exempts `packages/contracts/src/events/receivables*`.
- **Naming drift.** R3 §5.3 sizes permit v0 in `maintenance`; 03 resolves to `estate-ops`. Event prefix `estate-ops`
  vs PG schema `estate_ops` is intentional.
- **Webhook path.** CLAUDE.md §8 shows `/webhooks/payments/razorpay/{credentialId}`; ADR-0016 (binding) uses
  `{tenantId}/{credentialId}`. SV-11 follows ADR-0016.
- **Missing sibling artifacts.** 01 links `artifacts/context-map.md`, `security-privacy-model.md`, `test-strategy.md`
  and `open-question-candidates.md`; at the time of writing `artifacts/` held only this folder.

## Rulings and gates by source

| Source | Drafts that need it |
|---|---|
| BRD §7 amendments | P1–P4 and essential access (SV-01); BR-MNY-04 wording for deposit cache and vendor party (SV-04, SV-07); BR-ACC-02 (SV-07) |
| Owner decisions | V1, V2, V4, V15, V16, V17 (SV-01); V9, V12 (SV-05, SV-11); V6, V19 (SV-09); V10 (SV-12); V14 (SV-07); D13 for deposit refunds (SV-04) |
| Counsel (LG-04 extended) | SV-01 (directory status, NOC refusal), SV-05/SV-06 (worker data, photos, breach notice), SV-11 (partner DPA), SV-12 (TRAI, ASCI) |
| CA (LG-05 extended) | SV-07 (L5 tax, GST threshold, TDS receivable), SV-08 (pure agent), SV-09 (TDS sections, RCM), SV-04 (deposit GST) |
| Non-negotiables touched | 3 (all), 5–7 (SV-04, SV-07, SV-08), 8 (SV-04 QR, SV-05, SV-09), **9** (SV-01, SV-02, SV-07), 11 (SV-04, SV-09, SV-11), 12 (all vocabularies as data), 14 (SV-06) |
