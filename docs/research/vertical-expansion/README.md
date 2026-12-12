# Vertical expansion study — Healthcare and Education

2026-12-13 · research only · **descriptive, non-binding**

**Question:** Can the existing PropSquare design support hospitals (large multi-speciality to doctor's offices)
and educational institutions (pre-school to university, coaching and student housing)? What would it take?

**Answer:** Yes for the **estate, housing and money** side; never for **clinical or academic** operations, which we
integrate with. About 82% of the gaps extend existing contexts; the rest is a new estate-operations product line.
The recommended first offer is **adults' housing** (PG and co-living, worker dormitories). That offer is about 5–7
team-iterations after MVP launch. **No build and no customer commitments before MVP launch**, and not before
launch gates LG-01, LG-04 and LG-05 close.

Nothing in this folder is a requirement, ruling or ADR. Nothing here may be cited as one until the owner
approves a BRD revision (CLAUDE.md non-negotiable 1). Legal and tax statements need counsel and CA confirmation.

## Reading order

| For | Read |
|---|---|
| Owner, executives | [01 §1 Executive summary](01-consolidated-report.md#1-executive-summary) → [01 §12 Decisions](01-consolidated-report.md#12-decisions-the-business-must-make) → [03 Review disposition](03-cross-functional-review.md) |
| Product and sales | 01 §5, §9 → [artifacts/discovery-pilot-and-economics.md](artifacts/discovery-pilot-and-economics.md) → [artifacts/brd-amendment-draft.md](artifacts/brd-amendment-draft.md) |
| Architects and engineers | 01 §6, §7, §10, §11 → [reviews/R2-architecture.md](reviews/R2-architecture.md) → [artifacts/adr-drafts/](artifacts/adr-drafts/README.md), [schema-deltas](artifacts/schema-deltas.md), [context-map](artifacts/context-map.md) |
| Security, DPO, QA, SRE | [artifacts/security-privacy-model.md](artifacts/security-privacy-model.md) → [artifacts/test-strategy.md](artifacts/test-strategy.md) → [reviews/R3](reviews/R3-security-delivery-qa.md) |
| Delivery planning | [artifacts/epics-and-stories.md](artifacts/epics-and-stories.md), [artifacts/backlog.csv](artifacts/backlog.csv), [artifacts/risk-register.md](artifacts/risk-register.md) |
| Owner triage now | [artifacts/open-question-candidates.md](artifacts/open-question-candidates.md): OQC-01 (`hasUnits` read from the live template) is a possible **MVP** defect |

## Contents

| Path | What it is |
|---|---|
| [01-consolidated-report.md](01-consolidated-report.md) | Aggregated findings, verdicts, themes, roadmap and decisions (revised after review) |
| [02-capability-gap-matrix.md](02-capability-gap-matrix.md) / [.csv](02-capability-gap-matrix.csv) | 101 gaps → 18 capability themes × 4 verticals |
| [03-cross-functional-review.md](03-cross-functional-review.md) | Disposition of 68 review findings |
| [tracks/](tracks/) | A platform baseline · B large hospitals · C clinics, small hospitals and MOBs · D schools · E higher education and student housing |
| [reviews/](reviews/) | R1 business, product, GTM, finance and compliance · R2 architecture · R3 security, delivery, QA and operations |
| [artifacts/](artifacts/README.md) | Developer-ready drafts for when the business says Go |

## How this was produced

1. **Research tracks.** Five tracks (A–E) ran in parallel. Each checked its claims against code, migrations and
   the BRD, and cited public sources for regulation and market facts.
2. **Aggregation.** The tracks were aggregated into one capability-theme model.
3. **Review.** Three independent boards reviewed the result: business/product/compliance, architecture, and
   security/delivery/QA. Every finding was dispositioned and applied.
4. **Artifacts.** The developer-ready artifacts were written from the accepted positions.
