-- 0082_receivables_receipt_reprint: duplicate copies of receipts, re-printed or re-sent by staff (RCT-07, RCT-05, OQ-108, OQ-161,
-- ADR-0004, ADR-0008; I5 slice 9, P1 behind rct.duplicate_reprint). Runs as ps_migrator. Touches only the receivables schema.
-- Forward only.
--
-- A copy is requested by a staff user, rendered once by the worker from the facts persisted at the receipt's first render (never a
-- new number), marked "Duplicate", under a PDF key of its own (receivables/<tenant>/<property>/receipts/<receipt>/<render>.pdf,
-- UUIDs only), and for a re-send delivered once to the payer through the notification port. The receipt's own document row is
-- never touched. A copy is never deleted; the request facts never change; the key and the delivery are each recorded once.

CREATE TABLE receivables.receipt_reprint (
  id                uuid        PRIMARY KEY,
  tenant_id         uuid        NOT NULL,
  property_id       uuid        NOT NULL,
  receipt_id        uuid        NOT NULL,
  kind              text        NOT NULL CHECK (kind IN ('print', 'resend')),
  requested_by      uuid        NOT NULL,
  receipt_version   integer     NOT NULL CHECK (receipt_version >= 1),
  pdf_key           text,
  rendered_at       timestamptz,
  delivery_outcome  text        CHECK (delivery_outcome IS NULL OR delivery_outcome IN ('sent', 'skipped_no_channel', 'no_recipient')),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid,
  updated_by        uuid,
  deleted_at        timestamptz CHECK (deleted_at IS NULL),
  version           integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  CONSTRAINT receipt_reprint_rendered_fields CHECK ((pdf_key IS NULL) = (rendered_at IS NULL)),
  -- ADR-0008: the key is a render key of this row's own receipt.
  CONSTRAINT receipt_reprint_key_is_own CHECK (
    pdf_key IS NULL OR (
      starts_with(pdf_key, 'receivables/' || tenant_id::text || '/' || property_id::text || '/receipts/' || receipt_id::text || '/')
      AND pdf_key ~ '^receivables/[0-9a-f-]{36}/[0-9a-f-]{36}/receipts/[0-9a-f-]{36}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.pdf$')),
  -- A delivery is recorded only for a re-send, and only once the copy is rendered.
  CONSTRAINT receipt_reprint_delivery CHECK (delivery_outcome IS NULL OR (kind = 'resend' AND pdf_key IS NOT NULL)),
  UNIQUE (tenant_id, property_id, id),
  CONSTRAINT receipt_reprint_receipt_same_property
    FOREIGN KEY (tenant_id, property_id, receipt_id) REFERENCES receivables.receipt (tenant_id, property_id, id)
);
CREATE INDEX receipt_reprint_of_receipt ON receivables.receipt_reprint (tenant_id, property_id, receipt_id, created_at DESC);

CREATE FUNCTION receivables.receipt_reprint_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'receivables.receipt_reprint: a receipt copy is never deleted (RCT-07)' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.property_id IS DISTINCT FROM OLD.property_id OR NEW.receipt_id IS DISTINCT FROM OLD.receipt_id
     OR NEW.kind IS DISTINCT FROM OLD.kind OR NEW.requested_by IS DISTINCT FROM OLD.requested_by
     OR NEW.receipt_version IS DISTINCT FROM OLD.receipt_version OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'receivables.receipt_reprint: the request of a copy is fixed (RCT-07)' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.pdf_key IS NOT NULL AND (NEW.pdf_key IS DISTINCT FROM OLD.pdf_key OR NEW.rendered_at IS DISTINCT FROM OLD.rendered_at) THEN
    RAISE EXCEPTION 'receivables.receipt_reprint: a copy is rendered once (RCT-07)' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.delivery_outcome IS NOT NULL AND NEW.delivery_outcome IS DISTINCT FROM OLD.delivery_outcome THEN
    RAISE EXCEPTION 'receivables.receipt_reprint: a re-send is delivered once (RCT-07)' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER receipt_reprint_guard BEFORE UPDATE ON receivables.receipt_reprint
  FOR EACH ROW EXECUTE FUNCTION receivables.receipt_reprint_guard();
CREATE TRIGGER receipt_reprint_no_delete BEFORE DELETE ON receivables.receipt_reprint
  FOR EACH ROW EXECUTE FUNCTION receivables.receipt_reprint_guard();
CREATE TRIGGER receipt_reprint_no_truncate BEFORE TRUNCATE ON receivables.receipt_reprint
  FOR EACH STATEMENT EXECUTE FUNCTION receivables.forbid_mutation();

ALTER TABLE receivables.receipt_reprint ENABLE ROW LEVEL SECURITY;
ALTER TABLE receivables.receipt_reprint FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON receivables.receipt_reprint
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());
CREATE POLICY property_scope ON receivables.receipt_reprint AS RESTRICTIVE
  USING (platform.current_property_id() IS NULL OR property_id = platform.current_property_id())
  WITH CHECK (platform.current_property_id() IS NULL OR property_id = platform.current_property_id());

-- The runtime role reads, writes the request once and records the render and the delivery; never a delete.
REVOKE ALL ON receivables.receipt_reprint FROM ps_app;
GRANT SELECT, INSERT ON receivables.receipt_reprint TO ps_app;
GRANT UPDATE (pdf_key, rendered_at, delivery_outcome, updated_at, updated_by, version) ON receivables.receipt_reprint TO ps_app;
REVOKE ALL ON receivables.receipt_reprint FROM ps_system;
REVOKE ALL ON receivables.receipt_reprint FROM ps_readonly;
