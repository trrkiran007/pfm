-- 0134_receivables_invoice_open_due_idx: the open invoices of a property by due date, for the dues reminders (COM-03, OQ-337;
-- I7 slice 6). Runs as ps_migrator. Touches only the `receivables` schema. Forward only.
--
-- Receivables' published `DuesReminderQuery.openInvoicesDueOn` reads the open invoices (posted or partially paid, not deleted)
-- of one property due on a handful of dates, once a day per property. 0106's index leads with the account; this one leads with
-- the property and the due date, so the read is one index range per date. Opening invoices are included (OQ-337).
CREATE INDEX invoice_open_by_due_date ON receivables.invoice (tenant_id, property_id, due_date)
  WHERE status IN ('posted', 'partially_paid') AND deleted_at IS NULL;
