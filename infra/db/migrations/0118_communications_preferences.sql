-- 0118_communications_preferences: notification preferences, WhatsApp consent and the property channel settings (COM-06, COM-08,
-- NFR-10; owner rulings OQ-324, OQ-329, OQ-330, 2026-12-10). I7 slice 2. Runs as ps_migrator. Touches only the `communications`
-- schema. Forward only.
--
-- A recipient is a member (a resident of one property: property_id set) or a user (staff, tenant-wide: property_id NULL). The
-- preference matrix of a recipient is one row per (type, channel); every row of a recipient carries the matrix version. Consent is
-- append-only (who, when, source); the current consent is the latest action. Recipient ids are UUIDs without FK (CLAUDE.md 5).

-- ---------- COM-08: the channels one property enables (within its plan; in-app always) ----------
CREATE TABLE communications.property_channel_setting (
  id                uuid        PRIMARY KEY,
  tenant_id         uuid        NOT NULL,
  property_id       uuid        NOT NULL,
  enabled_channels  text[]      NOT NULL CHECK (
    enabled_channels <@ ARRAY['in_app', 'email', 'whatsapp']::text[] AND 'in_app' = ANY (enabled_channels)
  ),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid,
  updated_by        uuid,
  deleted_at        timestamptz,
  version           integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  CONSTRAINT property_channel_setting_once UNIQUE (tenant_id, property_id)
);

-- ---------- COM-06 / OQ-324: one row per recipient, notification type and channel ----------
CREATE TABLE communications.notification_preference (
  id                       uuid        PRIMARY KEY,
  tenant_id                uuid        NOT NULL,
  property_id              uuid,
  recipient_kind           text        NOT NULL CHECK (recipient_kind IN ('member', 'user')),
  recipient_id             uuid        NOT NULL,
  notification_type        text        NOT NULL CHECK (notification_type ~ '^[a-z][a-z_]*$' AND char_length(notification_type) <= 50),
  channel                  text        NOT NULL CHECK (channel IN ('in_app', 'email', 'whatsapp')),
  enabled                  boolean     NOT NULL,
  -- OQ-329: the member version of the last mirrored I2 change (a late or repeated mirror event changes nothing).
  mirrored_member_version  integer     CHECK (mirrored_member_version >= 1),
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  created_by               uuid,
  updated_by               uuid,
  deleted_at               timestamptz,
  version                  integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  -- A member belongs to one property; a user recipient is tenant-wide.
  CONSTRAINT notification_preference_scope CHECK ((recipient_kind = 'member') = (property_id IS NOT NULL)),
  -- COM-06 / OQ-324: in-app of a financial notice is never off.
  CONSTRAINT notification_preference_financial_in_app CHECK (
    NOT (channel = 'in_app' AND notification_type IN ('invoice_posted', 'payment_received') AND NOT enabled)
  ),
  CONSTRAINT notification_preference_once UNIQUE (tenant_id, recipient_kind, recipient_id, notification_type, channel)
);

-- ---------- NFR-10 / OQ-330: append-only WhatsApp consent ----------
CREATE TABLE communications.channel_consent (
  id              uuid        PRIMARY KEY,
  tenant_id       uuid        NOT NULL,
  property_id     uuid,
  recipient_kind  text        NOT NULL CHECK (recipient_kind IN ('member', 'user')),
  recipient_id    uuid        NOT NULL,
  channel         text        NOT NULL CHECK (channel = 'whatsapp'),
  action          text        NOT NULL CHECK (action IN ('granted', 'revoked')),
  consented_at    timestamptz NOT NULL,
  source          text        NOT NULL CHECK (source IN ('me_preferences', 'seed')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  created_by      uuid,
  updated_by      uuid,
  deleted_at      timestamptz CHECK (deleted_at IS NULL),
  version         integer     NOT NULL DEFAULT 1 CHECK (version = 1),
  CONSTRAINT channel_consent_scope CHECK ((recipient_kind = 'member') = (property_id IS NOT NULL))
);
CREATE INDEX channel_consent_recipient_idx
  ON communications.channel_consent (tenant_id, recipient_kind, recipient_id, channel, consented_at, created_at);

-- ---------- Row-level security (ADR-0004): fail closed when app.tenant_id is unset ----------
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['property_channel_setting', 'notification_preference', 'channel_consent'] LOOP
    EXECUTE format('ALTER TABLE communications.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE communications.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON communications.%I USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id())', t);
    EXECUTE format(
      'CREATE POLICY property_scope ON communications.%I AS RESTRICTIVE USING (property_id IS NULL OR platform.current_property_id() IS NULL OR property_id = platform.current_property_id()) WITH CHECK (property_id IS NULL OR platform.current_property_id() IS NULL OR property_id = platform.current_property_id())', t);
  END LOOP;
END
$$;

-- The runtime role never deletes; consent is append-only. No access for reporting or the system role (0113).
REVOKE DELETE ON communications.property_channel_setting, communications.notification_preference FROM ps_app;
REVOKE UPDATE, DELETE ON communications.channel_consent FROM ps_app;
REVOKE ALL ON communications.property_channel_setting, communications.notification_preference, communications.channel_consent
  FROM ps_readonly;
REVOKE ALL ON communications.property_channel_setting, communications.notification_preference, communications.channel_consent
  FROM ps_system;
