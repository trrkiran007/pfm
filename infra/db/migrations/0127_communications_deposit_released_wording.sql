-- 0127_communications_deposit_released_wording: the deposit released notice says how much was kept and how much of the credit
-- went against the booking invoice (BKG-12, COM-05; OQ-296, owner ruling R23 / OQ-370). I7 slice 5. Runs as ps_migrator in CI
-- like every migration. Touches only the `communications` schema. Forward only; 0117 is never edited (R6 / OQ-348).
--
-- The two platform defaults of `booking.deposit_released` (in-app and email) name the new merge field {{deposit.applied}} (the
-- bookings producer has always sent `appliedMinor`). Each rewritten default moves to its next version and gets a `loaded`
-- revision with the new text (OQ-349: the history stays append-only; in-app items written before keep their revision). A default
-- already naming {{deposit.applied}} is left as it is. Property overrides are not touched. The WhatsApp mapping carries no amount
-- and is unchanged. Same approach as 0117 and 0123: the owner lifts FORCE RLS for this transaction only, then restores it.

ALTER TABLE communications.notification_template NO FORCE ROW LEVEL SECURITY;
ALTER TABLE communications.notification_template_revision NO FORCE ROW LEVEL SECURITY;

UPDATE communications.notification_template t
   SET subject = v.subject, body = v.body, version = t.version + 1, updated_at = now()
  FROM (VALUES
  ('booking.deposit_released', 'in_app', 'en', 'Deposit released for {{booking.amenity}}', 'Your deposit of {{deposit.held}} for {{booking.amenity}} on {{booking.start}} is released. {{deposit.deducted}} was kept and {{deposit.released}} is credited to your account, of which {{deposit.applied}} went against your booking invoice. Details: {{booking.link}}'),
  ('booking.deposit_released', 'email', 'en', 'Deposit released for {{booking.amenity}}', E'Dear {{recipient.name}},\n\nYour deposit of {{deposit.held}} for {{booking.amenity}} on {{booking.start}} is released. {{deposit.deducted}} was kept and {{deposit.released}} is credited to your account, of which {{deposit.applied}} went against your booking invoice. Details: {{booking.link}}\n\nRegards,\n{{property.name}}')
  ) AS v(template_key, channel, language, subject, body)
 WHERE t.tenant_id IS NULL AND t.property_id IS NULL AND t.deleted_at IS NULL
   AND t.template_key = v.template_key AND t.channel = v.channel AND t.language = v.language
   AND t.body NOT LIKE '%{{deposit.applied}}%';

INSERT INTO communications.notification_template_revision
  (id, tenant_id, property_id, template_id, template_version, template_key, channel, language, subject, body,
   whatsapp_template_id, change)
SELECT v.id, NULL, NULL, t.id, t.version, t.template_key, t.channel, t.language, t.subject, t.body, t.whatsapp_template_id,
       'loaded'
  FROM (VALUES
  ('01936f00-0127-7000-8004-000000000001'::uuid, 'booking.deposit_released', 'in_app', 'en'),
  ('01936f00-0127-7000-8004-000000000002'::uuid, 'booking.deposit_released', 'email', 'en')
  ) AS v(id, template_key, channel, language)
  JOIN communications.notification_template t
    ON t.tenant_id IS NULL AND t.property_id IS NULL AND t.deleted_at IS NULL AND t.template_key = v.template_key
   AND t.channel = v.channel AND t.language = v.language
 WHERE t.body LIKE '%{{deposit.applied}}%'
ON CONFLICT DO NOTHING;

ALTER TABLE communications.notification_template_revision FORCE ROW LEVEL SECURITY;
ALTER TABLE communications.notification_template FORCE ROW LEVEL SECURITY;
