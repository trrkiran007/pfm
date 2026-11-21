# ADR-0009: Hosting on Akamai Cloud (Linode) Mumbai with LKE

- Status: Accepted (conditional on the pre-I0 verification gate below)
- Date: 2026-11-21

## Context

All production data must stay in an India region (NFR-11). The BRD recommends Akamai Cloud in
Mumbai with managed PostgreSQL, managed Kubernetes or containers, and object storage, and notes
that Redis must be self-run. The owner has accepted Akamai Mumbai as the baseline (Q-10). The
design depends on specific PostgreSQL capabilities, so they must be proven before I0 builds on
them.

## Decision

- Region: Akamai Cloud (Linode) Mumbai.
- Compute: LKE managed Kubernetes. Workloads: `api`, `worker`, `web`, Redis, PgBouncer.
- Database: Akamai managed PostgreSQL 16 with a read replica for reporting.
- Object storage: Akamai S3-compatible storage for PDFs, photos, imports and exports, accessed
  only through signed URLs.
- Redis: self-run on LKE with persistence; treated as recoverable (ADR-0006).
- Infrastructure as code: Terraform for cloud resources, Helm for workloads, GitHub Actions for
  CI/CD. Zero-downtime rolling deploys; migrations run as a separate job before rollout.
- Environments: local (Docker Compose), staging, production.
- Everything is containerised and provider-neutral so a move to AWS Mumbai is a migration, not a
  rewrite.

Pre-I0 verification gate (all must pass on the actual managed service, evidence recorded in
`docs/OPEN_QUESTIONS.md`):

1. `btree_gist` extension available (BR-BKG-01).
2. Point-in-time recovery meeting a 15-minute recovery point (NFR-05).
3. Read replica available in the same region.

Further checks tracked with the gate (PI-04 onward in `docs/OPEN_QUESTIONS.md`): role model for
RLS (non-owner runtime role, bypass role), backup retention of 35 days, connection pooling in
transaction mode, private networking between LKE and the database, object-storage encryption and
signed URLs, a secrets vault, and monthly cost against NFR-20.

Fallback: if any of the three gate items fails, or a pilot customer's procurement requires
specific compliance certifications, the platform is deployed on AWS Mumbai (ap-south-1) instead,
using the same containers, Helm charts and Terraform module structure. The switch is recorded as a
superseding ADR.

## Consequences

- Positive: lower cost than hyperscalers at MVP volume; managed database removes backup, failover
  and patching from the team.
- Negative: fewer managed services. Redis, and possibly the secrets vault and key management, are
  the team's responsibility.
- Negative: Kubernetes adds operational surface for a three-deployable system; accepted for
  portability and zero-downtime deploys.
- Risk: the gate fails late. Mitigated by running it before I0 infrastructure work starts.

## Alternatives considered

- AWS Mumbai from the start: kept as the fallback; higher cost, more managed services.
- Plain containers on VMs: rejected; weaker rollout, scaling and portability story.
- Self-managed VPS (for example Hostinger): rejected by the BRD for the product.
- GCP or Azure India: no advantage identified over the fallback.

## Related requirements

Section 10 "Hosting and domains"; NFR-03, NFR-04, NFR-05, NFR-06, NFR-11, NFR-18, NFR-19, NFR-20;
Q-10; A-05; I0 exit criteria.

## Addendum A (2026-11-21, owner rulings R-M and R-O)

- **Gate timing (R-O):** the verification gate no longer precedes local I0 work. I0 is built and
  tested on Docker Compose (PostgreSQL 16 with `btree_gist`, the four database roles, Redis,
  MinIO). PI-01 to PI-14 in `docs/OPEN_QUESTIONS.md` are the staging deployment gate and must pass
  before I0 staging sign-off. The AWS Mumbai fallback rule is unchanged.
- **Budget (R-M):** the read replica is deferred to I8; until then the reporting context reads the
  primary through the `rpt_*` views as `ps_readonly`. Staging shares node resources. PI-03 is
  required by I8, not by the first staging deployment.
