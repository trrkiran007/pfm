-- 0106_receivables_account_standing_idx: BR-BKG-06 / AMN-05 / OQ-219 / ADR-0011 ruling 2 (I6 slice 7). Receivables' published
-- AccountStanding query reads, for a batch of billable accounts, the invoices that may be overdue on the caller's property day:
-- posted or partially paid, not deleted, due before today. This partial index answers that read by account and due date without
-- touching paid, cancelled or draft rows; the domain re-checks `isOverdue` on every row read.
-- Runs as ps_migrator. Touches only the `receivables` schema. Forward only, additive (an index).

CREATE INDEX invoice_open_by_account_due ON receivables.invoice (tenant_id, property_id, account_id, due_date)
  WHERE status IN ('posted', 'partially_paid') AND deleted_at IS NULL;
