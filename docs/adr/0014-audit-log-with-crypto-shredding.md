# ADR-0014: Audit log with crypto-shredding of personal data

- Status: Accepted
- Date: 2026-11-22
- Origin: owner ruling R-I on OQ-16

## Context

ADM-01 requires an append-only audit of every write, login, permission change, export and financial
event with before and after values, retained 8 years (NFR-12). ADM-08 and the DPDP Act require that
a member's personal data can be erased on request. The audit log must not be edited to erase.

## Decision

- Schema `audit`, table `audit_log` partitioned by month on `occurred_at`, primary key
  `(id, occurred_at)`, plus a default partition so no insert can fail. `audit.ensure_partitions(n)`
  (SECURITY DEFINER, owned by `ps_migrator`) creates the next `n` months; the worker runs it daily.
- Append-only: `ps_app` has `SELECT, INSERT` only; a trigger rejects `UPDATE` and `DELETE` for every
  role. Retention is by detaching and dropping whole partitions (a DDL job, never row deletes).
- Columns: id, tenant_id (null for platform-level events), property_id, actor_user_id, actor_kind
  (`user` | `system` | `platform_admin`), action (`<context>.<entity>.<verb>`), entity_type,
  entity_id, request_id, ip, user_agent, before, after, pii_subject_id, occurred_at.
- **PII side-car:** the caller names the personal-data fields (`entry.pii = { subjectId, fields }`).
  In before/after those values are replaced by `{"$pii": <index>}`; the values are encrypted with
  AES-256-GCM under the subject's data key into `audit.audit_pii(audit_id, occurred_at, idx,
  ciphertext)`. The data key is random per subject and stored only wrapped by the KEK
  (`audit.pii_subject_key`), with the KEK from the vault (`AUDIT_KEK`).
- **Erasure:** destroy the subject's wrapped key (`wrapped_dek = NULL`, `shredded_at = now()`).
  Ciphertext becomes unreadable; audit rows are untouched. Reads show `[erased]`.
- Recording happens in the same transaction as the change (ADR-0002). Denied access attempts
  (BR-ACC-01) are recorded in their own short transaction because the request itself fails.

## Consequences

- Immutability and erasure are both satisfied without exceptions to the append-only rule.
- Audit search over PII values is not possible (only over ids, actions, entities, dates) — acceptable
  for ADM-02.
- KEK loss makes all audit PII unreadable; the KEK is backed up with the vault and rotated by
  re-wrapping DEKs (`kek_version`).

## Alternatives considered

- Deleting or redacting audit rows on erasure: rejected; breaks immutability.
- No PII in audit at all: rejected; before/after values of member and user records are required.
- Encryption per row with a global key: rejected; cannot erase one person.

## Related requirements

ADM-01, ADM-02, ADM-08, NFR-10, NFR-12, OQ-16, Q-08, Q-09.

## Addendum A (2026-11-22, I1 review M9)

- **Subjects without a user id:** personal data of someone known only by an identifier (an
  invitee) is encrypted under a deterministic subject id derived as HMAC(pepper, identifier). Erasing
  a person (ADM-08) shreds their user id AND the subject ids derived from their email and mobile.
- **KEK rotation:** migration 0008 lets a present key be re-wrapped when `kek_version` increases;
  shredded keys can never return.
- Tenant records classify `billingContact`, `supportEmail`, `supportPhone` and `legalAddress` as
  personal data.
