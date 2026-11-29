-- 0087_receivables_receipt_copy_render: the render of a receipt copy (RCT-07, owner ruling R5 and coordinator default C8,
-- 2026-11-29; I5 slice 9 fix). Runs as ps_migrator. Touches only the receivables schema. Forward only; expand only.
--
-- C8: a copy render takes a lease like the original render (render_claim, 0040/0073), under its own holder
-- `receivables.receipt-copy-renderer`, whose subject is the property: at most one copy of a property renders at a time, and the
-- first renders (their own holder) are never held back. The copy records the receipt version it printed, once, with its key.

ALTER TABLE receivables.render_claim DROP CONSTRAINT render_claim_consumer_check;
ALTER TABLE receivables.render_claim ADD CONSTRAINT render_claim_consumer_check CHECK (consumer IN (
  'receivables.invoice-pdf-renderer', 'receivables.statement-renderer', 'receivables.receipt-pdf-renderer',
  'receivables.receipt-copy-renderer'));

ALTER TABLE receivables.receipt_reprint
  ADD COLUMN rendered_receipt_version integer CHECK (rendered_receipt_version IS NULL OR rendered_receipt_version >= 1);
-- Recorded with the key, never before (a 0082 row rendered before this column reads null: the version was not recorded then).
ALTER TABLE receivables.receipt_reprint
  ADD CONSTRAINT receipt_reprint_rendered_version CHECK (rendered_receipt_version IS NULL OR pdf_key IS NOT NULL);

-- The 0082 guard with the printed version fixed once recorded.
CREATE OR REPLACE FUNCTION receivables.receipt_reprint_guard() RETURNS trigger LANGUAGE plpgsql AS $$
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
  IF OLD.pdf_key IS NOT NULL AND (NEW.pdf_key IS DISTINCT FROM OLD.pdf_key OR NEW.rendered_at IS DISTINCT FROM OLD.rendered_at
     OR NEW.rendered_receipt_version IS DISTINCT FROM OLD.rendered_receipt_version) THEN
    RAISE EXCEPTION 'receivables.receipt_reprint: a copy is rendered once (RCT-07)' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.delivery_outcome IS NOT NULL AND NEW.delivery_outcome IS DISTINCT FROM OLD.delivery_outcome THEN
    RAISE EXCEPTION 'receivables.receipt_reprint: a re-send is delivered once (RCT-07)' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

GRANT UPDATE (rendered_receipt_version) ON receivables.receipt_reprint TO ps_app;
