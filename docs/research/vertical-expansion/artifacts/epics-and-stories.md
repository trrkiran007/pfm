# Epics and user stories — vertical expansion (hospitals and education, estate and money only)

2026-12-13 · research artifact · **DRAFT, descriptive, non-binding**

> Nothing in this file is a requirement. Story IDs (`VX-*`) are **proposals** for the BRD revision the owner would
> approve at Go; until then no commit, test or changelog may cite them as requirements (CLAUDE.md non-negotiable 1).
> At the BRD revision each story either becomes a row under an existing module (for example `BIL-16`, `BKG-15`)
> or a row under a proposed new module (see [brd-amendment-draft.md](brd-amendment-draft.md)); the `VX-*` prefix is
> then retired and tests are renamed to the approved IDs.

**Inputs.** [03-cross-functional-review.md](../03-cross-functional-review.md) (binding for this artifact: accepted
decisions C1–C8), [01-consolidated-report.md](../01-consolidated-report.md) §6 (CAP-01..18),
[02-capability-gap-matrix.csv](../02-capability-gap-matrix.csv), [reviews/R1](../reviews/R1-business-product-compliance.md),
[R2](../reviews/R2-architecture.md), [R3](../reviews/R3-security-delivery-qa.md), tracks B–E §4 and §6, BRD v0.0.2 §5–7.
Machine-readable companion: [backlog.csv](backlog.csv) (one row per story, same IDs). Templates:
[template-definitions.yaml](template-definitions.yaml).

---

## 0. Conventions

### 0.1 Wedges (accepted decision C1)

| Code | Wedge | Notes |
|---|---|---|
| **1a** | Adult housing: PG and co-living for 18+, worker dormitories, working-women hostels | Commercial floor about 150 beds or a minimum fee (D15). No minors. |
| **2** | Institutional housing: medical-college and nursing hostels, staff quarters, guest houses | Adds multi-entity and nightly stays |
| **3** | Hospital campus estate | Design partner only; never claim NABH compliance |
| **4** | School fee office | Needs W2 + W3b + W4 (CAP-15) |
| **5** | University estate and hostels | ERP partner only; private and deemed universities |
| **1b** | Minors' hostels | Only after CAP-03 and counsel sign-off |
| **MOB** | Medical office building / chamber rental | **Configuration pack on the R1 Commercial Building template**, not a wedge; funded only when 3+ operators confirm willingness to pay |
| **R1V** | The BRD's own R1 verticals (Commercial Building, Public Mall) | Shown where a story also serves them |

### 0.2 Waves (accepted decision C3), and the BRD release each wave amends

Waves are a research view. At the BRD revision they are re-expressed as amendments to R1–R3 (R3-F15), so there is one
roadmap, not two.

| Wave | Content | Proposed BRD release | Gate on the path |
|---|---|---|---|
| **W0** | **No code.** OQ candidates (H2 `hasUnits`, parent-unit cycle guard), counsel and CA briefs bundled with LG-04/LG-05, design hygiene in I7/I8 reviews | none (pre-launch) | MVP launch first |
| **W1** | **Receivables foundation programme first** (collection routes, billing-schedule dimension, account key (party, route), billing profile), then unit-kind flags and vocabulary registries, CAP-07, CAP-08, CAP-09, CAP-10, CAP-12. CAP-14 custom roles **only with a signed wedge-3 design partner**; wedges 1–2 use role labels | R1 (0.2.0) | BRD revision; CA (LG-05); payout-truth ruling (D13); BR-RWA-01/03 and BR-BIL-02 amendments |
| **W2** | People, consent, payer: CAP-02, CAP-03, CAP-04 | R1 (0.2.0) | Counsel on children (LG-04); OQ-102 amendment; BR-ACC-02 amendment |
| **W3a** | Rating and leasing: CAP-06, CAP-11 (hospital estate, R1 Commercial/Mall) | R2 (0.3.0) | Leasing scope decision (D4) |
| **W3b** | Calendars and instalments: CAP-05 | R2 (0.3.0) | Numbering-FY ruling (CA) |
| **W4** | Integration and allocation: CAP-15, CAP-13 | R2 (0.3.0); ADM-09 pulled from R3 | Partner ERP contract; PII allowlist |
| **W5** | Estate operations: CAP-16 (compliance, maintenance, visitors) | R2 (helpdesk, visitors, compliance) and R3 (assets/PPM, vendor contracts, IoT) | D5 funding; IFM partner; wedge-3 design partner |
| **W6** | Scale and availability: CAP-17, CAP-18 | R2 (99.9%, languages) and R3 (30k scale, region layer) | R2 99.9% measured one quarter |

### 0.3 Sizes

Unit is the **team-iteration (TI)** from R3 §4 (≈ 1–2.5 calendar weeks at today's pace, ±30%). Story sizes are TI
fractions and sum to the epic size. The epic sizes re-cut R3 §4.2 in one way: the **Receivables foundation**
(R2-F05, R2-F06) is carved out of CAP-04 and CAP-05 and put in the CAP-10 epic, which opens W1. CAP-01 moves from W0
to W1 (W0 is no code). Totals stay inside R3's range:

| Wave | Epics | TI (sum of stories) | R3 §4.2 |
|---|---|---|---|
| W1 | CAP-01 (registries and early templates), CAP-10 (+foundation), CAP-09 (less TAX-07), CAP-07, CAP-08, CAP-12 (less BKG-10), CAP-14 (gated) | ≈ 11.5 (≈ 10 without CAP-14) | 7–9.5 + 0.7–1 (W0) |
| W2 | CAP-02, CAP-03, CAP-04 (less PYR-07), TPL-13 | ≈ 4.9 | 4–5.5 |
| W3a + W3b | CAP-06, CAP-11, CAP-05, TPL-10/11, TAX-07, BKG-10, PYR-07 | ≈ 5.2 | 4.5–6.5 |
| W4 | CAP-13, CAP-15 (less INT-08), TPL-12 | ≈ 4.0 | 3.5–5 |
| W5 | CAP-16a/b/c, INT-08 | ≈ 11.0 | 10–12 |
| W6 | CAP-17, CAP-18 | ≈ 4.7 | 3.5–5 |

**Critical path** (R3 §4.3): the serial Receivables stream CAP-10 (foundation, then multi-entity) → CAP-09 → CAP-07 →
CAP-08 → CAP-04 → CAP-05 → CAP-06, about 11–16 TI. Bookings (CAP-12), identity (CAP-14), allocation (CAP-13),
integration (CAP-15), estate operations (CAP-16) and performance (CAP-18) run in parallel.

**Shortest path to wedge 1a** (≈ 5–7 TI after launch, plus counsel): VX-RCV-01..04 → VX-TPL-03/04 → VX-TAX-01/02/04 →
VX-DEP-01..05 → VX-PPL-02/04 + VX-CNS-01/06 + VX-PYR-01 (W2 subset) → VX-TPL-07 and E2E-V01/V02.

### 0.4 Story format

Each story carries: priority **for its lead wedge** (P0 must-have for the wedge to be sellable, P1 should, P2 could),
wave, size, owning context, dependencies, ADR draft, BRD §7 rules touched (marked **§7**), and source gaps.
Acceptance criteria are Given/When/Then. Every story has at least one **[perm]** permission criterion and one
**[iso]** tenant-isolation criterion; **[conc]** concurrency and **[clock]** simulated-clock criteria are added where the
rule is time- or race-dependent. Other tenants' and other properties' records answer **404** (CLAUDE.md §8).

**Test name prefix.** Tests start with the story ID until the BRD revision assigns the final ID, for example
`it('VX-RCV-06: two entities post concurrently and each series stays gapless', ...)`. A story that touches a §7 rule
also has at least one test that starts with that rule ID, for example `it('BR-RWA-01 (amended): ...')`. Concurrency
tests run under `pnpm test:concurrency`, isolation tests under `pnpm test:isolation`.

**ADR drafts** live in [adr-drafts/](adr-drafts/README.md) as `VX-01` … `VX-18` (files `adr-drafts/VX-nn-<slug>.md`): 01 settings copy · 02 vocabulary registries ·
03 person relationships · 04 consent ledger · 05 payer and account key · 06 collection routes · 07 billing schedules and
instalments · 08 numbering FY · 09 grouped orders · 10 money-out · 11 tax documents · 12 leasing boundary ·
13 allocation context · 14 booking time models and inventory mode · 15 estate-operations context map ·
16 integration events · 17 custom roles and scopes · 18 scale envelope. They are Proposed, kept in the research folder,
never in `docs/adr/` until the owner accepts them.

### 0.5 W0: work before MVP launch that is not a story

None of these writes out-of-BRD code (R3 §4.4, R2 §5).

| # | Item | Route |
|---|---|---|
| W0-1 | H2: `hasUnits` and `defaultChargeHeads` read from the live template; untyped settings PATCH | OQC-01 → `docs/OPEN_QUESTIONS.md`; if ruled a defect, fixed in I8 under ORG-03 (see VX-TPL-01) |
| W0-2 | `parent_unit_id` has no cycle guard | OQC-02 |
| W0-3 | Option for the owner: open response enums for template code, unit kind, occupancy kind before external API consumers exist | OQC-03 (option, not a recommendation) |
| W0-4 | Counsel brief: children's data (residential MVP already holds minors), breach notification, processor role, Aadhaar, deposit caps | Bundle with LG-04 |
| W0-5 | CA brief: bill of supply, exempt lines, IGST, 12A with early exit and bundled food, TDS s.393, numbering FY | Bundle with LG-05 |
| W0-6 | Design hygiene: no new closed vocabulary enums in published contracts in I7 slice 7 or I8 `rpt_*` views | I7/I8 reviewers |

### 0.6 Gaps deliberately without a story

| Gap | Reason |
|---|---|
| CLN-G17 patient appointments, tokens, queue | Rejected (D6, boundary principle) |
| CLN-G19 settlement to visiting doctors | Rejected: third-party funds (non-negotiable 9, Q-13) |
| HOSL-G27 government procurement readiness | Commercial decision (D11: no public/PPP for now), not product work |
| SCH-G12 80G donation receipts (part) | F4 per R2-F17: donation software or Tally. The certificate part of SCH-G12 is VX-TAX-07 |

---

## 1. Epic index

| Epic | Theme | Wave | Owning context | TI | Wedges unlocked | Stories |
|---|---|---|---|---|---|---|
| [CAP-01](#cap-01) | Templates and vocabularies as data | W0 (OQ) → W1; packs per wedge | tenancy, property-registry, residency | ≈ 1.45 | all | 14 |
| [CAP-10](#cap-10) | Receivables foundation programme and multiple collecting entities | W1 (opens W1) | receivables | ≈ 2.3 | 2, 3, 4, 5, R1V | 7 |
| [CAP-09](#cap-09) | Tax and document completeness | W1 (TAX-07 W3b) | receivables | ≈ 1.55 | 1a, 2, 3, 4, MOB | 7 |
| [CAP-07](#cap-07) | Adjustments | W1 | receivables | ≈ 1.25 | all (4 most) | 4 |
| [CAP-08](#cap-08) | Deposits, refunds and money-out | W1 | receivables | ≈ 1.95 | 1a, 2, 3, 4, 5 | 6 |
| [CAP-12](#cap-12) | Booking extensions | W1 (BKG-10 W3b) | bookings | ≈ 2.05 | MOB, 2, 3, 5 | 10 |
| [CAP-14](#cap-14) | Roles and access | W1, gated on a wedge-3 design partner | identity | ≈ 1.5 | 3, 5 | 5 |
| [CAP-02](#cap-02) | Person model: dependents and relationships | W2 | residency | ≈ 1.85 | 1a, 1b, 4, 5 | 8 |
| [CAP-03](#cap-03) | Consent and children's data | W2 | residency (+communications) | ≈ 1.45 | 1a, 1b, 4, 5 | 6 |
| [CAP-04](#cap-04) | Payer model | W2 (PYR-07 W3b) | receivables | ≈ 1.9 | 1a, 4, 5 | 7 |
| [CAP-06](#cap-06) | Rating bases | W3a | receivables | ≈ 1.2 | 3, R1V | 4 |
| [CAP-11](#cap-11) | Lease and licence agreements | W3a | leasing (new) | ≈ 1.4 | 3, R1V | 5 |
| [CAP-05](#cap-05) | Billing calendars and instalments | W3b | receivables | ≈ 1.85 | 4, 5 | 6 |
| [CAP-13](#cap-13) | Allocation engine | W4 | allocation (new) | ≈ 1.65 | 5, 2 | 6 |
| [CAP-15](#cap-15) | Integration platform | W4 (INT-08 W5) | integrations (new), identity | ≈ 2.55 | 4, 5, 3 | 8 |
| [CAP-16a](#cap-16a) | Estate ops: compliance register | W5 | compliance (new) | ≈ 1.6 | 3, 4, 2 | 7 |
| [CAP-16b](#cap-16b) | Estate ops: maintenance (helpdesk, assets/PPM, vendors) | W5 | maintenance (new) | ≈ 7.5 | 3, 2 | 10 |
| [CAP-16c](#cap-16c) | Estate ops: visitors and passes | W5 | visitors (new) | ≈ 1.65 | 3, 4 | 5 |
| [CAP-17](#cap-17) | Portfolio and communications scale-out | W6 | tenancy, communications, reporting | ≈ 1.75 | 3, 4, 5 | 5 |
| [CAP-18](#cap-18) | Non-functional envelope | W6 | platform, tenancy | ≈ 2.9 | 5, 3 (FM) | 5 |
| | **Total** | | | **≈ 46** | | **135** |

---

<a id="cap-01"></a>
## CAP-01 — Templates and vocabularies as data

- **Goal.** A new vertical is a template row plus registry rows, never a code release or a code branch per organisation
  type (non-negotiable 12). Behaviour hangs on capability flags, never on codes.
- **Wedges unlocked.** All; each template story is the packaging step of its wedge.
- **Wave.** W0 (OQ only, VX-TPL-01) → W1 (registries, wedge 1a/2 templates, MOB pack) → wedge templates in their waves.
- **Owning context.** tenancy (templates, terminology); property-registry (unit and node kinds); residency (occupancy
  kinds). Bookings consumes occupancy kinds as opaque codes through a residency published query (R2-F10).
- **Dependencies.** BRD revision; contract-version decision (oasdiff): never add values to an existing response enum;
  add companion `…Code: string` fields (ADR draft VX-02).
- **ADR drafts.** VX-01, VX-02.
- **Size.** ≈ 1.45 TI (registries 0.7–1 TI + 0.05–0.1 TI per template pack).

#### VX-TPL-01 · Property settings read from the property's own copy · P0 (all) · W0 (OQ only) · 0 TI expansion
As a **property manager**, I want live behaviour to follow my property's own settings, so that a template change never
silently changes an existing property.
*Not expansion scope:* this is OQC-01. If the owner rules it an MVP defect it is fixed inside ORG-03 in I8; otherwise
it lands with VX-TPL-02. Gaps A:H2. ADR VX-01.
- AC1 Given a property provisioned from template version 1, When template version 2 changes `hasUnits`, Then the
  property's member numbering, booking unit requirement and slot service still follow the property copy.
- AC2 Given a property with units, members or accounts, When `PATCH /properties/{id}/settings` sets `hasUnits`, Then
  the server answers 409 `INVALID_STATE` and nothing changes; a malformed value answers 400.
- AC3 [perm] Given a FRONT_DESK user, When they patch settings, Then 403.
- AC4 [iso] Given tenant B's property id, When tenant A's admin reads or patches its settings, Then 404 and the attempt
  is logged.
- Tests: `VX-TPL-01:` (renamed `ORG-03:` if fixed as an MVP defect).

#### VX-TPL-02 · Template registry as data with an availability flag · P0 (1a) · W1 · 0.15 TI
As a **platform admin**, I want to make a template available by data, so that a new vertical needs no code release.
Depends on BRD revision, VX-TPL-01. ADR VX-02. Gaps A:H1, HOSL-G01, HED-G01.
- AC1 Given a `property_template` row with `available = true`, When a tenant admin creates a property with that code,
  Then the property is provisioned with a deep copy of the settings (ORG-03); `MvpTemplateCodes` no longer gates it.
- AC2 Given a template with `available = false`, When a tenant admin uses it, Then 422 `TEMPLATE_UNAVAILABLE`.
- AC3 Given an existing client on the old contract, When it reads a property of a new template, Then the legacy field
  is unchanged in shape and the companion `templateCode` string carries the new code (oasdiff green).
- AC4 [perm] Given a TENANT_ADMIN, When they try to change template availability, Then 403 (platform admin only).
- AC5 [iso] Given a tenant-specific template row (if any), When another tenant lists templates, Then it is absent.
- Tests: `VX-TPL-02:`.

#### VX-TPL-03 · Unit-kind registry with capability flags, including `bed` · P0 (1a) · W1 · 0.25 TI
As an **accountant of a hostel**, I want rooms to be non-billable containers and beds to be billable units, so that a
room is never invoiced or listed as an exception and plan limits count beds only.
**§7:** BR-BIL-02 (a container unit is not a "unit with no plan" exception); BR-PRK-01 unchanged (`draw_eligible`
keeps parking behaviour). Depends on VX-TPL-02. ADR VX-02. Gaps A:H7, A:H24, HED-G02 (R2-F09).
- AC1 Given unit kinds seeded `flat`, `parking`, `other`, `bed`, `room` with flags (`billable`, `container`,
  `draw_eligible`, `is_parking`), When a migration replaces the `unit_type.kind` CHECK with an FK (NOT VALID →
  VALIDATE), Then every existing row validates and parking draws behave exactly as before.
- AC2 Given a room (container, non-billable) with three beds, When an invoice run previews, Then the beds are invoiced
  and the room appears neither as an invoice nor as an exception.
- AC3 Given a plan limit of 120 units and 40 rooms with 3 beds each, When staff create the 120th bed, Then it succeeds;
  the 121st billable unit fails with 422 `PLAN_LIMIT_REACHED`; rooms are not counted.
- AC4 Given a bed whose parent is not a container kind, When staff create it, Then 400.
- AC5 [perm] Given a CONSUMER, When they call the unit-kind admin endpoint, Then 403; registry rows are platform-curated
  and read-only to tenants.
- AC6 [iso] Given tenant A staff, When they read tenant B's units by id, Then 404.
- Tests: `VX-TPL-03:`, `BR-BIL-02:` (container not an exception), `BR-PRK-01:` regression.

#### VX-TPL-04 · Occupancy-kind registry with a second exclusion · P0 (1a) · W1 · 0.2 TI
As a **PG operator**, I want a resident occupancy kind that is exclusive per bed, so that the database proves no bed is
let twice, whether or not the occupant is the bill-to contact.
Depends on VX-TPL-02. ADR VX-02. Gaps A:H3, HED-G03.
- AC1 Given occupancy kinds with flags `can_be_primary` and `exclusive_per_unit`, When two overlapping `resident`
  occupancies are inserted for one bed, Then the second fails on the `exclusive_per_unit` exclusion even if neither is
  primary.
- AC2 Given bookings eligibility configured with occupancy codes, When a new kind is added in residency, Then bookings
  accepts it through the residency published query with no bookings release (R2-F10).
- AC3 [conc] Given 20 concurrent check-ins to the same bed, When they commit, Then exactly one succeeds and 19 get 409.
- AC4 [perm] Given a FRONT_DESK user, When they create an occupancy kind, Then 403 (platform data).
- AC5 [iso] Given a bed in tenant B, When tenant A staff create an occupancy on it, Then 404.
- Tests: `VX-TPL-04:`.

#### VX-TPL-05 · Node-kind registry, department codes, parent-unit guard, depth as a setting · P1 (1a) · W1 · 0.1 TI
As a **campus estate officer**, I want node kinds such as ward, OPD floor or hostel wing, a department and functional
class on nodes and units, and a safe parent-unit tree, so that the estate is modelled without clinical meaning.
Depends on OQC-02. ADR VX-02. Gaps A:H6, CLN-G14, HOSL-G02, HOSL-G28.
- AC1 Given node kinds as registry rows with a `parking_only` flag, When a basement node is created, Then the existing
  "no flats on a basement" default still applies via the flag.
- AC2 Given units A → B, When staff set B's parent to A's child or to A itself, Then 400 (cycle); a parent chain deeper
  than 2 is refused.
- AC3 Given the platform setting `maxStructureDepth` (default 6), When a tenant on a plan allowing 8 creates a 7th level,
  Then it succeeds; otherwise 422.
- AC4 Given department and functional-class codes (`clinical`, `support`, `commercial`, `residential`), When they are
  set on a node, Then reports can group by them; no free-text clinical label is required.
- AC5 [perm] Given a CONSUMER, When they set a department code, Then 403.
- AC6 [iso] Given tenant B's node id, When tenant A sets it as a parent, Then 404.
- Tests: `VX-TPL-05:`.

#### VX-TPL-06 · Terminology keys and role labels · P0 (1a) · W1 · 0.1 TI
As a **property manager**, I want labels like Bed, Room, Guardian, Warden, Fee demand and Instalment, and role labels on
the seven existing roles, so that staff and residents see their own vocabulary without new roles (R1-F17).
Depends on VX-TPL-02. ADR VX-02. Gaps A:H21, SCH-G18, HED-G15.
- AC1 Given new terminology keys (`bed`, `room`, `guardian`, `payer`, `fee_demand`, `instalment`, `department`,
  `role.PROPERTY_MANAGER` … `role.CONSUMER`), When a property manager sets "Warden" for `role.FRONT_DESK`, Then the UI
  and notification merge fields show "Warden"; the API still returns `FRONT_DESK`.
- AC2 Given a label longer than 40 characters, When saved, Then 400.
- AC3 [perm] Given an ACCOUNTANT, When they edit terminology, Then 403 (ORG-05 permission).
- AC4 [iso] Given tenant B's property, When tenant A edits its terminology, Then 404.
- Tests: `VX-TPL-06:`.

#### VX-TPL-07 · ADULT_HOUSING_PG_COLIVING template, seed and E2E-V01 · P0 (1a) · W1 · 0.1 TI
As a **PG or co-living operator**, I want a ready template (beds as units under rooms, rent, food, utilities, caution
deposit, bill of supply defaults, no Aadhaar at rest), so that a 300-bed property is live within one working day (G-6).
Depends on VX-TPL-03, VX-TPL-04, VX-TAX-02, VX-DEP-01. ADR VX-02. Gaps HED-G01, HED-G02.
- AC1 Given the template, When a property is created, Then modules, levels, unit kinds, charge heads (each with
  `ca_confirmation_required: true`), amenity categories, terminology and notification rules match
  `template-definitions.yaml`.
- AC2 Given the template guardrail `store_aadhaar_number: false`, When any member attribute or document field named
  as an Aadhaar number is submitted, Then 400; only a masked reference (last 4 digits) is accepted.
- AC3 Given the seed "Meadows Student Residency" (40 rooms × 3 beds, synthetic data), When E2E-V01 runs, Then onboarding,
  bulk bed generation and check-in pass and no bed is let twice.
- AC4 [perm] Given a PROPERTY_MANAGER, When they create a property from this template, Then 403 (tenant admin only, ORG-03).
- AC5 [iso] Given two tenants provisioned from the same template, When either edits its copy, Then the other is unchanged.
- Tests: `VX-TPL-07:`, `E2E-V01`.

#### VX-TPL-08 · INSTITUTIONAL_HOUSING template · P0 (2) · W1 · 0.1 TI
As a **medical-college estate office**, I want one template for staff quarters, medical-college and nursing hostels and
guest houses, with two collecting entities and nightly guest rooms, so that institutional housing is configuration.
Depends on VX-TPL-07, VX-RCV-06, VX-BKG-02. ADR VX-02. Gaps HOSL-G01, HED-G01.
- AC1 Given the template, When provisioned, Then it creates two collection routes ("Hostel", "Quarters") with no entity
  assigned until the accountant sets them, and guest rooms as `bookable` inventory.
- AC2 Given a guest room unit in `bookable` mode, When staff try to create a long-stay occupancy on it, Then 409
  (VX-BKG-03).
- AC3 [perm] Given a FRONT_DESK user, When they assign a collecting entity to a route, Then 403.
- AC4 [iso] Given tenant B's route id, When tenant A's accountant assigns an entity to it, Then 404.
- Tests: `VX-TPL-08:`.

#### VX-TPL-09 · MOB_CHAMBER_PACK on COMMERCIAL_BUILDING · P1 (MOB) · W1 · 0.05 TI
As a **medical office building operator**, I want a configuration pack applied on top of the R1 Commercial Building
template (chambers as hourly amenities, recurring sessional series, licensee terminology), so that I am served without a
separate wedge.
Depends on the R1 COMMERCIAL_BUILDING template, VX-BKG-01, VX-BKG-04; funded only when 3+ operators confirm
willingness to pay. ADR VX-02. Gaps CLN-G14.
- AC1 Given a Commercial Building property, When the pack is applied, Then only settings listed in the pack change and
  every value stays editable; applying it twice changes nothing.
- AC2 Given the pack's guardrails, When a patient-appointment, token or revenue-share-to-doctor setting is requested,
  Then it does not exist (boundary principle).
- AC3 [perm] Given a PROPERTY_MANAGER, When they apply the pack, Then 403 (tenant admin).
- AC4 [iso] Given tenant B's property, When tenant A applies the pack, Then 404.
- Tests: `VX-TPL-09:`.

#### VX-TPL-10 · HOSPITAL_CAMPUS_ESTATE template · P0 (3) · W3a · 0.1 TI
As a **hospital CFO's estate team**, I want a campus template (outlets, chambers, quarters, hostels, guest house, halls,
patient beds as non-billable inventory), so that a design partner goes live on configuration.
Depends on VX-TPL-08, VX-RAT-01, VX-LSE-01 and a signed design partner. ADR VX-02. Gaps HOSL-G01.
- AC1 Given the template, When provisioned, Then the unit kind for patient beds is `billable: false`,
  `container: false`, excluded from plan limits and from every invoice run, and carries no patient link.
- AC2 Given the seed "Meadows Hospital Campus" (2 entities, 4 revenue-share outlets, quarters, guest house), When
  E2E-V04 runs, Then each entity's series is gapless.
- AC3 [perm] Given a FRONT_DESK user, When they change a unit kind's billability, Then 403.
- AC4 [iso] Given the second seed tenant, When it queries the hospital seed's outlets, Then 404.
- Tests: `VX-TPL-10:`, `E2E-V04`.

#### VX-TPL-11 · SCHOOL_DAY and BOARDING_SCHOOL templates · P0 (4) · W3b · 0.1 TI
As a **school trust's fee office**, I want templates where students are dependent members billed through payer
accounts (never student-as-unit), so that the fee office runs beside the school ERP.
Depends on VX-CAL-02, VX-PYR-03, VX-CNS-02; sale gated on VX-INT-02 (W4). ADR VX-02. Gaps SCH-G18.
- AC1 Given the template, When provisioned, Then `hasUnits` is false for the fee property, students are created as
  dependent members, and no "student as unit" unit kind exists (R1 §5: no live-money pilot on that mapping).
- AC2 Given the boarding variant, When provisioned, Then hostel rooms and beds use container and bed kinds.
- AC3 [perm] Given a CONSUMER guardian, When they open another family's fee demand, Then 404.
- AC4 [iso] Given two school tenants, When the isolation suite runs, Then no cross-tenant read of students or guardians.
- Tests: `VX-TPL-11:`, `E2E-V06`.

#### VX-TPL-12 · UNIVERSITY_CAMPUS_ESTATE and COACHING_CENTRE templates · P0 (5) · W4 · 0.1 TI
As a **private university estate office** (through its ERP partner), I want campus estate and hostel templates, and a
coaching-centre estate template, so that halls, guest houses, quarters and hostels are configuration.
Depends on VX-ALC-04, VX-INT-02, VX-CAL-01. ADR VX-02. Gaps HED-G01.
- AC1 Given the university template, When provisioned, Then hostels are separate properties per hall with their own
  collection routes; tuition is not a default charge head (D7: ERP partner only).
- AC2 Given the coaching template, When provisioned, Then it is estate/hostel side only; course-fee lines are absent
  by default and minors are refused until VX-CNS-02 is enabled for the property.
- AC3 [perm] Given an AUDITOR, When they create an allotment round, Then 403.
- AC4 [iso] Given tenant B, When tenant A lists allotment rounds by tenant B's property id, Then 404.
- Tests: `VX-TPL-12:`.

#### VX-TPL-13 · STUDENT_HOSTEL_MINORS template (1b) · P0 (1b) · W2 · 0.05 TI
As a **hostel operator housing under-18 residents**, I want a template that cannot be used until consent, custody and
majority controls are on, so that no minor is processed before verifiable parental consent.
**§7:** proposed BR-CHD-01..05. Depends on VX-CNS-02, VX-PPL-03, VX-PPL-05 and counsel sign-off. ADR VX-02, VX-04.
Gaps HED-G21, SCH-G10.
- AC1 Given the platform flag `children.enabled` is off for the tenant, When a tenant admin provisions this template,
  Then 422 `CAPABILITY_NOT_ENABLED`.
- AC2 Given the template, When provisioned, Then SES open/click tracking is off, promotional announcement types are
  absent for dependents, and retention classes for child data are set.
- AC3 [perm] Given a PROPERTY_MANAGER, When they enable `children.enabled`, Then 403 (platform admin, after counsel).
- AC4 [iso] Given a minor in tenant A, When tenant B searches members by external reference, Then nothing is returned.
- Tests: `VX-TPL-13:`, `BR-CHD-01:`.

#### VX-TPL-14 · Architecture lint against code literals · P0 (all) · W1 · 0.05 TI
As an **engineer**, I want CI to fail when code compares a template, unit-kind or occupancy-kind code outside tenancy
provisioning, so that no vertical branch slips in (non-negotiable 12).
Depends on VX-TPL-02. ADR VX-02. Gaps A:H1, A:H3, A:H7.
- AC1 Given a domain file with `if (kind === 'bed')`, When `pnpm lint` runs, Then it fails with the boundary rule name.
- AC2 Given a capability-flag check (`kind.billable`), When lint runs, Then it passes.
- AC3 [perm] Given the lint rule, When someone disables it inline, Then `pnpm arch:check` still fails (rules are not
  weakened to compile, non-negotiable 4).
- AC4 [iso] Given the isolation suite, When the rule is added, Then the suite still discovers every tenant table from
  `pg_namespace` (OQ-344).
- Tests: `VX-TPL-14:`.

---

<a id="cap-10"></a>
## CAP-10 — Receivables foundation programme and multiple collecting entities

- **Goal.** Re-key Receivables once, so that entities, schedules and payers become data: collection routes, account
  key (party, route), billing profile and a billing-schedule dimension, then several collecting entities per property.
  This **opens W1** and is the first link of the critical path (R2-F05, R2-F06).
- **Wedges unlocked.** 2, 3, 4, 5 and the BRD's R1 Commercial/Mall; prerequisite for every later money story.
- **Wave.** W1. **Owning context.** receivables (one context, one lock order; CLAUDE.md §3, §7).
- **Dependencies.** BRD revision with **BR-RWA-01/03** (OQC-07) and **BR-BIL-02** (OQC-06) amendments; owner ruling superseding OQ-63
  and re-scoping OQ-72; CA confirmation that numbering stays per Indian FY.
- **ADR drafts.** VX-05 (payer and account key), VX-06 (collection routes), VX-07 (schedules), VX-08 (numbering FY).
- **Size.** ≈ 2.3 TI. Expand → migrate → contract across releases; while both old and new constraints exist the
  stricter old one wins, and a second route or schedule is feature-locked until the contract migration (R2 §7).

#### VX-RCV-01 · Collection routes per property · P0 (2) · W1 · 0.4 TI
As an **accountant of a campus with a trust and a canteen company**, I want named collection routes ("Hostel",
"Transport", "Outlets") each with its own effective-dated collecting entity, so that each document carries the right
legal entity.
**§7:** BR-RWA-01, BR-RWA-02, BR-RWA-03 (amended: "the entity effective on the issue date **for the document's
collection route**"). Depends on the BRD revision. ADR VX-06. Gaps A:H15, HOSL-G06.
- AC1 Given an existing property, When the migration runs, Then exactly one default route is created and the current
  entity is attached to it; every existing document and number is unchanged.
- AC2 Given route "Transport" with entity X effective 1 June, When an invoice on that route is issued on 2 June, Then it
  carries X; an invoice on route "Default" issued the same day carries the default route's entity.
- AC3 Given an entity change on one route, When it takes effect, Then only that route's series restart (BR-RWA-02) and
  the posting gate blocks only as ADR-0015 already defines.
- AC4 [perm] Given a PROPERTY_MANAGER without the receivables-admin permission, When they create a route, Then 403.
- AC5 [iso] Given tenant B's route id, When tenant A posts to it, Then 404 and the attempt is logged.
- AC6 [conc] Given two staff adding overlapping entity periods to one route at once, When both commit, Then the
  re-keyed exclusion (tenant, property, route, daterange) admits exactly one.
- Tests: `VX-RCV-01:`, `BR-RWA-01 (amended):`, `BR-RWA-02:`.

#### VX-RCV-02 · Billable account keyed by (party, route) · P0 (all) · W1 · 0.5 TI
As an **accountant**, I want one account per party per route, so that an advance paid to the trust can never settle the
transport company's invoice.
**§7:** BR-MNY-04 (per account; recomputation unchanged), BR-BIL-05 (advance applied within the same account only).
Depends on VX-RCV-01. ADR VX-05. Gaps A:H5.
- AC1 Given existing accounts, When `route_id` is backfilled and new unique indexes (property, unit|member, route) are
  built, Then every stored balance still equals the ledger recomputation (nightly reconciliation green).
- AC2 Given advance credit on (party P, route A), When an invoice posts on (P, route B), Then the credit is not applied.
- AC3 Given a payment on route A, When staff allocate it manually to a route-B invoice, Then 422 `ROUTE_MISMATCH`.
- AC4 [conc] Given 20 concurrent postings across two routes for one party, When they commit, Then lock order (gate →
  accounts ascending id → invoices → number_series last) holds and no deadlock or balance drift occurs.
- AC5 [perm] Given a CONSUMER, When they read an account of their unit on another route, Then they see it only while
  BR-ACC-02 allows (active occupancy), otherwise 404.
- AC6 [iso] Given tenant B's account id, When tenant A reads its statement, Then 404.
- Tests: `VX-RCV-02:`, `BR-MNY-04:`, `BR-BIL-05:`.

#### VX-RCV-03 · Billing profile on the billable account · P0 (2) · W1 · 0.2 TI
As an **accountant billing a lessee company**, I want the recipient's legal name, GSTIN and state stored on the account,
so that tax documents can show the recipient without waiting for the payer model (R2-F06).
Depends on VX-RCV-02. ADR VX-05. Gaps CLN-G03, CLN-G07.
- AC1 Given a GSTIN with a bad checksum or a state code that disagrees with the stated state, When saved, Then 400.
- AC2 Given a billing profile, When an invoice posts, Then a recipient snapshot is stored on the invoice; later profile
  edits never change it (BR-MNY-03).
- AC3 Given the recipient legal name of an individual, When stored, Then it is sealed with the member key (ADR-0014) and
  shredded on erasure without touching amounts.
- AC4 [perm] Given a FRONT_DESK user, When they edit a billing profile, Then 403.
- AC5 [iso] Given tenant B's account, When tenant A edits its profile, Then 404.
- Tests: `VX-RCV-03:`.

#### VX-RCV-04 · Billing-schedule dimension · P0 (4) · W1 · 0.5 TI
As an **accountant**, I want every fee plan to belong to a billing schedule (a default one per property reproducing
today's cycle), so that concurrent fee streams and instalments can be added later without breaking BR-BIL-01.
**§7:** BR-BIL-01 kept literally (one recurring invoice per account, plan and period); **BR-BIL-02 amended**
(resolution runs per schedule); supersedes OQ-63, re-scopes OQ-72 to (account, schedule, daterange). Depends on
VX-RCV-02 and the owner ruling. ADR VX-07. Gaps A:H11, A:H12, SCH-G01.
- AC1 Given an existing property, When the default schedule is backfilled from `property_billing.cycle`, Then a re-run
  of the last period creates nothing new and every preview total is byte-identical.
- AC2 Given the expand migration only, When staff try to create a second schedule, Then 409 `FEATURE_LOCKED` (a test
  proves the flag cannot be enabled before the contract migration has applied).
- AC3 Given individual, node and unit-type assignments on the same schedule, When resolution runs, Then the order of
  BR-BIL-02 applies within that schedule.
- AC4 [conc] Given two invoice runs for the same period started concurrently, When both run, Then exactly one invoice
  per (account, plan, period) exists (BR-BIL-01) and the run is resumable after a crash.
- AC5 [perm] Given an ACCOUNTANT, When they change a schedule's cycle after invoices exist, Then 409 (OQ-72 protection
  now per schedule); a PROPERTY_MANAGER without billing-admin gets 403.
- AC6 [iso] Given tenant B's schedule id, When tenant A assigns a plan to it, Then 404.
- Tests: `VX-RCV-04:`, `BR-BIL-01:`, `BR-BIL-02 (amended):`.

#### VX-RCV-05 · Numbering FY from the issue or posting day · P0 (4) · W1 · 0.15 TI
As an **accountant of a school whose academic year starts in June**, I want invoice and receipt series years to follow
the Indian financial year of the issue or posting day, not the billing period, so that numbering stays April–March.
**§7:** BR-MNY-05, BR-MNY-06 (clarified, see amendment A-6). Depends on VX-RCV-04 and CA confirmation. ADR VX-08.
Gaps A:H13, SCH-G07.
- AC1 Given a period 1 Mar–31 May posted on 2 April (property timezone), When numbered, Then it takes the new FY series.
- AC2 Given a posting at 23:59:59 on 31 March IST that commits at 00:00:01 1 April UTC+5:30, When numbered, Then the FY
  is decided by the posting day in the property timezone, consistently with ADR-0015 addendum E.
- AC3 [conc][clock] Given 20 concurrent postings straddling the FY boundary on a simulated clock, When they commit,
  Then each FY series is gapless and strictly increasing.
- AC4 [perm] Given an ACCOUNTANT, When they change `financial_year_start_month` after first use, Then 409 (ADM-04).
- AC5 [iso] Given tenant B's series, When tenant A posts, Then tenant B's next number is unchanged.
- Tests: `VX-RCV-05:`, `BR-MNY-05:`, `BR-MNY-06:`.

#### VX-RCV-06 · Multiple collecting entities per property by route · P0 (2) · W1 · 0.4 TI
As a **hospital or medical-college accountant**, I want fee plans and charge heads routed to entities (trust for
hostels, a company for outlets), each with its own series and gateway credential, so that one campus bills from two or
three legal entities.
**§7:** BR-RWA-01/03 (amended), BR-MNY-05, BR-PAY-01. Depends on VX-RCV-01, 02, 04. ADR VX-06. Gaps HOSL-G06, A:H15.
- AC1 Given a fee plan on route "Outlets", When a line uses a charge head whose default route is "Hostel", Then 422
  `ROUTE_MISMATCH`.
- AC2 Given a consumer paying a route-A invoice online, When the order is created, Then it uses entity A's gateway
  credential, and the webhook at `/webhooks/payments/razorpay/{credentialId}` verifies with A's secret only.
- AC3 [conc] Given 20 concurrent postings, 10 per entity, When they commit, Then each entity's series is gapless
  (E2E-V04).
- AC4 Given an invoice for entity A, When anyone tries to pay it with entity B's order, Then the server refuses and no
  allocation is written.
- AC5 [perm] Given an ACCOUNTANT, When they read a gateway credential, Then the secret is never returned (write-only).
- AC6 [iso] Given tenant B's credential id in a webhook path, When a tenant-A payload arrives, Then signature
  verification fails, nothing is written and an alert counter increments.
- Tests: `VX-RCV-06:`, `BR-RWA-03 (amended):`, `BR-MNY-05:`, `BR-PAY-01:`.

#### VX-RCV-07 · Consolidated party statement across routes and schedules · P1 (2) · W1 · 0.15 TI
As a **lessee or resident with dues on two routes**, I want one statement view listing each account, so that I see all
my dues without learning the entity structure.
**§7:** BR-MNY-04 (each account's balance shown as recomputed). Depends on VX-RCV-06. ADR VX-05. Gaps HOSL-G06.
- AC1 Given a party with accounts on two routes, When the statement for a date range is downloaded, Then it shows one
  section per account with its entity, and totals are never netted across entities.
- AC2 [perm] Given a CONSUMER, When they request another party's consolidated statement, Then 404.
- AC3 [iso] Given tenant B's party id, When tenant A requests the statement, Then 404.
- Tests: `VX-RCV-07:`, `BR-MNY-04:`.

---
<a id="cap-09"></a>
## CAP-09 — Tax and document completeness

- **Goal.** Correct Indian tax documents for exempt and inter-state supplies: tax treatment as data, bill of supply,
  IGST and place of supply, the 12A accommodation test with early exit, TDS as a settlement instrument, statutory
  certificates. No rate is ever hard-coded (LG-05); every default carries `ca_confirmation_required`.
- **Wedges unlocked.** 1a (bill of supply, 12A), 2, 3 and MOB (IGST, recipient GSTIN, TDS), 4 (certificates).
- **Wave.** W1 (VX-TAX-07 in W3b). **Owning context.** receivables.
- **Dependencies.** VX-RCV-03 billing profile (removes the W2 dependency, R2-F06); written CA opinion (12A incl. early
  exit and bundled food, bill of supply, 5% fallback since 22 Sep 2025, TDS s.393 rows); VX-ADJ-01 for supplementary
  documents. 80G donations are F4 (R2-F17).
- **ADR draft.** VX-11. **Size.** ≈ 1.55 TI.

#### VX-TAX-01 · Tax treatment per charge head and line · P0 (1a) · W1 · 0.25 TI
As an **accountant**, I want each charge head to carry a tax treatment (taxable, exempt, nil-rated, non-GST, outside
scope) and not just a rate, so that 0% no longer stands for every non-taxable case.
**§7:** BR-MNY-02 (per-line rounding unchanged). Depends on VX-RCV-03, LG-05. ADR VX-11. Gaps A:H14, CLN-G03.
- AC1 Given existing charge heads with 0 bp, When migrated, Then they get `tax_treatment = unclassified` and a property
  dashboard task asks the accountant to classify them; posted invoices are untouched.
- AC2 Given a head with treatment `exempt` and a non-zero rate, When saved, Then 400.
- AC3 Given template defaults, When provisioned, Then each head shows `ca_confirmation_required = true` until an
  accountant confirms it; confirmation is audited.
- AC4 [perm] Given a FRONT_DESK user, When they change a tax treatment, Then 403.
- AC5 [iso] Given tenant B's charge head id, When tenant A edits it, Then 404.
- Tests: `VX-TAX-01:`, `BR-MNY-02:`.

#### VX-TAX-02 · Document kinds: tax invoice, bill of supply, invoice-cum-bill of supply · P0 (1a) · W1 · 0.3 TI
As a **PG operator whose rent is exempt**, I want exempt-only demands to be issued as a bill of supply and mixed demands
as the CA-approved form, so that my documents are legally correct.
**§7:** BR-MNY-05 (series per document kind if the CA requires it, still gapless under row lock); BR-RWA-02. Depends on
VX-TAX-01. ADR VX-11. Gaps CLN-G03, A:H14.
- AC1 Given an invoice whose lines are all exempt, When posted, Then `document_kind = bill_of_supply`, no tax columns
  print, and the number comes from the series configured for that kind.
- AC2 Given a mix of exempt and taxable lines and the property setting `mixedSupplyDocument = split`, When posted, Then
  two documents are posted in one transaction, each gapless in its series; with `= combined`, one invoice-cum-bill of
  supply is posted.
- AC3 [conc] Given 20 concurrent mixed postings, When they commit, Then both series stay gapless (BR-MNY-05).
- AC4 [perm] Given an ACCOUNTANT, When they change `mixedSupplyDocument` after first use in the FY, Then 409.
- AC5 [iso] Given tenant B's bill of supply id, When tenant A downloads it, Then 404; downloads use signed URLs keyed
  by UUID, never the number (ADR-0008).
- Tests: `VX-TAX-02:`, `BR-MNY-05:`.

#### VX-TAX-03 · IGST and place of supply · P0 (3) · W1 · 0.2 TI
As an **accountant billing an out-of-state clinic chain**, I want IGST when the recipient's state differs from the
supplier's, so that inter-state supplies are taxed correctly.
**§7:** BR-MNY-02. Depends on VX-RCV-03, VX-TAX-01. ADR VX-11. Gaps CLN-G03.
- AC1 Given supplier state 36 and recipient state 29, When a taxable line posts, Then `igst_minor > 0` and
  `cgst_minor = sgst_minor = 0`; the split CHECK `tax = cgst + sgst + igst AND (igst = 0 OR cgst + sgst = 0)` holds.
- AC2 Given no recipient state, When posted, Then place of supply defaults to the property state (intra-state).
- AC3 Given per-line rounding half-up, When 3 lines of ₹333.33 at 18% IGST post, Then each line rounds alone and the
  total is the sum of rounded lines.
- AC4 [perm] Given a CONSUMER, When they edit place of supply, Then 403.
- AC5 [iso] Given tenant B's invoice, When tenant A reads its tax breakdown, Then 404.
- Tests: `VX-TAX-03:`, `BR-MNY-02:`.

#### VX-TAX-04 · Student-accommodation exemption test (12A) with early exit · P0 (1a) · W1 · 0.25 TI
As a **PG operator**, I want the system to apply the accommodation exemption only while both conditions hold (≤ the
configured per-person monthly value **and** a stay of at least the configured days), and to raise a supplementary
taxable document when a resident leaves early, so that exemption errors do not surface at audit.
**§7:** BR-MNY-02, BR-MNY-03 (the original bill of supply is never edited). Depends on VX-TAX-02, VX-ADJ-01, CA opinion.
ADR VX-11. Source: R1-F12.
- AC1 Given settings `exemptValuePerPersonMonthMinor` and `exemptMinStayDays` (defaults from the CA opinion, never in
  code), When a stay meets both, Then accommodation lines are exempt and go on a bill of supply.
- AC2 Given bundled food configured as a composite supply, When the test runs, Then the value tested includes food as
  the CA opinion states (a pure domain function, unit-tested per variant).
- AC3 [clock] Given a resident who checks out on day 60 of a 90-day minimum, When move-out is recorded, Then a draft
  supplementary tax invoice for the earlier months at the fallback rate is created for accountant approval; nothing
  posts automatically.
- AC4 [perm] Given a FRONT_DESK user, When they approve the supplementary document, Then 403.
- AC5 [iso] Given tenant B's occupancy, When tenant A triggers the test, Then 404.
- Tests: `VX-TAX-04:`, `BR-MNY-03:`.

#### VX-TAX-05 · TDS as a settlement instrument · P0 (3) · W1 · 0.3 TI
As an **accountant of a hospital estate**, I want to settle an invoice with a net payment plus a TDS amount held as a
receivable until the TDS certificate arrives, so that lessees who deduct TDS do not show as defaulters.
**§7:** BR-MNY-04 (TDS settles dues and opens a TDS receivable, both ledgered), BR-PAY-04 (allocation order unchanged),
BR-PAY-08 (no receipt for the TDS part; the net payment keeps exactly one receipt). Depends on VX-RCV-02. ADR VX-11.
Gaps CLN-G05, HOSL-G07.
- AC1 Given a ₹1,00,000 invoice and a payment of ₹90,000 with TDS ₹10,000, When recorded, Then the invoice is paid, a
  `tds_settled` ledger entry and a TDS receivable of ₹10,000 exist, and only the ₹90,000 payment has a receipt.
- AC2 Given a certificate recorded for the quarter, When it matches, Then the receivable closes; a mismatch stays open
  and appears on the TDS report.
- AC3 [clock] Given the certificate due date passes in the property timezone, When the daily job runs, Then an
  accountant task and a reminder to the lessee are raised.
- AC4 [perm] Given a FRONT_DESK user, When they record a TDS amount, Then 403 (accountant only); lessee PAN is PII.
- AC5 [iso] Given tenant B's TDS receivable, When tenant A closes it, Then 404.
- Tests: `VX-TAX-05:`, `BR-MNY-04:`, `BR-PAY-08:`.

#### VX-TAX-06 · Annual rent statement for HRA claims · P1 (1a) · W1 · 0.1 TI
As a **working resident**, I want an annual rent statement with the operator's PAN where required, so that I can claim
HRA without asking staff.
Depends on VX-TAX-02. ADR VX-11. Source: R1-F14.
- AC1 Given a resident with 12 months of rent receipts, When they download the FY statement, Then it lists receipts by
  number and date with the operator's PAN shown only when the configured threshold is crossed.
- AC2 [perm] Given a resident who moved out, When they download a past FY statement, Then they get their own receipts
  only (BR-ACC-02: own past payments).
- AC3 [iso] Given tenant B's resident, When tenant A staff generate the statement, Then 404.
- Tests: `VX-TAX-06:`.

#### VX-TAX-07 · Annual fee certificate and no-dues certificate · P0 (4) · W3b · 0.15 TI
As a **guardian**, I want an annual fee certificate showing the tuition component and a no-dues certificate at exit, so
that I can claim tax deductions and complete transfers.
Depends on VX-CAL-02, VX-PYR-01. ADR VX-11. Gaps SCH-G12.
- AC1 Given heads flagged `tuition_component = true`, When the FY certificate is generated, Then it shows paid tuition
  per student, excluding transport, hostel and deposits.
- AC2 Given an account with zero balance and no open deposit liability, When staff issue a no-dues certificate, Then a
  numbered certificate with a verification token is produced; with dues, 422 `DUES_OUTSTANDING`.
- AC3 [perm] Given a guardian without `views_financials` on the child, When they request the certificate, Then 404.
- AC4 [iso] Given tenant B's student, When tenant A issues a certificate, Then 404.
- Tests: `VX-TAX-07:`.

---

<a id="cap-07"></a>
## CAP-07 — Adjustments

- **Goal.** Correct dues without editing posted documents: credit notes (BIL-16), late-fee variants (BIL-15),
  concessions and scholarships (BIL-17), write-offs. All through ledger entries and numbered documents
  (non-negotiable 6).
- **Wedges unlocked.** All; wedge 4 most (concessions, late fees). Also R1 Residential/Commercial.
- **Wave.** W1 (joins BRD R1 items BIL-15/16/17). **Owning context.** receivables.
- **Dependencies.** VX-RCV-02; approval policy hook (RWA-04, R1) where an association exists.
- **ADR draft.** VX-10 (credit-note series and approvals). **Size.** ≈ 1.25 TI.

#### VX-ADJ-01 · Credit notes with approval and a gapless series · P0 (all) · W1 · 0.4 TI
As an **accountant**, I want to issue a numbered credit note against a posted invoice with a second user's approval, so
that wrong charges are corrected without editing the invoice.
**§7:** BR-MNY-03, BR-MNY-04 (balance − credit notes), BR-MNY-05 (`credit_note` series), BR-BIL-08. Depends on
VX-RCV-02. ADR VX-10. Gaps SCH-G11. Extends BIL-16 (R1).
- AC1 Given a posted invoice of ₹5,000, When a ₹1,000 credit note is approved, Then a `credit_note_posted` ledger entry
  is written, the invoice row is unchanged, and the balance equals the recomputation.
- AC2 Given a credit note larger than the invoice's open amount, When approved, Then the excess becomes advance credit
  on the same account and route.
- AC3 [conc] Given 20 concurrent credit-note approvals, When they commit, Then the credit-note series is gapless.
- AC4 [perm] Given the requester, When they approve their own credit note, Then 403 `SELF_APPROVAL_FORBIDDEN`.
- AC5 [iso] Given tenant B's invoice id, When tenant A raises a credit note on it, Then 404.
- Tests: `VX-ADJ-01:`, `BR-MNY-03:`, `BR-MNY-04:`, `BR-MNY-05:`, `BR-BIL-08:`.

#### VX-ADJ-02 · Late-fee variants with grace, cap and waiver · P0 (4) · W1 · 0.3 TI
As a **school accountant**, I want late fees per day, per month or as a slab per instalment, with a grace period and a
cap, and waivers with approval, so that the school's policy is configuration.
**§7:** BR-BIL-06 (overdue from the start of the day after the due date, property timezone), BR-MNY-02. Depends on
VX-ADJ-01. ADR VX-10. Gaps SCH-G08. Extends BIL-15 (R1).
- AC1 [clock] Given due date 10 June, grace 5 days and ₹50 per day capped at ₹500, When the simulated clock reaches
  00:00 IST on 16 June, Then the first ₹50 accrues; on 30 June the accrued total is ₹500 and stops.
- AC2 Given a partially paid overdue invoice, When late fee computes, Then it applies to the open balance per the policy
  (the invoice is `is_overdue`, not a state, CLAUDE.md §12).
- AC3 Given a waiver request, When approved by a second user, Then a credit note reverses the late-fee line.
- AC4 [perm] Given a FRONT_DESK user, When they waive a late fee, Then 403.
- AC5 [iso] Given tenant B's late-fee policy, When tenant A reads it, Then 404.
- Tests: `VX-ADJ-02:`, `BR-BIL-06:`.

#### VX-ADJ-03 · Concession and scholarship rules with a register · P0 (4) · W1 · 0.4 TI
As a **school fee office**, I want sibling, staff-ward, merit, need and RTE concessions as rules that create discount
lines at run time, after approval, so that concessions are consistent and auditable.
**§7:** BR-MNY-02 (discount lines rounded per line), BR-BIL-02 (applies after plan resolution). Depends on VX-ADJ-01,
VX-TAX-01. ADR VX-10. Gaps SCH-G06, HED-G10. Extends BIL-17 (R1).
- AC1 Given a 10% sibling concession on tuition, When the run posts, Then a negative `discount` line appears on the same
  invoice and tax follows the head's treatment.
- AC2 Given eligibility stored as a coded flag asserted by the institution (`need_based = true`), When stored, Then no
  income document, caste certificate or reason text is accepted (R3-F09).
- AC3 [conc] Given a concession approval racing an invoice run, When both commit, Then the invoice has either the
  discount line or a credit note follows, never both and never neither.
- AC4 [perm] Given the requester, When they approve their own concession, Then 403.
- AC5 [iso] Given tenant B's concession register, When tenant A exports it, Then 404; reports show it only in
  aggregate below the student level for auditors.
- Tests: `VX-ADJ-03:`, `BR-MNY-02:`, `BR-BIL-02:`.

#### VX-ADJ-04 · Write-off with approval and separation of duties · P1 (all) · W1 · 0.15 TI
As a **property manager**, I want to write off an uncollectable balance with approval, so that the ledger shows it
without deleting anything.
**§7:** BR-MNY-03, BR-MNY-04. Depends on VX-ADJ-01. ADR VX-10. Gaps SCH-G11.
- AC1 Given an approved write-off, When posted, Then a numbered credit note of kind `write_off` is issued and the
  write-off register lists it.
- AC2 Given an association approval policy (RWA-04) above ₹10,000, When a larger write-off is requested, Then it waits
  for an office-bearer.
- AC3 [perm] Given an ACCOUNTANT who requested it, When they approve it, Then 403.
- AC4 [iso] Given tenant B's account, When tenant A writes it off, Then 404.
- Tests: `VX-ADJ-04:`, `BR-MNY-03:`.

---

<a id="cap-08"></a>
## CAP-08 — Deposits, refunds and money-out

- **Goal.** Hold security and caution deposits as a liability, deduct at inspection, and refund with fraud controls.
  **PropSquare never moves money** (C6): it records customer-executed bank refunds, or uses gateway refunds inside the
  gateway window. A refund reserves funds at approval and is final only on verified confirmation (proposed
  **BR-PAY-10, payout truth**, decision D13).
- **Wedges unlocked.** 1a (stay deposit, move-out wave), 2, 3, 4, 5 (UGC refunds).
- **Wave.** W1. Needs I5–I6 payments in production use first (R3 §4.3). **Owning context.** receivables.
- **Dependencies.** VX-RCV-02; owner ruling D13 (OQC-10); separation-of-duties matrix; counsel view on deposit caps (VX-LSE-05).
- **ADR draft.** VX-10. **Size.** ≈ 1.95 TI. Threats T08, T09, T10 (R3 §3).

#### VX-DEP-01 · Security and caution deposit as an account-level liability · P0 (1a) · W1 · 0.35 TI
As a **PG operator**, I want a deposit received at check-in to sit as a liability that is never auto-applied to rent,
so that the deposit balance reconciles to the ledger at every month end.
**§7:** BR-MNY-04 (stored deposit balance equals ledger recomputation), BR-PAY-08 (one receipt per deposit payment),
BR-BIL-05 (advance auto-apply never touches deposit). Depends on VX-RCV-02. ADR VX-10. Gaps HED-G12, CLN-G06, SCH-G13.
- AC1 Given a deposit demand of ₹20,000, When paid, Then `deposit_held` is ledgered, `deposit_balance_minor` is ₹20,000,
  and a receipt marks it "refundable deposit".
- AC2 Given an unpaid rent invoice, When the invoice run applies advance, Then deposit is not touched.
- AC3 Given the nightly reconciliation, When deposit balance differs from the ledger, Then an alert fires and nothing is
  auto-corrected (R-01).
- AC4 [perm] Given a FRONT_DESK user, When they release a deposit, Then 403.
- AC5 [iso] Given tenant B's account, When tenant A reads its deposit balance, Then 404.
- Tests: `VX-DEP-01:`, `BR-MNY-04:`, `BR-PAY-08:`, `BR-BIL-05:`.

#### VX-DEP-02 · Check-out inspection and deposit deductions · P0 (1a) · W1 · 0.3 TI
As a **warden**, I want a check-out checklist with coded items and photos, and deductions posted against the deposit,
so that deductions are evidenced and residents see why.
**§7:** BR-MNY-03, BR-MNY-04. Depends on VX-DEP-01. ADR VX-10. Gaps HED-G13.
- AC1 Given a checklist with item codes and a ₹1,500 damage deduction, When staff submit, Then an ad-hoc damage invoice
  posts and is settled from a `deposit_release` to advance in one transaction; the remainder awaits refund.
- AC2 Given photos, When uploaded, Then they go through signed upload links with UUID keys (API-07) and carry no
  free-text notes about the resident beyond item codes and a short staff remark.
- AC3 [conc] Given a deduction racing a refund request on the same deposit, When both commit, Then the sum never
  exceeds the deposit (row lock on the account).
- AC4 [perm] Given a CONSUMER, When they see their inspection, Then they see items and amounts; they cannot edit.
- AC5 [iso] Given tenant B's inspection id, When tenant A opens it, Then 404.
- Tests: `VX-DEP-02:`, `BR-MNY-04:`.

#### VX-DEP-03 · Refund aggregate with reservation and maker-checker · P0 (1a) · W1 · 0.4 TI
As an **accountant**, I want a refund to move `requested → approved → initiated → paid | failed`, with funds reserved at
approval and a numbered refund document, so that a refund is never paid twice or re-applied.
**§7:** BR-MNY-03, BR-MNY-04, BR-MNY-05 (`refund` series), proposed **BR-PAY-10**. Depends on VX-DEP-01 and the D13
ruling. ADR VX-10. Gaps HED-G11.
- AC1 Given advance plus released deposit of ₹18,500, When a refund is approved, Then a `refund_reserved` entry moves it
  out of advance so no invoice can consume it.
- AC2 Given a failed refund, When marked failed by a verified signal, Then `refund_released` returns the amount to
  advance and the refund number is kept (cancelled, never reused).
- AC3 [conc] Given two approvers approving the same refund at once and a client retrying, When all commit, Then exactly
  one approval and one reservation exist (idempotency key per refund).
- AC4 [perm] Given the separation-of-duties matrix, When the requester or the payee-detail editor approves, Then 403;
  per-day and per-payee limits above the setting need a second approver.
- AC5 [iso] Given tenant B's refund, When tenant A approves it, Then 404.
- Tests: `VX-DEP-03:`, `BR-MNY-05:`, `BR-PAY-10:`.

#### VX-DEP-04 · Gateway refund to source inside the window · P0 (1a) · W1 · 0.25 TI
As a **resident who paid online**, I want my refund returned through the gateway when the original payment is inside the
gateway's refund window, so that no bank details are needed.
**§7:** BR-PAY-01, BR-PAY-02 (refund webhook idempotent on the gateway refund id), BR-PAY-10. Depends on VX-DEP-03.
ADR VX-10. Gaps HED-G11, SCH-G13. Extends PAY-13 (R1) beyond bookings.
- AC1 Given an approved refund linked to an online payment inside the window, When initiated, Then a gateway refund is
  created with entity A's credential; the refund is `initiated`, not `paid`.
- AC2 Given a signature-verified refund webhook, When processed twice, Then the refund is `paid` once and the second
  delivery changes nothing.
- AC3 Given a client redirect claiming success, When no webhook or server verification arrives, Then the refund stays
  `initiated`.
- AC4 [perm] Given a CONSUMER, When they trigger initiation, Then 403.
- AC5 [iso] Given tenant B's credential id in the refund webhook path, When a tenant-A refund event arrives, Then
  verification fails and nothing changes.
- Tests: `VX-DEP-04:`, `BR-PAY-02:`, `BR-PAY-10:`.

#### VX-DEP-05 · Customer-executed bank refund recording with payee controls · P0 (1a) · W1 · 0.45 TI
As an **operator refunding a long-held deposit**, I want to pay from my own bank and record it in PropSquare, with payee
bank details protected, so that a fraudster cannot redirect a refund.
**§7:** proposed BR-PAY-10; BR-PAY-09 (no instrument data beyond masked identifiers for payments; payee details
envelope-encrypted and write-only). Depends on VX-DEP-03. ADR VX-10. Gaps HED-G11. Threats T08–T10.
- AC1 Given payee bank details, When saved, Then they are envelope-encrypted, never returned by any API (masked last 4
  only), and never logged or sent to Sentry (scrub test).
- AC2 [clock] Given a change of payee bank details, When saved, Then a cooling-off period (setting, default 48 h) starts,
  the **previous** contact is notified, and refunds to that payee need fresh approval after the period.
- AC3 Given a batch of approved refunds, When staff generate a bank file, Then its hash is stored; a bank return or
  confirmation whose hash differs freezes the batch and raises a security alert.
- AC4 Given a refund in a batch, When staff record a confirmation, Then it needs a bank reference and evidence upload;
  only then is it `paid`. Generating the batch twice yields the same file and no duplicate lines.
- AC5 [perm] Given the three-way matrix (detail editor ≠ requester ≠ approver), When any two roles are held by one user
  for a refund, Then 403.
- AC6 [iso] Given tenant B's payee, When tenant A reads it, Then 404.
- Tests: `VX-DEP-05:`, `BR-PAY-10:`, `BR-PAY-09:`.

#### VX-DEP-06 · Refund-policy calculators as configuration · P1 (1a) · W1 · 0.2 TI
As an **operator or institution**, I want notice-period, UGC withdrawal (2018 and 2024-25 variants) and State coaching
refund rules as configurable policies with SLA timers, so that refund amounts and deadlines are computed, not argued.
**§7:** BR-MNY-02. Depends on VX-DEP-03. ADR VX-10. Gaps HED-G11.
- AC1 Given a UGC-2018-style policy (processing fee 5% capped at ₹5,000), When a student withdraws before the start
  date, Then the pure domain calculator returns the refundable amount, unit-tested per variant.
- AC2 [clock] Given a State coaching policy with a 10-day refund SLA, When 7 days elapse without `paid`, Then an alert
  fires (70% of the window).
- AC3 Given a policy marked "per-institution" (R1-F22), When two properties use different variants, Then each computes
  its own.
- AC4 [perm] Given an ACCOUNTANT, When they edit a policy, Then 403 (property manager or tenant admin).
- AC5 [iso] Given tenant B's policy, When tenant A references it, Then 404.
- Tests: `VX-DEP-06:`.

---

<a id="cap-12"></a>
## CAP-12 — Booking extensions

- **Goal.** Extend the database-proven booking core: recurring series (BKG-15), nightly stays, one inventory mode per
  space, composite all-or-nothing bookings, non-member and department bookers, bill-to-account, limits as settings,
  multi-step approvals.
- **Wedges unlocked.** MOB pack, 2 (guest houses), 3 (chambers, attendant rooms), 5 (halls).
- **Wave.** W1 (VX-BKG-10 in W3b); parallel to the Receivables stream. **Owning context.** bookings.
- **Dependencies.** VX-TPL-03/04 for inventory mode and opaque occupancy codes.
- **ADR draft.** VX-14. **Size.** ≈ 2.05 TI. Concurrency harness extends E2E-07 (E2E-V05).

#### VX-BKG-01 · Recurring booking series with a conflict report · P0 (MOB) · W1 · 0.35 TI
As a **visiting consultant**, I want to book a chamber every Tuesday 17:00–20:00 for 12 weeks and see which dates
conflict, so that my sessional practice is planned in one step.
**§7:** BR-BKG-01, BR-BKG-02, BR-BKG-04 (limits count every occurrence), BR-BKG-08. Depends on none. ADR VX-14.
Gaps CLN-G01, HOSL-G09, HED-G18. Extends BKG-15 (R1).
- AC1 Given a weekly pattern and an end date, When submitted, Then free occurrences are created atomically and taken
  dates are returned in a conflict report; the consumer chooses to proceed or cancel.
- AC2 Given a series, When the consumer cancels the series, Then future occurrences cancel per the cancellation policy
  of each occurrence; past ones are untouched.
- AC3 [conc] Given a series and 50 single bookings racing for the same Tuesday slot, When they commit, Then exactly one
  holds the slot (exclusion constraint).
- AC4 [perm] Given a member suspended or blocked as a defaulter (BR-BKG-06), When they create a series, Then 403/422 as
  today.
- AC5 [iso] Given tenant B's amenity id, When tenant A creates a series on it, Then 404.
- Tests: `VX-BKG-01:`, `BR-BKG-01:`, `BR-BKG-04:`.

#### VX-BKG-02 · Nightly-stay time model · P0 (2) · W1 · 0.35 TI
As a **guest-house desk**, I want bookings by night with check-in 12:00 and check-out 11:00 and per-night prices, so
that guest rooms and attendant rooms are sold the way they are used.
**§7:** BR-BKG-01 (range `[d1@checkin, dN@checkout + buffer)`), BR-BKG-03 (hold expiry), BR-BKG-07 (property
timezone, advance window in nights). Depends on none. ADR VX-14. Gaps HOSL-G08, HED-G17.
- AC1 Given `time_model = night`, When a guest books 3 nights from 10 June, Then the range runs 10 June 12:00 to
  13 June 11:00 plus buffer, and the price is the sum of per-night rules (weekend rates by night date).
- AC2 Given back-to-back stays, When one checks out at 11:00 and the next checks in at 12:00 on the same day, Then both
  confirm.
- AC3 [conc][clock] Given 50 parallel clients requesting overlapping multi-night ranges across midnight with paid holds,
  When holds expire on the simulated clock, Then exactly one winner confirms and expired holds free the nights (E2E-V05).
- AC4 [perm] Given a member not eligible for the guest-house amenity, When they book, Then 403.
- AC5 [iso] Given tenant B's booking id, When tenant A cancels it, Then 404.
- Tests: `VX-BKG-02:`, `BR-BKG-01:`, `BR-BKG-03:`, `BR-BKG-07:`, `E2E-V05`.

#### VX-BKG-03 · Inventory mode per space · P0 (2) · W1 · 0.2 TI
As a **campus estate officer**, I want each physical room to be either occupiable (long stays) or bookable (nightly), so
that a room cannot be let twice across two contexts.
**§7:** BR-BKG-01 (holds within bookings; cross-context exclusivity by mode). Depends on VX-BKG-02, VX-TPL-03.
ADR VX-14. Source: R2-F12.
- AC1 Given a unit with `inventory_mode = bookable`, When residency creates an occupancy, Then 409 `INVENTORY_MODE`.
- AC2 Given a switch from bookable to occupiable, When the bookings published query reports future commitments, Then
  409; with none, the switch commits and is audited.
- AC3 [conc] Given a mode switch racing a new booking, When both commit, Then either the booking exists and the switch
  is refused, or the switch exists and the booking is refused.
- AC4 [perm] Given a FRONT_DESK user, When they switch mode, Then 403.
- AC5 [iso] Given tenant B's unit, When tenant A switches its mode, Then 404.
- Tests: `VX-BKG-03:`.

#### VX-BKG-04 · Composite booking, all or nothing · P1 (MOB) · W1 · 0.3 TI
As a **doctor renting a procedure room**, I want the room and the ultrasound machine booked together or not at all, so
that I never hold one without the other.
**§7:** BR-BKG-01, BR-BKG-02, BR-BKG-05 (refund per component policy). Depends on none. ADR VX-14. Gaps CLN-G04.
- AC1 Given a composite of chamber + equipment, When either is unavailable, Then nothing is held and the response names
  the unavailable resource.
- AC2 [conc] Given two bookers each taking one of the two resources, When both commit, Then at most one composite
  succeeds and no partial hold remains.
- AC3 Given cancellation, When cancelled 30 hours before, Then each component refunds per its own tier.
- AC4 [perm] Given a member not eligible for the equipment, When they book the composite, Then 403.
- AC5 [iso] Given tenant B's equipment amenity, When tenant A composes it, Then 404.
- Tests: `VX-BKG-04:`, `BR-BKG-01:`, `BR-BKG-05:`.

#### VX-BKG-05 · Non-member and department bookers with rate groups · P1 (5) · W1 · 0.25 TI
As a **university estate desk**, I want to book a hall for an external hirer or an internal department, at member,
staff, student or external rates, so that external hire and internal use are both recorded.
**§7:** BR-BKG-04 (limits count against the booker), BR-BKG-06 (defaulter block applies to members only). Depends on
VX-TPL-04. ADR VX-14. Gaps A:H19, A:H20, HED-G19.
- AC1 Given `booker_kind = external` with a contact captured for the booking only, When staff book, Then
  `member_id` is null and the CHECK `(booker_kind = 'member') = (member_id IS NOT NULL)` holds.
- AC2 Given rate groups, When an external books, Then the external rate applies; GST follows the head's treatment.
- AC3 Given `booker_kind = department`, When the booking completes, Then a charge-back event goes to Receivables
  (VX-PYR-06) and no gateway order is created.
- AC4 [perm] Given a CONSUMER, When they book as a department, Then 403.
- AC5 [iso] Given tenant B's department code, When tenant A books with it, Then 404.
- Tests: `VX-BKG-05:`, `BR-BKG-04:`.

#### VX-BKG-06 · Consumer bill-to-account with credit terms · P1 (MOB) · W1 · 0.15 TI
As a **licensee doctor with credit terms**, I want my usage bookings added to my next monthly invoice instead of paying
each time, so that billing matches my agreement (staff-side add-to-invoice already exists, 0104).
**§7:** BR-BKG-03, BR-BKG-06 (defaulter block is the credit control). Depends on none. ADR VX-14. Gaps CLN-G02.
- AC1 Given a member with `creditTerms = true`, When they book, Then it confirms without a hold and the fee is queued
  for the next run on their account.
- AC2 Given dues overdue beyond N days, When they book on credit, Then 422 per BR-BKG-06; staff may override with a
  reason.
- AC3 [perm] Given a member without credit terms, When they pick bill-to-account, Then 403.
- AC4 [iso] Given tenant B's account, When tenant A's booking bills to it, Then 404.
- Tests: `VX-BKG-06:`, `BR-BKG-06:`.

#### VX-BKG-07 · Capacity and slot-length limits as settings · P2 (3) · W1 · 0.1 TI
As a **convention-centre manager**, I want capacity above 500 and 5- or 10-minute slots where the platform setting
allows, so that auditoria and equipment slots fit.
**§7:** BR-BKG-02. Depends on none. ADR VX-14. Gaps A:H18, HOSL-G29, CLN-G13.
- AC1 Given platform limits `maxCapacity = 5000`, `minSlotMinutes = 5`, When an amenity is created with capacity 1,200
  and 10-minute slots, Then it saves; values outside the limits answer 400.
- AC2 [conc] Given a shared amenity of capacity 1,200, When 1,250 head-count requests race, Then the sum never exceeds
  1,200.
- AC3 [perm] Given a PROPERTY_MANAGER, When they change platform limits, Then 403.
- AC4 [iso] Given tenant B's amenity, When tenant A edits capacity, Then 404.
- Tests: `VX-BKG-07:`, `BR-BKG-02:`.

#### VX-BKG-08 · Multi-step booking approval chain · P2 (5) · W1 · 0.15 TI
As a **registrar's office**, I want hall bookings approved by the head of department and then the estate officer, so
that internal approvals match the institution's rules.
Depends on none. ADR VX-14. Gaps HED-G20.
- AC1 Given a chain of two steps, When step 1 approves, Then the booking stays `pending_approval` until step 2; a
  rejection at any step frees the slot (state machine unchanged: `pending_approval` → `confirmed` | `rejected`).
- AC2 [clock] Given a step not acted on within the configured hours, When the clock passes, Then the booking is
  escalated, never auto-confirmed.
- AC3 [perm] Given an approver for step 2, When they act on step 1, Then 403.
- AC4 [iso] Given tenant B's pending booking, When tenant A approves it, Then 404.
- Tests: `VX-BKG-08:`.

#### VX-BKG-09 · Lobby today board with per-doctor opt-in · P2 (MOB) · W1 · 0.1 TI
As a **MOB operator**, I want a read-only lobby display of today's chamber sessions for doctors who opted in, so that
patients find the right chamber without any patient data.
Depends on VX-BKG-01. ADR VX-14. Gaps CLN-G12.
- AC1 Given a doctor who opted in to name and opted out of speciality, When the board renders, Then it shows "Dr name —
  Chamber 4 — 17:00–20:00" without speciality (R3-F08).
- AC2 Given the board token, When it is used after rotation, Then 401; the board endpoint returns no ids or contacts.
- AC3 [perm] Given a FRONT_DESK user, When they opt a doctor in, Then 403 (only the doctor).
- AC4 [iso] Given tenant B's board token, When used against tenant A's property, Then 404.
- Tests: `VX-BKG-09:`.

#### VX-BKG-10 · Cohort-based booking eligibility · P2 (4) · W3b · 0.1 TI
As a **school administrator**, I want PTM slots bookable only by guardians of a given grade and section, so that slots
are not taken by other cohorts.
**§7:** BR-BKG-04. Depends on VX-CAL-04. ADR VX-14. Gaps SCH-G09.
- AC1 Given eligibility "cohort = Grade 5-B", When a guardian of a Grade 6 child books, Then 403
  `NOT_ELIGIBLE`.
- AC2 Given a guardian of two children in different cohorts, When they book, Then each child's eligibility is checked
  separately.
- AC3 [perm] Given a guardian under custody restriction (VX-PPL-03), When they book, Then 404 on the child.
- AC4 [iso] Given tenant B's cohort code, When tenant A uses it, Then 404.
- Tests: `VX-BKG-10:`, `BR-BKG-04:`.

---

<a id="cap-14"></a>
## CAP-14 — Roles and access

- **Goal.** Custom roles from the permission catalogue, node-subtree scope, staff SSO and SCIM, and safe vendor
  technician access. **Pulled forward only when wedge 3 has a signed design partner** (D8 as amended, R1-F17);
  wedges 1–2 use role labels (VX-TPL-06).
- **Wedges unlocked.** 3, 5 (and later W5 vendor technicians).
- **Wave.** W1, gated. **Owning context.** identity. Permission checks stay in application use cases (CLAUDE.md §4).
- **Dependencies.** Signed wedge-3 design partner; IAM-08 MFA (MVP P1).
- **ADR draft.** VX-17. **Size.** ≈ 1.5 TI. Threats T14, T15, T17.

#### VX-IAM-01 · Custom roles from the permission catalogue · P0 (3) · W1 (gated) · 0.4 TI
As a **tenant admin of a hospital group**, I want to define roles such as Estate Officer or Chief Warden from the
permission list, so that staff get exactly the access their job needs.
**§7:** BR-ACC-01. Depends on a signed wedge-3 design partner. ADR VX-17. Gaps A:H17, HOSL-G12, HED-G15. Extends IAM-11.
- AC1 Given a custom role with permissions P1..Pn, When assigned, Then every request is authorised in the use case
  exactly as for system roles.
- AC2 Given a creator, When they add a permission they do not hold, Then 403 (`below_own_level`).
- AC3 Given the `role_assignment.role` CHECK, When custom roles exist, Then they use the `role` table FK and the seven
  system roles keep their codes.
- AC4 [perm] Given a PROPERTY_MANAGER, When they create a custom role, Then 403 (tenant admin).
- AC5 [iso] Given tenant B's custom role id, When tenant A assigns it, Then 404.
- Tests: `VX-IAM-01:`, `BR-ACC-01:`.

#### VX-IAM-02 · Role scope by structure-node subtree · P1 (3) · W1 (gated) · 0.3 TI
As a **chief warden**, I want a warden's role limited to Hostel Block B, so that wardens see only their residents.
**§7:** BR-ACC-01 (scope checked in the application; RLS unchanged). Depends on VX-IAM-01. ADR VX-17.
Gaps HOSL-G12, HED-G15.
- AC1 Given a warden scoped to node B, When they read a member in node C, Then 404.
- AC2 Given a node moved under B, When the warden's next request runs, Then the new scope applies (batch-loaded ids, no
  N+1).
- AC3 [perm] Given a scoped warden, When they export all residents, Then only node-B rows are exported.
- AC4 [iso] Given tenant B's node id as a scope, When tenant A saves it, Then 404.
- Tests: `VX-IAM-02:`, `BR-ACC-01:`.

#### VX-IAM-03 · Staff SSO scoped to the asserting tenant · P1 (3) · W1 (gated) · 0.35 TI
As a **hospital IT admin**, I want staff to sign in with our Microsoft or Google identity provider, so that leavers lose
access when we disable them.
**§7:** BR-ACC-01. Depends on VX-IAM-01. ADR VX-17. Gaps HOSL-G13. Extends IAM-10. Threat T14.
- AC1 Given an SSO session asserted by tenant A's IdP, When the user switches context to tenant B (ADR-0013), Then B's
  own authentication is required.
- AC2 Given an IdP email not verified in PropSquare, When it matches an existing user, Then accounts are not linked.
- AC3 Given an expiring IdP certificate, When 14 days remain, Then the tenant admin and on-call are alerted.
- AC4 [perm] Given a CONSUMER, When they attempt SSO sign-in to a staff context, Then 403.
- AC5 [iso] Given tenant A's IdP configuration, When tenant B's admin reads it, Then 404; secrets are never returned.
- Tests: `VX-IAM-03:`, `E2E-V11`.

#### VX-IAM-04 · SCIM provisioning and deprovisioning · P2 (3) · W1 (gated) · 0.25 TI
As a **hospital IT admin**, I want our directory to create and deactivate staff automatically, so that joiners and
leavers are handled within minutes.
**§7:** BR-ACC-01. Depends on VX-IAM-03. ADR VX-17. Gaps HOSL-G13. Threat T15.
- AC1 Given a SCIM token, When created, Then it is shown once, stored hashed, scoped to tenant (and properties), and
  rotatable.
- AC2 [conc][clock] Given a deprovision event racing a refresh-token rotation, When both run, Then the session is dead
  and revocation completes within 5 minutes of the IdP event.
- AC3 [perm] Given a SCIM token, When it calls a non-SCIM endpoint, Then 403.
- AC4 [iso] Given tenant A's SCIM token, When it targets tenant B's users, Then 404.
- Tests: `VX-IAM-04:`.

#### VX-IAM-05 · Time-boxed vendor grants, MFA and platform suspend · P1 (3) · W1 (gated) · 0.2 TI
As a **platform operator**, I want vendor technicians' grants to expire, MFA to be mandatory for anyone with grants in
two or more tenants, and a platform-level suspend, so that a stolen technician phone cannot open many hospitals.
**§7:** BR-ACC-01. Depends on VX-IAM-01. ADR VX-17. Gaps HOSL-G12. Threats T12, T17.
- AC1 [clock] Given a grant expiring at 18:00, When the clock passes, Then the next request in that tenant is 403 and
  the session's context for that tenant is dropped.
- AC2 Given a user with grants in tenants A and B, When MFA is not enrolled, Then sign-in to either fails with
  `MFA_REQUIRED`.
- AC3 [perm] Given a TENANT_ADMIN, When they use platform suspend, Then 403 (platform admin).
- AC4 [iso] Given a user with grants in A and B, While in B context, When they call A's tickets, inbox or search, Then
  404 and nothing of A appears in notifications (E2E-V12).
- Tests: `VX-IAM-05:`, `E2E-V12`.

---
<a id="cap-02"></a>
## CAP-02 — Person model: dependents and relationships

- **Goal.** Model people the residential core cannot: dependents without own contact, guardian/ward, local guardian,
  sponsor and employer relationships with visibility and custody flags, minimal attributes, organisations as members,
  and a crypto-shredding subject for each person (R3-F01, R3-F06).
- **Wedges unlocked.** 1a (relationship and attribute subset), 1b, 4, 5; 3 and MOB (organisation members).
- **Wave.** W2. **Owning context.** residency (identity unchanged: a guardian logs in as their own member; R2 §3).
- **Dependencies.** VX-TPL-04; **BR-ACC-02 amendment**; counsel on children (LG-04).
- **ADR draft.** VX-03. **Size.** ≈ 1.85 TI. Threats T01–T04, T19.

#### VX-PPL-01 · Dependent member without own contact details · P0 (1b) · W2 · 0.3 TI
As a **school fee clerk**, I want to create a student who has no mobile or email, reachable only through guardians, so
that children are not forced to have contacts.
Depends on VX-TPL-04. ADR VX-03. Gaps A:H4, SCH-G03.
- AC1 Given `contact_mode = via_guardian`, When a member is created with no mobile and no email, Then it saves; a
  deferred constraint refuses the commit if no guardian relationship exists by the end of the transaction.
- AC2 Given a dependent, When `/me` payloads or notification recipients are computed, Then the dependent never appears
  as a recipient; notices go to guardians with `receives_notices`.
- AC3 [perm] Given a CONSUMER, When they create a dependent through a join request, Then 403 (join requests refuse
  dependents, T01).
- AC4 [iso] Given tenant B's dependent, When tenant A searches by external reference, Then nothing is returned.
- Tests: `VX-PPL-01:`.

#### VX-PPL-02 · Person relationships created only by the institution · P0 (1a) · W2 · 0.4 TI
As a **warden or fee office**, I want to link a guardian, local guardian, sponsor or employer to a resident with flags
(`is_payer`, `views_financials`, `receives_notices`, `consent_giver`, `custody_restricted`), so that each person sees
and receives only what they should.
**§7:** BR-ACC-02 (amended: "or a guardian or payer relationship with financial visibility"). Depends on VX-TPL-04.
ADR VX-03. Gaps HED-G03, SCH-G03.
- AC1 Given staff (or an ERP roster through a service account), When they create a guardian link, Then the verification
  basis is recorded in the consent ledger; there is no self-service path to create one.
- AC2 Given a relationship with `views_financials = false`, When the guardian opens the ward's invoices, Then 404.
- AC3 Given two overlapping relationships of the same kind between the same two people, When saved, Then the exclusion
  refuses the second.
- AC4 [conc] Given two staff linking the same guardian to the same ward at once, When both commit, Then one link exists.
- AC5 [perm] Given a FRONT_DESK user without the relationship permission, When they link, Then 403.
- AC6 [iso] Given a guardian member in tenant B, When tenant A links them, Then 404.
- Tests: `VX-PPL-02:`, `BR-ACC-02 (amended):`.

#### VX-PPL-03 · Custody restriction with immediate session revocation · P0 (1b) · W2 · 0.2 TI
As a **school administrator who has received a court order**, I want to restrict one guardian at once, so that they can
no longer see the child, the other guardian's details, payments or receipts.
**§7:** BR-ACC-01, BR-ACC-02. Depends on VX-PPL-02. ADR VX-03. Gaps SCH-G03. Threats T02, T03.
- AC1 Given a restriction applied, When the restricted guardian's next request runs, Then the child, its invoices,
  receipts and the co-guardian's contact all answer 404, and the guardian's sessions for that property are revoked.
- AC2 Given split payers, When each guardian views receipts, Then each sees only their own payments; the payer name on a
  receipt is shown only to that payer and staff.
- AC3 [perm] Given a FRONT_DESK user, When they lift a restriction, Then 403; every apply and lift is audited.
- AC4 [iso] Given tenant B's relationship id, When tenant A restricts it, Then 404.
- Tests: `VX-PPL-03:`, `BR-ACC-02:`, `E2E-V07`.

#### VX-PPL-04 · Minimal member attributes; no Aadhaar number at rest · P0 (1a) · W2 · 0.25 TI
As a **hostel operator**, I want birth date (sealed), a derived minor flag, a coded gender for pool rules and an opaque
external reference, and never a full Aadhaar number, so that I hold only what the stay needs.
Depends on none. ADR VX-03. Gaps HED-G04. Source R1-F14.
- AC1 Given a birth date, When saved, Then it is sealed with the member key and `is_minor` is derived on write in the
  property timezone.
- AC2 Given a 12-digit number in any ID field, When saved, Then 400 unless masked to the last 4 digits.
- AC3 Given an external reference, When saved, Then it is opaque (no name, enrolment or UHID patterns pass the allowlist
  validator).
- AC4 [perm] Given an AUDITOR, When they read sealed attributes, Then they see `is_minor` and gender code only.
- AC5 [iso] Given tenant B's member, When tenant A reads its attributes, Then 404.
- Tests: `VX-PPL-04:`.

#### VX-PPL-05 · Majority transition on the 18th birthday · P0 (1b) · W2 · 0.2 TI
As a **student turning 18**, I want guardian access to end unless I consent, so that my data is under my control as an
adult.
**§7:** BR-ACC-02 (amended), proposed BR-CHD-04. Depends on VX-PPL-04, VX-CNS-01. ADR VX-03, VX-04. Gaps SCH-G03,
HED-G21. Threat T04.
- AC1 [clock] Given a student whose 18th birthday is 1 July, When the simulated clock reaches 00:00 property time on
  1 July, Then guardian `views_financials` and `receives_notices` are suspended and the student is invited to set
  consent.
- AC2 Given the student consents to continued guardian visibility, When recorded, Then the flags return with the
  consent record as basis.
- AC3 Given the job fails, When re-run, Then it is idempotent and an alert fires on failure.
- AC4 [perm] Given a guardian, When they re-enable their own visibility after the transition, Then 403.
- AC5 [iso] Given the `ps_system` sweeper, When it enumerates tenants, Then each transition runs as `ps_app` in that
  tenant's RLS context (isolation test).
- Tests: `VX-PPL-05:`, `BR-CHD-04:`, `E2E-V08`.

#### VX-PPL-06 · Organisation as member with authorised persons · P0 (3) · W2 · 0.2 TI
As an **estate officer**, I want a pharmacy company or a clinic LLP as a lessee with named authorised people, so that
the organisation is billed and its staff act for it.
**§7:** BR-ACC-02 (authorised persons see the organisation's financials). Depends on none. ADR VX-03. Gaps CLN-G07.
- AC1 Given `member.kind = organisation`, When created with a billing profile, Then it can hold a `lessee` occupancy and
  be the payer.
- AC2 Given an authorised person removed, When their next request runs, Then the organisation's invoices answer 404.
- AC3 [perm] Given an authorised person without `is_payer`, When they pay, Then 403.
- AC4 [iso] Given tenant B's organisation, When tenant A links a person to it, Then 404.
- Tests: `VX-PPL-06:`.

#### VX-PPL-07 · Professional credential with expiry reminder · P2 (MOB) · W2 · 0.1 TI
As a **MOB operator**, I want each licensee doctor's council registration number and validity recorded with an expiry
reminder, so that I do not let chambers to unregistered practitioners.
Depends on none. ADR VX-03. Gaps CLN-G08.
- AC1 [clock] Given validity ending 30 September, When the clock reaches −30 days, Then the doctor and the property
  manager get a reminder.
- AC2 Given an expired credential and the setting `blockBookingOnExpiredCredential`, When the doctor books, Then 422.
- AC3 [perm] Given a CONSUMER, When they edit another doctor's credential, Then 404.
- AC4 [iso] Given tenant B's credential, When tenant A reads it, Then 404.
- Tests: `VX-PPL-07:`.

#### VX-PPL-08 · Crypto-shredding subjects for dependents and document names · P0 (1b) · W2 · 0.2 TI
As a **DPO**, I want each person's personal data sealed under their own key, including beneficiary and payer names on
financial documents, so that erasing a guardian never erases the child and the reverse.
Depends on VX-PPL-01. ADR VX-03 (ADR-0014 subject model; extends OQ-78). Gaps SCH-G10. Threat T19.
- AC1 Given a dependent, When sealed, Then the subject id is its member id.
- AC2 Given a guardian erasure (ADM-08), When run, Then the guardian's key is destroyed; the child's data and the
  financial amounts stay readable; receipts show the payer as "erased".
- AC3 Given admission number, enrolment number, APAAR reference and PAN, When logged or sent to Sentry, Then the PII
  classification scrubs them (OQ-341 guard extended).
- AC4 [perm] Given an ACCOUNTANT, When they request erasure, Then 403 (tenant admin, ADM-08).
- AC5 [iso] Given tenant B's subject, When tenant A requests erasure, Then 404.
- Tests: `VX-PPL-08:`.

---

<a id="cap-03"></a>
## CAP-03 — Consent and children's data

- **Goal.** One append-only consent ledger owned by residency, enforced by communications at send time; verifiable
  parental consent; no tracking or promotion to children; retention per data class; purpose-bound support access
  (R2-F13, R3-F01, F05, F07, F20).
- **Wedges unlocked.** 1a (adult notice and consent), 1b and 4 (children), 5 (under-18 first-years).
- **Wave.** W2. **Owning context.** residency (ledger); communications (enforcement); platform (retention sweeper).
- **Dependencies.** Counsel (LG-04 extended: Fourth Schedule scope for PG operators, breach timings, processor role).
  The DPDP Gazette status must be checked before circulation (03 §4).
- **ADR draft.** VX-04. **Size.** ≈ 1.45 TI. Threats T05, T20, T21, T23.

#### VX-CNS-01 · Append-only consent ledger per subject and purpose · P0 (1a) · W2 · 0.35 TI
As a **DPO of an operator**, I want every consent recorded per subject, purpose and notice version, with giver, method
and evidence, so that I can prove lawful processing.
Depends on VX-PPL-02. ADR VX-04. Gaps CLN-G18, HED-G21, SCH-G10, HOSL-G30.
- AC1 Given a consent and a later withdrawal, When the ledger is read, Then both rows exist; the withdrawal references
  the consent (`withdraws_id`); no row is ever updated.
- AC2 Given the runtime role `ps_app`, When it attempts UPDATE or DELETE on `consent_record`, Then the grant test fails
  closed (no privilege).
- AC3 Given an evidence file, When uploaded, Then it is stored under a UUID key via signed URL.
- AC4 [perm] Given a FRONT_DESK user, When they record consent on behalf of a guardian, Then it is allowed only with
  method `staff_assisted` and their user id recorded; a CONSUMER cannot record consent for someone else (403).
- AC5 [iso] Given tenant B's consent record, When tenant A reads it, Then 404.
- Tests: `VX-CNS-01:`.

#### VX-CNS-02 · Verifiable parental consent before processing a minor · P0 (1b) · W2 · 0.25 TI
As a **hostel or school**, I want a minor's record to stay in a pending state until a verified guardian consents, so
that no processing beyond the permitted purpose happens first.
**§7:** proposed BR-CHD-01. Depends on VX-CNS-01, VX-PPL-01, counsel. ADR VX-04. Gaps SCH-G10, HED-G21.
- AC1 Given a minor without guardian consent, When staff try to invoice, book or message them (non-transactional), Then
  422 `CONSENT_PENDING`; transactional fee notices to the guardian are allowed only under the purpose counsel confirms.
- AC2 [clock] Given consent pending for more than the configured days, When the clock passes, Then the tenant gets a
  backlog alert (runbook "Consent backlog").
- AC3 [perm] Given a guardian without `consent_giver`, When they consent, Then 403.
- AC4 [iso] Given tenant B's pending minor, When tenant A consents for it, Then 404.
- Tests: `VX-CNS-02:`, `BR-CHD-01:`.

#### VX-CNS-03 · Send-time consent enforcement; no tracking or promotion to children · P0 (1b) · W2 · 0.3 TI
As a **guardian**, I want promotional messages to stop when I withdraw consent and my child never to be tracked, so
that our data is used only for what we agreed.
**§7:** BR-COM-01 (consent becomes a check after opt-in), BR-COM-05, proposed BR-CHD-03. Depends on VX-CNS-01.
ADR VX-04. Gaps SCH-G10. Threat T05.
- AC1 Given a withdrawal committed, When a queued non-transactional message reaches send time, Then it moves `queued →
  cancelled` (OQ-335 addition) and is not sent.
- AC2 [conc] Given a withdrawal racing an announcement fan-out, When both run, Then no send happens after the
  withdrawal commit.
- AC3 Given a dependent or any recipient flagged minor, When an email is sent, Then SES open/click tracking is off for it
  (OQ-376), and child-level engagement is excluded from reports.
- AC4 [perm] Given a PROPERTY_MANAGER, When they target dependents with a promotional announcement, Then 422.
- AC5 [iso] Given a worker job carrying tenant B's id, When it processes, Then it opens tenant B's RLS context only.
- Tests: `VX-CNS-03:`, `BR-COM-01:`, `BR-COM-05:`, `BR-CHD-03:`, `E2E-V08`.

#### VX-CNS-04 · Retention policy per data class with a per-tenant sweeper · P0 (all) · W2 · 0.3 TI
As a **DPO**, I want retention periods per data class (child profile, consent, passes, undertakings, booking history) as
configuration, so that data is not kept beyond purpose and finance records are shredded, not deleted.
**§7:** BR-ACC-04 (soft delete is not erasure; finance never deleted). Depends on VX-CNS-01. ADR VX-04. Source R3-F07.
- AC1 Given a class with retention "exit + N days", When the sweeper runs past that date, Then personal fields are
  shredded and financial rows remain with identity minimised.
- AC2 [clock] Given a simulated clock, When the period elapses, Then exactly the eligible rows are processed once
  (idempotent).
- AC3 Given a sweeper failure or skip, When it happens, Then an alert fires.
- AC4 [perm] Given a PROPERTY_MANAGER, When they shorten a retention below the platform minimum, Then 422; only tenant
  admins edit retention.
- AC5 [iso] Given the `ps_system` sweeper, When it enumerates tenants, Then it runs per tenant as `ps_app` with an
  explicit tenant id (isolation test covers it).
- Tests: `VX-CNS-04:`, `BR-ACC-04:`.

#### VX-CNS-05 · Purpose-bound support sessions and controlled exports · P1 (1b) · W2 · 0.15 TI
As a **tenant admin of a school**, I want platform support to state a purpose before seeing child records, and exports
of student or guardian lists to be permissioned, audited and watermarked, so that bulk disclosure is controlled.
**§7:** BR-ACC-01. Depends on VX-PPL-01. ADR VX-04. Source R3-F01, T23.
- AC1 Given an ADM-06 support session without the purpose "child records", When support opens a dependent, Then 404.
- AC2 Given an export over the row cap, When requested, Then it runs async and is delivered by a short-lived signed URL
  with a watermark naming the requester.
- AC3 [perm] Given a FRONT_DESK user, When they export guardians, Then 403.
- AC4 [iso] Given a support session for tenant A, When support opens tenant B's child, Then 404 and the attempt is
  audited.
- Tests: `VX-CNS-05:`.

#### VX-CNS-06 · Privacy notice acknowledgement and adult consent at onboarding · P0 (1a) · W2 · 0.1 TI
As an **adult resident**, I want to see the operator's privacy notice and give or refuse optional consents when I join,
so that my data is used as stated.
Depends on VX-CNS-01. ADR VX-04. Gaps CLN-G18.
- AC1 Given a resident onboarding, When they accept the notice version, Then a ledger row is written; optional purposes
  (marketing) default to not consented.
- AC2 Given a new notice version, When published, Then residents are asked to re-acknowledge at next login.
- AC3 [perm] Given staff, When they mark a resident as having consented to marketing, Then 403.
- AC4 [iso] Given tenant B's notice, When tenant A's resident fetches it, Then 404.
- Tests: `VX-CNS-06:`.

---

<a id="cap-04"></a>
## CAP-04 — Payer model

- **Goal.** Separate who pays from who benefits: guardian or organisation payer, split payers, one family payment
  across siblings as a grouped order (N payments, N receipts), sponsor accounts, verified payer labels, internal
  charge-back. Builds on the account key (party, route) and billing profile from CAP-10.
- **Wedges unlocked.** 1a (guardian as optional payer), 4 (family payments, split, sponsors), 5.
- **Wave.** W2 (PYR-07 W3b). **Owning context.** receivables (visibility through residency relationships by query).
- **Dependencies.** VX-RCV-02, VX-PPL-02; **owner amendment of OQ-102** (OQC-09); BR-ACC-02 amendment (OQC-08).
- **ADR drafts.** VX-05, VX-09. **Size.** ≈ 1.9 TI. Threats T10, T11, T12.

#### VX-PYR-01 · Payer separate from beneficiary · P0 (1a) · W2 · 0.3 TI
As a **parent of a PG resident**, I want to pay my child's rent and see their dues, while the resident stays the
occupant, so that the occupant and the bill-to are no longer the same flag.
**§7:** BR-ACC-02 (amended), BR-MNY-04. Depends on VX-RCV-02, VX-PPL-02. ADR VX-05. Gaps SCH-G04, HED-G03, A:H5.
- AC1 Given an account with beneficiary = bed (or member) and payer = guardian, When an invoice posts, Then it shows
  "Billed to: payer, for: beneficiary" and the primary occupancy flag is unchanged.
- AC2 Given the payer relationship ends, When the ex-payer opens the invoice, Then 404; their own past payments and
  receipts stay visible (BR-ACC-02).
- AC3 [perm] Given a guardian with `is_payer = false`, When they pay, Then 403.
- AC4 [iso] Given tenant B's account, When tenant A's guardian pays it, Then 404.
- Tests: `VX-PYR-01:`, `BR-ACC-02 (amended):`, `BR-MNY-04:`.

#### VX-PYR-02 · Split payers by charge head or percentage · P0 (4) · W2 · 0.3 TI
As **separated parents**, we want tuition paid by one and transport by the other (or 60/40), each seeing only our share,
so that our finances stay separate.
**§7:** BR-MNY-02 (shares rounded per line, sum equals the line), BR-MNY-04, BR-ACC-02. Depends on VX-PYR-01.
ADR VX-05. Gaps SCH-G04. Threat T02.
- AC1 Given a 60/40 split, When a ₹10,001 line posts, Then shares are computed by a pure function that sums exactly to
  the line, deterministically.
- AC2 Given split documents, When each parent opens theirs, Then each sees only their share and their own receipts.
- AC3 [perm] Given parent A, When they open parent B's share, Then 404.
- AC4 [iso] Given tenant B's split, When tenant A edits it, Then 404.
- Tests: `VX-PYR-02:`, `BR-MNY-02:`, `E2E-V07`.

#### VX-PYR-03 · Grouped gateway order for a family payment · P0 (4) · W2 · 0.4 TI
As a **parent of three children**, I want to pay all their dues in one checkout and receive one receipt per child, so
that I pay once and each child's account stays correct.
**§7:** BR-PAY-01, BR-PAY-02 (idempotency moves to the group's gateway payment id), **BR-PAY-08 kept literally**,
BR-MNY-05; amends owner ruling **OQ-102**. Depends on VX-PYR-01 and the OQ-102 amendment. ADR VX-09. Gaps SCH-G05.
- AC1 Given three accounts on the same property and route, When the verified capture arrives, Then N payments and N
  receipts post in one transaction in lock order (gate FOR SHARE → accounts ascending → payments → invoices ascending →
  receipt series last), with consecutive receipt numbers, and an unnumbered payment advice lists them.
- AC2 Given accounts on different routes, When the guardian selects them, Then the server creates one group per route
  (one credential each).
- AC3 [conc] Given two guardians paying overlapping sibling sets at once and a duplicate webhook for one group, When all
  process, Then no account is over-allocated, the duplicate changes nothing, and surplus becomes advance (BR-PAY-03).
- AC4 Given a cheque for a group that bounces, When recorded, Then all N payments reverse in one transaction and the N
  receipts are cancelled keeping their numbers.
- AC5 [perm] Given a guardian without `is_payer` on one of the children, When they include that child, Then 404 for
  that account and the order is refused.
- AC6 [iso] Given tenant B's account id in a group request, When tenant A submits, Then 404.
- Tests: `VX-PYR-03:`, `BR-PAY-02:`, `BR-PAY-08:`, `BR-MNY-05:`, `E2E-V06`.

#### VX-PYR-04 · Sponsor accounts with cohort claims · P1 (4) · W2 · 0.35 TI
As a **school with RTE students or a bank-funded student**, I want a sponsor account that receives cohort claim
invoices and whose payments are earmarked to named students' heads, so that sponsor money settles the right dues.
**§7:** BR-PAY-04 (earmarked allocation overrides the default order only for the earmarked heads), BR-MNY-04.
Depends on VX-PYR-01; the online sponsor path needs VX-INT-01. ADR VX-05. Gaps SCH-G14, HED-G09. Threats T11, T12.
- AC1 Given a sponsor claim for 25 students, When a sponsor payment is recorded, Then it allocates only to the earmarked
  heads of those students, and any remainder stays as sponsor advance.
- AC2 Given a sponsor statement, When the sponsor's service account reads it, Then only its earmarked students appear.
- AC3 [perm] Given sponsor X, When it reads sponsor Y's beneficiaries, Then 404.
- AC4 [iso] Given tenant B's sponsor, When tenant A allocates to it, Then 404.
- Tests: `VX-PYR-04:`, `BR-PAY-04:`, `E2E-V15`.

#### VX-PYR-05 · Verified versus declared payer label; hardened payment links · P0 (4) · W2 · 0.1 TI
As a **receipt holder**, I want receipts to say whether the payer was verified or only declared online, and payment links
to expose nothing about the child, so that receipts cannot be used to impersonate a sponsor.
**§7:** BR-PAY-08 (receipt content). Depends on VX-PYR-01. ADR VX-05 (ADR-0008 unchanged). Source R3-F10.
- AC1 Given an online payment with a self-entered payer name, When the receipt renders, Then it reads "paid online by
  payer-declared name".
- AC2 Given a PAY-12 payment link, When opened, Then it is short-lived, for one account, shows first name and amount only
  and never the invoice number in the URL.
- AC3 [perm] Given an expired link, When used, Then 401.
- AC4 [iso] Given a link token from tenant B, When used against tenant A, Then 404.
- Tests: `VX-PYR-05:`, `BR-PAY-08:`.

#### VX-PYR-06 · Department internal charge-back · P2 (5) · W2 · 0.15 TI
As a **university finance officer**, I want internal department bookings charged back to a cost-centre account with no
GST and no gateway, so that utilisation is costed without fake sales.
**§7:** BR-MNY-04. Depends on VX-RCV-01, VX-TAX-01. ADR VX-05. Gaps HED-G19.
- AC1 Given a department account on an internal route, When a charge-back posts, Then the document kind is
  `internal_charge` with treatment `outside_scope` and its own series.
- AC2 Given a department account, When anyone starts an online payment, Then 422.
- AC3 [perm] Given a CONSUMER, When they view department accounts, Then 404.
- AC4 [iso] Given tenant B's department, When tenant A charges it, Then 404.
- Tests: `VX-PYR-06:`.

#### VX-PYR-07 · Auto-debit mandates and fee-finance lump-sum settlement · P2 (4) · W3b · 0.3 TI
As a **school whose parents use EMI partners or UPI AutoPay**, I want mandates for instalments and a partner's lump sum
recorded against many students, so that financed fees reconcile.
**§7:** BR-PAY-01, BR-PAY-02. Depends on VX-PYR-04. ADR VX-05. Gaps SCH-G25. Extends PAY-14 (R2).
- AC1 Given a mandate, When an instalment falls due, Then the debit is requested and success is set only by the verified
  webhook.
- AC2 Given a partner lump sum with a remittance file, When imported, Then each line allocates to the named account as a
  sponsor payment; unmatched lines are flagged, never guessed.
- AC3 [perm] Given a FRONT_DESK user, When they import a remittance, Then 403.
- AC4 [iso] Given a remittance line naming tenant B's account, When imported in tenant A, Then it is rejected as
  unmatched.
- Tests: `VX-PYR-07:`, `BR-PAY-02:`.

---

<a id="cap-06"></a>
## CAP-06 — Rating bases

- **Goal.** Charge the way estates actually charge: revenue share with minimum guarantee from turnover declarations,
  metered utilities (BIL-18), attribute-based lines, mess rebates. Pricing stays in Receivables as effective-dated plan
  lines; leasing only publishes schedules (R2 §3).
- **Wedges unlocked.** 3 (outlets, quarters utilities), R1 Commercial/Mall, 2 and 1a (utilities, mess).
- **Wave.** W3a. **Owning context.** receivables.
- **Dependencies.** VX-RCV-06 (entities), VX-ADJ-01 (corrections).
- **ADR drafts.** VX-12 (pricing stays in Receivables), VX-07. **Size.** ≈ 1.2 TI.

#### VX-RAT-01 · Revenue share and minimum guarantee · P0 (3) · W3a · 0.45 TI
As a **hospital estate accountant**, I want the pharmacy and cafeteria to declare monthly turnover and be billed the
higher of a share and a minimum guarantee, so that outlet income follows their sales.
**§7:** BR-BIL-01 (one recurring invoice per account, plan, period), BR-MNY-02. Depends on VX-RCV-06, VX-ADJ-01.
ADR VX-12. Gaps HOSL-G03.
- AC1 Given 8% share and a ₹50,000 minimum, When turnover ₹5,00,000 is declared, Then the line is ₹50,000; at
  ₹8,00,000 it is ₹64,000.
- AC2 Given a later audited correction, When accepted, Then a credit or supplementary invoice follows; the posted
  invoice is never edited.
- AC3 [conc][clock] Given a declaration arriving as the run posts at its deadline, When both commit, Then the run either
  uses the declaration or bills the minimum and flags the late declaration for a supplementary invoice; never both.
- AC4 [perm] Given a lessee, When they submit a declaration for another outlet, Then 404.
- AC5 [iso] Given tenant B's outlet, When tenant A declares for it, Then 404.
- Tests: `VX-RAT-01:`, `BR-BIL-01:`, `E2E-V04`.

#### VX-RAT-02 · Metered utilities from imported readings · P1 (3) · W3a · 0.35 TI
As an **estate accountant**, I want sub-meter readings imported and billed by slab or flat rate, so that quarters and
outlets pay for what they use.
**§7:** BR-BIL-01, BR-MNY-02. Depends on VX-RCV-04. ADR VX-12. Gaps CLN-G09, HOSL-G04, HED-G14. Extends BIL-18 (R2).
- AC1 Given a CSV of readings, When imported with dry-run, Then row-level errors (negative consumption, missing meter)
  are reported and nothing posts.
- AC2 Given slabs, When consumption is 230 units, Then the pure slab function bills each band and rounds per line.
- AC3 [perm] Given a FRONT_DESK user, When they import readings, Then 403.
- AC4 [iso] Given a reading row naming tenant B's meter, When imported in tenant A, Then the row is rejected.
- Tests: `VX-RAT-02:`, `BR-MNY-02:`.

#### VX-RAT-03 · Attribute-based plan lines · P1 (4) · W3a · 0.25 TI
As a **fee office**, I want lines priced by room type, transport route slab, per bed or per seat, so that one plan covers
many variants.
**§7:** BR-BIL-02 (resolution unchanged; the line reads an attribute), BR-BIL-03 (attribute value on the invoice date).
Depends on VX-TPL-03. ADR VX-07. Gaps SCH-G17, A:H10.
- AC1 Given a line "rate by room type" and an AC twin room, When the run posts, Then the AC twin rate applies; a later
  room change never alters posted invoices.
- AC2 Given an attribute value with no rate, When previewed, Then the account is listed as an exception.
- AC3 [perm] Given an ACCOUNTANT, When they edit rates, Then allowed; a FRONT_DESK user gets 403.
- AC4 [iso] Given tenant B's attribute code, When tenant A's plan references it, Then 404.
- Tests: `VX-RAT-03:`, `BR-BIL-03:`.

#### VX-RAT-04 · Mess rebate rules · P2 (5) · W3a · 0.15 TI
As a **hostel mess committee**, I want rebates for approved absences above N days, so that residents pay only for meals
served.
**§7:** BR-MNY-02. Depends on VX-RAT-03, VX-ADJ-01. ADR VX-07. Gaps HED-G14.
- AC1 Given a rebate rule of ₹120 per day after 5 consecutive days, When a 9-day absence is approved, Then a ₹480
  discount line or credit note follows.
- AC2 [perm] Given the resident, When they approve their own absence, Then 403.
- AC3 [iso] Given tenant B's absence, When tenant A approves it, Then 404.
- Tests: `VX-RAT-04:`.

---

<a id="cap-11"></a>
## CAP-11 — Lease and licence agreements

- **Goal.** A new `leasing` context for the agreement lifecycle (term, lock-in, notice, renewal, escalation calendar,
  alerts) that **never posts**: it publishes outbox events and Receivables owns plan changes, deposits and postings.
  Leasing CRM stays out (D4).
- **Wedges unlocked.** 3, R1 Commercial/Mall; 1a (P2, notice and lock-in).
- **Wave.** W3a. **Owning context.** leasing (new schema with outbox, inbox, idempotency, FORCE RLS).
- **Dependencies.** BRD §3 scope change ("rent agreements" moves in as billing schedules, D4); VX-RCV-04.
- **ADR draft.** VX-12. **Size.** ≈ 1.4 TI.

#### VX-LSE-01 · Agreement lifecycle in a leasing context · P0 (3) · W3a · 0.5 TI
As an **estate officer**, I want each outlet's agreement with term, lock-in, notice period and renewal terms, so that I
stop tracking leases in spreadsheets.
Depends on none. ADR VX-12. Gaps HOSL-G05, HED-G26.
- AC1 Given states `draft → active → notice_served → ended | renewed`, When an illegal transition is requested, Then 409
  `INVALID_STATE` (one test per legal and illegal transition).
- AC2 Given a notice served inside the lock-in, When saved, Then the end date is the later of lock-in end and notice
  expiry.
- AC3 [perm] Given an ACCOUNTANT without leasing permission, When they activate an agreement, Then 403.
- AC4 [iso] Given tenant B's agreement, When tenant A reads it, Then 404; leasing tables are discovered by the
  isolation suite.
- Tests: `VX-LSE-01:`.

#### VX-LSE-02 · Escalation published to Receivables · P0 (3) · W3a · 0.4 TI
As an **accountant**, I want a 5% escalation every 12 months to change the outlet's plan line on the effective date
automatically, so that invoices follow the agreement.
**§7:** BR-BIL-01, BR-BIL-03. Depends on VX-LSE-01, VX-RCV-04. ADR VX-12. Gaps HOSL-G05.
- AC1 Given an escalation due 1 April, When the event `leasing.agreement.escalation_due.v1` is consumed, Then
  Receivables writes an effective-dated plan assignment in its own transaction and records the inbox row.
- AC2 Given the event delivered twice or out of order, When consumed, Then only one assignment exists.
- AC3 [perm] Given the leasing context, When it tries to post an invoice, Then there is no such port (architecture test).
- AC4 [iso] Given an event carrying tenant B's id, When consumed, Then it runs in tenant B's RLS context only.
- Tests: `VX-LSE-02:`, `BR-BIL-01:`.

#### VX-LSE-03 · Agreement-linked deposit requirement · P1 (3) · W3a · 0.2 TI
As an **estate officer**, I want the agreement's deposit to create the deposit demand in Receivables, so that the deposit
is held and refunded by the money-out rules.
**§7:** BR-MNY-04. Depends on VX-LSE-01, VX-DEP-01. ADR VX-12. Gaps HOSL-G05, CLN-G06.
- AC1 Given an active agreement with a ₹3,00,000 deposit, When activated, Then a deposit demand is drafted on the
  lessee's account through the outbox.
- AC2 [perm] Given leasing staff, When they release the deposit from leasing, Then not possible: release happens in
  Receivables with its approvals.
- AC3 [iso] Given tenant B's lessee, When tenant A's agreement references it, Then 404.
- Tests: `VX-LSE-03:`.

#### VX-LSE-04 · Expiry, renewal and escalation alerts · P0 (3) · W3a · 0.2 TI
As an **estate officer**, I want reminders 90/60/30 days before expiry and before each escalation, so that nothing lapses
unnoticed.
**§7:** BR-COM-01. Depends on VX-LSE-01. ADR VX-12. Gaps HOSL-G05.
- AC1 [clock] Given an agreement ending 30 June, When the simulated clock reaches 1 April, 1 May and 31 May, Then one
  reminder each goes to the estate officer and the lessee, idempotent per (event, recipient, channel).
- AC2 [perm] Given a CONSUMER lessee, When they change reminder offsets, Then 403.
- AC3 [iso] Given the `ps_system` scheduler, When it fans out, Then each job carries one tenant id and opens that RLS
  context.
- Tests: `VX-LSE-04:`, `BR-COM-02:`.

#### VX-LSE-05 · Deposit-cap guardrail per State · P2 (1a) · W3a · 0.1 TI
As an **operator**, I want a warning when a deposit exceeds the cap configured for the State, if counsel says a cap
applies to licences, so that I do not breach tenancy law.
Depends on VX-LSE-03 and counsel. ADR VX-12. Source R1-F14.
- AC1 Given a State cap of 2 months' rent, When a 3-month deposit is set, Then a warning (or 422 if the property setting
  is `enforce`) is returned.
- AC2 [perm] Given a PROPERTY_MANAGER, When they switch `enforce` off, Then 403 (tenant admin).
- AC3 [iso] Given tenant B's cap configuration, When tenant A reads it, Then 404.
- Tests: `VX-LSE-05:`.

---

<a id="cap-05"></a>
## CAP-05 — Billing calendars and instalments

- **Goal.** Terms and academic years of any length, instalments with unequal shares, concurrent fee streams per
  account, cohort targets and joiner/leaver policies, built on the schedule dimension from VX-RCV-04. Numbering stays
  per Indian FY (VX-RCV-05).
- **Wedges unlocked.** 4, 5; 1a optional (college hostels on terms).
- **Wave.** W3b. **Owning context.** receivables.
- **Dependencies.** VX-RCV-04 contract migration; **BR-BIL-02 amendment**; CA on numbering FY.
- **ADR drafts.** VX-07, VX-08. **Size.** ≈ 1.85 TI.

#### VX-CAL-01 · Stored billing calendars per academic year · P0 (4) · W3b · 0.45 TI
As a **school accountant**, I want named terms with arbitrary start and end dates for each academic year, so that fee
demands follow the school year (June–April) while numbering follows April–March.
**§7:** BR-MNY-05, BR-MNY-06, BR-BIL-06. Depends on VX-RCV-04, VX-RCV-05. ADR VX-07, VX-08. Gaps HED-G06, SCH-G07.
- AC1 Given a schedule with `calendar_kind = stored` and periods Term 1 (10 Jun–30 Sep), Term 2 (1 Oct–31 Jan),
  Term 3 (1 Feb–15 Apr), When saved, Then periods may not overlap and gaps are allowed.
- AC2 Given a Term 3 demand posted on 2 April, When numbered, Then it uses the new FY series though the term began in
  February.
- AC3 [perm] Given an ACCOUNTANT, When they edit a period that already has posted invoices, Then 409.
- AC4 [iso] Given tenant B's calendar, When tenant A assigns it, Then 404.
- Tests: `VX-CAL-01:`, `BR-MNY-05:`.

#### VX-CAL-02 · Instalment schedules with basis-point shares · P0 (4) · W3b · 0.45 TI
As a **fee office**, I want an annual fee split into named instalments (40/30/30) with their own issue and due dates, so
that each instalment is an ordinary recurring invoice.
**§7:** BR-BIL-01 (one invoice per account, plan, stored period), BR-BIL-06, BR-MNY-02. Depends on VX-CAL-01. ADR VX-07.
Gaps SCH-G02, HED-G07.
- AC1 Given shares that do not sum to 10,000 bp, When saved, Then 400.
- AC2 Given an annual ₹1,00,001 line at 40/30/30, When instalments post, Then a pure function allocates paise so the
  three lines sum exactly to the annual amount, deterministically (remainder to the last instalment).
- AC3 [conc] Given two instalment runs on overlapping schedules started at once, When both run, Then no duplicate
  demand exists and a crashed run resumes without duplicates.
- AC4 [clock] Given due date 10 July, When the clock reaches 11 July 00:00 property time, Then `is_overdue` is true and
  reminders follow COM-03.
- AC5 [perm] Given a FRONT_DESK user, When they change instalment shares, Then 403.
- AC6 [iso] Given tenant B's instalment, When tenant A posts against it, Then 404.
- Tests: `VX-CAL-02:`, `BR-BIL-01:`, `BR-BIL-06:`, `E2E-V06`.

#### VX-CAL-03 · Concurrent fee schedules per account · P0 (4) · W3b · 0.3 TI
As a **school**, I want tuition (terms), transport (monthly) and hostel (instalments) billed to the same student at once,
so that each stream has its own calendar.
**§7:** BR-BIL-01, BR-BIL-02 (amended: one live assignment per target **per schedule**). Depends on the VX-RCV-04
contract step. ADR VX-07. Gaps SCH-G01, A:H11.
- AC1 Given the contract migration applied, When a second schedule is enabled, Then a target may hold one plan per
  schedule and the no-overlap exclusion applies per (account, schedule).
- AC2 Given two plans on the same schedule for one target, When saved, Then 409.
- AC3 [perm] Given a property without the feature flag, When a second schedule is created, Then 409 `FEATURE_LOCKED`.
- AC4 [iso] Given tenant B's schedule, When tenant A assigns to it, Then 404.
- Tests: `VX-CAL-03:`, `BR-BIL-02 (amended):`.

#### VX-CAL-04 · Cohort assignment targets · P1 (4) · W3b · 0.3 TI
As a **fee office**, I want to assign a plan to "Grade 6, 2027-28, day scholars" or "B.Tech 2026 batch, hostel", so
that plans follow academic cohorts without putting grades in the physical structure tree.
**§7:** BR-BIL-02 (amended: cohort sits between individual and structure node in the resolution order — owner to
confirm). Depends on VX-CAL-01, VX-PPL-04. ADR VX-07. Gaps HED-G08, SCH-G23.
- AC1 Given cohort membership from staff or the roster sync, When resolution runs, Then individual beats cohort, which
  beats node and unit type.
- AC2 Given a student promoted mid-year, When the cohort changes, Then posted invoices are unchanged and the next period
  uses the new cohort.
- AC3 [perm] Given a FRONT_DESK user, When they edit cohort membership, Then 403.
- AC4 [iso] Given tenant B's cohort, When tenant A assigns a plan to it, Then 404.
- Tests: `VX-CAL-04:`, `BR-BIL-02 (amended):`.

#### VX-CAL-05 · Joiner and leaver policy per charge head · P1 (4) · W3b · 0.2 TI
As a **fee office**, I want per-head rules for mid-year joiners and leavers (pro-rata by period, full instalment, or
none), so that admissions in August bill correctly.
**§7:** BR-BIL-07 (pro-rata by days stays the default formula; period-granular is an alternative policy). Depends on
VX-CAL-02. ADR VX-07. Gaps SCH-G16.
- AC1 Given tuition "full instalment" and transport "pro-rata by days", When a student joins on 20 August, Then tuition
  bills the whole instalment and transport pro-rates per BR-BIL-07.
- AC2 [perm] Given an ACCOUNTANT, When they change a policy mid-period, Then it applies only to periods not yet posted.
- AC3 [iso] Given tenant B's policy, When tenant A reads it, Then 404.
- Tests: `VX-CAL-05:`, `BR-BIL-07:`.

#### VX-CAL-06 · Fee-schedule view for payers across schedules · P1 (4) · W3b · 0.15 TI
As a **guardian**, I want one screen with every upcoming instalment for each child, so that I can plan payments.
**§7:** BR-ACC-02 (amended). Depends on VX-CAL-03, VX-PYR-01. ADR VX-07. Gaps SCH-G02.
- AC1 Given two children and three schedules, When the guardian opens the view, Then it lists due dates and amounts per
  child per schedule, read-only.
- AC2 [perm] Given a restricted guardian, When they open the view, Then the restricted child is absent.
- AC3 [iso] Given tenant B's child, When tenant A's guardian opens the view, Then it is absent.
- Tests: `VX-CAL-06:`.

---
<a id="cap-13"></a>
## CAP-13 — Allocation engine

- **Goal.** Hostel and quarters allotment rounds: applications, ranked preferences, coded eligibility pools, merit or
  seeded-random ordering, roommate groups, offers with accept/lapse, waitlist, immutable confirmed rounds. A new
  `allocation` context plus an allowlisted pure library; **parking stays in property-registry** under BR-PRK (R2 §3).
- **Wedges unlocked.** 5 (hostel rounds), 2 (quarters waitlists, P1).
- **Wave.** W4 (parallel to the Receivables stream). **Owning context.** allocation (new).
- **Dependencies.** VX-TPL-03 (bed kind), VX-PPL-04 (coded attributes); residency published command
  `CreateOccupancyFromOffer` (idempotent on offer id).
- **ADR draft.** VX-13. **Size.** ≈ 1.65 TI. Threat T18 (eligibility attributes as coded flags only).

#### VX-ALC-01 · Allotment rounds with applications and pools · P0 (5) · W4 · 0.4 TI
As a **chief warden**, I want students to apply with ranked hostel preferences into pools (gender, year, category as
coded flags), so that allotment is fair and rule-based.
Depends on VX-TPL-03, VX-PPL-04. ADR VX-13. Gaps HED-G05, HOSL-G10.
- AC1 Given a round open from 1 to 10 June (property timezone), When an application arrives on 11 June, Then 422.
- AC2 Given an eligibility attribute "category", When stored, Then only an institution-asserted code is kept, never a
  certificate or reason; medical priority is a boolean "priority granted".
- AC3 [perm] Given a student, When they read another applicant's preferences, Then 404.
- AC4 [iso] Given tenant B's round, When tenant A applies to it, Then 404.
- Tests: `VX-ALC-01:`.

#### VX-ALC-02 · Reproducible merit or seeded-random ordering · P0 (5) · W4 · 0.35 TI
As an **auditor**, I want the round's seed, rules and eligible snapshot stored so that re-running gives the same
result, so that nobody can claim the allotment was rigged.
**§7:** proposed BR-ALC-01 (the BR-PRK-06 pattern for person → unit allotment). Depends on VX-ALC-01. ADR VX-13.
Gaps HED-G05, A:H9.
- AC1 Given a seed, rule set and snapshot, When the preview is recomputed, Then the result is byte-identical (pure
  library, seeded PRNG in the domain, no `Math.random()`).
- AC2 Given merit ordering with ties, When ordered, Then ties break by the seeded order, documented in the rule set.
- AC3 [perm] Given a FRONT_DESK user, When they run a preview, Then 403 (property manager or above).
- AC4 [iso] Given tenant B's snapshot id, When tenant A replays it, Then 404.
- Tests: `VX-ALC-02:`, `BR-ALC-01:`, `E2E-V09`.

#### VX-ALC-03 · Roommate groups · P2 (5) · W4 · 0.2 TI
As **three friends**, we want to apply as a group and be placed in one room or not at all, so that we live together.
Depends on VX-ALC-02. ADR VX-13. Gaps HED-G05.
- AC1 Given a group of 3 and only twin rooms left, When matched, Then the group is unplaced as a whole and moves to the
  waitlist; members are never split.
- AC2 [perm] Given a student, When they add someone to a group without that person's acceptance, Then the group stays
  pending.
- AC3 [iso] Given a member of tenant B, When added to a tenant-A group, Then 404.
- Tests: `VX-ALC-03:`.

#### VX-ALC-04 · Offers with accept, lapse, conflict and waitlist promotion · P0 (5) · W4 · 0.4 TI
As a **student**, I want an offer with a deadline that I accept to get my bed, after which the next waitlisted student
is offered any lapsed bed, so that no bed stays empty while others wait.
**§7:** proposed BR-ALC-02 (an accepted offer creates the occupancy through residency; residency's exclusion is the
final arbiter). Depends on VX-ALC-02. ADR VX-13. Gaps HED-G05.
- AC1 Given an accepted offer, When residency's `CreateOccupancyFromOffer` runs, Then exactly one occupancy exists even if
  the command is retried (idempotent on offer id).
- AC2 Given the bed was taken meanwhile, When the command fails on the exclusion, Then the offer becomes `conflicted` and
  the next waitlisted applicant gets an offer.
- AC3 [conc][clock] Given two offers racing for the last bed, and an accept racing a lapse at the deadline on a
  simulated clock, When all commit, Then one bed has one occupant and the loser's offer is `lapsed` or `conflicted`.
- AC4 [perm] Given a student, When they accept someone else's offer, Then 404.
- AC5 [iso] Given the allotment scheduler under `ps_system`, When it lapses offers, Then it enumerates tenants and runs
  each as `ps_app` with that tenant's RLS context.
- Tests: `VX-ALC-04:`, `BR-ALC-02:`, `E2E-V09`.

#### VX-ALC-05 · Immutable confirmed round · P0 (5) · W4 · 0.1 TI
As a **registrar**, I want a confirmed round never to change, with later swaps done one at a time with a reason, so that
the published list stays authoritative.
**§7:** proposed BR-ALC-01. Depends on VX-ALC-04. ADR VX-13. Gaps HED-G05.
- AC1 Given a confirmed round, When any write targets its snapshot or results, Then 409 `INVALID_STATE`.
- AC2 Given a swap with a reason, When done by a property manager, Then it is an individual audited action.
- AC3 [perm] [conc] Given two staff confirming the same round at once, When both commit, Then one confirmation wins and
  the other gets 409; a FRONT_DESK user gets 403.
- AC4 [iso] Given tenant B's round, When tenant A confirms it, Then 404.
- Tests: `VX-ALC-05:`, `BR-ALC-01:`.

#### VX-ALC-06 · Quarters eligibility and waitlist order · P1 (2) · W4 · 0.2 TI
As a **hospital estate officer**, I want staff-quarter eligibility by grade code and a waitlist ordered by the rule the
institution sets, so that quarters are allotted transparently.
Depends on VX-ALC-01. ADR VX-13. Gaps HOSL-G10.
- AC1 Given quarter types I–VI mapped to grade codes, When staff apply, Then only eligible types are offered.
- AC2 Given a waitlist ordered by date of joining (setting), When a quarter frees, Then the head of the list gets the
  offer.
- AC3 [perm] Given an applicant, When they view the waitlist, Then they see only their own position.
- AC4 [iso] Given tenant B's waitlist, When tenant A reads it, Then 404.
- Tests: `VX-ALC-06:`.

---

<a id="cap-15"></a>
## CAP-15 — Integration platform

- **Goal.** Integrate with ERPs, SIS, HIS, HRMS and accounting, never rebuild them: service accounts, roster and cohort
  sync by opaque references, a separate integration event contract with signed outbound webhooks (internal `v<n>`
  events stay private), a PII **allowlist** guard, payroll and Tally exports.
- **Wedges unlocked.** 4 (school wedge needs CAP-15, R2-F07), 5, 3; 2 (payroll export, P1).
- **Wave.** W4 (INT-08 in W5). ADM-09 is pulled from R3 into R2 **only with a signed wedge-3 design partner** (D8 as
  amended); otherwise W4 waits for the school wedge decision.
- **Owning context.** integrations (new) + identity (service accounts).
- **ADR draft.** VX-16. **Size.** ≈ 2.55 TI. Threats T07, T15, T16.

#### VX-INT-01 · Service accounts with hashed, scoped tokens · P0 (4) · W4 · 0.35 TI
As a **school ERP partner**, I want a service account limited to one tenant, chosen properties and a permission set,
so that the ERP can sync without a human login.
**§7:** BR-ACC-01. Depends on the BRD revision pulling ADM-09 forward. ADR VX-16. Gaps HOSL-G24.
- AC1 Given a created token, When shown once, Then it is stored hashed, rotatable, rate-limited and never returned again.
- AC2 Given a revoked token, When used, Then 401 within the next request.
- AC3 [perm] Given a token scoped to "roster:write", When it calls payments, Then 403.
- AC4 [iso] Given tenant A's token, When it calls tenant B's property, Then 404 and the attempt is audited.
- Tests: `VX-INT-01:`.

#### VX-INT-02 · Roster and cohort sync by opaque external reference · P0 (4) · W4 · 0.5 TI
As a **school**, I want our SIS to push students, guardians, promotions and withdrawals by opaque ids, so that the fee
office never re-keys rosters.
Depends on VX-INT-01, VX-PPL-04, VX-CAL-04. ADR VX-16. Gaps SCH-G19, HED-G23.
- AC1 Given an upsert batch keyed by `externalRef`, When sent twice or out of order, Then the result is the same
  (idempotent, inbox per event id).
- AC2 Given a student absent from a full sync, When processed, Then nothing is deleted; a drift report lists them
  (runbook "Roster sync drift").
- AC3 Given a payload field outside the allowlist (for example a name in an id field pattern), When validated, Then 400.
- AC4 [perm] Given a token without roster scope, When it posts, Then 403.
- AC5 [iso] Given a batch naming tenant B's members, When sent with tenant A's token, Then 404 per row.
- Tests: `VX-INT-02:`, `E2E-V10`.

#### VX-INT-03 · Integration event contract and signed outbound webhooks · P0 (4) · W4 · 0.6 TI
As a **partner developer**, I want stable, ids-only events delivered to my HTTPS endpoint with HMAC signatures, retries,
replay and auto-disable, so that I react to payments and occupancies without polling.
Depends on VX-INT-01. ADR VX-16. Gaps HOSL-G24, SCH-G19. Threat T16.
- AC1 Given an internal `receivables.payment.succeeded.v1`, When the integrations context consumes it, Then it emits
  `integration.payment.succeeded.v1` from its own outbox in the same transaction as its inbox row.
- AC2 Given a subscriber URL resolving to a private, link-local or metadata address, or redirecting, When registered or
  delivered, Then it is refused (SSRF tests).
- AC3 Given 20 consecutive failures, When the threshold is reached, Then the subscription auto-disables and the tenant
  is notified; replay by event id works after re-enable.
- AC4 [perm] Given a PROPERTY_MANAGER, When they register a webhook, Then 403 (tenant admin).
- AC5 [iso] Given tenant A's subscription, When tenant B's events fire, Then nothing is delivered to it.
- Tests: `VX-INT-03:`, `E2E-V10`.

#### VX-INT-04 · PII allowlist lint on integration and event schemas · P0 (all) · W4 · 0.15 TI
As a **DPO**, I want CI to fail on any integration or event schema key outside the allowlist (`*Id` UUIDs, `*Minor`,
`*At`, codes), so that names, UHIDs, diagnoses and free text never leave in payloads.
**§7:** proposed BR-SCP-01 (boundary principle). Depends on none. ADR VX-16. Source R3-F04 (OQ-341 pattern).
- AC1 Given a schema under `contracts/integrations/**` with a `patientName` or `notes` key, When CI runs, Then it fails.
- AC2 Given a schema with `memberId`, `amountMinor`, `occurredAt`, `statusCode`, When CI runs, Then it passes.
- AC3 [perm] Given an exemption comment, When added, Then the lint still fails (no inline override).
- AC4 [iso] Given payload rejections at runtime, When counted, Then the metric is per tenant and the target is zero.
- Tests: `VX-INT-04:`, `BR-SCP-01:`.

#### VX-INT-05 · Payroll-deduction recovery export · P1 (2) · W4 · 0.2 TI
As a **hospital or college accountant**, I want a monthly file of quarters licence fees per employee reference for
HRMS, so that rent is recovered through payroll. Until W4, wedge 2 uses the existing RPT-07 CSV export of a dues report.
Depends on VX-RCV-06. ADR VX-16. Gaps HOSL-G11.
- AC1 Given employee references stored as opaque external refs, When the file is generated, Then it carries reference,
  amount and period only.
- AC2 Given HRMS confirms recovery, When the confirmation file is imported, Then each line posts as an offline payment
  (mode `payroll_deduction`) with one receipt each.
- AC3 [perm] Given a FRONT_DESK user, When they generate the file, Then 403.
- AC4 [iso] Given a confirmation line for tenant B's account, When imported in tenant A, Then it is rejected.
- Tests: `VX-INT-05:`.

#### VX-INT-06 · Tally and Zoho Books export with head-wise ledgers · P1 (4) · W4 · 0.35 TI
As an **accountant**, I want invoices, receipts, credit notes and deposits exported with head-wise ledger codes, so that
our books in Tally or Zoho match PropSquare.
**§7:** BR-MNY-04 (exported totals equal the ledger). Depends on VX-TAX-02. ADR VX-16. Gaps SCH-G20, HOSL-G11.
Extends RPT-11 (R2).
- AC1 Given a period, When exported, Then voucher totals per head equal the ledger and bills of supply are distinct
  voucher types.
- AC2 Given an export over 10,000 rows, When requested, Then it runs in the background and is delivered by notification
  (RPT-07).
- AC3 [perm] Given an AUDITOR, When they export, Then allowed read-only; a FRONT_DESK user gets 403.
- AC4 [iso] Given tenant B's property id, When tenant A exports it, Then 404.
- Tests: `VX-INT-06:`.

#### VX-INT-07 · No-dues query for partner systems · P1 (4) · W4 · 0.15 TI
As a **school ERP**, I want to ask whether a student has dues before issuing a transfer certificate, so that the check is
automatic.
Depends on VX-INT-01. ADR VX-16. Gaps SCH-G19.
- AC1 Given a student's external ref, When queried, Then the answer is `clear | dues | unknown` with no amounts unless the
  token's scope includes amounts.
- AC2 [perm] Given a token without the query scope, When it calls, Then 403.
- AC3 [iso] Given tenant B's student ref, When queried with tenant A's token, Then `unknown` (never a cross-tenant hit).
- Tests: `VX-INT-07:`.

#### VX-INT-08 · HIS adapter with opaque tokens and coded events · P2 (3) · W5 · 0.25 TI
As a **hospital IT team**, I want the HIS to issue count-limited attendant-pass tokens and coded "bed vacated" events,
so that the estate side reacts without receiving any patient data.
**§7:** proposed BR-SCP-01. Depends on VX-INT-03, VX-VIS-02, VX-MNT-09. ADR VX-16. Gaps HOSL-G24, HOSL-G20, HOSL-G21.
- AC1 Given an inbound HIS event with any free-text field, When received, Then it is rejected by the allowlist.
- AC2 Given a "bed vacated" event, When processed, Then it references a building-level location code, never a ward
  label, bed-to-patient link or admission id.
- AC3 [perm] Given an HIS service account, When it calls receivables, Then 403.
- AC4 [iso] Given an HIS token of tenant A, When it targets tenant B's building, Then 404.
- Tests: `VX-INT-08:`, `BR-SCP-01:`.

---

<a id="cap-16a"></a>
## CAP-16a — Estate operations: compliance register

- **Goal.** The smallest first slice of estate operations: permits, licences and certificates with expiry reminders,
  renewals, inspections and drills, the bio-medical waste log and resident undertakings, with an evidence export.
  PropSquare **never claims NABH or regulatory compliance** (R1-F19).
- **Wedges unlocked.** 3 (NABH FMS evidence support), 4 (school safety), 2 and 5 (hostel undertakings).
- **Wave.** W5. Gate: D5 funding, and no build before wedge 3 has a design partner (R1 D5 amended).
- **Owning context.** compliance (new). References nodes and assets by UUID; reminders through the outbox.
- **ADR draft.** VX-15. **Size.** ≈ 1.6 TI.

#### VX-CMP-01 · Permit and certificate register · P0 (3) · W5 · 0.4 TI
As a **facility manager**, I want each fire NOC, lift licence, BMW authorisation, AERB licence or bus fitness
certificate recorded with authority, number, validity and evidence, so that nothing expires unnoticed.
Depends on D5 and a signed wedge-3 design partner. ADR VX-15. Gaps CLN-G10, HOSL-G17, SCH-G15.
- AC1 Given a permit type code from the registry, When saved with issue and expiry dates, Then expiry ≥ issue and
  evidence is uploaded by signed URL with a UUID key.
- AC2 Given a permit linked to a structure node, When the node is archived, Then the permit stays readable.
- AC3 [perm] Given a CONSUMER, When they open the register, Then 403.
- AC4 [iso] Given tenant B's permit, When tenant A reads it, Then 404; the `compliance` schema is in the isolation suite
  automatically (OQ-344).
- Tests: `VX-CMP-01:`.

#### VX-CMP-02 · Expiry reminders on the simulated clock · P0 (3) · W5 · 0.2 TI
As a **quality coordinator**, I want reminders at −90/−60/−30/−7 days, so that renewals start in time.
**§7:** BR-COM-01, BR-COM-02. Depends on VX-CMP-01. ADR VX-15. Gaps CLN-G10, SCH-G15.
- AC1 [clock] Given a fire NOC expiring 31 December, When the simulated clock reaches each offset, Then one reminder per
  offset per recipient is sent (idempotent) (E2E-V13).
- AC2 Given the reminder job misses a run, When detected, Then an ops alert fires (business reminders are data).
- AC3 [perm] Given a FRONT_DESK user, When they change offsets, Then 403.
- AC4 [iso] Given the `ps_system` scheduler, When it fans out, Then every job carries one tenant id.
- Tests: `VX-CMP-02:`, `BR-COM-02:`, `E2E-V13`.

#### VX-CMP-03 · Renewal workflow with evidence · P1 (3) · W5 · 0.2 TI
As a **facility manager**, I want a renewal to move `due → in_renewal → renewed | lapsed`, so that I see what is pending
with the authority.
Depends on VX-CMP-01. ADR VX-15. Gaps CLN-G10.
- AC1 Given `renewed`, When saved without new evidence and dates, Then 400.
- AC2 [clock] Given an expiry passing while `in_renewal`, When the clock passes, Then the permit shows `lapsed` and an
  escalation goes to the property manager.
- AC3 [perm] Given an AUDITOR, When they change state, Then 403.
- AC4 [iso] Given tenant B's renewal, When tenant A updates it, Then 404.
- Tests: `VX-CMP-03:`.

#### VX-CMP-04 · Inspection checklists, rounds and drills · P1 (3) · W5 · 0.25 TI
As a **safety officer**, I want checklists for fire rounds and mock drills with coded results, so that evidence exists
for inspectors.
Depends on VX-CMP-01. ADR VX-15. Gaps HOSL-G17.
- AC1 Given a checklist template with item codes, When a round is recorded, Then each item has a coded result and
  failures create a follow-up task.
- AC2 [perm] Given a CONSUMER, When they record a round, Then 403.
- AC3 [iso] Given tenant B's checklist template, When tenant A uses it, Then 404.
- Tests: `VX-CMP-04:`.

#### VX-CMP-05 · Bio-medical waste log · P1 (3) · W5 · 0.3 TI
As a **hospital waste officer**, I want daily weights by colour category and CBWTF handovers with monthly and annual
summaries, so that the annual report draws on recorded data.
Depends on VX-CMP-01. ADR VX-15. Gaps HOSL-G19.
- AC1 Given daily entries in grams per category, When the month closes, Then the summary sums them with integer
  arithmetic.
- AC2 Given a handover, When recorded, Then it references the CBWTF by code and the manifest by evidence key; no patient
  data field exists.
- AC3 [perm] Given an ACCOUNTANT, When they edit a closed month, Then 409.
- AC4 [iso] Given tenant B's log, When tenant A exports it, Then 404.
- Tests: `VX-CMP-05:`.

#### VX-CMP-06 · Resident undertakings register · P1 (5) · W5 · 0.15 TI
As a **hostel administration**, I want each resident's anti-ragging undertaking per session and a police-verification
flag recorded, so that I can show compliance without storing documents I do not need.
Depends on VX-CMP-01. ADR VX-15. Gaps HED-G25.
- AC1 Given a new session, When a resident has no undertaking, Then they appear on the pending list.
- AC2 Given police verification, When recorded, Then only a flag, date and reference code are stored (no Aadhaar).
- AC3 [perm] Given a resident, When they view others' undertakings, Then 404.
- AC4 [iso] Given tenant B's resident, When tenant A records an undertaking, Then 404.
- Tests: `VX-CMP-06:`.

#### VX-CMP-07 · Evidence export pack · P2 (3) · W5 · 0.1 TI
As a **quality coordinator**, I want an export of permits, rounds and logs for a date range, so that I can hand an
evidence pack to an assessor.
Depends on VX-CMP-01. ADR VX-15. Gaps HOSL-G17.
- AC1 Given a request, When generated, Then it runs async and is delivered by a short-lived signed URL, watermarked.
- AC2 [perm] Given a FRONT_DESK user, When they export, Then 403; exports are audited (ADM-01).
- AC3 [iso] Given tenant B's property, When tenant A exports it, Then 404.
- Tests: `VX-CMP-07:`.

---

<a id="cap-16b"></a>
## CAP-16b — Estate operations: maintenance (helpdesk, assets/PPM, vendor directory)

- **Goal.** One `maintenance` context for tickets and PPM work orders (shared technician assignment, SLA and state
  machine), with a vendor directory; `vendors` is extracted only when contracts and AMC grow (R2 §3). Sold with an IFM
  partner; 24x7 claims only after VX-SCL-03.
- **Wedges unlocked.** 3 (hospital FM), 2 and 1a (hostel maintenance), 5.
- **Wave.** W5 (R2 helpdesk; R3 assets/PPM and vendor contracts). **Owning context.** maintenance (new).
- **Dependencies.** D5 funding; IFM partner; VX-IAM-05 for vendor technicians; 99.9% measured before FM sales.
- **ADR drafts.** VX-15, VX-17. **Size.** ≈ 7.5 TI (helpdesk 3, assets/PPM 3–4, vendors 1.5 per R3).

#### VX-MNT-01 · Facility helpdesk tickets with SLA and escalation · P0 (3) · W5 · 1.0 TI
As a **resident or staff member**, I want to raise a maintenance ticket and see it resolved within an SLA, so that
problems are fixed and tracked.
Depends on D5, IFM partner. ADR VX-15. Gaps HOSL-G14.
- AC1 Given states `open → assigned → in_progress → resolved → closed` (plus `reopened`), When an illegal transition is
  requested, Then 409 `INVALID_STATE` (one test per transition).
- AC2 [clock] Given a priority with a 4-hour SLA, When 4 hours pass unresolved, Then it escalates to the next level.
- AC3 Given a ticket raised from an HIS-sourced event, When created, Then it has a category code and no free text.
- AC4 [perm] Given a CONSUMER, When they read another resident's ticket, Then 404.
- AC5 [iso] Given tenant B's ticket, When tenant A comments on it, Then 404.
- Tests: `VX-MNT-01:`.

#### VX-MNT-02 · QR on room or asset to raise a ticket · P1 (3) · W5 · 0.3 TI
As a **resident**, I want to scan a QR in my room to raise a ticket with the location filled in, so that reporting takes
seconds.
Depends on VX-MNT-01. ADR VX-15. Gaps HOSL-G14.
- AC1 Given a QR encoding an opaque random token, When scanned by a signed-in user, Then the ticket form is prefilled
  with the location; the token reveals nothing when unauthenticated.
- AC2 [perm] Given a user without access to that property, When they scan, Then 404.
- AC3 [iso] Given tenant B's QR token, When scanned by a tenant-A user, Then 404.
- Tests: `VX-MNT-02:`.

#### VX-MNT-03 · Technician assignment, including vendor technicians · P0 (3) · W5 · 0.6 TI
As a **facility manager**, I want to assign tickets to in-house or vendor technicians whose access expires, so that
outsiders see only their assigned work.
**§7:** BR-ACC-01. Depends on VX-MNT-01, VX-IAM-05. ADR VX-15, VX-17. Gaps HOSL-G14, HOSL-G16.
- AC1 [perm] Given a vendor technician, When they list tickets, Then only tickets assigned to them in this tenant appear.
- AC2 [conc] Given two supervisors assigning the same ticket at once, When both commit, Then one assignment wins
  (optimistic `version`, 409 for the other).
- AC3 [clock] Given a grant that expires, When the technician opens an assigned ticket afterwards, Then 403.
- AC4 [iso] Given a technician with grants in tenants A and B, While in B, When they open A's ticket, Then 404 (E2E-V12).
- Tests: `VX-MNT-03:`, `E2E-V12`.

#### VX-MNT-04 · Asset register with a biomedical profile · P0 (3) · W5 · 1.0 TI
As a **biomedical engineer**, I want each asset with class code, location, AMC/CMC, calibration and QA due dates, so
that equipment upkeep is tracked.
Depends on VX-MNT-01. ADR VX-15. Gaps HOSL-G15, CLN-G11.
- AC1 Given an asset of biomedical class, When saved, Then calibration and QA due dates are required.
- AC2 [clock] Given a calibration due date, When −30 days is reached, Then a work order is drafted.
- AC3 [perm] Given a FRONT_DESK user, When they change an asset class, Then 403.
- AC4 [iso] Given tenant B's asset, When tenant A moves it, Then 404.
- Tests: `VX-MNT-04:`.

#### VX-MNT-05 · Preventive maintenance schedules · P0 (3) · W5 · 1.0 TI
As a **chief engineer**, I want PPM schedules (monthly DG service, quarterly lift check) that generate work orders, so
that maintenance happens before breakdowns.
Depends on VX-MNT-04. ADR VX-15. Gaps HOSL-G15, CLN-G11.
- AC1 [clock] Given a monthly schedule, When the simulated clock crosses each period, Then exactly one work order per
  period is generated (idempotent).
- AC2 Given a schedule paused, When the period passes, Then no work order is created and the pause is audited.
- AC3 [perm] Given a technician, When they edit a schedule, Then 403.
- AC4 [iso] Given the `ps_system` PPM scheduler, When it fans out, Then each job carries one tenant id.
- Tests: `VX-MNT-05:`.

#### VX-MNT-06 · Breakdown and uptime history · P1 (3) · W5 · 0.5 TI
As a **quality coordinator**, I want each asset's breakdowns, downtime and history sheet, so that uptime can be shown.
Depends on VX-MNT-04. ADR VX-15. Gaps HOSL-G15.
- AC1 Given breakdown and restore timestamps, When the month closes, Then uptime % is computed by a pure function.
- AC2 [perm] Given a CONSUMER, When they read history, Then 403.
- AC3 [iso] Given tenant B's asset history, When tenant A exports it, Then 404.
- Tests: `VX-MNT-06:`.

#### VX-MNT-07 · Vendor directory, AMC contracts and work permits · P1 (3) · W5 · 1.5 TI
As a **facility manager**, I want vendors with AMC/CMC contracts, contract expiry reminders and work permits for
hazardous work, so that contractors are controlled.
Depends on VX-MNT-03. ADR VX-15. Gaps HOSL-G16, CLN-G16.
- AC1 Given a work permit for hot work, When issued, Then it has a validity window and closes only with a sign-off.
- AC2 [clock] Given an AMC expiring, When −60 days is reached, Then the facility manager is reminded.
- AC3 [perm] Given a vendor technician, When they edit their vendor's contract, Then 403.
- AC4 [iso] Given tenant B's vendor, When tenant A assigns it, Then 404 (vendor records are per tenant even when the
  vendor serves several).
- Tests: `VX-MNT-07:`.

#### VX-MNT-08 · Rechargeable damage raised to Receivables as a draft · P1 (1a) · W5 · 0.3 TI
As a **warden**, I want a ticket marked "rechargeable" to create a draft damage invoice for the accountant, so that
recovery is not forgotten and maintenance never posts money.
**§7:** BR-MNY-03 (Receivables posts; maintenance only emits an event). Depends on VX-MNT-01. ADR VX-15. Gaps HED-G13.
- AC1 Given a rechargeable ticket, When closed, Then `maintenance.ticket.recharge_requested.v1` is written to the outbox
  and Receivables creates a draft ad-hoc invoice (no number).
- AC2 Given the event delivered twice, When consumed, Then one draft exists.
- AC3 [perm] Given a technician, When they set the recharge amount, Then 403.
- AC4 [iso] Given an event for tenant B, When consumed, Then it opens tenant B's context only.
- Tests: `VX-MNT-08:`, `BR-MNY-03:`.

#### VX-MNT-09 · Housekeeping turnaround from coded HIS events · P2 (3) · W5 · 0.5 TI
As a **housekeeping supervisor**, I want a "bed vacated" code from the HIS to create a turnaround task, so that rooms are
ready faster, without patient data reaching PropSquare.
**§7:** proposed BR-SCP-01. Depends on VX-MNT-01, VX-INT-08. ADR VX-15, VX-16. Gaps HOSL-G20.
- AC1 Given a coded event, When consumed, Then a task with a location code and SLA is created; no text field exists.
- AC2 [perm] Given a CONSUMER, When they list housekeeping tasks, Then 403.
- AC3 [iso] Given an event for tenant B, When consumed, Then tenant A sees nothing.
- Tests: `VX-MNT-09:`, `BR-SCP-01:`.

#### VX-MNT-10 · Building-system meter and alarm ingestion · P2 (3) · W5 · 0.8 TI
As a **chief engineer**, I want energy meters, DG run-hours and chiller alarms ingested, so that alarms raise tickets and
readings feed utility billing.
Depends on VX-MNT-04. ADR VX-15, VX-16. Gaps HOSL-G18.
- AC1 Given an alarm event, When received with a known device code, Then a ticket is raised; unknown devices are
  rejected.
- AC2 [perm] Given a device token, When it calls any non-ingestion endpoint, Then 403.
- AC3 [iso] Given a device token of tenant A, When it posts tenant B's device code, Then 404.
- Tests: `VX-MNT-10:`.

---

<a id="cap-16c"></a>
## CAP-16c — Estate operations: visitors and passes

- **Goal.** Visitor and attendant passes, child-pickup authorisation and hostel gate passes, with short retention and
  **no link below building level** to any bed, ward or admission (R3-F08, R1-F25).
- **Wedges unlocked.** 3 (attendant passes), 4 (child pickup), 1a/1b/5 (gate pass, leave).
- **Wave.** W5 (R2 visitor management). **Owning context.** visitors (new; different actors, high write volume, short
  PII retention).
- **Dependencies.** D5; VX-CNS-04 retention; VX-PPL-03 custody flags.
- **ADR drafts.** VX-15, VX-16. **Size.** ≈ 1.65 TI.

#### VX-VIS-01 · Visitor passes with host by reference · P0 (4) · W5 · 0.4 TI
As a **security desk**, I want time-bound visitor passes linked to a host member or unit by id, so that visits are
recorded and expire.
Depends on D5. ADR VX-15. Gaps CLN-G15.
- AC1 Given a pass valid 10:00–12:00, When scanned at 12:05, Then it is refused.
- AC2 [clock] Given the visitor retention class (days), When the period passes, Then visitor contact fields are shredded.
- AC3 [perm] Given a CONSUMER host, When they create a pass for another unit, Then 404.
- AC4 [iso] Given tenant B's pass, When scanned at tenant A's gate, Then 404.
- Tests: `VX-VIS-01:`.

#### VX-VIS-02 · Attendant passes limited by an opaque admission token · P0 (3) · W5 · 0.4 TI
As a **hospital security supervisor**, I want the HIS to issue count-limited attendant pass tokens, so that attendants
enter without PropSquare knowing which patient or ward they visit.
**§7:** proposed BR-SCP-01. Depends on VX-VIS-01, VX-INT-08. ADR VX-15, VX-16. Gaps HOSL-G21. Threat T06.
- AC1 Given a token allowing 2 passes, When a third is requested, Then 422.
- AC2 Given any pass, When stored, Then it references the building only; there is no bed, ward or admission field.
- AC3 [conc] Given two desks issuing the last allowed pass at once, When both commit, Then one succeeds.
- AC4 [perm] Given a FRONT_DESK user, When they raise the count limit, Then 403.
- AC5 [iso] Given tenant B's token, When used at tenant A, Then 404.
- Tests: `VX-VIS-02:`, `BR-SCP-01:`.

#### VX-VIS-03 · Child pickup authorisation · P0 (4) · W5 · 0.35 TI
As a **school**, I want a list of persons authorised by the school to collect each child, so that children leave only
with an authorised adult.
**§7:** proposed BR-CHD-02. Depends on VX-VIS-01, VX-PPL-03. ADR VX-15. Gaps SCH-G22.
- AC1 Given an authorised list maintained by staff, When a person not on it presents, Then the desk sees "not authorised"
  and the guardians with `receives_notices` are notified.
- AC2 Given a custody restriction, When applied, Then the restricted guardian is removed from the pickup list at once.
- AC3 [perm] Given a guardian, When they add a person to the list themselves, Then the request waits for staff
  verification (no self-service authorisation).
- AC4 [iso] Given tenant B's child, When tenant A's desk checks it, Then 404.
- Tests: `VX-VIS-03:`, `BR-CHD-02:`.

#### VX-VIS-04 · Hostel gate pass, leave and night roll-call · P1 (1a) · W5 · 0.35 TI
As a **warden**, I want leave requests, gate passes and a night roll-call, so that I know who is out; for minors,
guardians are informed.
Depends on VX-VIS-01. ADR VX-15. Gaps HED-G16.
- AC1 Given an approved leave, When the resident exits, Then the gate pass is valid for the window only.
- AC2 [clock] Given roll-call at 22:00, When a resident without leave is absent at 22:30, Then the warden is alerted;
  for a minor, the guardian with `receives_notices` too.
- AC3 [perm] Given a resident, When they approve their own leave, Then 403.
- AC4 [iso] Given tenant B's resident, When tenant A records roll-call, Then 404.
- Tests: `VX-VIS-04:`.

#### VX-VIS-05 · Pay-and-park operator revenue import · P2 (3) · W5 · 0.15 TI
As a **hospital estate accountant**, I want the parking operator's monthly revenue report imported as a turnover
declaration, so that the revenue share is billed without PropSquare running parking tickets.
Depends on VX-RAT-01. ADR VX-12. Gaps HOSL-G22.
- AC1 Given an operator file, When imported with dry-run, Then totals become the operator's declaration for VX-RAT-01.
- AC2 [perm] Given a FRONT_DESK user, When they import, Then 403.
- AC3 [iso] Given a file naming tenant B's operator, When imported in tenant A, Then rejected.
- Tests: `VX-VIS-05:`.

---

<a id="cap-17"></a>
## CAP-17 — Portfolio and communications scale-out

- **Goal.** A group or region layer between tenant and property, cohort audiences, regional languages, accreditation
  and fee-regulation reports.
- **Wedges unlocked.** 3 (chains), 4 (circulars, State fee rules), 5 (NAAC-style reports).
- **Wave.** W6. **Owning contexts.** tenancy, communications, reporting (read models only).
- **Dependencies.** COM-14 and NFR-15 (R2); `rpt_*` views per context.
- **ADR draft.** VX-18 (region layer), VX-02 (cohort codes). **Size.** ≈ 1.75 TI.

#### VX-PRT-01 · Group or region layer · P1 (3) · W6 · 0.5 TI
As a **regional director of a hospital chain**, I want a region grouping my campuses and a region-scoped admin, so that
I see only my region side by side.
**§7:** BR-ACC-01. Depends on none. ADR VX-18. Gaps HOSL-G23.
- AC1 Given a region admin for "South", When they open the portfolio dashboard (RPT-02), Then only South properties
  appear.
- AC2 [perm] Given a region admin, When they open a North property by id, Then 404.
- AC3 [iso] Given tenant B's region id, When tenant A assigns a property to it, Then 404.
- Tests: `VX-PRT-01:`.

#### VX-PRT-02 · Cohort audiences for announcements · P1 (4) · W6 · 0.25 TI
As a **principal**, I want to send a circular to guardians of Grade 5 boarders on Route 3, so that only affected
families are messaged.
**§7:** BR-COM-01, BR-COM-05, proposed BR-CHD-03 (recipients are guardians, never dependents). Depends on VX-CAL-04.
ADR VX-02. Gaps SCH-G09.
- AC1 Given an audience by cohort codes, When resolved at send time, Then it expands to guardians with
  `receives_notices` and consent for the purpose.
- AC2 [perm] Given a FRONT_DESK user, When they send to a whole cohort, Then 403 unless granted.
- AC3 [iso] Given tenant B's cohort code, When used in tenant A, Then 404.
- Tests: `VX-PRT-02:`.

#### VX-PRT-03 · Regional-language templates and UI · P1 (4) · W6 · 0.4 TI
As a **guardian who reads Telugu**, I want circulars and receipts in my preferred language, so that I understand them.
**§7:** BR-COM-01. Depends on none. Gaps SCH-G21, HOSL-G26. Extends COM-14 and NFR-15 (R2).
- AC1 Given a template with Hindi and Telugu variants, When sent, Then the member's preferred language is used, else the
  property default; every merge field renders in each variant (contract test).
- AC2 [perm] Given an ACCOUNTANT, When they edit templates, Then 403.
- AC3 [iso] Given tenant B's template, When tenant A previews it, Then 404.
- Tests: `VX-PRT-03:`.

#### VX-PRT-04 · Occupancy and accreditation reports · P2 (5) · W6 · 0.3 TI
As an **IQAC coordinator**, I want bed occupancy, facility utilisation and maintenance spend reports, so that
accreditation data comes from records.
Depends on none. ADR VX-18. Gaps HED-G24.
- AC1 Given `rpt_*` views from registry, residency, bookings and receivables, When the report runs, Then it reads only
  those views on the replica, never base tables.
- AC2 [perm] Given a CONSUMER, When they open the report, Then 403.
- AC3 [iso] Given tenant B's property, When tenant A runs the report on it, Then 404.
- Tests: `VX-PRT-04:`.

#### VX-PRT-05 · Fee-regulation profiles and reports per State · P1 (4) · W6 · 0.3 TI
As a **school in a regulated State**, I want a published fee structure, an allowed-heads list and a year-on-year
increase report per head against the cap, so that I can show compliance to the fee regulator.
Depends on VX-CAL-02. Gaps SCH-G24.
- AC1 Given a State profile with a whitelist of heads, When a non-listed head is added to a plan, Then a warning (or 422
  if the property chooses `enforce`).
- AC2 Given two academic years, When the report runs, Then it shows the % increase per head, computed in integer
  basis points.
- AC3 [perm] Given a FRONT_DESK user, When they edit the State profile, Then 403.
- AC4 [iso] Given tenant B's profile, When tenant A reads it, Then 404.
- Tests: `VX-PRT-05:`.

---

<a id="cap-18"></a>
## CAP-18 — Non-functional envelope

- **Goal.** Prove 30,000 persons per property, 99.9% without a fixed window before any FM sale, plan meters for beds
  and students, and (only if the commercial floor is rejected) self-serve onboarding.
- **Wedges unlocked.** 5 (scale), 3 (FM 24x7), 4 (student meter), 1a/MOB (self-serve).
- **Wave.** W6. **Owning contexts.** platform, infra, tenancy, receivables (run paging).
- **Dependencies.** Staging and production metrics (PI-13); R2 99.9% measured for one quarter; Q-02 pricing.
- **ADR draft.** VX-18. **Size.** ≈ 2.9 TI (mostly infra and performance).

#### VX-SCL-01 · 30,000-person scale seed and k6 profile · P0 (5) · W6 · 0.8 TI
As a **platform engineer**, I want a "Meadows University" seed (30,000 members, 12,000 beds, 4 entities) and k6 profiles,
so that scale claims are measured before any university sale.
**§7:** BR-BIL-01, BR-MNY-05 (no duplicates, no gaps at scale). Depends on staging metrics. ADR VX-18. Gaps HED-G22.
- AC1 Given the seed, When a 30,000-account run executes, Then it completes under 45 minutes, resumes after a kill with
  no duplicates, and every series is gapless (E2E-V14).
- AC2 Given a 30,000-recipient announcement, When the worker is killed mid fan-out, Then it resumes with no duplicates.
- AC3 [conc] Given 2,000 concurrent payers for 30 minutes, When measured, Then p95 meets NFR-01.
- AC4 [perm] Given the perf harness, When it runs, Then it uses seeded users per role, never platform-admin shortcuts.
- AC5 [iso] Given the scale seed plus a second tenant, When the isolation suite runs at scale, Then no cross-tenant row.
- Tests: `VX-SCL-01:`, `E2E-V14`.

#### VX-SCL-02 · Run snapshot paging, RLS plans, per-route series parallelism · P0 (5) · W6 · 0.6 TI
As a **platform engineer**, I want run snapshots to page beyond 500 ids and RLS query plans captured at 30k × N
properties, so that runs do not degrade.
**§7:** BR-MNY-05. Depends on VX-SCL-01, VX-RCV-06. ADR VX-18. Gaps HED-G22.
- AC1 Given 30,000 accounts, When a snapshot is taken, Then it pages through published queries in batches (no N+1).
- AC2 Given captured plans, When a repository query lacks an explicit `property_id` predicate, Then the plan check fails.
- AC3 [conc] Given two routes posting at once, When measured, Then their series locks do not serialise each other.
- AC4 [perm] Given the plan capture job, When run, Then it uses `ps_readonly`.
- AC5 [iso] Given RLS plans, When captured, Then policies still fail closed without `app.tenant_id`.
- Tests: `VX-SCL-02:`, `BR-MNY-05:`.

#### VX-SCL-03 · 99.9% availability without a fixed maintenance window · P0 (3) · W6 · 0.8 TI
As a **hospital FM buyer**, I want 24x7 service with zero-downtime deploys, measured, so that FM can be sold honestly.
Depends on R2 99.9% measured for one quarter and an on-call rotation. ADR VX-18. Gaps HOSL-G25. Extends NFR-04.
- AC1 Given a quarter of production measurements, When reviewed, Then availability ≥ 99.9% with no planned window.
- AC2 Given a deploy with a migration, When rolled out, Then no request fails (expand/contract, health-gated rollout).
- AC3 [perm] Given the FM sales checklist, When SLO evidence is missing, Then sales of FM are blocked (business gate).
- AC4 [iso] Given a failover drill, When run, Then RLS context and tenant isolation hold after failover.
- Tests: `VX-SCL-03:`.

#### VX-SCL-04 · Plan-limit meters for students and billable accounts · P1 (4) · W6 · 0.2 TI
As a **CFO**, I want plans metered by active students or billable accounts where Q-02 chooses that, so that school
pricing matches value. Until then the `members` meter applies.
Depends on Q-02, VX-TPL-03. ADR VX-18. Gaps A:H24.
- AC1 Given a plan with `billableAccounts = 1,000`, When the 1,001st account is created, Then 422 `PLAN_LIMIT_REACHED`.
- AC2 Given non-billable inventory (patient beds), When counted, Then it is excluded.
- AC3 [perm] Given a TENANT_ADMIN, When they change plan limits, Then 403 (platform admin).
- AC4 [iso] Given tenant B's usage, When tenant A reads usage, Then only its own.
- Tests: `VX-SCL-04:`.

#### VX-SCL-05 · Self-serve small-tenant onboarding wizard · P2 (1a) · W6 · 0.5 TI
As a **small PG operator**, I want to sign up and configure a property from a template in minutes, so that onboarding
does not need a field visit. Built only if the commercial floor (D15) is rejected.
Depends on ORG-09 (R1), D15. ADR VX-18. Gaps CLN-G20.
- AC1 Given the wizard, When completed, Then a tenant, a property from a template and a collecting-entity draft exist;
  gateway credentials are entered by the operator into the write-only form.
- AC2 [perm] Given a trial tenant, When it posts invoices before KYC of its collecting entity, Then 422.
- AC3 [iso] Given two trial tenants created at once, When the isolation suite runs, Then neither sees the other.
- Tests: `VX-SCL-05:`.

---

## Appendix A — BRD §7 rules touched (summary)

| Rule | Stories | Nature |
|---|---|---|
| BR-MNY-02 | TAX-01/03/04, ADJ-02/03, PYR-02, RAT-01..04, CAL-02, DEP-06 | Unchanged; new line kinds (IGST, discount, shares) must obey it |
| BR-MNY-03 | ADJ-01/04, DEP-02/03, TAX-04, MNT-08 | Unchanged; corrections stay reversals and documents |
| BR-MNY-04 | RCV-02/07, ADJ-01/04, DEP-01..03, TAX-05, PYR-01/02/04/06, LSE-03, INT-06 | Extended: deposit liability and TDS receivable are separate ledgered balances (amendment A-5) |
| BR-MNY-05 | RCV-05/06, TAX-02, ADJ-01, DEP-03, PYR-03, CAL-01, SCL-01/02 | Unchanged rule; new series kinds (credit note, refund, bill of supply); FY from the posting day (A-6) |
| BR-MNY-06 | RCV-05, CAL-01 | Clarified (A-6) |
| BR-BIL-01 | RCV-04, CAL-02/03, LSE-02, RAT-01/02, SCL-01 | **Kept literally** (one invoice per account, plan, period) |
| BR-BIL-02 | RCV-04, TPL-03, ADJ-03, RAT-03, CAL-03/04 | **Amended** (A-1): resolution per billing schedule; cohort level |
| BR-BIL-03, 05, 06, 07, 08 | RAT-03, LSE-02, RCV-02, DEP-01, ADJ-02, CAL-01/02/05, ADJ-01 | Unchanged |
| BR-PAY-01, 02 | RCV-06, DEP-04, PYR-03/07 | Unchanged; idempotency key moves to the payment group (A-4 via OQ-102) |
| BR-PAY-04, 08, 09 | TAX-05, PYR-03/04/05, DEP-01/05 | BR-PAY-08 **kept literally** by the grouped-order design |
| BR-PAY-10 (new) | DEP-03/04/05 | **New**: payout truth (A-7) |
| BR-BKG-01..08 | BKG-01..07, BKG-10 | Unchanged; night ranges and series obey them |
| BR-COM-01, 02, 05 | CNS-03, CMP-02, LSE-04, PRT-02/03 | BR-COM-01 gains a consent check (A-9) |
| BR-ACC-01 | IAM-01..05, PPL-03, CNS-05, INT-01, MNT-03, PRT-01 | Unchanged; scope and custom roles evaluated in use cases |
| BR-ACC-02 | PPL-02/03/05/06, PYR-01/02, CAL-06 | **Amended** (A-3): payer/guardian relationship with financial visibility |
| BR-ACC-04 | CNS-04 | Unchanged; retention shreds, never deletes finance |
| BR-RWA-01..03 | RCV-01/06, TAX-02 | **Amended** (A-2): per collection route |
| BR-PRK-01, 06 | TPL-03 (regression), ALC-02/05 | Unchanged; BR-ALC-01 copies the BR-PRK-06 pattern |
| BR-SCP-01 (new) | INT-04/08, MNT-09, VIS-02 | **New**: boundary principle (A-8) |
| BR-CHD-01..05 (new) | TPL-13, CNS-02/03, PPL-05, VIS-03, PRT-02 | **New**: children's data (A-10) |
| BR-ALC-01, 02 (new) | ALC-02/04/05 | **New**: allotment reproducibility and arbitration |

Amendment numbers refer to [brd-amendment-draft.md](brd-amendment-draft.md) §4. Owner rulings that change as well:
OQ-63 (superseded), OQ-72 (re-scoped per schedule), OQ-102 (amended for grouped orders).

## Appendix B — E2E journeys per story

| Journey | Stories exercised |
|---|---|
| E2E-V01 hostel onboarding | TPL-03/04/07, PPL-02/04, CNS-01/06 |
| E2E-V02 hostel month and exit | TAX-02/04, DEP-01..05 |
| E2E-V03 MOB chamber series and TDS | BKG-01/06, TAX-03/05, RCV-03, TPL-09 |
| E2E-V04 hospital multi-entity | RCV-01..06, RAT-01, TPL-10 |
| E2E-V05 guest-house nights | BKG-02/03 |
| E2E-V06 school term | CAL-01..03, PYR-03, ADJ-02/03, TPL-11 |
| E2E-V07 separated parents | PPL-02/03, PYR-02 |
| E2E-V08 child lifecycle | CNS-02/03, PPL-05/08 |
| E2E-V09 hostel allotment | ALC-01..05 |
| E2E-V10 ERP integration | INT-01..04 |
| E2E-V11 SSO and SCIM | IAM-03/04 |
| E2E-V12 vendor technician in two tenants | IAM-05, MNT-03 |
| E2E-V13 compliance reminders | CMP-01..03 |
| E2E-V14 university scale | SCL-01/02 |
| E2E-V15 sponsor payer | PYR-04/05, INT-01 |
