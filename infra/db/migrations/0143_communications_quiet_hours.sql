-- 0143_communications_quiet_hours: the property's quiet hours and the stored quiet-hours bypass list (COM-09, BR-COM-05, OQ-325;
-- I7 slice 8, ADR-0018 Addendum G; P1 behind the flag `com.quiet_hours`, Q-12). Runs as ps_migrator. Touches only the
-- `communications` schema. Forward only; additive (expand): the previous release reads and writes the channel row unchanged.
--
-- Quiet hours are columns of the property's channel setting (COM-08, 0118): one row, one version, edited by the same
-- GET/PUT communication-settings (the convenience-fee precedent of receivables.property_billing). The BRD default 22:00 to 07:00,
-- off, is the column default (configuration is data, CLAUDE.md 1.12). Times are the property's wall clock, HH:MM, 00:00 to 23:59;
-- start inclusive, end exclusive; start = end is refused (OQ-449: no minute grid, no length bound).
--
-- The bypass list (OQ-325: payment confirmations and the OTP send at once) is stored data, never a constant: platform rows
-- (tenant NULL) below, one notification type or one template key per row. No endpoint edits it (OQ-450); the runtime role only
-- reads it. A tenant's or a property's own row is allowed by the shape for a later release.

-- ---------- COM-09: the property's quiet hours (default 22:00 to 07:00, off) ----------
ALTER TABLE communications.property_channel_setting
  ADD COLUMN quiet_hours_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN quiet_hours_start   text    NOT NULL DEFAULT '22:00' CHECK (quiet_hours_start ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  ADD COLUMN quiet_hours_end     text    NOT NULL DEFAULT '07:00' CHECK (quiet_hours_end ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  ADD CONSTRAINT property_channel_setting_quiet_hours_span CHECK (quiet_hours_start <> quiet_hours_end);

-- ---------- OQ-325: what sends at once inside quiet hours ----------
CREATE TABLE communications.quiet_hours_bypass (
  id                 uuid        PRIMARY KEY,
  tenant_id          uuid,
  property_id        uuid,
  notification_type  text        CHECK (notification_type ~ '^[a-z][a-z_]*$' AND char_length(notification_type) <= 50),
  template_key       text        CHECK (char_length(template_key) <= 100 AND template_key ~ '^[a-z][a-z0-9_]*(\.[a-z0-9][a-z0-9_-]*)+$'),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  created_by         uuid,
  updated_by         uuid,
  deleted_at         timestamptz,
  version            integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  -- Exactly one of a notification type or a template key per row.
  CONSTRAINT quiet_hours_bypass_one_key CHECK (num_nonnulls(notification_type, template_key) = 1),
  -- A platform row has neither tenant nor property; a property's row has its tenant.
  CONSTRAINT quiet_hours_bypass_scope CHECK (property_id IS NULL OR tenant_id IS NOT NULL)
);
CREATE UNIQUE INDEX quiet_hours_bypass_once
  ON communications.quiet_hours_bypass (tenant_id, property_id, notification_type, template_key) NULLS NOT DISTINCT
  WHERE deleted_at IS NULL;

-- ---------- Row-level security (ADR-0004): fail closed when app.tenant_id is unset ----------
ALTER TABLE communications.quiet_hours_bypass ENABLE ROW LEVEL SECURITY;
ALTER TABLE communications.quiet_hours_bypass FORCE ROW LEVEL SECURITY;
-- Reads: the tenant's own rows; the platform rows for any transaction with a tenant, or in platform scope. No context: none.
CREATE POLICY tenant_read ON communications.quiet_hours_bypass FOR SELECT
  USING (
    tenant_id = platform.current_tenant_id()
    OR (tenant_id IS NULL AND (platform.current_tenant_id() IS NOT NULL OR platform.is_platform_scope()))
  );
CREATE POLICY property_scope ON communications.quiet_hours_bypass AS RESTRICTIVE
  USING (property_id IS NULL OR platform.current_property_id() IS NULL OR property_id = platform.current_property_id())
  WITH CHECK (property_id IS NULL OR platform.current_property_id() IS NULL OR property_id = platform.current_property_id());

-- OQ-450: read only at runtime (the list changes only by migration). No access for reporting or the system role (0113).
REVOKE INSERT, UPDATE, DELETE ON communications.quiet_hours_bypass FROM ps_app;
REVOKE ALL ON communications.quiet_hours_bypass FROM ps_readonly;
REVOKE ALL ON communications.quiet_hours_bypass FROM ps_system;

-- ---------- The stored platform list (OQ-325) ----------
-- Same approach as 0117 and 0135: the owner lifts FORCE RLS for this transaction only, then restores it (platform rows).
ALTER TABLE communications.quiet_hours_bypass NO FORCE ROW LEVEL SECURITY;
INSERT INTO communications.quiet_hours_bypass (id, tenant_id, property_id, notification_type, template_key)
VALUES ('01936f00-0143-7000-8001-000000000001', NULL, NULL, 'payment_received', NULL),
       ('01936f00-0143-7000-8001-000000000002', NULL, NULL, NULL, 'identity.otp')
ON CONFLICT DO NOTHING;
ALTER TABLE communications.quiet_hours_bypass FORCE ROW LEVEL SECURITY;
