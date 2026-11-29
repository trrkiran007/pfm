-- 0079_receivables_document_number_tail_indexes: the number search without its series prefix (OQ-170, ADR-0008 addendum C;
-- I5 slice 7 fix pass). Runs as ps_migrator. Touches only the receivables schema. Forward only; indexes only (no column, policy
-- or grant changes).
--
-- The staff lists of invoices and receipts accept `YYYY/NNNNNN`, matched exactly against the part of the display number after
-- its prefix (the text after the first '/'); never a partial or LIKE match. These indexes serve that exact match inside one
-- tenant and property. The number stays a display field, never a lookup key (ADR-0008).

CREATE INDEX receipt_property_number_tail_idx
  ON receivables.receipt (tenant_id, property_id, (substr(number, strpos(number, '/') + 1)));
CREATE INDEX invoice_property_number_tail_idx
  ON receivables.invoice (tenant_id, property_id, (substr(number, strpos(number, '/') + 1)))
  WHERE number IS NOT NULL;
