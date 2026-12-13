-- 0129_communications_secret_message_retention: the destination HMAC key version, erasure and retention of secret messages
-- (owner ruling R32, I7 slice 5 fix pass, m7 and m8; ADM-08, OQ-343, ADR-0018 addendum D). Runs as ps_migrator. Touches only
-- the `communications` schema. Forward only; 0126 is never edited.
--
-- m7: hmac_key_version names the key the row's destination HMAC was made with (1: the development/test key derived from the OTP
-- pepper; production binds the dedicated COMMUNICATIONS_DESTINATION_HMAC_KEY and its version). Rows written before keep 1.
-- m8 / ADM-08: erasing a person clears destination_hmac and masked_destination and stamps erased_at; the row (purpose, status,
-- counts) stays, naming nobody. An erased row no longer takes part in the idempotency key (NULLs are distinct), which is safe:
-- its issuance was already sent or abandoned.
-- m8: communications.purge_secret_messages(before, batch) deletes rows created before the cutoff (90 days, the daily worker
-- job) across tenants. It runs as ps_system only (the worker's cross-tenant role, R29 nit); ps_app still never deletes.

ALTER TABLE communications.secret_message
  ADD COLUMN hmac_key_version integer NOT NULL DEFAULT 1 CHECK (hmac_key_version BETWEEN 1 AND 1000),
  ADD COLUMN erased_at timestamptz;
ALTER TABLE communications.secret_message ALTER COLUMN destination_hmac DROP NOT NULL;
ALTER TABLE communications.secret_message ALTER COLUMN masked_destination DROP NOT NULL;
ALTER TABLE communications.secret_message ADD CONSTRAINT secret_message_erased CHECK (
  (erased_at IS NULL AND destination_hmac IS NOT NULL AND masked_destination IS NOT NULL)
  OR (erased_at IS NOT NULL AND destination_hmac IS NULL AND masked_destination IS NULL));
CREATE INDEX secret_message_purge_idx ON communications.secret_message (created_at);

-- The purge reads and deletes across tenants (FORCE ROW LEVEL SECURITY binds the owner): SELECT and DELETE only.
CREATE POLICY purge_read_owner ON communications.secret_message AS PERMISSIVE FOR SELECT TO ps_migrator USING (true);
CREATE POLICY purge_owner ON communications.secret_message AS PERMISSIVE FOR DELETE TO ps_migrator USING (true);

CREATE FUNCTION communications.purge_secret_messages(p_created_before timestamptz, p_batch integer)
  RETURNS bigint
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = communications, pg_temp
  AS $$
    WITH doomed AS (
      SELECT id FROM communications.secret_message
       WHERE created_at < p_created_before
       ORDER BY created_at, id
       LIMIT greatest(least(p_batch, 10000), 0)
    ), gone AS (
      DELETE FROM communications.secret_message AS s USING doomed WHERE s.id = doomed.id RETURNING s.id
    )
    SELECT count(*) FROM gone
  $$;
REVOKE ALL ON FUNCTION communications.purge_secret_messages(timestamptz, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION communications.purge_secret_messages(timestamptz, integer) TO ps_system;
