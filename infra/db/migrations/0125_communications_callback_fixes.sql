-- 0125_communications_callback_fixes (I7 slice 4 fix; owner rulings R28 M1, R29 m9 and nit, R30 / OQ-381; ADR-0018, ADR-0016
-- pattern, NFR-08). Runs as ps_migrator. Touches only the `communications` schema. Forward-only: 0124 is not edited.
--
-- R29 m9: message_ref follows only a change of the provider id (the update trigger fired on every status move before).
-- R28 M1: communications.rematch_candidates(limit): the unmatched callbacks whose provider id now names exactly one message of the
--   provider's channel (the platform check re-matches them in each tenant's transaction before it alerts).
-- R30 / OQ-381: communications.purge_provider_callbacks(...): unmatched callbacks alerted before the first cutoff and matched ones
--   processed (or, never processed, matched) before the second are deleted; the owner gets the policies the delete needs.
-- R29 nit: the platform functions (alert, re-match candidates, purge) run as ps_system only (the worker's cross-tenant role that
--   only enumerates and fans out); the API's runtime role keeps only what the webhook and dispatch use.

DROP TRIGGER message_ref_sync ON communications.message;
CREATE TRIGGER message_ref_sync AFTER INSERT ON communications.message
  FOR EACH ROW EXECUTE FUNCTION communications.message_ref_sync();
CREATE TRIGGER message_ref_sync_provider_id AFTER UPDATE OF provider_message_id ON communications.message
  FOR EACH ROW WHEN (OLD.provider_message_id IS DISTINCT FROM NEW.provider_message_id)
  EXECUTE FUNCTION communications.message_ref_sync();

-- The purge reads and deletes matched rows too (FORCE ROW LEVEL SECURITY binds the owner): SELECT and DELETE only.
CREATE POLICY matched_purge_read_owner ON communications.provider_callback AS PERMISSIVE FOR SELECT TO ps_migrator
  USING (tenant_id IS NOT NULL);
CREATE POLICY matched_purge_owner ON communications.provider_callback AS PERMISSIVE FOR DELETE TO ps_migrator
  USING (tenant_id IS NOT NULL);

CREATE FUNCTION communications.rematch_candidates(p_limit integer)
  RETURNS TABLE (callback_id uuid, provider text, provider_message_id text, tenant_id uuid, property_id uuid, message_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = communications, pg_temp
  AS $$
    SELECT c.id, c.provider, c.provider_message_id, m.tenant_id, m.property_id, m.id
      FROM communications.provider_callback AS c
      JOIN communications.message_ref AS m
        ON m.provider_message_id = c.provider_message_id
       AND m.channel = CASE c.provider WHEN 'ses' THEN 'email' WHEN 'touchbaze' THEN 'whatsapp' END
     WHERE c.tenant_id IS NULL AND c.provider_message_id IS NOT NULL
       AND (SELECT count(*) FROM communications.message_ref AS o
             WHERE o.provider_message_id = c.provider_message_id AND o.channel = m.channel) = 1
     ORDER BY c.received_at, c.id
     LIMIT greatest(least(p_limit, 1000), 0)
  $$;

CREATE FUNCTION communications.purge_provider_callbacks(p_unmatched_alerted_before timestamptz, p_matched_before timestamptz)
  RETURNS TABLE (unmatched bigint, matched bigint)
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = communications, pg_temp
  AS $$
    WITH gone_unmatched AS (
      DELETE FROM communications.provider_callback AS c
       WHERE c.tenant_id IS NULL AND c.alerted_at IS NOT NULL AND c.alerted_at < p_unmatched_alerted_before
      RETURNING c.id
    ), gone_matched AS (
      DELETE FROM communications.provider_callback AS c
       WHERE c.tenant_id IS NOT NULL
         AND ((c.processed_at IS NOT NULL AND c.processed_at < p_matched_before)
              OR (c.processed_at IS NULL AND c.matched_at < p_matched_before))
      RETURNING c.id
    )
    SELECT (SELECT count(*) FROM gone_unmatched), (SELECT count(*) FROM gone_matched)
  $$;

REVOKE ALL ON FUNCTION communications.rematch_candidates(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION communications.purge_provider_callbacks(timestamptz, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION communications.rematch_candidates(integer) TO ps_system;
GRANT EXECUTE ON FUNCTION communications.purge_provider_callbacks(timestamptz, timestamptz) TO ps_system;
REVOKE EXECUTE ON FUNCTION communications.alert_unmatched_callbacks(timestamptz, timestamptz) FROM ps_app;
GRANT EXECUTE ON FUNCTION communications.alert_unmatched_callbacks(timestamptz, timestamptz) TO ps_system;
GRANT EXECUTE ON FUNCTION communications.ops_thresholds() TO ps_system;
