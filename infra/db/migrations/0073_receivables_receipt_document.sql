-- 0073_receivables_receipt_document: the document row of each receipt, the template version an invoice printed, the receipt
-- renderer's lease, and the narrow verification read of RCT-08 (RCT-01, RCT-03 to RCT-06, RCT-08, OQ-98, OQ-100, OQ-108,
-- OQ-120, OQ-128, NFR-08; ADR-0004, ADR-0008 with Addendum A2; I5 slice 6). Runs as ps_migrator. Touches only the receivables
-- schema. Forward only: 0040, 0051 and 0052 are not edited.

-- ---------- Receipt document (RCT-01, RCT-03, RCT-05) ----------
-- One row per receipt, written by the renderer at its first render. `facts` holds what a receipt prints that does not live on
-- the receipt or its payment (property name and address, issuer and tax registration, the unit label, and the payer member and
-- collector user as ids: no name is stored, OQ-78). The facts and the template version are fixed once written. `pdf_key` is
-- the receipt's own UUID key (ADR-0008) and `rendered_receipt_version` the receipt version the stored PDF shows; it only grows.
-- The delivery columns record RCT-05 / OQ-108 per receipt version.
CREATE TABLE receivables.receipt_document (
  id                        uuid        PRIMARY KEY,
  tenant_id                 uuid        NOT NULL,
  property_id               uuid        NOT NULL,
  receipt_id                uuid        NOT NULL,
  facts                     jsonb       NOT NULL CHECK (jsonb_typeof(facts) = 'object'),
  template_version          integer     CHECK (template_version IS NULL OR template_version >= 1),
  pdf_key                   text        CHECK (pdf_key IS NULL OR pdf_key ~ '^receivables/[0-9a-f-]{36}/[0-9a-f-]{36}/receipts/[0-9a-f-]{36}\.pdf$'),
  rendered_receipt_version  integer     CHECK (rendered_receipt_version IS NULL OR rendered_receipt_version >= 1),
  rendered_at               timestamptz,
  delivered_receipt_version integer     CHECK (delivered_receipt_version IS NULL OR delivered_receipt_version >= 1),
  delivery_outcome          text        CHECK (delivery_outcome IS NULL OR delivery_outcome IN ('sent', 'skipped_no_channel', 'no_recipient')),
  created_at                timestamptz NOT NULL DEFAULT now(),
  updated_at                timestamptz NOT NULL DEFAULT now(),
  created_by                uuid,
  updated_by                uuid,
  deleted_at                timestamptz CHECK (deleted_at IS NULL),
  version                   integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  -- The row is the receipt's (id = receipt id) and its key names the receipt's own tenant, property and id.
  CONSTRAINT receipt_document_is_receipt CHECK (id = receipt_id),
  CONSTRAINT receipt_document_key_is_own CHECK (
    pdf_key IS NULL OR pdf_key = 'receivables/' || tenant_id::text || '/' || property_id::text || '/receipts/' || receipt_id::text || '.pdf'),
  CONSTRAINT receipt_document_rendered_fields CHECK (
    (pdf_key IS NULL) = (rendered_receipt_version IS NULL) AND (pdf_key IS NULL) = (rendered_at IS NULL)),
  CONSTRAINT receipt_document_delivery_fields CHECK ((delivered_receipt_version IS NULL) = (delivery_outcome IS NULL)),
  CONSTRAINT receipt_document_once UNIQUE (receipt_id),
  UNIQUE (tenant_id, property_id, id),
  CONSTRAINT receipt_document_receipt_same_property
    FOREIGN KEY (tenant_id, property_id, receipt_id) REFERENCES receivables.receipt (tenant_id, property_id, id)
);

CREATE FUNCTION receivables.receipt_document_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'receivables.receipt_document: a receipt document is never deleted (BR-MNY-03)' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.property_id IS DISTINCT FROM OLD.property_id OR NEW.receipt_id IS DISTINCT FROM OLD.receipt_id
     OR NEW.facts IS DISTINCT FROM OLD.facts OR NEW.template_version IS DISTINCT FROM OLD.template_version
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'receivables.receipt_document: the stored facts and template are fixed (RCT-03, OQ-100)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.pdf_key IS NOT NULL AND NEW.pdf_key IS DISTINCT FROM OLD.pdf_key THEN
    RAISE EXCEPTION 'receivables.receipt_document: the PDF key never changes' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.rendered_receipt_version IS NOT NULL
     AND (NEW.rendered_receipt_version IS NULL OR NEW.rendered_receipt_version < OLD.rendered_receipt_version) THEN
    RAISE EXCEPTION 'receivables.receipt_document: the rendered version only grows (OQ-128)' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.delivered_receipt_version IS NOT NULL
     AND (NEW.delivered_receipt_version IS NULL OR NEW.delivered_receipt_version < OLD.delivered_receipt_version) THEN
    RAISE EXCEPTION 'receivables.receipt_document: the delivered version only grows (OQ-128)' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER receipt_document_guard BEFORE UPDATE ON receivables.receipt_document
  FOR EACH ROW EXECUTE FUNCTION receivables.receipt_document_guard();
CREATE TRIGGER receipt_document_no_delete BEFORE DELETE ON receivables.receipt_document
  FOR EACH ROW EXECUTE FUNCTION receivables.receipt_document_guard();
CREATE TRIGGER receipt_document_no_truncate BEFORE TRUNCATE ON receivables.receipt_document
  FOR EACH STATEMENT EXECUTE FUNCTION receivables.forbid_mutation();

ALTER TABLE receivables.receipt_document ENABLE ROW LEVEL SECURITY;
ALTER TABLE receivables.receipt_document FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON receivables.receipt_document
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());
CREATE POLICY property_scope ON receivables.receipt_document AS RESTRICTIVE
  USING (platform.current_property_id() IS NULL OR property_id = platform.current_property_id())
  WITH CHECK (platform.current_property_id() IS NULL OR property_id = platform.current_property_id());

-- The runtime role reads, writes the row once and records renders and deliveries; never a delete.
REVOKE ALL ON receivables.receipt_document FROM ps_app;
GRANT SELECT, INSERT ON receivables.receipt_document TO ps_app;
GRANT UPDATE (pdf_key, rendered_receipt_version, rendered_at, delivered_receipt_version, delivery_outcome, updated_at, updated_by,
  version) ON receivables.receipt_document TO ps_app;
REVOKE ALL ON receivables.receipt_document FROM ps_system;
REVOKE ALL ON receivables.receipt_document FROM ps_readonly;

-- ---------- The receipt renderer's lease (RCT-01) ----------
-- 0040's inline check names the invoice and statement renderers; it is replaced forward to admit the receipt renderer.
ALTER TABLE receivables.render_claim DROP CONSTRAINT render_claim_consumer_check;
ALTER TABLE receivables.render_claim ADD CONSTRAINT render_claim_consumer_check CHECK (consumer IN (
  'receivables.invoice-pdf-renderer', 'receivables.statement-renderer', 'receivables.receipt-pdf-renderer'));

-- ---------- The template version an invoice printed (RCT-04, OQ-100) ----------
-- Recorded at the invoice's first render (the version in force when it was posted) and never changed, so a re-render (the O1
-- cancellation) prints the same template. Not part of the posted substance (the 0037 guard leaves it alone).
ALTER TABLE receivables.invoice ADD COLUMN document_template_version integer
  CHECK (document_template_version IS NULL OR document_template_version >= 1);
CREATE FUNCTION receivables.invoice_template_version_once() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.document_template_version IS NOT NULL AND NEW.document_template_version IS DISTINCT FROM OLD.document_template_version THEN
    RAISE EXCEPTION 'receivables.invoice: the template version an invoice printed never changes (OQ-100)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER invoice_template_version_once BEFORE UPDATE ON receivables.invoice
  FOR EACH ROW EXECUTE FUNCTION receivables.invoice_template_version_once();

-- ---------- RCT-08 / NFR-08: the public verification read ----------
-- The public page names no tenant: the token is its only input. The API computes the token's HMAC under every configured key
-- version and runs one ps_app transaction with NO tenant and NO property in context, setting only `app.receipt_verification`
-- (a comma-separated list of hex HMACs, transaction-local). This permissive policy then shows exactly the receipts whose stored
-- HMAC is in that list, for SELECT only; with a tenant in context it shows nothing beyond the tenant policy. No other table
-- gains a policy, so the transaction sees no payment, document or payer; the API reads the property name through tenancy's
-- published query under the receipt's own tenant. No ps_system scope is added (ADR-0004).
CREATE FUNCTION receivables.receipt_verification_hmacs() RETURNS text[]
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT string_to_array(NULLIF(current_setting('app.receipt_verification', true), ''), ',') $$;
GRANT EXECUTE ON FUNCTION receivables.receipt_verification_hmacs() TO ps_app;

CREATE POLICY receipt_verification ON receivables.receipt FOR SELECT TO ps_app
  USING (
    platform.current_tenant_id() IS NULL
    AND platform.current_property_id() IS NULL
    AND encode(token_hmac, 'hex') = ANY (receivables.receipt_verification_hmacs())
  );
