-- 0135_communications_reminders: the dues reminder schedule, its daily runs and its occurrences (COM-03, BR-COM-02, BR-COM-03,
-- OQ-323, OQ-337; I7 slice 6, I7.md "Dues reminders"). Runs as ps_migrator. Touches only the `communications` schema. Forward only.
--
-- The BRD schedule (-3, 0, +3, +7, +15 days around the due date, at 10:00 property time, on every MVP channel) is stored data,
-- never a constant (CLAUDE.md 1.12): the platform default row below (tenant and property NULL, as the platform templates of
-- 0115/0117). A property's own rule overrides it. Reads see the default and the property's own row; a tenant never writes a
-- default. Invoice, member and rule references of other contexts are UUIDs without FK (CLAUDE.md section 5).

-- ---------- COM-03: the schedule (platform default, or a property's own) ----------
CREATE TABLE communications.notification_rule (
  id                 uuid        PRIMARY KEY,
  tenant_id          uuid,
  property_id        uuid,
  kind               text        NOT NULL CHECK (kind IN ('dues_reminder')),
  -- Days relative to the due date (negative: before), each within -30..90, one to ten of them (the domain also keeps them
  -- unique and sorted).
  offsets_days       integer[]   NOT NULL CHECK (
    cardinality(offsets_days) BETWEEN 1 AND 10
    AND array_position(offsets_days, NULL) IS NULL
    AND -30 <= ALL (offsets_days) AND 90 >= ALL (offsets_days)
  ),
  -- Minutes after local midnight in the property timezone (10:00 = 600).
  send_time_minutes  integer     NOT NULL CHECK (send_time_minutes BETWEEN 0 AND 1439),
  channels           text[]      NOT NULL CHECK (
    cardinality(channels) >= 1 AND channels <@ ARRAY['in_app', 'email', 'whatsapp']::text[]
  ),
  enabled            boolean     NOT NULL DEFAULT true,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  created_by         uuid,
  updated_by         uuid,
  deleted_at         timestamptz,
  version            integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  -- A platform default has neither tenant nor property; a property's own rule has both.
  CONSTRAINT notification_rule_scope CHECK ((tenant_id IS NULL) = (property_id IS NULL))
);
-- One live rule per scope and kind (the defaults: NULL tenant and property compare equal).
CREATE UNIQUE INDEX notification_rule_scope_kind
  ON communications.notification_rule (tenant_id, property_id, kind) NULLS NOT DISTINCT WHERE deleted_at IS NULL;

-- ---------- COM-03: one run per property and local date (the guard of every replica and tick) ----------
CREATE TABLE communications.reminder_run (
  id            uuid        PRIMARY KEY,
  tenant_id     uuid        NOT NULL,
  property_id   uuid        NOT NULL,
  local_date    date        NOT NULL,
  rule_id       uuid        NOT NULL REFERENCES communications.notification_rule (id),
  rule_version  integer     NOT NULL CHECK (rule_version >= 1),
  opened_at     timestamptz NOT NULL,
  occurrences   integer     CHECK (occurrences >= 0),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  created_by    uuid,
  updated_by    uuid,
  deleted_at    timestamptz CHECK (deleted_at IS NULL),
  version       integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  CONSTRAINT reminder_run_once UNIQUE (tenant_id, property_id, local_date)
);

-- ---------- BR-COM-02: one reminder per invoice and offset, linked to its notice by the source key ----------
CREATE TABLE communications.reminder_occurrence (
  id            uuid        PRIMARY KEY,
  tenant_id     uuid        NOT NULL,
  property_id   uuid        NOT NULL,
  run_id        uuid        NOT NULL REFERENCES communications.reminder_run (id),
  invoice_id    uuid        NOT NULL,
  offset_days   integer     NOT NULL CHECK (offset_days BETWEEN -30 AND 90),
  due_date      date        NOT NULL,
  member_id     uuid        NOT NULL,
  -- `dues-reminder:<invoice id>:<offset>`: the message's source_event_id (ids only, ADR-0008).
  source_key    text        NOT NULL CHECK (char_length(source_key) <= 200 AND source_key ~ '^dues-reminder:[0-9a-f-]{36}:-?[0-9]{1,2}$'),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  created_by    uuid,
  updated_by    uuid,
  deleted_at    timestamptz CHECK (deleted_at IS NULL),
  version       integer     NOT NULL DEFAULT 1 CHECK (version = 1),
  CONSTRAINT reminder_occurrence_once UNIQUE (tenant_id, invoice_id, offset_days),
  CONSTRAINT reminder_occurrence_source_key UNIQUE (tenant_id, source_key)
);
CREATE INDEX reminder_occurrence_run_idx ON communications.reminder_occurrence (run_id);

-- ---------- Row-level security (ADR-0004): fail closed when app.tenant_id is unset ----------
ALTER TABLE communications.notification_rule ENABLE ROW LEVEL SECURITY;
ALTER TABLE communications.notification_rule FORCE ROW LEVEL SECURITY;
-- Reads: the tenant's own rows; the platform default for any transaction with a tenant, or in platform scope. No context: none.
CREATE POLICY tenant_read ON communications.notification_rule FOR SELECT
  USING (
    tenant_id = platform.current_tenant_id()
    OR (tenant_id IS NULL AND (platform.current_tenant_id() IS NOT NULL OR platform.is_platform_scope()))
  );
-- Writes: own tenant rows only; the platform default changes only by migration.
CREATE POLICY tenant_insert ON communications.notification_rule FOR INSERT
  WITH CHECK (tenant_id = platform.current_tenant_id());
CREATE POLICY tenant_update ON communications.notification_rule FOR UPDATE
  USING (tenant_id = platform.current_tenant_id())
  WITH CHECK (tenant_id = platform.current_tenant_id());
CREATE POLICY property_scope ON communications.notification_rule AS RESTRICTIVE
  USING (property_id IS NULL OR platform.current_property_id() IS NULL OR property_id = platform.current_property_id())
  WITH CHECK (property_id IS NULL OR platform.current_property_id() IS NULL OR property_id = platform.current_property_id());

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['reminder_run', 'reminder_occurrence'] LOOP
    EXECUTE format('ALTER TABLE communications.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE communications.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON communications.%I USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id())', t);
    EXECUTE format(
      'CREATE POLICY property_scope ON communications.%I AS RESTRICTIVE USING (platform.current_property_id() IS NULL OR property_id = platform.current_property_id()) WITH CHECK (platform.current_property_id() IS NULL OR property_id = platform.current_property_id())', t);
  END LOOP;
END
$$;

-- The runtime role never deletes; occurrences are append-only. No access for reporting or the system role (0113): the
-- scheduler's parent job only enumerates tenants (ADR-0006); every write runs on ps_app under the tenant's RLS.
REVOKE DELETE ON communications.notification_rule, communications.reminder_run, communications.reminder_occurrence FROM ps_app;
REVOKE UPDATE ON communications.reminder_occurrence FROM ps_app;
REVOKE ALL ON communications.notification_rule, communications.reminder_run, communications.reminder_occurrence FROM ps_readonly;
REVOKE ALL ON communications.notification_rule, communications.reminder_run, communications.reminder_occurrence FROM ps_system;

-- ---------- The stored BRD default (COM-03) ----------
-- Same approach as 0117: the owner lifts FORCE RLS for this transaction only, then restores it (a platform row, tenant NULL).
ALTER TABLE communications.notification_rule NO FORCE ROW LEVEL SECURITY;
INSERT INTO communications.notification_rule (id, tenant_id, property_id, kind, offsets_days, send_time_minutes, channels, enabled)
VALUES ('01936f00-0135-7000-8001-000000000001', NULL, NULL, 'dues_reminder', ARRAY[-3, 0, 3, 7, 15], 600,
        ARRAY['in_app', 'email', 'whatsapp'], true)
ON CONFLICT DO NOTHING;
ALTER TABLE communications.notification_rule FORCE ROW LEVEL SECURITY;
