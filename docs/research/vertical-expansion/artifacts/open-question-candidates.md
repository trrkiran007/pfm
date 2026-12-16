# Open-question candidates

2026-12-13 · research artifact · **descriptive, non-binding**

> Candidates for the owner to triage into `docs/OPEN_QUESTIONS.md`. **This file does not edit that file** and
> none of these is a ruling. Each candidate keeps its OQC id until the owner assigns an OQ number (the register
> currently runs to OQ-374 in its main table). Evidence lines were checked on branch `i7-communications` on
> 2026-12-13. "MVP" in *Blocking scope* means it may affect the current BRD v0.0.2 scope; "Expansion" means it
> matters only if the business says Go.

| ID | Topic | Blocking scope | Route |
|---|---|---|---|
| OQC-01 | H2: `hasUnits` and `defaultChargeHeads` read from the live template; untyped settings PATCH | **MVP** (defect candidate) | Owner ruling; fix in I8 as a defect if accepted |
| OQC-02 | `parent_unit_id` cycle guard | **MVP** (hygiene) | Owner ruling |
| OQC-03 | Open response enums before external consumers exist | MVP option (owner choice) | Owner decision |
| OQC-04 | 0% rate standing for exempt / nil / non-GST supplies (H14) for RWA maintenance | **MVP** (LG-05) | CA |
| OQC-05 | DPDP for the MVP: minors held as family members, breach notification, log retention, Gazette check | **MVP** (LG-04) | Counsel |
| OQC-06 | BR-BIL-02 / OQ-63 / OQ-72 amendment for multiple schedules | Expansion | BRD §7 amendment |
| OQC-07 | BR-RWA-01/03 amendment for multiple collecting entities | Expansion | BRD §7 amendment |
| OQC-08 | BR-ACC-02 amendment for guardian and payer visibility | Expansion | BRD §7 amendment |
| OQC-09 | Amend OQ-102 for grouped gateway orders | Expansion | Owner ruling |
| OQC-10 | Payout truth under non-negotiable 9 | Expansion | Owner ruling (D13) |
| OQC-11 | CA brief (expansion tax questions) | Expansion; parts touch MVP | CA, bundled with LG-05 |
| OQC-12 | Legal brief (expansion legal questions) | Expansion | Counsel, bundled with LG-04 |

---

## OQC-01 — Template-derived settings read from the live template; settings PATCH untyped

**Context.** ORG-03 provisions a property from a template by **copying** its settings ("copy, not link"), and
the BRD says every setting stays editable afterwards (BRD lines 392–393, per R2). Two published tenancy queries
ignore the copy and read the **current template** instead. Separately, a settings patch accepts any known key
with any value.

**Evidence.**

- `packages/application/tenancy/src/queries.ts:47` builds a map of `hasUnits` from `tx.catalog.templates()`;
  `:55` returns `hasUnits.get(p.type) ?? false` for each property.
- `packages/application/tenancy/src/queries.ts:70-73` (`getBillingProfile`) finds the template by
  `property.type` and returns `template?.settings.defaultChargeHeads`.
- `packages/infrastructure/tenancy/src/repositories.ts:309-315` returns the latest template version per code
  (R2).
- `packages/domain/tenancy/src/property.ts:151-162` (`updateSettings`) refuses unknown keys, modules,
  terminology and notification types, but does not type-check values; `hasUnits: false` is stored and then
  ignored by the queries above.
- `packages/contracts/src/v1/resources.ts:313-314` `PatchSettingsBody` is `settings: z.record(z.unknown())`.
- Consumers that change behaviour (R2): residency member number (`residency-service.ts:148`), booking unit
  requirement (`booking-service.ts:197`), slot service (`slot-service.ts:316,351`).
- Precedent for in-place template updates: `infra/db/migrations/0120_tenancy_notification_types.sql:12-21`.

**Why it matters.** (a) A settings patch is silently ignored. (b) A template v2 or an in-place template update
would change live behaviour of existing properties, against ORG-03 and `template.ts:5-8`. (c) Flipping
`hasUnits` on a property with units, members or accounts would break the unit-xor-member account semantics
(`0030_receivables_ledger.sql:26`).

**Options.**

1. Read both settings from the property copy; type-validate settings patches per key; allow `hasUnits` edits
   only while the property has no units, members or billable accounts.
2. Read from the copy; make `hasUnits` immutable after provisioning (documented deviation from "every setting
   editable").
3. Keep the live-template read and document templates as immutable per version (no in-place updates).

**Recommendation.** Option 1, as a defect inside ORG-03 scope in I8 (not expansion work). Add a data-only
validation query that reports properties whose copy differs from the template (never auto-correct).

**Blocking scope.** MVP defect candidate; independent of the expansion. Expansion CAP-01 depends on it.

**Related.** ORG-03; OQ-340 (notification types driven by template); I-01 in the security model; ADR draft
VX-01; risk RR-17; decision D12.

---

## OQC-02 — `parent_unit_id` cycle and depth guard

**Context.** Units may have a parent unit (room → bed). Only "not self" and "same property" are enforced.

**Evidence.** `infra/db/migrations/0009_property_registry.sql:81` (`parent_unit_id` FK), `:89`
(`parent_unit_id <> id`); `0017_property_registry_composite_keys.sql:18-19,38` (same-property composite FK);
`packages/domain/property-registry/src/units.ts:224-232` (domain checks parent exists in the same property and
tenant; no cycle or depth check).

**Why it matters.** A→B→A is possible today. Any traversal (rollups, plan-limit counting, future container
logic) can loop or double count.

**Options.** (1) One-schema trigger in `property_registry` that refuses cycles and limits depth (2 levels
suggested); (2) domain check only (racy under concurrent edits); (3) forbid re-parenting after creation.

**Recommendation.** Option 1 plus the domain check for a friendly 400; a validation query for existing data.

**Blocking scope.** MVP hygiene (PRP); independent of the expansion.

**Related.** PRP requirements for parent units; R2-F18; RR-19.

---

## OQC-03 — Open response enums before external API consumers exist

**Context.** Vocabulary enums in responses (occupancy type, unit kind, booking kinds) are closed `z.enum`s.
Adding a value later is oasdiff-breaking for generated clients. Template code and property type are already
open strings in responses (R2, `resources.ts:101,273`).

**Evidence.** `packages/contracts/src/v1/residency.ts:14` (`OccupancyTypeSchema`
`['owner','tenant_occupant','family','lessee']`); `packages/contracts/src/v1/registry.ts:28` (`UnitKindSchema`
`['flat','parking','other']`); `packages/contracts/src/v1/receivables-catalogue.ts:127` (line kind).

**Options.**

1. Do nothing now; if the expansion goes ahead, add companion `…Code: string` fields and deprecate the enums
   (VX-02). No breaking change ever; two fields per vocabulary for a while.
2. Before external consumers exist, make these response fields open strings with documented known values:
   one breaking change now (version bump) instead of a `/v2` later.
3. Open only the fields the expansion is likely to extend (unit kind, occupancy type).

**Recommendation.** None: the cross-functional review offers this to the owner as an **option**, not a
recommendation (R3-F03). It needs an owner ruling, not an engineering choice. Must not be done inside I8
without one (NN1).

**Blocking scope.** MVP option; cost rises once API-03 clients are distributed.

**Related.** API-03, oasdiff gate (CLAUDE.md §8); R2-F14; RR-16; D8.

---

## OQC-04 — 0% rate standing for exempt, nil-rated and non-GST supplies (H14)

**Context.** Invoices carry CGST and SGST only, and a 0% tax rate is used for every non-taxable case. GST
law distinguishes exempt, nil-rated and non-GST supplies, and exempt supplies are documented on a **bill of
supply**, not a tax invoice. RWA maintenance can be exempt below thresholds (OQ-70 notes the threshold and
chose no threshold logic in MVP).

**Evidence.** `infra/db/migrations/0031_receivables_invoices.sql:160-176` (`tax_rate_bp`, `cgst_minor`,
`sgst_minor`; `invoice_line_tax_split` = CGST + SGST; charges must be positive); no document kind on
`invoice` (`0031:14-83`, per R2).

**Options.** (1) CA confirms a 0% line on a tax invoice is acceptable for MVP customers; (2) add a
`tax_treatment` per charge head and a bill-of-supply document kind in the MVP; (3) restrict MVP customers to
taxable or non-registered collecting entities and document the limitation.

**Recommendation.** Put the question into the LG-05 CA brief now. Build nothing until the CA answers; if the
answer is option 2, raise it as an MVP requirement through the owner.

**Blocking scope.** **MVP** (LG-05 launch gate); also the foundation of CAP-09 (VX-11).

**Related.** LG-05, OQ-69, OQ-70, OQ-82, Q-07; RR-07; D10.

---

## OQC-05 — DPDP for the MVP: minors, breach notification, log retention, timeline

**Context.** The residential MVP already holds minors as `family` members (doc 04 G4) and has no consent
record entity (G3), no breach-notification procedure (doc 04 §3b, `[TBD / PENDING]`) and no confirmed log
retention. A MeitY proposal (Jan 2026) to compress the DPDP window from 18 to 12 months would have moved most
obligations to 13 Nov 2026. Public trackers in late Oct 2026 reported it **not notified**; status after that is
unconfirmed (03 §4).

**Evidence.** `docs/architecture/04-bigger-picture-readiness-and-gaps.md` (G3, G4; §3b rows "Consent record",
"Breach notification", "Children's data"); `infra/db/migrations/0011_residency.sql:43` (occupancy type
includes `family`); R1-F01, R3-F05, R3-F19.

**Questions for counsel.** (1) Gazette status of the compression. (2) Is verifiable parental consent needed
for minors listed as family members of a residential unit, and through whom? (3) Processor obligations to
each fiduciary on a breach; DPDP Rules and CERT-In timings (review recall: 72 hours detailed report; 6 hours to
CERT-In; 180 days of logs in India). (4) Log retention period. (5) Whether a family member under 18 may have a
login.

**Options.** (1) Fold all five into the LG-04 brief now (no engineering); (2) wait until LG-04 is otherwise
scheduled.

**Recommendation.** Option 1. If the compression is in force, escalate LG-04 to the owner immediately; that
is outside this study.

**Blocking scope.** **MVP** (LG-04 launch gate).

**Related.** Q-08, Q-09, LG-04, OQ-16, OQ-17, OQ-330; security model §11; RR-01, RR-27; D3, D10.

---

## OQC-06 — Multiple concurrent billing schedules: BR-BIL-02, OQ-63, OQ-72

**Context.** Schools, universities and hospitals bill several streams to one account (tuition, transport,
hostel; rent and CAM). BR-BIL-01 is keyed per account, **fee plan** and period, so concurrent plans satisfy it
(R2-F01). The conflicts are BR-BIL-02 (single-winner plan resolution per target), OQ-63 (property cycle is
authoritative; a plan must match it) and OQ-72 (no overlapping recurring periods per account).

**Evidence.** `infra/db/migrations/0033_receivables_plans.sql:124-126` (one live assignment per target),
`:34-35` (OQ-63); `0031_receivables_invoices.sql:87-88` (BR-BIL-01 uniqueness), `:90-92` (OQ-72 gist
no-overlap per account); `packages/domain/receivables/src/periods.ts:32-42`.

**Options.** (1) Billing-schedule dimension: BR-BIL-02 resolves per schedule; OQ-72 re-keyed to (account,
schedule); OQ-63 superseded by per-schedule cycles; default schedule reproduces today exactly (VX-07);
(2) relax constraints without a dimension (loses OQ-72's protection); (3) ad-hoc invoices only for extra
streams (no automation).

**Recommendation.** Option 1, as a **BRD §7 amendment of BR-BIL-02** plus owner rulings superseding OQ-63 and
re-scoping OQ-72. BR-BIL-01 stays literal.

**Blocking scope.** Expansion (W1 Receivables foundation, CAP-05).

**Related.** BR-BIL-01, BR-BIL-02, OQ-03, OQ-63, OQ-72, ADR-0015; R2-F01; RR-14.

---

## OQC-07 — Multiple collecting entities per property: BR-RWA-01/03

**Context.** Medical colleges, trusts and universities bill from 2–3 legal entities on one campus. Today one
collecting entity is effective per property at a date, and invoices, payments and receipts each carry exactly
one entity.

**Evidence.** `infra/db/migrations/0029_receivables_foundation.sql:43-45` (exclusion per property and date);
`0031:21`, `0050_receivables_payments.sql:17`, `0051_receivables_receipts.sql:15` (one entity per document);
BR-RWA-01/03 written in the singular (BRD lines 1466–1472, per R2).

**Options.** (1) Collection routes: entity per route, fixed per plan or schedule; account keyed by (party,
route) (VX-06); (2) entity per charge head (splits invoices unpredictably; breaks advance safety); (3) one
property per entity (workaround; breaks campus reporting and shared structure).

**Recommendation.** Option 1, with the BRD §7 wording "the collecting entity effective on the issue date **for
the document's collection route**".

**Blocking scope.** Expansion (wedges 2, 3, 5; also R1 Commercial and Mall).

**Related.** RWA-01, OQ-04, OQ-67, OQ-86, ADR-0015; R2-F02, R2-F05; RR-14.

---

## OQC-08 — Guardian and payer visibility: BR-ACC-02

**Context.** BR-ACC-02 allows a person to see a unit's financials only while holding an active occupancy.
Guardians, sponsors and employer payers need financial visibility without occupying.

**Evidence.** BR-ACC-02 (BRD §7, line 1417 block); `infra/db/migrations/0011_residency.sql:53,56-59`
(`is_primary` = primary billing contact; one primary per unit); OQ-78 (every active occupant sees the unit's
documents).

**Options.** (1) Amend BR-ACC-02: "…or a payer or guardian relationship with financial visibility", with
custody restrictions and payer-scoped receipts (VX-03, VX-05); (2) model guardians as occupants (wrong: they
would count as residents and see everything); (3) staff-only visibility for guardians (does not meet the need).

**Recommendation.** Option 1, together with the children's-data controls CH-03..CH-06.

**Blocking scope.** Expansion (1b, 2, 4, 5).

**Related.** BR-ACC-01/02, OQ-78, MEM-03; R2-F03; RR-02, RR-14.

---

## OQC-09 — Amend OQ-102 for grouped gateway orders

**Context.** OQ-102 (owner ruling 2026-11-25): one payment per billable account; the pay screen creates one
order per account. Families paying for siblings, and sponsors paying cohorts, want one checkout.

**Evidence.** `docs/OPEN_QUESTIONS.md:200` (OQ-102); `infra/db/migrations/0050_receivables_payments.sql:4,15,148-152`
(payment → one account; allocation FK forces invoice account = payment account);
`0051_receivables_receipts.sql:39` (`receipt_one_per_payment`).

**Options.** (1) One payment allocated across accounts with one receipt (rewires FKs; bounce spans N
accounts); (2) **grouped gateway order** (`payment_group`) fanned out to N payments and N receipts in one
transaction, gateway idempotency on the group (VX-09); (3) a family account (breaks per-account BR-MNY-04).

**Recommendation.** Option 2. It keeps BR-PAY-08 literal and amends OQ-102 to "one payment per billable
account; one **gateway order** may fund several payments of one property and one collection route".

**Blocking scope.** Expansion (wedge 4, also residential owners of several flats).

**Related.** OQ-102, BR-PAY-02, BR-PAY-08, PAY-05; R2-F04; RR-30.

---

## OQC-10 — Payout truth under non-negotiable 9

**Context.** NN9 covers collections: success only from a verified webhook or server-to-server verification.
Refunds of deposits are money **out**. A gateway refund has a verifiable webhook; a bank transfer executed by
the customer is confirmed only by a bank statement or return file (PAY-15 statement import is R2).

**Evidence.** CLAUDE.md §1 item 9; R2 design (e); R3-F02; R1-F15.

**Options.** (1) Refund `paid` only on a verified gateway refund webhook or a bank-return line matched under
separation of duties; until then "payout requested" with a reservation entry; (2) staff marks paid on its own
word (weak; fraud risk T09, T10); (3) gateway refunds only (fails for long-held deposits past the window).

**Recommendation.** Option 1 as decision **D13**, recorded as an owner ruling extending NN9 to money-out.
PropSquare never initiates payouts from its own funds and offers no payout rails.

**Blocking scope.** Expansion (CAP-08, wedge 1a).

**Related.** BR-PAY-01, BR-PAY-02, PAY-07, PAY-13 (R1), Q-13 / LG-01; security model §4; RR-04, RR-05.

---

## OQC-11 — CA brief (bundle with LG-05)

Questions for the chartered accountant. Board spot-checks are in R1 §3; none is advice.

1. **Entry 12A** (student/PG accommodation): both conditions (≤ ₹20,000 per person per month **and** ≥ 90
   continuous days); treatment when a resident exits early (retrospective taxability; supplementary document via
   debit note?); bundled meals as a composite supply and the value tested.
2. **Fallback rate** when 12A fails: does the 5%-without-ITC entry for accommodation up to ₹7,500/day (from 22
   Sep 2025, GST 2.0) cover PG and hostels?
3. **Bill of supply**: format, numbering series (separate from tax invoices?) and a mixed exempt + taxable
   supply to one recipient.
4. **Entry 66(b)** reading: does the proviso limit only transport, catering and security/housekeeping, leaving
   admission and examination services exempt for all educational institutions (R1-F21)?
5. **TDS on rent**, Income-tax Act 2025 s.393: ₹50,000 per month threshold; 10% / 2% by payer class; row
   mapping; certificate tracking; receipt for the net amount and TDS receivable.
6. **IGST and place of supply** for inter-state recipients (chains, corporate lessees); recipient GSTIN on
   invoices.
7. **Numbering FY** when billing follows an academic year: series year from the issue or posting day (VX-08)?
8. **18% GST on PropSquare's own subscription** is non-creditable for exempt buyers: confirm, and whether any
   bundling changes it (pricing input).
9. Room rent above ₹5,000/day (non-ICU) and staff-quarters licence fees: treatment for the estate template.
10. 80G donations: confirm out of scope (F4) for a fee and rent system.

**Blocking scope.** Expansion, but items 3 and 7 overlap MVP LG-05 (OQ-69, OQ-70, OQ-82).

**Related.** LG-05, OQ-69, OQ-70, OQ-82, Q-07; RR-06, RR-08, RR-31; D10.

---

## OQC-12 — Legal brief (bundle with LG-04)

Questions for counsel. Board spot-checks are in R1 §3; none is advice.

1. **Clinical Establishments Act** adoption count: Track B (11 States/UTs, 2018) vs Track C (19, MoHFW portal);
   reconcile to the current MoHFW list with a date.
2. **Model Tenancy Act 2021** and adopting State laws: do security-deposit caps apply to PG **licences** and
   hostels? Per-State configuration needed?
3. **Aadhaar**: confirm that storing no Aadhaar number (masked reference and verification status only) meets
   operators' police-verification duties; are operators allowed to upload copies to a processor?
4. **State coaching laws** adopting the MoE 2024 guidelines (e.g. Rajasthan Act 16 of 2025, Karnataka draft
   rules): refund timelines and hostel obligations per State.
5. **UGC refund rules**: 2018 notice (5%, max ₹5,000) and the 2024-25 policy variant; can institutions publish
   their own variants that override?
6. **Anti-ragging** (UGC 2009 regulations): undertaking per resident per session; retention; may a processor
   hold it?
7. **Fourth Schedule** scope: does a third-party PG operator fall outside the educational-institution
   exemption (board view: yes); does a university's exemption cover hostel fee billing by its processor?
8. **Processor role** for platform account data of multi-tenant users (vendor technicians).
9. **Marketing claims**: no NABH or regulatory-compliance claims; review of positioning (D18).

**Blocking scope.** Expansion; items 3 and 7 shape wedge 1a and 1b.

**Related.** LG-04, Q-08; security model §1, §3; RR-32, RR-33, RR-34, RR-37; D10, D16, D18.
