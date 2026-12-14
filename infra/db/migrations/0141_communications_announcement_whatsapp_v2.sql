-- 0141_communications_announcement_whatsapp_v2: the announcement's WhatsApp provider template `_v2` carries the link to the
-- announcement as a URL button (owner ruling R46, I7 slice 7 fix pass; COM-04, COM-15, OQ-421, OQ-433). Runs as ps_migrator in
-- CI like every migration. Touches only the `communications` schema. Forward only.
--
-- The v2 adds the variable `announcement.link`, sent as the announcement id (the last path segment of the link). Loaded
-- `pending` like every platform mapping (0117, 0132): the provider's approval moves it. Until an approved mapping carrying the
-- link exists, the announcement fan-out and preview skip WhatsApp as `template_not_approved` (no message, no alert); the v1
-- without the link is never used for an announcement. No template row is repointed here. Same approach as 0132.

ALTER TABLE communications.whatsapp_template NO FORCE ROW LEVEL SECURITY;

INSERT INTO communications.whatsapp_template
  (id, tenant_id, template_key, provider, provider_template_name, language, variables, body_preview, approval_status)
SELECT v.id::uuid, NULL, v.template_key, 'touchbaze', v.name, v.language, v.variables, v.body_preview, 'pending'
  FROM (VALUES
  ('01936f00-0141-7000-8001-000000000001', 'communications.announcement', 'ps_communications_announcement_v2', 'en', ARRAY['recipient.name', 'property.name', 'announcement.title', 'announcement.link']::text[], 'Hello {{1}}, a new notice at {{2}}: {{3}}. [Read it: button {{4}}]')
  ) AS v(id, template_key, name, language, variables, body_preview)
ON CONFLICT ON CONSTRAINT whatsapp_template_provider_name DO NOTHING;

ALTER TABLE communications.whatsapp_template FORCE ROW LEVEL SECURITY;
