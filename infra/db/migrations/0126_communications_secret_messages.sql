-- 0126_communications_secret_messages: the messages of SecretMessageCommand (OQ-331, OQ-343; ADR-0005 addendum A, ADR-0018
-- "Secrets"). I7 slice 5. Runs as ps_migrator. Touches only the `communications` schema. Forward only.
--
-- One row per sent issuance of a tenant's secret (an invitation link; a tenantless sign-in OTP leaves no row at all, metrics
-- only). The row never holds the secret, the address or any rendered text: the destination is kept only as a keyed HMAC (the
-- idempotency key with the source and the channel) and a masked form for the delivery log. A send is untracked (R28 M5): its
-- provider callbacks are skipped, so nothing here is matched by the webhook. `sending` is leased (claimed_until); a failed or
-- expired one is claimed again by a retry of the same issuance; `sent` is final. Recipient and property ids are UUIDs without FK.

CREATE TABLE communications.secret_message (
  id                   uuid        PRIMARY KEY,
  tenant_id            uuid        NOT NULL,
  property_id          uuid,
  -- OQ-343: one issuance of the OTP or invitation link (a resend is a new issuance with a new id).
  source_id            uuid        NOT NULL,
  purpose              text        NOT NULL CHECK (purpose IN ('otp', 'invitation')),
  channel              text        NOT NULL CHECK (channel IN ('email')),
  -- OQ-343: the keyed HMAC of the destination (hex); never the address.
  destination_hmac     text        NOT NULL CHECK (destination_hmac ~ '^[0-9a-f]{64}$'),
  masked_destination   text        NOT NULL CHECK (char_length(masked_destination) <= 120),
  template_key         text        NOT NULL CHECK (template_key IN ('identity.otp', 'identity.invitation')),
  template_version     integer     NOT NULL CHECK (template_version >= 1),
  status               text        NOT NULL DEFAULT 'sending' CHECK (status IN ('sending', 'sent', 'failed')),
  attempts             integer     NOT NULL DEFAULT 1 CHECK (attempts BETWEEN 1 AND 50),
  claimed_until        timestamptz CHECK (claimed_until IS NULL OR status = 'sending'),
  provider_message_id  text        CHECK (char_length(provider_message_id) <= 200),
  failure_code         text        CHECK (failure_code ~ '^[a-z0-9][a-z0-9_.-]*$' AND char_length(failure_code) <= 64),
  sent_at              timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  created_by           uuid,
  updated_by           uuid,
  deleted_at           timestamptz CHECK (deleted_at IS NULL),
  version              integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  CONSTRAINT secret_message_once UNIQUE (tenant_id, source_id, destination_hmac, channel)
);
CREATE INDEX secret_message_log_idx ON communications.secret_message (tenant_id, created_at DESC, id DESC);

-- ---------- Row-level security (ADR-0004): fail closed when app.tenant_id is unset ----------
ALTER TABLE communications.secret_message ENABLE ROW LEVEL SECURITY;
ALTER TABLE communications.secret_message FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON communications.secret_message
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());
CREATE POLICY property_scope ON communications.secret_message AS RESTRICTIVE
  USING (property_id IS NULL OR platform.current_property_id() IS NULL OR property_id = platform.current_property_id())
  WITH CHECK (property_id IS NULL OR platform.current_property_id() IS NULL OR property_id = platform.current_property_id());

-- The runtime role never deletes; no access for reporting or the system role.
REVOKE DELETE ON communications.secret_message FROM ps_app;
REVOKE ALL ON communications.secret_message FROM ps_readonly;
REVOKE ALL ON communications.secret_message FROM ps_system;
