-- 0006_tenancy_reference_data: plans, MVP templates, platform feature-flag defaults.
-- Plans are PLACEHOLDERS until Q-02 is answered (OQ-24). Touches only the `tenancy` schema.

-- FORCE RLS also binds the table owner; reference rows have no write policy for any runtime role,
-- so the owner (ps_migrator) lifts FORCE for this transaction only and restores it at the end.
ALTER TABLE tenancy.plan              NO FORCE ROW LEVEL SECURITY;
ALTER TABLE tenancy.property_template NO FORCE ROW LEVEL SECURITY;
ALTER TABLE tenancy.feature_flag      NO FORCE ROW LEVEL SECURITY;

INSERT INTO tenancy.plan (id, code, name, limits, enabled_channels) VALUES
  ('01936f00-0000-7000-8000-000000000101', 'STARTER', 'Starter',
   '{"properties": 2, "units": 500, "members": 750, "staffUsers": 10, "monthlyNotifications": 10000}',
   ARRAY['in_app', 'email', 'whatsapp']),
  ('01936f00-0000-7000-8000-000000000102', 'GROWTH', 'Growth',
   '{"properties": 10, "units": 5000, "members": 7500, "staffUsers": 50, "monthlyNotifications": 100000}',
   ARRAY['in_app', 'email', 'whatsapp']),
  ('01936f00-0000-7000-8000-000000000103', 'ENTERPRISE', 'Enterprise',
   '{"properties": null, "units": null, "members": null, "staffUsers": null, "monthlyNotifications": null}',
   ARRAY['in_app', 'email', 'whatsapp']);

-- Section 5 templates available in MVP. Tax rates are defaults the property's accountant edits
-- (Q-07); tax codes are left for the accountant to set.
INSERT INTO tenancy.property_template (id, code, version, name, release, settings) VALUES
  ('01936f00-0000-7000-8000-000000000201', 'RESIDENTIAL_COMMUNITY', 1, 'Residential Community', 'MVP', $json${
    "modules": ["structure", "parking", "members", "amenities", "booking", "billing", "communications", "reports"],
    "hasUnits": true,
    "billingBasis": "per_unit",
    "structureLevels": ["Phase", "Tower", "Floor"],
    "unitTypes": ["Flat", "Villa", "Parking"],
    "defaultChargeHeads": [
      {"name": "Maintenance", "taxRateBp": 1800, "taxCode": null},
      {"name": "Sinking Fund", "taxRateBp": 0, "taxCode": null},
      {"name": "Water", "taxRateBp": 0, "taxCode": null},
      {"name": "Parking", "taxRateBp": 1800, "taxCode": null}
    ],
    "amenityCategories": ["Clubhouse", "Party hall", "Pool", "Gym", "Sports court"],
    "terminology": {"unit": "Flat", "units": "Flats", "member": "Resident", "members": "Residents", "resident": "Resident", "maintenance": "Maintenance", "structure.tower": "Tower", "structure.floor": "Floor"},
    "notificationTypes": ["invitation", "invoice_posted", "payment_received", "payment_failed", "booking_confirmed", "booking_reminder", "booking_cancelled", "approval_needed", "dues_reminder", "announcement"],
    "defaultRoles": ["TENANT_ADMIN", "PROPERTY_MANAGER", "ACCOUNTANT", "FRONT_DESK", "AUDITOR", "CONSUMER"]
  }$json$::jsonb),
  ('01936f00-0000-7000-8000-000000000202', 'CLUBHOUSE_GYM', 1, 'Clubhouse / Gym', 'MVP', $json${
    "modules": ["members", "amenities", "booking", "billing", "communications", "reports"],
    "hasUnits": false,
    "billingBasis": "per_member",
    "structureLevels": ["Floor"],
    "unitTypes": [],
    "defaultChargeHeads": [
      {"name": "Membership", "taxRateBp": 1800, "taxCode": null}
    ],
    "amenityCategories": ["Gym", "Pool", "Courts", "Studio"],
    "terminology": {"member": "Member", "members": "Members", "amenity": "Facility", "amenities": "Facilities", "maintenance": "Subscription"},
    "notificationTypes": ["invitation", "invoice_posted", "payment_received", "payment_failed", "booking_confirmed", "booking_reminder", "booking_cancelled", "approval_needed", "dues_reminder", "announcement"],
    "defaultRoles": ["TENANT_ADMIN", "PROPERTY_MANAGER", "ACCOUNTANT", "FRONT_DESK", "AUDITOR", "CONSUMER"]
  }$json$::jsonb);

-- Platform defaults for P1 MVP feature flags (Q-12): shipped enabled, switchable from the console.
INSERT INTO tenancy.feature_flag (id, tenant_id, key, enabled) VALUES
  ('01936f00-0000-7000-8000-000000000301', NULL, 'org.terminology', true),
  ('01936f00-0000-7000-8000-000000000302', NULL, 'org.property_archive', true),
  ('01936f00-0000-7000-8000-000000000303', NULL, 'iam.mfa', true);

ALTER TABLE tenancy.plan              FORCE ROW LEVEL SECURITY;
ALTER TABLE tenancy.property_template FORCE ROW LEVEL SECURITY;
ALTER TABLE tenancy.feature_flag      FORCE ROW LEVEL SECURITY;
