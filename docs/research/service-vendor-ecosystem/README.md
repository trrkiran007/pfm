# Service-vendor ecosystem study

2026-12-13 · branch `i7-communications` · research only, descriptive and non-binding.

**Question.** How should PropSquare support the vendors and service providers, required or optional, that
residents, members, lessees, students, staff, managers, associations and institutions rely on? The scope runs from
ISPs, TV, gas, milk, flowers, laundry, couriers, car cleaners and domestic help, through handymen, painters,
technicians, packers and movers, tutors and food vendors, to security agencies, AMC contractors and
vertical-specific suppliers.

**Answer in one line.** Directory and facilitation, never merchant of record. PropSquare owns the **property's side**
of each vendor relationship:

- who the vendor is and whether it is compliant;
- who may enter, and when;
- what permission or deposit the property needs;
- what the property bills the vendor, or bills residents for its own services;
- what the property buys (recorded and exported, never paid by PropSquare).

It never takes orders, handles vendor money or earns from resident–vendor transactions.

This study builds on the [vertical-expansion study](../vertical-expansion/README.md).

## Reading order

1. [01-consolidated-report.md](01-consolidated-report.md) (revision 2). Read §1, §3 posture, §12 roadmap and §14
   decisions first.
2. [03-cross-functional-review.md](03-cross-functional-review.md): how the 73 review findings changed the report.
3. [02-capability-gap-matrix.md](02-capability-gap-matrix.md) / [CSV](02-capability-gap-matrix.csv): 144 gaps mapped
   to 18 capability themes and 7 tracks.
4. [artifacts/](artifacts/README.md): ADR drafts, schema, events and API, stories and backlog, BRD amendment draft,
   catalogue YAML, security, tests, risks, open questions, discovery.

## Contents

| Folder | Files |
|---|---|
| [tracks/](tracks/) | [A platform baseline](tracks/A-platform-baseline.md) · [B daily living and doorstep](tracks/B-daily-living-doorstep.md) · [C utilities, connectivity, energy](tracks/C-utilities-connectivity-energy.md) · [D home repair and on-demand](tracks/D-home-repair-on-demand.md) · [E food, education, lifestyle](tracks/E-food-education-lifestyle.md) · [F facility B2B and vertical vendors](tracks/F-facility-b2b-and-vertical-vendors.md) · [G regulation, money, trust](tracks/G-regulation-money-trust.md) |
| [reviews/](reviews/) | [R1 business, product, compliance](reviews/R1-business-product-compliance.md) · [R2 architecture](reviews/R2-architecture.md) · [R3 security, delivery, QA](reviews/R3-security-delivery-qa.md) |
| [artifacts/](artifacts/README.md) | 12 artifacts plus 12 ADR drafts |

## Status and caveats

- Nothing here is in scope until the BRD is amended. BRD v0.0.2 puts the home-services marketplace out of scope, the
  vendor directory and visitor management in R2, and vendor contracts in R3.
- Legal and tax points are marked primary, secondary or recollection in the tracks. All need counsel and CA
  confirmation (OQC-V, bundled with LG-01/04/05).
- Market facts are mostly vendor-reported and directional.
- No binding document was changed: BRD, `docs/adr/`, `docs/OPEN_QUESTIONS.md` and `CLAUDE.md` are untouched.
