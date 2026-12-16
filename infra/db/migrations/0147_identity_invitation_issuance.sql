-- 0147_identity_invitation_issuance: every issuance of an invitation link is counted against an hourly limit per staff user and
-- per tenant (owner ruling R68, I7 exit security review S-M1; IAM-03, NFR-07, NFR-13). Runs as ps_migrator. Touches only the
-- `identity` schema. Forward only.
--
-- One row per issuance: `created` (a new invitation and its first link), `shared` (a fresh link handed over in person, R34, which
-- replaces the earlier one), or `refused` (an issuance over the limit: kept so the rate alert is raised once per window, never
-- counted against the limit). The limits are tenant settings (invitationIssuesPerUserPerHour, default 20;
-- invitationIssuesPerTenantPerHour, default 100); the application counts the rows of the last hour inside the issuing
-- transaction, under the tenant's RLS and a per-tenant transaction lock, so the count is the truth Postgres keeps (no
-- Redis-only state). Rows are an operational record: append-only for ps_app, never updated.

CREATE TABLE identity.invitation_issuance (
  id             uuid        PRIMARY KEY,
  tenant_id      uuid        NOT NULL,
  invitation_id  uuid,
  issued_by      uuid,
  kind           text        NOT NULL CHECK (kind IN ('created', 'shared', 'refused')),
  issued_at      timestamptz NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  created_by     uuid,
  updated_by     uuid,
  deleted_at     timestamptz CHECK (deleted_at IS NULL),
  version        integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  CONSTRAINT invitation_issuance_has_invitation CHECK ((kind = 'refused') = (invitation_id IS NULL))
);
CREATE INDEX invitation_issuance_tenant_idx ON identity.invitation_issuance (tenant_id, issued_at DESC);
CREATE INDEX invitation_issuance_user_idx ON identity.invitation_issuance (tenant_id, issued_by, issued_at DESC);

ALTER TABLE identity.invitation_issuance ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity.invitation_issuance FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON identity.invitation_issuance
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());

GRANT SELECT, INSERT ON identity.invitation_issuance TO ps_app;
REVOKE UPDATE, DELETE ON identity.invitation_issuance FROM ps_app;
REVOKE ALL ON identity.invitation_issuance FROM ps_readonly;
REVOKE ALL ON identity.invitation_issuance FROM ps_system;
