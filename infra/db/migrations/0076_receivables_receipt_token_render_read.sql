-- 0076_receivables_receipt_token_render_read: the sealed copy of a receipt's verification token is readable only through the
-- renderer's function (RCT-08, OQ-120; I5 slice 6 fix m8). Runs as ps_migrator. Touches only the receivables schema.
--
-- ps_app keeps SELECT on every column of receivables.receipt except verification_sealed, and reads that column only through
-- receivables.receipt_token_for_render(receipt id): SECURITY DEFINER (owner ps_migrator, which FORCE ROW LEVEL SECURITY still
-- binds, so the tenant_isolation and property_scope policies apply), one row of the tenant and property in context, nothing
-- without them. The 0014 join-code lookup is the precedent. A column added to receivables.receipt later needs its own SELECT
-- grant to ps_app.

CREATE FUNCTION receivables.receipt_token_for_render(p_receipt_id uuid)
  RETURNS TABLE (sealed bytea, key_version smallint)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = receivables, pg_temp
  AS $$
    SELECT r.verification_sealed, r.verification_seal_key_version
      FROM receivables.receipt AS r
     WHERE r.id = p_receipt_id
       AND r.tenant_id = platform.current_tenant_id()
       AND r.property_id = platform.current_property_id()
  $$;
REVOKE ALL ON FUNCTION receivables.receipt_token_for_render(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION receivables.receipt_token_for_render(uuid) TO ps_app;

DO $$
DECLARE
  readable text;
BEGIN
  SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY a.attnum) INTO readable
    FROM pg_attribute a
   WHERE a.attrelid = 'receivables.receipt'::regclass AND a.attnum > 0 AND NOT a.attisdropped
     AND a.attname <> 'verification_sealed';
  EXECUTE 'REVOKE SELECT ON receivables.receipt FROM ps_app';
  EXECUTE format('GRANT SELECT (%s) ON receivables.receipt TO ps_app', readable);
END
$$;
