-- 0004_tenancy: tenancy context (ORG-01..08, ADM-05; ADR-0002, ADR-0012). Runs as ps_migrator.
-- Touches only the `tenancy` schema.

CREATE SCHEMA tenancy;
GRANT USAGE ON SCHEMA tenancy TO ps_app, ps_system, ps_readonly;

-- ---------- Reference data (global, managed by migrations only) ----------
CREATE TABLE tenancy.plan (
  id                uuid        PRIMARY KEY,
  code              text        NOT NULL UNIQUE,
  name              text        NOT NULL,
  limits            jsonb       NOT NULL,
  enabled_channels  text[]      NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE tenancy.property_template (
  id          uuid        PRIMARY KEY,
  code        text        NOT NULL,
  version     integer     NOT NULL,
  name        text        NOT NULL,
  release     text        NOT NULL CHECK (release IN ('MVP', 'R1')),
  settings    jsonb       NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (code, version)
);

REVOKE INSERT, UPDATE, DELETE ON tenancy.plan, tenancy.property_template FROM ps_app;
ALTER TABLE tenancy.plan              ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenancy.plan              FORCE ROW LEVEL SECURITY;
ALTER TABLE tenancy.property_template ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenancy.property_template FORCE ROW LEVEL SECURITY;
CREATE POLICY read_all ON tenancy.plan              FOR SELECT USING (true);
CREATE POLICY read_all ON tenancy.property_template FOR SELECT USING (true);

-- ---------- Tenant (isolation root) ----------
CREATE TABLE tenancy.tenant (
  id                uuid        PRIMARY KEY,
  legal_name        text        NOT NULL,
  plan_id           uuid        NOT NULL REFERENCES tenancy.plan (id),
  status            text        NOT NULL CHECK (status IN ('active', 'suspended')),
  country           char(2)     NOT NULL,
  default_currency  char(3)     NOT NULL,
  default_timezone  text        NOT NULL,
  billing_contact   jsonb       NOT NULL,
  brand_colour      text,
  logo_key          text,
  support_email     text,
  support_phone     text,
  legal_address     jsonb,
  tax_number        text,
  settings          jsonb       NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid,
  updated_by        uuid,
  deleted_at        timestamptz,
  version           integer     NOT NULL DEFAULT 1
);
REVOKE DELETE ON tenancy.tenant FROM ps_app;
ALTER TABLE tenancy.tenant ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenancy.tenant FORCE ROW LEVEL SECURITY;
-- The tenant row's own id is its tenant id. Platform scope may read (console, ADR-0012); never write.
CREATE POLICY tenant_read   ON tenancy.tenant FOR SELECT USING (id = platform.current_tenant_id() OR platform.is_platform_scope());
CREATE POLICY tenant_insert ON tenancy.tenant FOR INSERT WITH CHECK (id = platform.current_tenant_id());
CREATE POLICY tenant_update ON tenancy.tenant FOR UPDATE USING (id = platform.current_tenant_id()) WITH CHECK (id = platform.current_tenant_id());

-- ---------- Property ----------
CREATE TABLE tenancy.property (
  id                uuid        PRIMARY KEY,
  tenant_id         uuid        NOT NULL REFERENCES tenancy.tenant (id),
  name              text        NOT NULL,
  type              text        NOT NULL,
  template_id       uuid        NOT NULL REFERENCES tenancy.property_template (id),
  template_version  integer     NOT NULL,
  address           jsonb       NOT NULL,
  timezone          text        NOT NULL,
  currency          char(3)     NOT NULL,
  tax_number        text,
  settings          jsonb       NOT NULL,
  terminology       jsonb       NOT NULL DEFAULT '{}'::jsonb,
  status            text        NOT NULL CHECK (status IN ('active', 'archived')),
  archived_at       timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid,
  updated_by        uuid,
  deleted_at        timestamptz,
  version           integer     NOT NULL DEFAULT 1
);
CREATE INDEX property_tenant_name_idx ON tenancy.property (tenant_id, name, id);
REVOKE DELETE ON tenancy.property FROM ps_app;

-- Modules are feature flags per property (section 5).
CREATE TABLE tenancy.property_module (
  tenant_id     uuid        NOT NULL,
  property_id   uuid        NOT NULL REFERENCES tenancy.property (id),
  module_code   text        NOT NULL,
  enabled       boolean     NOT NULL,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (property_id, module_code)
);

ALTER TABLE tenancy.property        ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenancy.property        FORCE ROW LEVEL SECURITY;
ALTER TABLE tenancy.property_module ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenancy.property_module FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON tenancy.property
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());
CREATE POLICY platform_read ON tenancy.property FOR SELECT USING (platform.is_platform_scope());
CREATE POLICY property_scope ON tenancy.property AS RESTRICTIVE
  USING (platform.current_property_id() IS NULL OR id = platform.current_property_id())
  WITH CHECK (platform.current_property_id() IS NULL OR id = platform.current_property_id());

CREATE POLICY tenant_isolation ON tenancy.property_module
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());
CREATE POLICY property_scope ON tenancy.property_module AS RESTRICTIVE
  USING (platform.current_property_id() IS NULL OR property_id = platform.current_property_id())
  WITH CHECK (platform.current_property_id() IS NULL OR property_id = platform.current_property_id());

-- ---------- Feature flags (Q-12, ADM-05) ----------
CREATE TABLE tenancy.feature_flag (
  id          uuid        PRIMARY KEY,
  tenant_id   uuid,                      -- NULL = platform default
  key         text        NOT NULL,
  enabled     boolean     NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (tenant_id, key)
);
ALTER TABLE tenancy.feature_flag ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenancy.feature_flag FORCE ROW LEVEL SECURITY;
CREATE POLICY read_defaults_and_own ON tenancy.feature_flag FOR SELECT
  USING (tenant_id IS NULL OR tenant_id = platform.current_tenant_id());
-- Overrides are written under the target tenant's context; platform defaults only in platform scope.
CREATE POLICY write_own ON tenancy.feature_flag FOR ALL
  USING (tenant_id = platform.current_tenant_id() OR (tenant_id IS NULL AND platform.is_platform_scope()))
  WITH CHECK (tenant_id = platform.current_tenant_id() OR (tenant_id IS NULL AND platform.is_platform_scope()));

-- ---------- Outbox / inbox / idempotency (template, ADR-0006) ----------
CREATE TABLE tenancy.outbox_event (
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
CREATE INDEX outbox_event_unpublished_idx ON tenancy.outbox_event (id) WHERE published_at IS NULL;
GRANT SELECT, UPDATE ON tenancy.outbox_event TO ps_system;

CREATE TABLE tenancy.inbox_event (
  consumer      text        NOT NULL,
  event_id      uuid        NOT NULL,
  tenant_id     uuid        NOT NULL,
  processed_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, event_id)
);

CREATE TABLE tenancy.idempotency_key (
  tenant_id     uuid        NOT NULL,
  key           text        NOT NULL,
  request_hash  text        NOT NULL,
  status_code   integer,
  response      jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, key)
);

ALTER TABLE tenancy.outbox_event    ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenancy.outbox_event    FORCE ROW LEVEL SECURITY;
ALTER TABLE tenancy.inbox_event     ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenancy.inbox_event     FORCE ROW LEVEL SECURITY;
ALTER TABLE tenancy.idempotency_key ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenancy.idempotency_key FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenancy.outbox_event
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());
CREATE POLICY tenant_isolation ON tenancy.inbox_event
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());
CREATE POLICY tenant_isolation ON tenancy.idempotency_key
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());
