-- m5 (MEM-07): at most one pending family invitation per unit and contact. A second pending invitation to the same
-- unit and contact is a unique violation, which the residency unit of work maps to 409 CONFLICT (m2).
-- Forward-only, residency schema only.
CREATE UNIQUE INDEX family_invitation_pending_target
  ON residency.family_invitation (property_id, unit_id, coalesce(invitee_mobile, lower(invitee_email)))
  WHERE status = 'pending';
