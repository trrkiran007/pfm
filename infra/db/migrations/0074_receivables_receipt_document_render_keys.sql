-- 0074_receivables_receipt_document_render_keys: a PDF key per render of a receipt (RCT-01; I5 slice 6 fix F2, architect M2).
-- Runs as ps_migrator. Touches only the receivables schema. Forward only: 0073 is not edited.
--
-- 0073 kept one key per receipt and refused any change of it, so a re-render (a reversal, a cheque clearing) overwrote the object
-- in place, and a stalled older render finishing after a newer one could replace the newer PDF. From here every render writes
-- receivables/{tenant}/{property}/receipts/{receipt}/{render}.pdf (UUIDs only, ADR-0008) and the recorded key changes only
-- together with a newer rendered receipt version (the monotonic guard). The 0073 single-key form stays readable for rows
-- written before this migration (expand): it is accepted where it is stored but can never be written again.

ALTER TABLE receivables.receipt_document DROP CONSTRAINT receipt_document_key_is_own;
ALTER TABLE receivables.receipt_document DROP CONSTRAINT receipt_document_pdf_key_check;
ALTER TABLE receivables.receipt_document ADD CONSTRAINT receipt_document_key_is_own CHECK (
  pdf_key IS NULL
  OR pdf_key = 'receivables/' || tenant_id::text || '/' || property_id::text || '/receipts/' || receipt_id::text || '.pdf'
  OR (
    starts_with(pdf_key, 'receivables/' || tenant_id::text || '/' || property_id::text || '/receipts/' || receipt_id::text || '/')
    AND pdf_key ~ '^receivables/[0-9a-f-]{36}/[0-9a-f-]{36}/receipts/[0-9a-f-]{36}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.pdf$'
  ));

CREATE OR REPLACE FUNCTION receivables.receipt_document_guard() RETURNS trigger LANGUAGE plpgsql AS $$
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
  -- F2: a new key is always a render key (never the 0073 single-key form), and once a key is recorded it changes only together
  -- with a newer rendered version.
  IF NEW.pdf_key IS DISTINCT FROM OLD.pdf_key THEN
    IF NEW.pdf_key IS NULL OR NEW.pdf_key !~ '/receipts/[0-9a-f-]{36}/[0-9a-f-]{36}\.pdf$' THEN
      RAISE EXCEPTION 'receivables.receipt_document: a PDF key names its render (F2)' USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.pdf_key IS NOT NULL
       AND (NEW.rendered_receipt_version IS NULL OR OLD.rendered_receipt_version IS NULL
            OR NEW.rendered_receipt_version <= OLD.rendered_receipt_version) THEN
      RAISE EXCEPTION 'receivables.receipt_document: the PDF key changes only with a newer rendered version (F2)'
        USING ERRCODE = 'check_violation';
    END IF;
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
