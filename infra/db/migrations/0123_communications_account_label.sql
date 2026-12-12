-- 0123_communications_account_label: the receivables notices name the billed account (COM-05; owner ruling R22 / OQ-369,
-- 2026-12-12). I7 slice 3 fix pass. Runs as ps_migrator in CI like every migration. Touches only the `communications` schema.
-- Forward only; 0117 is never edited.
--
-- A membership account has no unit (the Meadows Club), so `{{term.unit}} {{unit.code}}` could never render for it and COM-05
-- refuses a blank. The invoice, receipt, payment and dues platform defaults (in-app and email) name `{{account.label}}` instead:
-- the unit code, or the member number when the account has no unit. Each rewritten default moves to its next version and gets a
-- `loaded` revision with the new text (OQ-349: the revision history stays append-only; in-app items written before keep the
-- revision they were written with). The WhatsApp mappings of these keys carry no unit variable and are unchanged. A default a
-- database already rewrote (it no longer names `{{unit.code}}`) is left as it is. Property overrides are not touched.
--
-- Same approach as 0117: the owner lifts FORCE RLS for this transaction only, then restores it (platform rows, tenant NULL).

ALTER TABLE communications.notification_template NO FORCE ROW LEVEL SECURITY;
ALTER TABLE communications.notification_template_revision NO FORCE ROW LEVEL SECURITY;

UPDATE communications.notification_template t
   SET subject = v.subject, body = v.body, version = t.version + 1, updated_at = now()
  FROM (VALUES
  ('receivables.invoice.issued', 'in_app', 'en', 'Invoice {{invoice.number}} for {{account.label}}', 'Invoice {{invoice.number}} of {{invoice.total}} for {{account.label}} is due on {{invoice.dueDate}}. View and pay: {{invoice.link}}'),
  ('receivables.invoice.issued', 'email', 'en', 'Invoice {{invoice.number}} for {{account.label}}', E'Dear {{recipient.name}},\n\nInvoice {{invoice.number}} of {{invoice.total}} for {{account.label}} is due on {{invoice.dueDate}}. View and pay: {{invoice.link}}\n\nRegards,\n{{property.name}}'),
  ('receivables.receipt.issued', 'in_app', 'en', 'Receipt {{receipt.number}} for {{account.label}}', 'We received {{receipt.amount}} on {{receipt.date}} for {{account.label}}. Receipt {{receipt.number}}: {{receipt.link}}'),
  ('receivables.receipt.issued', 'email', 'en', 'Receipt {{receipt.number}} for {{account.label}}', E'Dear {{recipient.name}},\n\nWe received {{receipt.amount}} on {{receipt.date}} for {{account.label}}. Receipt {{receipt.number}}: {{receipt.link}}\n\nRegards,\n{{property.name}}'),
  ('receivables.receipt.provisional', 'in_app', 'en', 'Provisional receipt {{receipt.number}}', 'Your cheque of {{receipt.amount}} dated {{receipt.date}} for {{account.label}} is received, subject to realisation. Provisional receipt {{receipt.number}}: {{receipt.link}}'),
  ('receivables.receipt.provisional', 'email', 'en', 'Provisional receipt {{receipt.number}}', E'Dear {{recipient.name}},\n\nYour cheque of {{receipt.amount}} dated {{receipt.date}} for {{account.label}} is received, subject to realisation. Provisional receipt {{receipt.number}}: {{receipt.link}}\n\nRegards,\n{{property.name}}'),
  ('receivables.receipt.cancelled', 'in_app', 'en', 'Receipt {{receipt.number}} cancelled', 'Receipt {{receipt.number}} of {{receipt.amount}} for {{account.label}} has been cancelled. Details: {{receipt.link}}'),
  ('receivables.receipt.cancelled', 'email', 'en', 'Receipt {{receipt.number}} cancelled', E'Dear {{recipient.name}},\n\nReceipt {{receipt.number}} of {{receipt.amount}} for {{account.label}} has been cancelled. Details: {{receipt.link}}\n\nRegards,\n{{property.name}}'),
  ('receivables.receipt.duplicate', 'in_app', 'en', 'Copy of receipt {{receipt.number}}', 'Here is a copy of receipt {{receipt.number}} of {{receipt.amount}} dated {{receipt.date}} for {{account.label}}: {{receipt.link}}'),
  ('receivables.receipt.duplicate', 'email', 'en', 'Copy of receipt {{receipt.number}}', E'Dear {{recipient.name}},\n\nHere is a copy of receipt {{receipt.number}} of {{receipt.amount}} dated {{receipt.date}} for {{account.label}}: {{receipt.link}}\n\nRegards,\n{{property.name}}'),
  ('receivables.payment.paid-meanwhile', 'in_app', 'en', 'Your payment was kept as advance credit', 'Your payment of {{payment.amount}} on {{payment.date}} for {{account.label}} arrived after the dues were settled, so it is kept as advance credit. Details: {{payment.link}}'),
  ('receivables.payment.paid-meanwhile', 'email', 'en', 'Your payment was kept as advance credit', E'Dear {{recipient.name}},\n\nYour payment of {{payment.amount}} on {{payment.date}} for {{account.label}} arrived after the dues were settled, so it is kept as advance credit. Details: {{payment.link}}\n\nRegards,\n{{property.name}}'),
  ('receivables.payment.failed', 'in_app', 'en', 'Your payment did not go through', 'Your payment of {{payment.amount}} on {{payment.date}} for {{account.label}} did not go through. No money was taken. Try again: {{payment.link}}'),
  ('receivables.payment.failed', 'email', 'en', 'Your payment did not go through', E'Dear {{recipient.name}},\n\nYour payment of {{payment.amount}} on {{payment.date}} for {{account.label}} did not go through. No money was taken. Try again: {{payment.link}}\n\nRegards,\n{{property.name}}'),
  ('receivables.cheque.bounced', 'in_app', 'en', 'Your cheque was returned', 'Your cheque of {{payment.amount}} dated {{payment.date}} for {{account.label}} was returned unpaid. The dues are open again: {{payment.link}}'),
  ('receivables.cheque.bounced', 'email', 'en', 'Your cheque was returned', E'Dear {{recipient.name}},\n\nYour cheque of {{payment.amount}} dated {{payment.date}} for {{account.label}} was returned unpaid. The dues are open again: {{payment.link}}\n\nRegards,\n{{property.name}}'),
  ('receivables.payment.reversed', 'in_app', 'en', 'A payment was reversed', 'The payment of {{payment.amount}} on {{payment.date}} for {{account.label}} was reversed. Details: {{payment.link}}'),
  ('receivables.payment.reversed', 'email', 'en', 'A payment was reversed', E'Dear {{recipient.name}},\n\nThe payment of {{payment.amount}} on {{payment.date}} for {{account.label}} was reversed. Details: {{payment.link}}\n\nRegards,\n{{property.name}}'),
  ('receivables.dues.reminder', 'in_app', 'en', '{{term.maintenance}} due for {{account.label}}', 'A balance of {{invoice.balance}} on invoice {{invoice.number}} for {{account.label}} is due on {{invoice.dueDate}}. Pay now: {{invoice.link}}'),
  ('receivables.dues.reminder', 'email', 'en', '{{term.maintenance}} due for {{account.label}}', E'Dear {{recipient.name}},\n\nA balance of {{invoice.balance}} on invoice {{invoice.number}} for {{account.label}} is due on {{invoice.dueDate}}. Pay now: {{invoice.link}}\n\nRegards,\n{{property.name}}')
  ) AS v(template_key, channel, language, subject, body)
 WHERE t.tenant_id IS NULL AND t.property_id IS NULL AND t.deleted_at IS NULL
   AND t.template_key = v.template_key AND t.channel = v.channel AND t.language = v.language
   AND (t.subject LIKE '%{{unit.code}}%' OR t.body LIKE '%{{unit.code}}%');

INSERT INTO communications.notification_template_revision
  (id, tenant_id, property_id, template_id, template_version, template_key, channel, language, subject, body,
   whatsapp_template_id, change)
SELECT v.id, NULL, NULL, t.id, t.version, t.template_key, t.channel, t.language, t.subject, t.body, t.whatsapp_template_id,
       'loaded'
  FROM (VALUES
  ('01936f00-0123-7000-8004-000000000001'::uuid, 'receivables.invoice.issued', 'in_app', 'en'),
  ('01936f00-0123-7000-8004-000000000002'::uuid, 'receivables.invoice.issued', 'email', 'en'),
  ('01936f00-0123-7000-8004-000000000003'::uuid, 'receivables.receipt.issued', 'in_app', 'en'),
  ('01936f00-0123-7000-8004-000000000004'::uuid, 'receivables.receipt.issued', 'email', 'en'),
  ('01936f00-0123-7000-8004-000000000005'::uuid, 'receivables.receipt.provisional', 'in_app', 'en'),
  ('01936f00-0123-7000-8004-000000000006'::uuid, 'receivables.receipt.provisional', 'email', 'en'),
  ('01936f00-0123-7000-8004-000000000007'::uuid, 'receivables.receipt.cancelled', 'in_app', 'en'),
  ('01936f00-0123-7000-8004-000000000008'::uuid, 'receivables.receipt.cancelled', 'email', 'en'),
  ('01936f00-0123-7000-8004-000000000009'::uuid, 'receivables.receipt.duplicate', 'in_app', 'en'),
  ('01936f00-0123-7000-8004-00000000000a'::uuid, 'receivables.receipt.duplicate', 'email', 'en'),
  ('01936f00-0123-7000-8004-00000000000b'::uuid, 'receivables.payment.paid-meanwhile', 'in_app', 'en'),
  ('01936f00-0123-7000-8004-00000000000c'::uuid, 'receivables.payment.paid-meanwhile', 'email', 'en'),
  ('01936f00-0123-7000-8004-00000000000d'::uuid, 'receivables.payment.failed', 'in_app', 'en'),
  ('01936f00-0123-7000-8004-00000000000e'::uuid, 'receivables.payment.failed', 'email', 'en'),
  ('01936f00-0123-7000-8004-00000000000f'::uuid, 'receivables.cheque.bounced', 'in_app', 'en'),
  ('01936f00-0123-7000-8004-000000000010'::uuid, 'receivables.cheque.bounced', 'email', 'en'),
  ('01936f00-0123-7000-8004-000000000011'::uuid, 'receivables.payment.reversed', 'in_app', 'en'),
  ('01936f00-0123-7000-8004-000000000012'::uuid, 'receivables.payment.reversed', 'email', 'en'),
  ('01936f00-0123-7000-8004-000000000013'::uuid, 'receivables.dues.reminder', 'in_app', 'en'),
  ('01936f00-0123-7000-8004-000000000014'::uuid, 'receivables.dues.reminder', 'email', 'en')
  ) AS v(id, template_key, channel, language)
  JOIN communications.notification_template t
    ON t.tenant_id IS NULL AND t.deleted_at IS NULL AND t.template_key = v.template_key AND t.channel = v.channel
   AND t.language = v.language
 WHERE t.body LIKE '%{{account.label}}%' OR t.subject LIKE '%{{account.label}}%'
ON CONFLICT DO NOTHING;

ALTER TABLE communications.notification_template_revision FORCE ROW LEVEL SECURITY;
ALTER TABLE communications.notification_template FORCE ROW LEVEL SECURITY;
