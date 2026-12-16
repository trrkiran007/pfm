-- 0136_receivables_invoice_open_due_idx_numbered: the open-invoice due-date index of 0134 covers numbered open invoices only
-- (COM-03, BR-BKG-06; I7 slice 6). Runs as ps_migrator. Touches only the `receivables` schema. Forward only.
--
-- 0134's predicate equals 0106's (`invoice_open_by_account_due`), so the planner could answer the BR-BKG-06 account standing
-- read from 0134's index with the accounts left as a filter. With `number IS NOT NULL` added, the predicate is one the standing
-- read does not imply, so only reads that name it (the dues reminder read, `DuesReminderQuery.openInvoicesDueOn`) take this
-- index. It excludes no open invoice: 0031's `invoice_number_iff_posted` gives every posted or partially paid invoice its
-- number. A presence test only; the number is never a lookup key (ADR-0008). Same name, same key.
DROP INDEX receivables.invoice_open_by_due_date;
CREATE INDEX invoice_open_by_due_date ON receivables.invoice (tenant_id, property_id, due_date)
  WHERE status IN ('posted', 'partially_paid') AND deleted_at IS NULL AND number IS NOT NULL;
