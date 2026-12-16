-- 0119_communications_usage: monthly notification metering (BR-COM-06; owner ruling OQ-336, 2026-12-10). I7 slice 2. Runs as
-- ps_migrator. Touches only the `communications` schema. Forward only.
--
-- usage_counter: one row per tenant, Asia/Kolkata month and external channel, incremented when a provider accepts a message
-- (in-app is never counted). usage_alert: the one marker of a tenant and month whose volume crossed 100% of the plan; its unique
-- key makes the alert exactly-once even under concurrent sends. Messages are never blocked by metering.

CREATE TABLE communications.usage_counter (
  id           uuid        PRIMARY KEY,
  tenant_id    uuid        NOT NULL,
  usage_month  text        NOT NULL CHECK (usage_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  channel      text        NOT NULL CHECK (channel IN ('email', 'whatsapp', 'sms', 'push')),
  count        bigint      NOT NULL DEFAULT 0 CHECK (count >= 0),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  created_by   uuid,
  updated_by   uuid,
  deleted_at   timestamptz CHECK (deleted_at IS NULL),
  version      integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  CONSTRAINT usage_counter_once UNIQUE (tenant_id, usage_month, channel)
);

CREATE TABLE communications.usage_alert (
  id              uuid        PRIMARY KEY,
  tenant_id       uuid        NOT NULL,
  usage_month     text        NOT NULL CHECK (usage_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  limit_count     bigint      NOT NULL CHECK (limit_count >= 0),
  total_at_alert  bigint      NOT NULL CHECK (total_at_alert >= limit_count),
  alerted_at      timestamptz NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  created_by      uuid,
  updated_by      uuid,
  deleted_at      timestamptz CHECK (deleted_at IS NULL),
  version         integer     NOT NULL DEFAULT 1 CHECK (version = 1),
  CONSTRAINT usage_alert_once UNIQUE (tenant_id, usage_month)
);

-- ---------- Row-level security (ADR-0004): fail closed when app.tenant_id is unset (tenant-wide tables) ----------
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['usage_counter', 'usage_alert'] LOOP
    EXECUTE format('ALTER TABLE communications.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE communications.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON communications.%I USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id())', t);
  END LOOP;
END
$$;

REVOKE DELETE ON communications.usage_counter FROM ps_app;
REVOKE UPDATE, DELETE ON communications.usage_alert FROM ps_app;
REVOKE ALL ON communications.usage_counter, communications.usage_alert FROM ps_readonly;
REVOKE ALL ON communications.usage_counter, communications.usage_alert FROM ps_system;
