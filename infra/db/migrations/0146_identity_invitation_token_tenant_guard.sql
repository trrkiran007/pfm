-- 0146_identity_invitation_token_tenant_guard: the runtime role changes an invitation's token hash only inside that invitation's
-- tenant (owner ruling R67, I7 exit tenancy review T-m3; NFR-08, ADR-0004). Runs as ps_migrator. Touches only the `identity`
-- schema. Forward only; 0128 is never edited.
--
-- invitation_token has no RLS (the unauthenticated accept lookup resolves a hash to its tenant, ADR-0004), and 0128 granted ps_app
-- UPDATE (token_hash) for the in-person share (R34). Until now only the repository confined that update to an invitation visible
-- under the caller's tenant. This trigger makes the database say so too: an update by ps_app must run with the row's tenant as
-- the transaction's tenant context; with another tenant's context, or none, it fails closed (insufficient_privilege). The owner
-- and the other roles are unaffected (they hold no UPDATE grant on the table anyway).

CREATE FUNCTION identity.guard_invitation_token_tenant() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF current_user = 'ps_app'
     AND (NEW.tenant_id IS DISTINCT FROM platform.current_tenant_id() OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id) THEN
    RAISE EXCEPTION 'an invitation token is changed only within its own tenant (T-m3)' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER invitation_token_tenant_guard
  BEFORE UPDATE ON identity.invitation_token
  FOR EACH ROW EXECUTE FUNCTION identity.guard_invitation_token_tenant();
