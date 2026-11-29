-- 0077_receivables_collections_indexes: the reads of I5 slice 7 (PAY-10 daily collections, ADR-0008 A1 receipt number search).
-- Runs as ps_migrator. Touches only the receivables schema. Forward only; indexes only (no column, policy or grant changes).
--
-- The daily collection summary reads, for one tenant and property, the receipts issued on a property-local day, the receipts
-- cancelled within that day's instants and the payments waiting for confirmation recorded within them (the last served by
-- payment_property_state_idx of 0050). The staff number search matches the display number exactly inside one property; it is
-- a filter of the receipt list, never a lookup key (ADR-0008).

CREATE INDEX receipt_property_issue_date_idx ON receivables.receipt (tenant_id, property_id, issue_date);
CREATE INDEX receipt_property_cancelled_at_idx ON receivables.receipt (tenant_id, property_id, cancelled_at)
  WHERE cancelled_at IS NOT NULL;
CREATE INDEX receipt_property_number_idx ON receivables.receipt (tenant_id, property_id, number);
