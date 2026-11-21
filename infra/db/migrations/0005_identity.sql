-- 0005_identity: identity context (IAM-01..09, BR-ACC-03; ADR-0012, ADR-0013). Runs as ps_migrator.
-- Touches only the `identity` schema. Global tables (user, otp_challenge, session, refresh_token,
-- device, platform_admin, invitation_token) carry no tenant: they are reachable only through the
-- identity context. Tenant tables (role_assignment, invitation) use RLS.

CREATE SCHEMA identity;
GRANT USAGE ON SCHEMA identity TO ps_app, ps_system, ps_readonly;
CREATE EXTENSION IF NOT EXISTS citext;

-- ---------- Global ----------
CREATE TABLE identity."user" (
  id                         uuid        PRIMARY KEY,
  email                      citext      UNIQUE,
  mobile                     text        UNIQUE CHECK (mobile ~ '^\+[1-9][0-9]{7,14}$'),
  email_verified_at          timestamptz,
  mobile_verified_at         timestamptz,
  password_hash              text,
  display_name               text,
  status                     text        NOT NULL CHECK (status IN ('active', 'disabled')),
  failed_login_count         integer     NOT NULL DEFAULT 0,
  failed_login_window_start  timestamptz,
  locked_until               timestamptz,
  mfa_enabled                boolean     NOT NULL DEFAULT false,
  mfa_secret_enc             bytea,
  created_at                 timestamptz NOT NULL DEFAULT now(),
  updated_at                 timestamptz NOT NULL DEFAULT now(),
  deleted_at                 timestamptz,
  version                    integer     NOT NULL DEFAULT 1,
  CHECK (email IS NOT NULL OR mobile IS NOT NULL)
);
REVOKE DELETE ON identity."user" FROM ps_app;

CREATE TABLE identity.platform_admin (
  user_id     uuid        PRIMARY KEY REFERENCES identity."user" (id),
  created_at  timestamptz NOT NULL DEFAULT now()
);
-- Platform admins are seeded by operators, never granted through the API.
REVOKE INSERT, UPDATE, DELETE ON identity.platform_admin FROM ps_app;

CREATE TABLE identity.otp_challenge (
  id               uuid        PRIMARY KEY,
  identifier_hash  text        NOT NULL,
  purpose          text        NOT NULL CHECK (purpose IN ('login', 'invitation', 'password_reset', 'verify_identifier')),
  code_hash        text        NOT NULL,
  expires_at       timestamptz NOT NULL,
  attempts         integer     NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  consumed_at      timestamptz,
  created_at       timestamptz NOT NULL
);
CREATE INDEX otp_challenge_rate_idx ON identity.otp_challenge (identifier_hash, created_at DESC);
REVOKE DELETE ON identity.otp_challenge FROM ps_app;

CREATE TABLE identity.device (
  id            uuid        PRIMARY KEY,
  user_id       uuid        NOT NULL REFERENCES identity."user" (id),
  platform      text        NOT NULL CHECK (platform IN ('web', 'android', 'ios', 'desktop', 'script')),
  app_version   text,
  name          text,
  push_token    text,
  created_at    timestamptz NOT NULL,
  last_seen_at  timestamptz NOT NULL,
  revoked_at    timestamptz
);
CREATE INDEX device_user_idx ON identity.device (user_id);

CREATE TABLE identity.session (
  id                   uuid        PRIMARY KEY,
  user_id              uuid        NOT NULL REFERENCES identity."user" (id),
  device_id            uuid        NOT NULL REFERENCES identity.device (id),
  tenant_id            uuid,
  property_id          uuid,
  scope                text        NOT NULL CHECK (scope IN ('tenant', 'platform')),
  status               text        NOT NULL CHECK (status IN ('active', 'revoked')),
  revoked_reason       text,
  created_at           timestamptz NOT NULL,
  last_used_at         timestamptz NOT NULL,
  expires_at           timestamptz NOT NULL,
  absolute_expires_at  timestamptz NOT NULL
);
CREATE INDEX session_user_idx ON identity.session (user_id) WHERE status = 'active';

CREATE TABLE identity.refresh_token (
  hash        text        PRIMARY KEY,                -- SHA-256 of the token; the token is never stored
  session_id  uuid        NOT NULL REFERENCES identity.session (id),
  issued_at   timestamptz NOT NULL,
  rotated_at  timestamptz
);
CREATE INDEX refresh_token_session_idx ON identity.refresh_token (session_id);
REVOKE DELETE ON identity.session, identity.refresh_token, identity.device FROM ps_app;

-- Narrow lookup for the unauthenticated accept path (ADR-0004): hash → tenant, nothing else.
CREATE TABLE identity.invitation_token (
  token_hash     text  PRIMARY KEY,
  invitation_id  uuid  NOT NULL UNIQUE,
  tenant_id      uuid  NOT NULL
);
REVOKE UPDATE, DELETE ON identity.invitation_token FROM ps_app;

-- ---------- Tenant-scoped ----------
CREATE TABLE identity.role_assignment (
  id           uuid        PRIMARY KEY,
  tenant_id    uuid        NOT NULL,
  user_id      uuid        NOT NULL REFERENCES identity."user" (id),
  role         text        NOT NULL CHECK (role IN ('TENANT_ADMIN', 'PROPERTY_MANAGER', 'ACCOUNTANT', 'FRONT_DESK', 'AUDITOR', 'CONSUMER')),
  property_id  uuid,
  status       text        NOT NULL CHECK (status IN ('active', 'revoked')),
  granted_by   uuid,
  created_at   timestamptz NOT NULL DEFAULT now(),
  revoked_at   timestamptz,
  revoked_by   uuid,
  CHECK ((role = 'TENANT_ADMIN') = (property_id IS NULL))
);
CREATE UNIQUE INDEX role_assignment_active_uq ON identity.role_assignment (tenant_id, user_id, role, property_id)
  NULLS NOT DISTINCT WHERE status = 'active';
CREATE INDEX role_assignment_user_idx ON identity.role_assignment (user_id) WHERE status = 'active';
REVOKE DELETE ON identity.role_assignment FROM ps_app;

CREATE TABLE identity.invitation (
  id            uuid        PRIMARY KEY,
  tenant_id     uuid        NOT NULL,
  target_kind   text        NOT NULL CHECK (target_kind IN ('email', 'mobile')),
  target_value  text        NOT NULL,
  role          text        NOT NULL,
  property_ids  uuid[]      NOT NULL,
  status        text        NOT NULL CHECK (status IN ('pending', 'accepted', 'revoked', 'expired')),
  expires_at    timestamptz NOT NULL,
  invited_by    uuid,
  accepted_by   uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  version       integer     NOT NULL DEFAULT 1
);
CREATE INDEX invitation_tenant_idx ON identity.invitation (tenant_id, created_at DESC);
REVOKE DELETE ON identity.invitation FROM ps_app;

ALTER TABLE identity.role_assignment ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity.role_assignment FORCE ROW LEVEL SECURITY;
ALTER TABLE identity.invitation      ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity.invitation      FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON identity.role_assignment
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());
-- A signed-in user reads their own grants across tenants (context picker, ADR-0012).
CREATE POLICY own_grants ON identity.role_assignment FOR SELECT USING (user_id = platform.current_user_id());
-- Platform console reads counts (ADR-0012).
CREATE POLICY platform_read ON identity.role_assignment FOR SELECT USING (platform.is_platform_scope());

CREATE POLICY tenant_isolation ON identity.invitation
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());

-- ---------- Outbox / inbox / idempotency (ADR-0006) ----------
CREATE TABLE identity.outbox_event (
  id            uuid        PRIMARY KEY,
  tenant_id     uuid        NOT NULL,
  property_id   uuid,
  type          text        NOT NULL,
  aggregate_id  uuid        NOT NULL,
  payload       jsonb       NOT NULL,
  traceparent   text,
  occurred_at   timestamptz NOT NULL,
  published_at  timestamptz,
  attempts      integer     NOT NULL DEFAULT 0,
  last_error    text
);
CREATE INDEX outbox_event_unpublished_idx ON identity.outbox_event (id) WHERE published_at IS NULL;
GRANT SELECT, UPDATE ON identity.outbox_event TO ps_system;

CREATE TABLE identity.inbox_event (
  consumer      text        NOT NULL,
  event_id      uuid        NOT NULL,
  tenant_id     uuid        NOT NULL,
  processed_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, event_id)
);

CREATE TABLE identity.idempotency_key (
  tenant_id     uuid        NOT NULL,
  key           text        NOT NULL,
  request_hash  text        NOT NULL,
  status_code   integer,
  response      jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, key)
);

ALTER TABLE identity.outbox_event    ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity.outbox_event    FORCE ROW LEVEL SECURITY;
ALTER TABLE identity.inbox_event     ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity.inbox_event     FORCE ROW LEVEL SECURITY;
ALTER TABLE identity.idempotency_key ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity.idempotency_key FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON identity.outbox_event
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());
CREATE POLICY tenant_isolation ON identity.inbox_event
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());
CREATE POLICY tenant_isolation ON identity.idempotency_key
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());
