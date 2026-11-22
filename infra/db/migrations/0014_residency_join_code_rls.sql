-- 0014_residency_join_code_rls: the join-code lookup (ADR-0004, IAM-04/OQ-23) was created without row-level
-- security. Runs as ps_migrator. Touches only the `residency` schema.
--
-- The lookup must still answer "which tenant and property does this code belong to" before a tenant context
-- exists, so it is read through a SECURITY DEFINER function that returns one row for one code. ps_app keeps
-- its SELECT grant from 0011 but, with FORCE RLS and no policy for it, sees zero rows directly (fail closed).
-- Only the owner (ps_migrator, which also runs the sync trigger) is allowed through the policy.

ALTER TABLE residency.join_code_lookup ENABLE ROW LEVEL SECURITY;
ALTER TABLE residency.join_code_lookup FORCE ROW LEVEL SECURITY;

CREATE POLICY join_code_lookup_owner ON residency.join_code_lookup
  AS PERMISSIVE FOR ALL TO ps_migrator
  USING (true) WITH CHECK (true);

-- Lookup for a submitted join code (case-insensitive). Returns at most one row: code → tenant, property, code id.
CREATE FUNCTION residency.resolve_join_code(p_code text)
  RETURNS TABLE (tenant_id uuid, property_id uuid, join_code_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = residency, pg_temp
  AS $$
    SELECT l.tenant_id, l.property_id, l.join_code_id
      FROM residency.join_code_lookup AS l
     WHERE l.code = upper(p_code)
     LIMIT 1
  $$;

REVOKE ALL ON FUNCTION residency.resolve_join_code(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION residency.resolve_join_code(text) TO ps_app;
