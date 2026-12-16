-- 0133_identity_invitation_member_mobile: an email invitation keeps the member's recorded mobile so that accepting it attaches the
-- mobile to the user as a login identifier (owner ruling R36 on OQ-398, I7 slice 5 fix pass; IAM-01, IAM-04, MEM-05). Runs as
-- ps_migrator. Touches only the `identity` schema. Forward only; additive (a nullable column: earlier releases ignore it).
--
-- member_mobile: NULL unless the invitation targets an email and the member has a mobile (read from residency's published
-- invitation target when the invitation is created). The table's existing grants and RLS policies cover the column.

ALTER TABLE identity.invitation ADD COLUMN member_mobile text
  CHECK (member_mobile IS NULL OR member_mobile ~ '^\+[1-9][0-9]{7,14}$');
ALTER TABLE identity.invitation ADD CONSTRAINT invitation_member_mobile_email_only
  CHECK (member_mobile IS NULL OR target_kind = 'email');
