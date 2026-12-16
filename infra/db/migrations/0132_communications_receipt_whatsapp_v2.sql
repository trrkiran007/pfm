-- 0132_communications_receipt_whatsapp_v2: the receipt notices' WhatsApp provider templates `_v2` carry the receipt link as a URL
-- button (owner ruling R32, I7 slice 5 fix pass; OQ-388, COM-15, RCT-01). Runs as ps_migrator in CI like every migration.
-- Touches only the `communications` schema. Forward only.
--
-- Each v2 mapping adds the variable `receipt.link`, sent as the receipt id (the last path segment of the link; never a receipt
-- number, ADR-0008). Loaded `pending` like every platform mapping (0117): the provider's approval moves it, and dispatch keeps
-- sending the v1 the template row names until its v2 is approved (supersedingWhatsAppMapping, ADR-0018 addendum D). No template
-- row is repointed here. Same approach as 0117: the owner lifts FORCE RLS for this transaction only, then restores it.

ALTER TABLE communications.whatsapp_template NO FORCE ROW LEVEL SECURITY;

INSERT INTO communications.whatsapp_template
  (id, tenant_id, template_key, provider, provider_template_name, language, variables, body_preview, approval_status)
SELECT v.id::uuid, NULL, v.template_key, 'touchbaze', v.name, v.language, v.variables, v.body_preview, 'pending'
  FROM (VALUES
  ('01936f00-0132-7000-8001-000000000001', 'receivables.receipt.issued', 'ps_receivables_receipt_issued_v2', 'en', ARRAY['recipient.name', 'property.name', 'receipt.number', 'receipt.amount', 'receipt.date', 'receipt.link']::text[], 'Hello {{1}}, Receipt for at {{2}}: {{3}}, {{4}}, {{5}}. [View receipt: button {{6}}]'),
  ('01936f00-0132-7000-8001-000000000002', 'receivables.receipt.provisional', 'ps_receivables_receipt_provisional_v2', 'en', ARRAY['recipient.name', 'property.name', 'receipt.number', 'receipt.amount', 'receipt.date', 'receipt.link']::text[], 'Hello {{1}}, Provisional receipt at {{2}}: {{3}}, {{4}}, {{5}}. [View receipt: button {{6}}]'),
  ('01936f00-0132-7000-8001-000000000003', 'receivables.receipt.cancelled', 'ps_receivables_receipt_cancelled_v2', 'en', ARRAY['recipient.name', 'property.name', 'receipt.number', 'receipt.amount', 'receipt.date', 'receipt.link']::text[], 'Hello {{1}}, Receipt cancelled at {{2}}: {{3}}, {{4}}, {{5}}. [View receipt: button {{6}}]'),
  ('01936f00-0132-7000-8001-000000000004', 'receivables.receipt.duplicate', 'ps_receivables_receipt_duplicate_v2', 'en', ARRAY['recipient.name', 'property.name', 'receipt.number', 'receipt.amount', 'receipt.date', 'receipt.link']::text[], 'Hello {{1}}, Copy of receipt at {{2}}: {{3}}, {{4}}, {{5}}. [View receipt: button {{6}}]')
  ) AS v(id, template_key, name, language, variables, body_preview)
ON CONFLICT ON CONSTRAINT whatsapp_template_provider_name DO NOTHING;

ALTER TABLE communications.whatsapp_template FORCE ROW LEVEL SECURITY;
