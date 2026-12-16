-- 0131_communications_fix_pass_texts: the staff confirmation and approval texts name the account, and the plan-limit email signs
-- off with the tenant (owner ruling R32, I7 slice 5 fix pass; OQ-387, OQ-388; COM-05). Runs as ps_migrator in CI like every
-- migration. Touches only the `communications` schema. Forward only; 0117 is never edited (R6 / OQ-348).
--
-- OQ-387: `staff.payment.confirmation_needed` and `staff.booking.approval_needed` (in-app and email) name {{account.label}} (the
-- unit code, or the member number of a club member without a unit) instead of `{{term.unit}} {{unit.code}}`, which could not
-- render for a membership account. OQ-388: `communications.plan_limit_reached` is a tenant-level notice without a property; its
-- email signs off with {{tenant.name}}. Each rewritten default moves to its next version and gets a `loaded` revision with the
-- new text (OQ-349). A default already rewritten is left as it is; property overrides are not touched. Same approach as 0127.

ALTER TABLE communications.notification_template NO FORCE ROW LEVEL SECURITY;
ALTER TABLE communications.notification_template_revision NO FORCE ROW LEVEL SECURITY;

UPDATE communications.notification_template t
   SET subject = v.subject, body = v.body, version = t.version + 1, updated_at = now()
  FROM (VALUES
  ('staff.booking.approval_needed', 'in_app', 'en', 'Approval needed: {{booking.amenity}} for {{member.name}}', '{{member.name}} ({{account.label}}) asked to book {{booking.amenity}} from {{booking.start}} to {{booking.end}}. Review: {{booking.link}}'),
  ('staff.booking.approval_needed', 'email', 'en', 'Approval needed: {{booking.amenity}} for {{member.name}}', E'Dear {{recipient.name}},\n\n{{member.name}} ({{account.label}}) asked to book {{booking.amenity}} from {{booking.start}} to {{booking.end}}. Review: {{booking.link}}\n\nRegards,\n{{property.name}}'),
  ('staff.payment.confirmation_needed', 'in_app', 'en', 'Payment confirmation needed: {{payment.amount}}', 'A payment of {{payment.amount}} from {{payer.name}} on {{payment.date}} for {{account.label}} needs confirmation. Review: {{payment.link}}'),
  ('staff.payment.confirmation_needed', 'email', 'en', 'Payment confirmation needed: {{payment.amount}}', E'Dear {{recipient.name}},\n\nA payment of {{payment.amount}} from {{payer.name}} on {{payment.date}} for {{account.label}} needs confirmation. Review: {{payment.link}}\n\nRegards,\n{{property.name}}'),
  ('communications.plan_limit_reached', 'email', 'en', 'Message limit reached for {{usage.month}}', E'Dear {{recipient.name}},\n\n{{tenant.name}} has sent {{usage.sent}} of {{usage.limit}} included messages in {{usage.month}}. Transactional notices continue.\n\nRegards,\n{{tenant.name}}')
  ) AS v(template_key, channel, language, subject, body)
 WHERE t.tenant_id IS NULL AND t.property_id IS NULL AND t.deleted_at IS NULL
   AND t.template_key = v.template_key AND t.channel = v.channel AND t.language = v.language
   AND t.body IS DISTINCT FROM v.body
   AND (t.body LIKE '%{{unit.code}}%' OR (t.template_key = 'communications.plan_limit_reached' AND t.body LIKE '%{{property.name}}'));

INSERT INTO communications.notification_template_revision
  (id, tenant_id, property_id, template_id, template_version, template_key, channel, language, subject, body,
   whatsapp_template_id, change)
SELECT v.id, NULL, NULL, t.id, t.version, t.template_key, t.channel, t.language, t.subject, t.body, t.whatsapp_template_id,
       'loaded'
  FROM (VALUES
  ('01936f00-0131-7000-8004-000000000001'::uuid, 'staff.booking.approval_needed', 'in_app', 'en'),
  ('01936f00-0131-7000-8004-000000000002'::uuid, 'staff.booking.approval_needed', 'email', 'en'),
  ('01936f00-0131-7000-8004-000000000003'::uuid, 'staff.payment.confirmation_needed', 'in_app', 'en'),
  ('01936f00-0131-7000-8004-000000000004'::uuid, 'staff.payment.confirmation_needed', 'email', 'en'),
  ('01936f00-0131-7000-8004-000000000005'::uuid, 'communications.plan_limit_reached', 'email', 'en')
  ) AS v(id, template_key, channel, language)
  JOIN communications.notification_template t
    ON t.tenant_id IS NULL AND t.property_id IS NULL AND t.deleted_at IS NULL AND t.template_key = v.template_key
   AND t.channel = v.channel AND t.language = v.language
 WHERE t.version > 1 AND t.body NOT LIKE '%{{unit.code}}%'
   AND (t.template_key <> 'communications.plan_limit_reached' OR t.body LIKE '%{{tenant.name}}')
ON CONFLICT DO NOTHING;

ALTER TABLE communications.notification_template_revision FORCE ROW LEVEL SECURITY;
ALTER TABLE communications.notification_template FORCE ROW LEVEL SECURITY;
