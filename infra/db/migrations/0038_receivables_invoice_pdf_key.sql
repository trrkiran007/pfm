-- 0038_receivables_invoice_pdf_key: the storage key of an invoice's rendered PDF (BIL-07, I4 slice 7). Runs as ps_migrator.
-- Touches only the receivables schema. The key names UUIDs only (ADR-0008; never a number). It is not part of the posted
-- substance, so the guard of 0037 leaves it alone: the worker sets it once the PDF is stored, in its own transaction.
-- A rendered PDF is never replaced: the key is set once and never changes (a re-render writes the same key).

ALTER TABLE receivables.invoice ADD COLUMN pdf_key text
  CHECK (pdf_key IS NULL OR pdf_key ~ '^receivables/[0-9a-f-]{36}/[0-9a-f-]{36}/invoices/[0-9a-f-]{36}\.pdf$');

-- M1 (I4 slice 7 fix 2, ADR-0008): the key names exactly the row's own tenant, property and id (equality, not a shape).
ALTER TABLE receivables.invoice ADD CONSTRAINT invoice_pdf_key_owner CHECK (
  pdf_key IS NULL OR pdf_key = 'receivables/' || tenant_id::text || '/' || property_id::text || '/invoices/' || id::text || '.pdf');

CREATE FUNCTION receivables.invoice_pdf_key_once() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.pdf_key IS NOT NULL AND NEW.pdf_key IS DISTINCT FROM OLD.pdf_key THEN
    RAISE EXCEPTION 'receivables.invoice: a rendered invoice PDF key never changes' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER invoice_pdf_key_once BEFORE UPDATE ON receivables.invoice
  FOR EACH ROW EXECUTE FUNCTION receivables.invoice_pdf_key_once();
