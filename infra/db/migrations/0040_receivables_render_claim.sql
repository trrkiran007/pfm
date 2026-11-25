-- 0040_receivables_render_claim: the render lease of one document (BIL-07, BIL-13; I4 slice 7 fix 2, F5 rework). Runs as
-- ps_migrator. Touches only the receivables schema. A render takes a short claim here in its first transaction, then renders
-- and stores the object with no transaction open, then records the result in a second short transaction. A claim lapses at
-- its lease expiry, so a render that crashed does not block the redelivery for ever. Operational state, not a financial
-- record: the runtime role may release (delete) its own claim.
CREATE TABLE receivables.render_claim (
  id                uuid        PRIMARY KEY,
  tenant_id         uuid        NOT NULL,
  property_id       uuid        NOT NULL,
  consumer          text        NOT NULL CHECK (consumer IN ('receivables.invoice-pdf-renderer', 'receivables.statement-renderer')),
  subject_id        uuid        NOT NULL,
  owner_id          uuid        NOT NULL,
  lease_expires_at  timestamptz NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, property_id, consumer, subject_id)
);

ALTER TABLE receivables.render_claim ENABLE ROW LEVEL SECURITY;
ALTER TABLE receivables.render_claim FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON receivables.render_claim
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());
CREATE POLICY property_scope ON receivables.render_claim AS RESTRICTIVE
  USING (platform.current_property_id() IS NULL OR property_id = platform.current_property_id())
  WITH CHECK (platform.current_property_id() IS NULL OR property_id = platform.current_property_id());

REVOKE ALL ON receivables.render_claim FROM ps_system;
REVOKE ALL ON receivables.render_claim FROM ps_readonly;
REVOKE ALL ON receivables.render_claim FROM ps_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON receivables.render_claim TO ps_app;
