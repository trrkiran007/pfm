-- 0130_communications_alert_window: the backfill-wait alert is raised once per tenant per window across all workers (owner
-- ruling R35, OQ-384; NFR-13, ADR-0018 addendum C). Runs as ps_migrator. Touches only the `communications` schema. Forward only.
--
-- One row per (tenant, alert kind). A worker claims the window by inserting the row, or by moving claimed_until forward once
-- the previous window has passed; a concurrent claim of a live window changes nothing and that worker does not alert.

CREATE TABLE communications.alert_window (
  id             uuid        PRIMARY KEY,
  tenant_id      uuid        NOT NULL,
  kind           text        NOT NULL CHECK (kind ~ '^[a-z][a-z0-9_]{0,63}$'),
  claimed_until  timestamptz NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  created_by     uuid,
  updated_by     uuid,
  deleted_at     timestamptz CHECK (deleted_at IS NULL),
  version        integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  CONSTRAINT alert_window_once UNIQUE (tenant_id, kind)
);

ALTER TABLE communications.alert_window ENABLE ROW LEVEL SECURITY;
ALTER TABLE communications.alert_window FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON communications.alert_window
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());

REVOKE DELETE ON communications.alert_window FROM ps_app;
REVOKE ALL ON communications.alert_window FROM ps_readonly;
REVOKE ALL ON communications.alert_window FROM ps_system;
