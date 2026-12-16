-- 0122_communications_messages: notifications, messages, their status history and the in-app centre (COM-01, COM-07, BR-COM-02,
-- BR-COM-04; ADR-0018 "Intake" and "Dispatch"; OQ-335). I7 slice 3. Runs as ps_migrator. Touches only the `communications`
-- schema. Forward only.
--
-- notification: one notice to one person (or to the requested audience when it reached nobody), with the decision of every
-- channel, skips included. message: one external channel of one notification; queued until a dispatcher claims it under a lease
-- (claimed_until), then sent, failed or cancelled. message_event: the append-only status history (codes only). in_app_item: the
-- in-app centre's item, rendered on read from the template revision it was written with. No contact, name or rendered text is
-- ever stored: the masked destination of the attempt that was accepted is the only trace of an address (COM-07). Recipient,
-- unit and property ids are UUIDs without FK (CLAUDE.md section 5).

-- ---------- notification ----------
CREATE TABLE communications.notification (
  id                 uuid        PRIMARY KEY,
  tenant_id          uuid        NOT NULL,
  property_id        uuid,
  -- BR-COM-02: the producer's source key (the causing event id, or that id with a suffix).
  source_event_id    text        NOT NULL CHECK (char_length(source_event_id) BETWEEN 1 AND 200 AND source_event_id ~ '^[A-Za-z0-9:._-]+$'),
  source_type        text        NOT NULL CHECK (char_length(source_type) <= 100),
  template_key       text        NOT NULL CHECK (char_length(template_key) <= 100),
  notification_type  text        CHECK (notification_type ~ '^[a-z][a-z_]*$' AND char_length(notification_type) <= 50),
  -- member:<id>, user:<id>, staff:<permission> (an audience that reached nobody) or `unknown`.
  recipient_key      text        NOT NULL CHECK (char_length(recipient_key) <= 120),
  unit_id            uuid,
  data               jsonb       NOT NULL CHECK (jsonb_typeof(data) = 'object'),
  decisions          jsonb       NOT NULL CHECK (jsonb_typeof(decisions) = 'array'),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  created_by         uuid,
  updated_by         uuid,
  deleted_at         timestamptz CHECK (deleted_at IS NULL),
  version            integer     NOT NULL DEFAULT 1 CHECK (version = 1),
  CONSTRAINT notification_once UNIQUE (tenant_id, source_event_id, recipient_key)
);

-- ---------- message ----------
CREATE TABLE communications.message (
  id                   uuid        PRIMARY KEY,
  tenant_id            uuid        NOT NULL,
  property_id          uuid,
  notification_id      uuid        NOT NULL REFERENCES communications.notification (id),
  source_event_id      text        NOT NULL CHECK (char_length(source_event_id) BETWEEN 1 AND 200),
  recipient_kind       text        NOT NULL CHECK (recipient_kind IN ('member', 'user')),
  recipient_id         uuid        NOT NULL,
  channel              text        NOT NULL CHECK (channel IN ('email', 'whatsapp', 'sms', 'push')),
  template_key         text        NOT NULL CHECK (char_length(template_key) <= 100),
  notification_type    text        CHECK (notification_type ~ '^[a-z][a-z_]*$' AND char_length(notification_type) <= 50),
  unit_id              uuid,
  data                 jsonb       NOT NULL CHECK (jsonb_typeof(data) = 'object'),
  status               text        NOT NULL DEFAULT 'queued'
                                   CHECK (status IN ('queued', 'sent', 'delivered', 'read', 'failed', 'cancelled')),
  attempts             integer     NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 20),
  -- BR-COM-04: a retried message is not claimable before this instant.
  not_before           timestamptz,
  -- ADR-0018: the dispatch lease (provider timeout plus a margin); only a queued message is ever leased.
  claimed_until        timestamptz CHECK (claimed_until IS NULL OR status = 'queued'),
  provider_message_id  text        CHECK (char_length(provider_message_id) <= 200),
  masked_destination   text        CHECK (char_length(masked_destination) <= 120),
  failure_code         text        CHECK (failure_code ~ '^[a-z0-9][a-z0-9_.-]*$' AND char_length(failure_code) <= 64),
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  created_by           uuid,
  updated_by           uuid,
  deleted_at           timestamptz CHECK (deleted_at IS NULL),
  version              integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  -- BR-COM-02: one message per source, recipient and channel.
  CONSTRAINT message_once UNIQUE (tenant_id, source_event_id, recipient_kind, recipient_id, channel)
);
CREATE INDEX message_claimable_idx ON communications.message (tenant_id, not_before, created_at) WHERE status = 'queued';
CREATE INDEX message_log_idx ON communications.message (tenant_id, property_id, created_at DESC, id DESC);
CREATE INDEX message_notification_idx ON communications.message (notification_id);

-- ---------- message_event: append-only status history ----------
CREATE TABLE communications.message_event (
  id           uuid        PRIMARY KEY,
  tenant_id    uuid        NOT NULL,
  property_id  uuid,
  message_id   uuid        NOT NULL REFERENCES communications.message (id),
  from_status  text        CHECK (from_status IN ('queued', 'sent', 'delivered', 'read', 'failed', 'cancelled')),
  to_status    text        NOT NULL CHECK (to_status IN ('queued', 'sent', 'delivered', 'read', 'failed', 'cancelled')),
  code         text        CHECK (code ~ '^[a-z0-9][a-z0-9_.-]*$' AND char_length(code) <= 64),
  at           timestamptz NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  created_by   uuid,
  updated_by   uuid,
  deleted_at   timestamptz CHECK (deleted_at IS NULL),
  version      integer     NOT NULL DEFAULT 1 CHECK (version = 1)
);
CREATE INDEX message_event_message_idx ON communications.message_event (message_id, at, id);

-- ---------- in_app_item: the in-app centre (COM-01) ----------
CREATE TABLE communications.in_app_item (
  id                    uuid        PRIMARY KEY,
  tenant_id             uuid        NOT NULL,
  property_id           uuid,
  notification_id       uuid        NOT NULL REFERENCES communications.notification (id),
  source_event_id       text        NOT NULL CHECK (char_length(source_event_id) BETWEEN 1 AND 200),
  recipient_kind        text        NOT NULL CHECK (recipient_kind IN ('member', 'user')),
  recipient_id          uuid        NOT NULL,
  template_key          text        NOT NULL CHECK (char_length(template_key) <= 100),
  notification_type     text        CHECK (notification_type ~ '^[a-z][a-z_]*$' AND char_length(notification_type) <= 50),
  -- OQ-349: the revision the item renders from (a later edit of the template does not rewrite an item already written).
  template_revision_id  uuid        REFERENCES communications.notification_template_revision (id),
  unit_id               uuid,
  data                  jsonb       NOT NULL CHECK (jsonb_typeof(data) = 'object'),
  read_at               timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  created_by            uuid,
  updated_by            uuid,
  deleted_at            timestamptz CHECK (deleted_at IS NULL),
  version               integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  CONSTRAINT in_app_item_once UNIQUE (tenant_id, source_event_id, recipient_kind, recipient_id)
);
CREATE INDEX in_app_item_recipient_idx
  ON communications.in_app_item (tenant_id, recipient_kind, recipient_id, created_at DESC, id DESC);
CREATE INDEX in_app_item_unread_idx
  ON communications.in_app_item (tenant_id, recipient_kind, recipient_id) WHERE read_at IS NULL;

-- ---------- Row-level security (ADR-0004): fail closed when app.tenant_id is unset ----------
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['notification', 'message', 'message_event', 'in_app_item'] LOOP
    EXECUTE format('ALTER TABLE communications.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE communications.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON communications.%I USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id())', t);
    EXECUTE format(
      'CREATE POLICY property_scope ON communications.%I AS RESTRICTIVE USING (property_id IS NULL OR platform.current_property_id() IS NULL OR property_id = platform.current_property_id()) WITH CHECK (property_id IS NULL OR platform.current_property_id() IS NULL OR property_id = platform.current_property_id())', t);
  END LOOP;
END
$$;

-- The runtime role never deletes; a notification and the status history are append-only. No access for reporting or the
-- system role (the sweep and the usage check run per tenant on ps_app; the relay reads only the outbox, 0113).
REVOKE DELETE ON communications.message, communications.in_app_item FROM ps_app;
REVOKE UPDATE, DELETE ON communications.notification, communications.message_event FROM ps_app;
REVOKE ALL ON communications.notification, communications.message, communications.message_event, communications.in_app_item
  FROM ps_readonly;
REVOKE ALL ON communications.notification, communications.message, communications.message_event, communications.in_app_item
  FROM ps_system;
