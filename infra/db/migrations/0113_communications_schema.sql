-- 0113_communications_schema: the `communications` context schema (ADR-0002, ADR-0018) with its own outbox, inbox and
-- idempotency tables (ADR-0006, ADR-0007). I7 slice 0; the business tables arrive with their slices (0115 onwards).
-- Runs as ps_migrator. Touches only the `communications` schema. Forward only. Same pattern as 0022 and 0029 (and the
-- context-tables template in packages/infrastructure/platform/sql).

CREATE SCHEMA communications;
GRANT USAGE ON SCHEMA communications TO ps_app, ps_system;
-- Reporting reads published rpt_* views only (CLAUDE.md section 5); none exists for this context in I7.
-- A default privilege of one schema cannot take away the database-wide default of 0001 (SELECT for ps_readonly), so every
-- communications migration also revokes from each table it creates.
ALTER DEFAULT PRIVILEGES FOR ROLE ps_migrator IN SCHEMA communications REVOKE ALL ON TABLES FROM ps_readonly;

-- ---------- Outbox / inbox / idempotency (ADR-0006, ADR-0007) ----------
CREATE TABLE communications.outbox_event (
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
CREATE INDEX outbox_event_unpublished_idx ON communications.outbox_event (id) WHERE published_at IS NULL;
-- H-1: the relay (ps_system) gets exactly what it needs, nothing else in this schema.
GRANT SELECT, UPDATE ON communications.outbox_event TO ps_system;

-- Consumer dedupe: inserted in the same transaction as the consumer's effect (the intake consumer, ADR-0018).
CREATE TABLE communications.inbox_event (
  consumer      text        NOT NULL,
  event_id      uuid        NOT NULL,
  tenant_id     uuid        NOT NULL,
  processed_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, event_id)
);

-- HTTP Idempotency-Key store (announcement send, template test send; CLAUDE.md section 8).
CREATE TABLE communications.idempotency_key (
  tenant_id     uuid        NOT NULL,
  key           text        NOT NULL,
  request_hash  text        NOT NULL,
  status_code   integer,
  response      jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, key)
);

-- ---------- Row-level security (ADR-0004): fail closed when app.tenant_id is unset ----------
DO $$
DECLARE
  t text;
  tenant_only text[] := ARRAY['outbox_event', 'inbox_event', 'idempotency_key'];
BEGIN
  FOREACH t IN ARRAY tenant_only LOOP
    EXECUTE format('ALTER TABLE communications.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE communications.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON communications.%I USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id())', t);
  END LOOP;
END
$$;

-- Reporting has no access to this context until a published rpt_* view exists.
REVOKE ALL ON communications.outbox_event, communications.inbox_event, communications.idempotency_key FROM ps_readonly;
