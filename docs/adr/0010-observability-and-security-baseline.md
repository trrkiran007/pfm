# ADR-0010: Observability and security baseline

- Status: Accepted
- Date: 2026-11-21

## Context

NFR-13 requires structured logs with tenant and request ids, metrics, traces, error tracking,
uptime checks and alerts on payment and notification failure rates. NFR-06/07/09 set OWASP ASVS
Level 2, Argon2id, rate limiting and a minimal PCI scope. The platform handles personal data under
India's DPDP Act (NFR-10) and other people's money.

## Decision

Observability

- Logs: pino, structured JSON, one line per event, always with `tenantId`, `propertyId`,
  `requestId`, `traceId`. No PII: no names, mobiles, emails, addresses, OTPs, tokens, instrument
  details or message bodies. Records are referred to by id.
- Traces and metrics: OpenTelemetry. Trace context flows from HTTP request to outbox event to job.
- Errors: Sentry with PII scrubbing; tenant and property as tags, never user identity fields.
- Required alerts: payment failure rate, webhook signature failures, notification failure rate,
  outbox lag, dead-letter growth, reconciliation mismatch, number-series gap, cross-tenant access
  attempts.
- The audit log is a business record (ADR-0002), not a log stream; it is not subject to log
  retention and is never used for debugging output.

Authentication and sessions

- Own auth module: mobile + OTP, or email + password (IAM-01). Argon2id for passwords.
- Short-lived JWT access token; rotating refresh token with reuse detection (a reused refresh
  token revokes the whole session family). Tokens are sent in the `Authorization` header; nothing
  depends on browser cookies (API-02). Device registration, device list, per-device sign-out.
- OTP: 5-minute expiry, 5 attempts, 5 requests per hour per identifier (BR-ACC-03). Lockout after
  repeated failures (NFR-07). Deactivation revokes sessions at once (IAM-09).

Authorisation and isolation

- Checked in the application layer on every request for the tenant and property of the target
  record (BR-ACC-01), plus RLS (ADR-0004). Other tenants' records return 404 and the attempt is
  audited.
- Platform admins reach tenant data only through a time-boxed, audited support session (ADM-06).

Payments

- Hosted checkout only; no card or bank credentials touch our servers (BR-PAY-09, NFR-09).
- Gateway credentials are envelope-encrypted per collecting entity, write-only through the API,
  never logged, never returned.
- Webhook URL identifies the credential: `/webhooks/payments/razorpay/{credentialId}`. The
  signature is verified with the credential that owned the order before any processing.

Platform

- Rate limits on auth, OTP, payment and public verification endpoints.
- Secrets only in the vault; none in the repository, images, logs or CI output. TLS 1.2+
  everywhere; encryption at rest.
- CI: dependency scan, static analysis, OWASP ZAP baseline; no high or critical findings at
  release. Sequential document numbers are never identifiers (ADR-0008).

## Consequences

- Positive: incidents can be traced per tenant and request without exposing personal data;
  security controls are testable and listed.
- Negative: no-PII logging makes some support investigations slower; support uses ids and the
  audited support session.
- Negative: reuse detection can sign out a legitimate user after a network retry race; clients
  must serialise refresh calls.
- Negative: third-party telemetry (Sentry) needs a residency and scrubbing review (OQ-17).

## Addendum (2026-12-16, I7 exit fix pass; owner rulings R67, R68)

- **Invitation issuance limit (R68, security review S-M1).** Every invitation link issued (a new invitation, or a fresh link
  shared in person) counts against two stored tenant settings, `invitationIssuesPerUserPerHour` (default 20) and
  `invitationIssuesPerTenantPerHour` (default 100). The count is the rows of `identity.invitation_issuance` (migration 0147) in
  the last hour, read in the issuing transaction under the tenant's RLS and a per-tenant transaction lock, so it is the truth
  Postgres keeps and survives a Redis loss. Over a limit the request is 429 `RATE_LIMITED` (details: window, limit, scope),
  nothing is created, sent or replaced, and a `refused` row is kept. The member invitations Residency requests are not limited
  (OQ-468).
- **Metric and alert (NFR-13).** Counter `identity_invitation_issuance` (attributes `kind` created or shared, `outcome` issued or
  refused, and `scope` user or tenant on a refusal). Alert `identity_invitation_issuance_limited`: the first refusal of a tenant in
  a window (tenant id, scope and limit only). It joins the required alerts above as a rate alert on secret-message issuance; the
  existing `secret_message` counter (purpose, channel, status, scope) still counts every send.
- **Live secrets are not cached (S-N1).** Responses that carry a live secret send `Cache-Control: no-store`: the token answers
  of OTP and password sign-in, refresh, invitation acceptance and the context switch, the MFA enrolment (its TOTP secret), and
  the invitation create and in-person share (a fresh invitation token).
- **Explicit tenant predicates (T-n2).** The quiet-hold writes name the transaction's tenant beside RLS; migration 0146 adds a
  trigger so the runtime role changes an invitation token hash only within its own tenant (T-m3).
- **Append-only migrations (T-n4).** `infra/ci/migrations-append-only.sh` (`pnpm migrations:check`, and a CI step) fails when a
  migration released in the last tag is modified, renamed or deleted.
- **Runtime pools (T-n1).** Outside development and test the worker refuses to start without its `ps_system` pool; it never
  falls back to the runtime pool for cross-tenant jobs.

## Alternatives considered

- Cookie sessions: rejected; API-02 requires cookie-independent tokens for mobile and desktop.
- Third-party identity provider: rejected for MVP; BRD specifies an own auth module; SSO is R2.
- One platform-wide gateway webhook URL: rejected; cannot select the verifying secret safely.
- Logging PII with masking: rejected; masking fails open.

## Related requirements

NFR-06, NFR-07, NFR-08, NFR-09, NFR-10, NFR-12, NFR-13; IAM-01, IAM-07, IAM-08, IAM-09; API-02;
BR-ACC-01, BR-ACC-03; BR-PAY-01, BR-PAY-09; PAY-08; ADM-01, ADM-06.
