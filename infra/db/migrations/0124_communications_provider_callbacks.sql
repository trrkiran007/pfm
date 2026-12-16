-- 0124_communications_provider_callbacks (I7 slice 4; COM-07, COM-15, ADR-0018 "Webhooks", ADR-0016 pattern, OQ-333, OQ-371,
-- NFR-08, NFR-13). Runs as ps_migrator. Touches only the `communications` schema.
--
-- communications.provider_callback: the projection of a verified provider status callback. Ids, a status, a code, instants and a
-- hash of the body only: never an address, a number or text. A callback matched to a message lives under that message's tenant
-- (tenant and property policies); an unmatched one has no tenant yet and is reached only through the SECURITY DEFINER functions
-- below (owner ps_migrator, which FORCE ROW LEVEL SECURITY still binds: hence the owner policies, as 0014 and 0076). One row per
-- provider event (provider, event_key). The guard trigger freezes the substance for every role: a callback is matched once,
-- alerted once and processed once.
--
-- communications.ops_setting: the platform's stored operational thresholds of Communications (CLAUDE.md 1.12): the grace period
-- of unmatched callbacks (15 minutes) and the backfill-wait alert threshold (30 minutes, R26 / OQ-371). One platform row (tenant
-- NULL), read by tenants or through communications.ops_thresholds(); changed only in platform scope.

CREATE TABLE communications.provider_callback (
  id                   uuid        PRIMARY KEY,
  tenant_id            uuid,
  property_id          uuid,
  provider             text        NOT NULL CHECK (provider IN ('touchbaze', 'ses')),
  event_key            text        NOT NULL CHECK (event_key ~ '^(id|sha256):' AND char_length(event_key) <= 210),
  message_id           uuid        REFERENCES communications.message (id),
  client_reference     uuid,
  provider_message_id  text        CHECK (char_length(provider_message_id) BETWEEN 1 AND 200),
  status               text        NOT NULL CHECK (status IN ('sent', 'delivered', 'read', 'failed', 'complaint', 'other')),
  error_code           text        CHECK (error_code ~ '^[a-z0-9][a-z0-9_.-]*$' AND char_length(error_code) <= 64),
  provider_at          timestamptz,
  body_hash            text        NOT NULL CHECK (body_hash ~ '^[0-9a-f]{64}$'),
  received_at          timestamptz NOT NULL,
  matched_at           timestamptz,
  alerted_at           timestamptz,
  processed_at         timestamptz,
  outcome              text        CHECK (outcome IN ('applied', 'unchanged', 'recorded')),
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  created_by           uuid,
  updated_by           uuid,
  deleted_at           timestamptz CHECK (deleted_at IS NULL),
  version              integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  CONSTRAINT provider_callback_once UNIQUE (provider, event_key),
  CONSTRAINT provider_callback_matched CHECK ((tenant_id IS NULL) = (message_id IS NULL)),
  CONSTRAINT provider_callback_unmatched_property CHECK (tenant_id IS NOT NULL OR property_id IS NULL),
  CONSTRAINT provider_callback_processed CHECK ((processed_at IS NULL) = (outcome IS NULL)),
  CONSTRAINT provider_callback_processed_matched CHECK (processed_at IS NULL OR tenant_id IS NOT NULL)
);
CREATE INDEX provider_callback_pending_idx
  ON communications.provider_callback (message_id) WHERE processed_at IS NULL AND message_id IS NOT NULL;
CREATE INDEX provider_callback_unmatched_idx
  ON communications.provider_callback (provider, provider_message_id) WHERE tenant_id IS NULL;
CREATE INDEX provider_callback_unalerted_idx
  ON communications.provider_callback (received_at) WHERE tenant_id IS NULL AND alerted_at IS NULL;

-- ADR-0018 / ADR-0016: communications.message_ref, the lookup of a message's tenant, property, channel and provider id (the 0014
-- join-code lookup is the precedent). Kept by a trigger on communications.message; read only by the SECURITY DEFINER functions
-- below (owner policy); the runtime role keeps a bare SELECT grant and, with FORCE ROW LEVEL SECURITY and no policy for it, reads
-- no row (fail closed). The policies of communications.message are untouched.
CREATE TABLE communications.message_ref (
  id                   uuid        PRIMARY KEY REFERENCES communications.message (id),
  tenant_id            uuid        NOT NULL,
  property_id          uuid,
  channel              text        NOT NULL,
  provider_message_id  text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  created_by           uuid,
  updated_by           uuid,
  deleted_at           timestamptz CHECK (deleted_at IS NULL),
  version              integer     NOT NULL DEFAULT 1 CHECK (version >= 1)
);
CREATE INDEX message_ref_provider_idx
  ON communications.message_ref (channel, provider_message_id) WHERE provider_message_id IS NOT NULL;
ALTER TABLE communications.message_ref ENABLE ROW LEVEL SECURITY;
ALTER TABLE communications.message_ref FORCE ROW LEVEL SECURITY;
CREATE POLICY message_ref_owner ON communications.message_ref AS PERMISSIVE FOR ALL TO ps_migrator
  USING (true) WITH CHECK (true);
REVOKE INSERT, UPDATE, DELETE ON communications.message_ref FROM ps_app;
REVOKE ALL ON communications.message_ref FROM ps_readonly;
REVOKE ALL ON communications.message_ref FROM ps_system;

CREATE FUNCTION communications.message_ref_sync() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = communications, pg_temp
  AS $$
BEGIN
  INSERT INTO communications.message_ref (id, tenant_id, property_id, channel, provider_message_id)
  VALUES (NEW.id, NEW.tenant_id, NEW.property_id, NEW.channel, NEW.provider_message_id)
  ON CONFLICT (id) DO UPDATE
    SET provider_message_id = EXCLUDED.provider_message_id, updated_at = now(),
        version = communications.message_ref.version + 1
    WHERE communications.message_ref.provider_message_id IS DISTINCT FROM EXCLUDED.provider_message_id;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION communications.message_ref_sync() FROM PUBLIC;
CREATE TRIGGER message_ref_sync AFTER INSERT OR UPDATE OF provider_message_id ON communications.message
  FOR EACH ROW EXECUTE FUNCTION communications.message_ref_sync();

-- The messages written before this migration: the owner reads them with FORCE lifted for this statement only.
ALTER TABLE communications.message NO FORCE ROW LEVEL SECURITY;
INSERT INTO communications.message_ref (id, tenant_id, property_id, channel, provider_message_id)
  SELECT m.id, m.tenant_id, m.property_id, m.channel, m.provider_message_id FROM communications.message AS m;
ALTER TABLE communications.message FORCE ROW LEVEL SECURITY;

CREATE FUNCTION communications.provider_callback_guard() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.provider IS DISTINCT FROM OLD.provider
     OR NEW.event_key IS DISTINCT FROM OLD.event_key OR NEW.client_reference IS DISTINCT FROM OLD.client_reference
     OR NEW.provider_message_id IS DISTINCT FROM OLD.provider_message_id OR NEW.status IS DISTINCT FROM OLD.status
     OR NEW.error_code IS DISTINCT FROM OLD.error_code OR NEW.provider_at IS DISTINCT FROM OLD.provider_at
     OR NEW.body_hash IS DISTINCT FROM OLD.body_hash OR NEW.received_at IS DISTINCT FROM OLD.received_at
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'a provider callback is immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.tenant_id IS NOT NULL AND (NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.message_id IS DISTINCT FROM OLD.message_id OR NEW.property_id IS DISTINCT FROM OLD.property_id
     OR NEW.matched_at IS DISTINCT FROM OLD.matched_at) THEN
    RAISE EXCEPTION 'a provider callback is matched once' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.processed_at IS NOT NULL AND (NEW.processed_at IS DISTINCT FROM OLD.processed_at
     OR NEW.outcome IS DISTINCT FROM OLD.outcome) THEN
    RAISE EXCEPTION 'a provider callback is processed once' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.alerted_at IS NOT NULL AND NEW.alerted_at IS DISTINCT FROM OLD.alerted_at THEN
    RAISE EXCEPTION 'an unmatched callback is alerted once' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER provider_callback_guard BEFORE UPDATE ON communications.provider_callback
  FOR EACH ROW EXECUTE FUNCTION communications.provider_callback_guard();

ALTER TABLE communications.provider_callback ENABLE ROW LEVEL SECURITY;
ALTER TABLE communications.provider_callback FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON communications.provider_callback
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());
CREATE POLICY property_scope ON communications.provider_callback AS RESTRICTIVE
  USING (property_id IS NULL OR platform.current_property_id() IS NULL OR property_id = platform.current_property_id())
  WITH CHECK (property_id IS NULL OR platform.current_property_id() IS NULL OR property_id = platform.current_property_id());
-- The definer functions (owner ps_migrator) reach only unmatched rows; a match moves a row into the tenant in context.
CREATE POLICY unmatched_owner ON communications.provider_callback AS PERMISSIVE FOR ALL TO ps_migrator
  USING (tenant_id IS NULL)
  WITH CHECK (tenant_id IS NULL OR tenant_id = platform.current_tenant_id());

REVOKE DELETE ON communications.provider_callback FROM ps_app;
REVOKE ALL ON communications.provider_callback FROM ps_readonly;
REVOKE ALL ON communications.provider_callback FROM ps_system;

CREATE TABLE communications.ops_setting (
  id                           uuid        PRIMARY KEY,
  tenant_id                    uuid        CHECK (tenant_id IS NULL),
  unmatched_grace_minutes      integer     NOT NULL DEFAULT 15 CHECK (unmatched_grace_minutes BETWEEN 1 AND 1440),
  backfill_wait_alert_minutes  integer     NOT NULL DEFAULT 30 CHECK (backfill_wait_alert_minutes BETWEEN 1 AND 1440),
  created_at                   timestamptz NOT NULL DEFAULT now(),
  updated_at                   timestamptz NOT NULL DEFAULT now(),
  created_by                   uuid,
  updated_by                   uuid,
  deleted_at                   timestamptz CHECK (deleted_at IS NULL),
  version                      integer     NOT NULL DEFAULT 1 CHECK (version >= 1)
);
CREATE UNIQUE INDEX ops_setting_singleton ON communications.ops_setting ((true));
INSERT INTO communications.ops_setting (id) VALUES ('0193a1c2-7b4e-7c1d-9f00-00000000c124');

ALTER TABLE communications.ops_setting ENABLE ROW LEVEL SECURITY;
ALTER TABLE communications.ops_setting FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON communications.ops_setting FOR SELECT
  USING (tenant_id IS NULL AND (platform.current_tenant_id() IS NOT NULL OR platform.is_platform_scope()));
CREATE POLICY platform_update ON communications.ops_setting FOR UPDATE
  USING (tenant_id IS NULL AND platform.is_platform_scope())
  WITH CHECK (tenant_id IS NULL AND platform.is_platform_scope());
CREATE POLICY ops_setting_owner ON communications.ops_setting AS PERMISSIVE FOR SELECT TO ps_migrator
  USING (tenant_id IS NULL);

REVOKE INSERT, DELETE ON communications.ops_setting FROM ps_app;
REVOKE ALL ON communications.ops_setting FROM ps_readonly;
REVOKE ALL ON communications.ops_setting FROM ps_system;

-- ADR-0018 / ADR-0016: the tenant, property and message of a callback: by our message id (the reference we sent), else by the
-- provider's id when exactly one message of the channel carries it. Nothing else of the message is answered.
CREATE FUNCTION communications.callback_scope(p_channel text, p_message_id uuid, p_provider_message_id text)
  RETURNS TABLE (tenant_id uuid, property_id uuid, message_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = communications, pg_temp
  AS $$
    WITH by_id AS (
      SELECT m.tenant_id, m.property_id, m.id FROM communications.message_ref AS m
       WHERE p_message_id IS NOT NULL AND m.id = p_message_id AND m.channel = p_channel
    ), by_provider AS (
      SELECT m.tenant_id, m.property_id, m.id FROM communications.message_ref AS m
       WHERE p_provider_message_id IS NOT NULL AND m.channel = p_channel AND m.provider_message_id = p_provider_message_id
       LIMIT 2
    )
    SELECT * FROM by_id
    UNION ALL
    SELECT * FROM by_provider
     WHERE NOT EXISTS (SELECT 1 FROM by_id) AND (SELECT count(*) FROM by_provider) = 1
  $$;

-- ADR-0018: an unmatched callback is kept without a tenant. False when the provider's event is stored already.
CREATE FUNCTION communications.record_unmatched_callback(
  p_id uuid, p_provider text, p_event_key text, p_client_reference uuid, p_provider_message_id text, p_status text,
  p_error_code text, p_provider_at timestamptz, p_body_hash text, p_received_at timestamptz)
  RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = communications, pg_temp
  AS $$
DECLARE
  n integer;
BEGIN
  INSERT INTO communications.provider_callback
    (id, tenant_id, property_id, provider, event_key, message_id, client_reference, provider_message_id, status, error_code,
     provider_at, body_hash, received_at, created_at, updated_at)
  VALUES (p_id, NULL, NULL, p_provider, p_event_key, NULL, p_client_reference, p_provider_message_id, p_status, p_error_code,
          p_provider_at, p_body_hash, p_received_at, p_received_at, p_received_at)
  ON CONFLICT (provider, event_key) DO NOTHING;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n = 1;
END
$$;

-- ADR-0018 (dispatch transaction 2): the unmatched callbacks of a provider id move into the tenant in context, onto its message,
-- which must be of that tenant and carry that provider id. Answers the ids matched.
CREATE FUNCTION communications.match_unmatched_callbacks(p_provider text, p_provider_message_id text, p_message_id uuid)
  RETURNS SETOF uuid
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = communications, pg_temp
  AS $$
    UPDATE communications.provider_callback AS c
       SET tenant_id = m.tenant_id, property_id = m.property_id, message_id = m.id, matched_at = now(), updated_at = now(),
           version = c.version + 1
      FROM communications.message_ref AS m
     WHERE c.tenant_id IS NULL AND c.provider = p_provider AND c.provider_message_id = p_provider_message_id
       AND m.id = p_message_id AND m.tenant_id = platform.current_tenant_id()
       AND m.provider_message_id = p_provider_message_id
       AND m.channel = CASE p_provider WHEN 'ses' THEN 'email' WHEN 'touchbaze' THEN 'whatsapp' END
    RETURNING c.id
  $$;

-- ADR-0018: the unmatched callbacks received before the cutoff and not alerted yet are marked alerted; counts per provider.
CREATE FUNCTION communications.alert_unmatched_callbacks(p_before timestamptz, p_at timestamptz)
  RETURNS TABLE (provider text, count bigint)
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = communications, pg_temp
  AS $$
    WITH alerted AS (
      UPDATE communications.provider_callback AS c
         SET alerted_at = p_at, updated_at = p_at, version = c.version + 1
       WHERE c.tenant_id IS NULL AND c.alerted_at IS NULL AND c.received_at < p_before
      RETURNING c.provider
    )
    SELECT a.provider, count(*) FROM alerted AS a GROUP BY a.provider ORDER BY a.provider
  $$;

-- CLAUDE.md 1.12: the stored thresholds, readable without a tenant (the platform job).
CREATE FUNCTION communications.ops_thresholds()
  RETURNS TABLE (unmatched_grace_minutes integer, backfill_wait_alert_minutes integer)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = communications, pg_temp
  AS $$
    SELECT s.unmatched_grace_minutes, s.backfill_wait_alert_minutes FROM communications.ops_setting AS s
     WHERE s.tenant_id IS NULL LIMIT 1
  $$;

REVOKE ALL ON FUNCTION communications.callback_scope(text, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION communications.record_unmatched_callback(uuid, text, text, uuid, text, text, text, timestamptz, text, timestamptz)
  FROM PUBLIC;
REVOKE ALL ON FUNCTION communications.match_unmatched_callbacks(text, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION communications.alert_unmatched_callbacks(timestamptz, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION communications.ops_thresholds() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION communications.callback_scope(text, uuid, text) TO ps_app;
GRANT EXECUTE ON FUNCTION communications.record_unmatched_callback(uuid, text, text, uuid, text, text, text, timestamptz, text, timestamptz)
  TO ps_app;
GRANT EXECUTE ON FUNCTION communications.match_unmatched_callbacks(text, text, uuid) TO ps_app;
GRANT EXECUTE ON FUNCTION communications.alert_unmatched_callbacks(timestamptz, timestamptz) TO ps_app;
GRANT EXECUTE ON FUNCTION communications.ops_thresholds() TO ps_app;
