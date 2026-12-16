# VX-02: Vocabulary registries and extensible contracts

- Status: **Proposed. Research draft, not binding.** Not in `docs/adr/`. It gets an ADR number only after the BRD
  revision and owner approval.
- Date: 2026-12-13
- Origin: R2 §6 row 2, §4 design (g); R2-F10, R2-F14; R3-F03; 03 C3, C8
- Themes: CAP-01 (vocabularies), and through the flags CAP-12, CAP-13 and the hostel prerequisites (R2-F09)
- Wave: **W1**, after the BRD revision. W0 carries only design hygiene, with no code: the I7 slice 7 announcement
  audiences and the I8 `rpt_*` views expose vocabularies as text codes plus ids, with no new closed response enums.
- Requires: a BRD revision (non-negotiable 1). Optional owner decision OQC-03: open response enums before external
  API consumers exist (R3-F03). That is offered as an option, not a recommendation.
- Depends on: VX-01. Depended on by: VX-03 (relationship kinds), VX-13 (draw-eligible units), VX-14 (inventory mode),
  and the hostel and hospital templates.

## Context

Every behaviour-bearing vocabulary is a closed list, enforced three to five times (Track A §2):

| Vocabulary | DB | Domain | Contract |
|---|---|---|---|
| Template release / availability | `0004_tenancy.sql:22` `release IN ('MVP','R1')`. No CHECK on `property.type` (`:73`) | `template.ts:10-20` `TemplateCodes`, `MvpTemplateCodes`; gate at `property.ts:67` | request `resources.ts:290` closed `z.enum`. Responses are already open strings (`:101`, `:273`) |
| Node kind | `0009_property_registry.sql:38` | `structure.ts:7-16,204-206` (basement = parking only) | registry contract |
| Unit kind | `0009_property_registry.sql:58` (`flat`, `parking`, `other`) | `units.ts:5`; draw serves `flat` only (`registry-service.ts:1610`) | `registry.ts:28` |
| Occupancy kind | `0011_residency.sql:43` and `:53` (`family` never primary) | `residency/src/occupancy.ts:5` **and** `bookings/src/amenity.ts:7,12` | `residency.ts:14`, `registry.ts:170`, `bookings-docs.ts:35` |

Two further problems:

- Bookings hard-codes residency's vocabulary (`packages/domain/bookings/src/amenity.ts:7,12`), so a new occupancy kind
  needs two context releases in lockstep (R2-F10). That is distributed-monolith coupling.
- H1 cost less than the report claimed. Responses are open strings and a request widening is non-breaking under oasdiff,
  so the real gate is `MvpTemplateCodes` plus the `release` CHECK (R2-F14, 03 C8).

## Decision drivers

- Non-negotiable 12: a new vertical is a template plus data, never a code branch per organisation type.
- §8 oasdiff gate: never break generated clients. A new value in a **response** enum is breaking.
- §5: a context never interprets another context's vocabulary.
- §6: forward-only, backward-compatible migrations (expand → migrate → contract).

## Options considered

| Option | Pros | Cons |
|---|---|---|
| A. Open text columns, no list | Cheapest | Loses DB integrity. Behaviour would hang on string compares |
| B. Tenant-defined rows | Maximum flexibility | Tenants could invent kinds that carry behaviour. Isolation and test surface explode. Code would branch on tenant data |
| **C. Platform-curated lookup table per owning schema, with capability flags** | DB integrity through an FK. Behaviour hangs on flags. New kinds are migration rows | One migration per new kind. Flags must be designed carefully |

## Proposed decision

Option C.

1. **Lookup tables live in the owning schema and are platform-curated.** `ps_app` has SELECT only; rows are seeded by
   migration. Initial tables and flags:
   - `property_registry.unit_kind`: `draw_eligible`, `is_parking`, `billable`, `container`. Seed `flat`, `parking`,
     `other`, `bed`.
   - `property_registry.node_kind`: `parking_only`.
   - `residency.occupancy_kind`: `can_be_primary`, `exclusive_per_unit`.
   - `residency.relationship_kind`: see VX-03.
   - `tenancy`: the `release` CHECK is replaced by a lookup, or widened, and `property_template.available boolean`
     retires the `MvpTemplateCodes` code gate.
2. **Code branches on flags, never on codes.** A lint rule bans literal vocabulary comparisons outside tenancy
   provisioning and seed files. The existing rules map like this: basement holds parking only → `node_kind.parking_only`;
   the draw serves `flat` → `unit_kind.draw_eligible`; parking never billed alone → `unit_kind.is_parking`; `family`
   never primary → `occupancy_kind.can_be_primary`.
3. **Tenant-facing names stay in terminology and unit-type names.** Codes never appear in the UI.
4. **Bookings treats occupancy kinds as opaque codes.** It validates amenity eligibility codes through a new residency
   published query `OccupancyKinds()`, and the eligibility check calls the existing `bookingEligibility` query. The
   `OccupancyType` union is removed from the bookings domain.
5. **Contracts.** Never add a value to an existing **response** enum. Add a companion `…Code: string` field. The legacy
   enum field maps unknown values to `other` and is marked deprecated. Requests widen freely. An event that changes
   shape is published as `.v2` alongside `.v1` for one release (CLAUDE.md §9, ADR-0005).
6. **Plan limits count billable units** (`unit_kind.billable`), so beds in a container room are not double-counted
   (R2-F09). This changes the `units` limit semantics and needs a Q-02 note.

## Consequences

- Positive: a hostel `bed`, a hospital `chamber` or `outlet`, or a `resident_student` occupancy is a seeded row plus
  flags. Bookings and residency release independently.
- Negative: deprecated enum fields remain in responses until a `/v2`. One more lint rule. The flag set needs
  architect review each time a kind is added.
- Risk: flags that are too fine-grained become a hidden rule language. Keep each flag tied to one existing rule.

## Migration and transition plan

One file per schema (see [../schema-deltas.md](../schema-deltas.md), T1, R1, R2, S3).

| Release | Step |
|---|---|
| N (expand) | Create each lookup table seeded with the current values plus flags. Add FK `NOT VALID` on `unit_type.kind`, `structure_node.kind` and `occupancy.type`. Add companion `…Code` response fields. Bookings reads the residency query, with the enum path still present |
| N (migrate) | `VALIDATE CONSTRAINT` (existing rows already satisfy it). Code switches to flags behind no flag: behaviour must be identical. A test compares old and new decisions on the seed |
| N+1 (contract) | Drop CHECKs `0009:38`, `0009:58`, `0011:43`, `0011:53` and the domain unions. New kinds (`bed` …) become insertable only after this release |

## Test obligations

Placeholder ids (`CAP-01.n`) until BRD ids exist.

- `CAP-01.1: unit_kind flags reproduce today's draw, parking and billing decisions on the seed` (unit and integration).
- `CAP-01.2: an unknown kind code round-trips through a response as …Code and maps the legacy enum to other` (contract,
  oasdiff green).
- `CAP-01.3: ps_app cannot insert or update a lookup row` (grants).
- `CAP-01.4: bookings accepts a new occupancy kind without a bookings release` (integration with a seeded extra kind).
- `CAP-01.5: plan unit limit counts billable units only`.
- Lint: a literal comparison against a vocabulary code outside provisioning fails CI.
- Isolation: lookup tables are platform rows (no `tenant_id`). Isolation tests assert they hold no tenant data, and
  the OQ-344 `pg_namespace` suite still covers every schema.

## Open questions and rulings needed

- OQC-03 (owner, optional): make the response enums for template code, unit kind and occupancy kind open strings
  **now**, before external consumers exist. That is one breaking change instead of a later `/v2`.
- Are terminology keys and notification types also data? Out of scope here. They stay code lists (Track A H21, H22).
- Does the `units` plan limit change meaning? Decide with Q-02.

## Links

- R2 §4 (g), R2-F10, F14: [../../reviews/R2-architecture.md](../../reviews/R2-architecture.md)
- R3-F03: [../../reviews/R3-security-delivery-qa.md](../../reviews/R3-security-delivery-qa.md)
- Binding: [ADR-0005](../../../../adr/0005-inter-context-communication.md), [ADR-0002](../../../../adr/0002-bounded-contexts-and-schema-per-context.md)
