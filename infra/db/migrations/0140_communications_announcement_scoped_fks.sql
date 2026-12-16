-- 0140_communications_announcement_scoped_fks: a file and a recipient reference an announcement of their own tenant and
-- property (I7 slice 7 fix pass, owner ruling R50 nit, NFR-08 defence in depth; ADR-0004). Runs as ps_migrator in CI like
-- every migration. Touches only the `communications` schema. Forward only, additive.
--
-- The 0138 foreign keys on announcement_id alone stay. The composite keys are added NOT VALID (no long lock on a busy table),
-- then validated in the same migration: rows written through RLS already agree, so validation only confirms it.

ALTER TABLE communications.announcement
  ADD CONSTRAINT announcement_scope_id UNIQUE (tenant_id, property_id, id);

ALTER TABLE communications.announcement_attachment
  ADD CONSTRAINT announcement_attachment_scoped_announcement
    FOREIGN KEY (tenant_id, property_id, announcement_id)
    REFERENCES communications.announcement (tenant_id, property_id, id) NOT VALID;

ALTER TABLE communications.announcement_recipient
  ADD CONSTRAINT announcement_recipient_scoped_announcement
    FOREIGN KEY (tenant_id, property_id, announcement_id)
    REFERENCES communications.announcement (tenant_id, property_id, id) NOT VALID;

ALTER TABLE communications.announcement_attachment VALIDATE CONSTRAINT announcement_attachment_scoped_announcement;
ALTER TABLE communications.announcement_recipient VALIDATE CONSTRAINT announcement_recipient_scoped_announcement;
