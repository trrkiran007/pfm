-- 0120_tenancy_notification_types: the R1 notification types booking_money and staff_operational (owner rulings R1 / OQ-340,
-- 2026-12-10; COM-08). I7 slice 2. Runs as ps_migrator. Touches only the `tenancy` schema. Forward only.
--
-- OQ-340: an in-place, additive update of the two version-1 property templates and of every property's copied
-- notificationTypes. Each type is appended at the end when absent, booking_money before staff_operational; nothing is removed or
-- reordered. A property's version is not bumped (its settings were not edited by anyone).

-- Same approach as 0006 and 0114: the owner lifts FORCE RLS for this transaction only, then restores it.
ALTER TABLE tenancy.property_template NO FORCE ROW LEVEL SECURITY;
ALTER TABLE tenancy.property NO FORCE ROW LEVEL SECURITY;

UPDATE tenancy.property_template
   SET settings = jsonb_set(settings, '{notificationTypes}', settings -> 'notificationTypes' || '["booking_money"]'::jsonb)
 WHERE code IN ('RESIDENTIAL_COMMUNITY', 'CLUBHOUSE_GYM') AND version = 1
   AND jsonb_typeof(settings -> 'notificationTypes') = 'array'
   AND NOT (settings -> 'notificationTypes') ? 'booking_money';
UPDATE tenancy.property_template
   SET settings = jsonb_set(settings, '{notificationTypes}', settings -> 'notificationTypes' || '["staff_operational"]'::jsonb)
 WHERE code IN ('RESIDENTIAL_COMMUNITY', 'CLUBHOUSE_GYM') AND version = 1
   AND jsonb_typeof(settings -> 'notificationTypes') = 'array'
   AND NOT (settings -> 'notificationTypes') ? 'staff_operational';

UPDATE tenancy.property
   SET settings = jsonb_set(settings, '{notificationTypes}', settings -> 'notificationTypes' || '["booking_money"]'::jsonb)
 WHERE jsonb_typeof(settings -> 'notificationTypes') = 'array'
   AND NOT (settings -> 'notificationTypes') ? 'booking_money';
UPDATE tenancy.property
   SET settings = jsonb_set(settings, '{notificationTypes}', settings -> 'notificationTypes' || '["staff_operational"]'::jsonb)
 WHERE jsonb_typeof(settings -> 'notificationTypes') = 'array'
   AND NOT (settings -> 'notificationTypes') ? 'staff_operational';

ALTER TABLE tenancy.property FORCE ROW LEVEL SECURITY;
ALTER TABLE tenancy.property_template FORCE ROW LEVEL SECURITY;
