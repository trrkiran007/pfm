-- TEMPLATE, not a migration. Copy into each new context's first migration, replacing __schema__
-- with the context schema name (ADR-0002, ADR-0006). Every context owns these three tables.

CREATE SCHEMA __schema__;
GRANT USAGE ON SCHEMA __schema__ TO ps_app, ps_system, ps_readonly;

-- Transactional outbox: written in the same transaction as the state change.
CREATE TABLE __schema__.outbox_event (
  id            uuid        PRIMARY KEY,           -- UUID v7, = BullMQ jobId
  tenant_id     uuid        NOT NULL,
  property_id   uuid,
  type          text        NOT NULL,              -- <context>.<aggregate>.<event>.v<n>
  aggregate_id  uuid        NOT NULL,
  payload       jsonb       NOT NULL,
  traceparent   text,
  occurred_at   timestamptz NOT NULL,
  published_at  timestamptz,
  attempts      integer     NOT NULL DEFAULT 0,
  last_error    text
);
CREATE INDEX outbox_event_unpublished_idx ON __schema__.outbox_event (id) WHERE published_at IS NULL;
-- H-1: the relay (ps_system) gets exactly what it needs, nothing else in this schema.
GRANT SELECT, UPDATE ON __schema__.outbox_event TO ps_system;

-- Consumer dedupe: insert in the same transaction as the consumer's effect.
CREATE TABLE __schema__.inbox_event (
  consumer      text        NOT NULL,
  event_id      uuid        NOT NULL,
  tenant_id     uuid        NOT NULL,
  processed_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, event_id)
);

-- HTTP Idempotency-Key store for writes that create money or bookings (section 11).
CREATE TABLE __schema__.idempotency_key (
  tenant_id     uuid        NOT NULL,
  key           text        NOT NULL,
  request_hash  text        NOT NULL,
  status_code   integer,
  response      jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, key)
);

-- RLS: fail closed when app.tenant_id is unset. FORCE applies the policy to the table owner too.
ALTER TABLE __schema__.outbox_event    ENABLE ROW LEVEL SECURITY;
ALTER TABLE __schema__.outbox_event    FORCE ROW LEVEL SECURITY;
ALTER TABLE __schema__.inbox_event     ENABLE ROW LEVEL SECURITY;
ALTER TABLE __schema__.inbox_event     FORCE ROW LEVEL SECURITY;
ALTER TABLE __schema__.idempotency_key ENABLE ROW LEVEL SECURITY;
ALTER TABLE __schema__.idempotency_key FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON __schema__.outbox_event
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());
CREATE POLICY tenant_isolation ON __schema__.inbox_event
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());
CREATE POLICY tenant_isolation ON __schema__.idempotency_key
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());

-- Business tables follow the same pattern; property-scoped tables add:
--   CREATE POLICY property_scope ON __schema__.<table> AS RESTRICTIVE
--     USING (platform.current_property_id() IS NULL OR property_id = platform.current_property_id())
--     WITH CHECK (platform.current_property_id() IS NULL OR property_id = platform.current_property_id());
