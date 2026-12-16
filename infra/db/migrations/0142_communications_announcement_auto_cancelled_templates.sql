-- 0142_communications_announcement_auto_cancelled_templates: the platform templates of the staff notice
-- communications.announcement.auto_cancelled (owner ruling R47, I7 slice 7 fix pass; COM-04, COM-05, COM-15, OQ-434, OQ-438).
-- Runs as ps_migrator in CI like every migration. Touches only the `communications` schema. Forward only.
--
-- The notice tells the author that the system cancelled a scheduled announcement at fire time (plan limit, empty audience or
-- more than 24 hours late). The intake asks for it in-app only (R47). Like every catalogue key (OQ-331, COM-05, COM-15) it has
-- a platform default per text channel and a v1 WhatsApp mapping, loaded `pending`; one `loaded` revision per default (OQ-349).
-- The texts equal PLATFORM_DEFAULT_TEMPLATES and PLATFORM_WHATSAPP_MAPPINGS. Same approach as 0117.

ALTER TABLE communications.whatsapp_template NO FORCE ROW LEVEL SECURITY;
ALTER TABLE communications.notification_template NO FORCE ROW LEVEL SECURITY;
ALTER TABLE communications.notification_template_revision NO FORCE ROW LEVEL SECURITY;

INSERT INTO communications.whatsapp_template
  (id, tenant_id, template_key, provider, provider_template_name, language, variables, body_preview, approval_status)
SELECT v.id::uuid, NULL, v.template_key, 'touchbaze', v.name, v.language, v.variables, v.body_preview, 'pending'
  FROM (VALUES
  ('01936f00-0142-7000-8001-000000000001', 'communications.announcement.auto_cancelled', 'ps_communications_announcement_auto_cancelled_v1', 'en', ARRAY['recipient.name', 'property.name', 'announcement.title', 'announcement.cancelReason']::text[], 'Hello {{1}}, Announcement not sent at {{2}}: {{3}}, {{4}}.')
  ) AS v(id, template_key, name, language, variables, body_preview)
ON CONFLICT ON CONSTRAINT whatsapp_template_provider_name DO NOTHING;

INSERT INTO communications.notification_template
  (id, tenant_id, property_id, template_key, channel, language, subject, body)
SELECT v.id::uuid, NULL, NULL, v.template_key, v.channel, v.language, v.subject, v.body
  FROM (VALUES
  ('01936f00-0142-7000-8002-000000000001', 'communications.announcement.auto_cancelled', 'in_app', 'en', 'Announcement not sent: {{announcement.title}}', 'Your scheduled announcement "{{announcement.title}}" was cancelled and not sent: {{announcement.cancelReason}}.'),
  ('01936f00-0142-7000-8002-000000000002', 'communications.announcement.auto_cancelled', 'email', 'en', 'Announcement not sent: {{announcement.title}}', E'Dear {{recipient.name}},\n\nYour scheduled announcement "{{announcement.title}}" was cancelled and not sent: {{announcement.cancelReason}}.\n\nRegards,\n{{property.name}}')
  ) AS v(id, template_key, channel, language, subject, body)
ON CONFLICT (tenant_id, property_id, template_key, channel, language) WHERE deleted_at IS NULL DO NOTHING;

INSERT INTO communications.notification_template
  (id, tenant_id, property_id, template_key, channel, language, whatsapp_template_id)
SELECT v.id, NULL, NULL, v.template_key, 'whatsapp', v.language, w.id
  FROM (VALUES
  ('01936f00-0142-7000-8003-000000000001'::uuid, 'communications.announcement.auto_cancelled', 'ps_communications_announcement_auto_cancelled_v1', 'en')
  ) AS v(id, template_key, name, language)
  JOIN communications.whatsapp_template w
    ON w.tenant_id IS NULL AND w.provider = 'touchbaze' AND w.provider_template_name = v.name AND w.language = v.language
ON CONFLICT (tenant_id, property_id, template_key, channel, language) WHERE deleted_at IS NULL DO NOTHING;

INSERT INTO communications.notification_template_revision
  (id, tenant_id, property_id, template_id, template_version, template_key, channel, language, subject, body,
   whatsapp_template_id, change)
SELECT v.id, NULL, NULL, t.id, t.version, t.template_key, t.channel, t.language, t.subject, t.body, t.whatsapp_template_id,
       'loaded'
  FROM (VALUES
  ('01936f00-0142-7000-8004-000000000001'::uuid, 'communications.announcement.auto_cancelled', 'in_app', 'en'),
  ('01936f00-0142-7000-8004-000000000002'::uuid, 'communications.announcement.auto_cancelled', 'email', 'en'),
  ('01936f00-0142-7000-8004-000000000003'::uuid, 'communications.announcement.auto_cancelled', 'whatsapp', 'en')
  ) AS v(id, template_key, channel, language)
  JOIN communications.notification_template t
    ON t.tenant_id IS NULL AND t.deleted_at IS NULL AND t.template_key = v.template_key AND t.channel = v.channel
   AND t.language = v.language
ON CONFLICT DO NOTHING;

ALTER TABLE communications.notification_template_revision FORCE ROW LEVEL SECURITY;
ALTER TABLE communications.notification_template FORCE ROW LEVEL SECURITY;
ALTER TABLE communications.whatsapp_template FORCE ROW LEVEL SECURITY;
