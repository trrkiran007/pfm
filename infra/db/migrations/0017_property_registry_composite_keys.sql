-- 0017_property_registry_composite_keys: references inside the property registry stay inside one tenant and one
-- property (M4, BR-ACC-01). Expand only: the single-column foreign keys of 0009 stay in place. Runs as ps_migrator.
-- MATCH SIMPLE: a NULL reference (for example no structure node) skips the check, as the single-column keys do.

ALTER TABLE property_registry.structure_node ADD CONSTRAINT structure_node_tenant_property_id_key UNIQUE (tenant_id, property_id, id);
ALTER TABLE property_registry.unit_type ADD CONSTRAINT unit_type_tenant_property_id_key UNIQUE (tenant_id, property_id, id);
ALTER TABLE property_registry.unit ADD CONSTRAINT unit_tenant_property_id_key UNIQUE (tenant_id, property_id, id);
ALTER TABLE property_registry.parking_space ADD CONSTRAINT parking_space_tenant_property_unit_key UNIQUE (tenant_id, property_id, unit_id);
ALTER TABLE property_registry.parking_allotment_run ADD CONSTRAINT parking_allotment_run_tenant_property_id_key UNIQUE (tenant_id, property_id, id);
ALTER TABLE property_registry.parking_allotment ADD CONSTRAINT parking_allotment_tenant_property_id_key UNIQUE (tenant_id, property_id, id);

ALTER TABLE property_registry.structure_node ADD CONSTRAINT structure_node_parent_same_property
  FOREIGN KEY (tenant_id, property_id, parent_id) REFERENCES property_registry.structure_node (tenant_id, property_id, id) NOT VALID;
ALTER TABLE property_registry.unit ADD CONSTRAINT unit_structure_node_same_property
  FOREIGN KEY (tenant_id, property_id, structure_node_id) REFERENCES property_registry.structure_node (tenant_id, property_id, id) NOT VALID;
ALTER TABLE property_registry.unit ADD CONSTRAINT unit_unit_type_same_property
  FOREIGN KEY (tenant_id, property_id, unit_type_id) REFERENCES property_registry.unit_type (tenant_id, property_id, id) NOT VALID;
ALTER TABLE property_registry.unit ADD CONSTRAINT unit_parent_unit_same_property
  FOREIGN KEY (tenant_id, property_id, parent_unit_id) REFERENCES property_registry.unit (tenant_id, property_id, id) NOT VALID;
ALTER TABLE property_registry.parking_space ADD CONSTRAINT parking_space_unit_same_property
  FOREIGN KEY (tenant_id, property_id, unit_id) REFERENCES property_registry.unit (tenant_id, property_id, id) NOT VALID;
ALTER TABLE property_registry.parking_space ADD CONSTRAINT parking_space_location_same_property
  FOREIGN KEY (tenant_id, property_id, location_node_id) REFERENCES property_registry.structure_node (tenant_id, property_id, id) NOT VALID;
ALTER TABLE property_registry.parking_serving_tag ADD CONSTRAINT parking_serving_tag_space_same_property
  FOREIGN KEY (tenant_id, property_id, space_unit_id) REFERENCES property_registry.parking_space (tenant_id, property_id, unit_id) NOT VALID;
ALTER TABLE property_registry.parking_serving_tag ADD CONSTRAINT parking_serving_tag_tower_same_property
  FOREIGN KEY (tenant_id, property_id, tower_node_id) REFERENCES property_registry.structure_node (tenant_id, property_id, id) NOT VALID;
ALTER TABLE property_registry.parking_allotment ADD CONSTRAINT parking_allotment_space_same_property
  FOREIGN KEY (tenant_id, property_id, space_unit_id) REFERENCES property_registry.parking_space (tenant_id, property_id, unit_id) NOT VALID;
ALTER TABLE property_registry.parking_allotment ADD CONSTRAINT parking_allotment_unit_same_property
  FOREIGN KEY (tenant_id, property_id, unit_id) REFERENCES property_registry.unit (tenant_id, property_id, id) NOT VALID;
ALTER TABLE property_registry.parking_allotment ADD CONSTRAINT parking_allotment_run_same_property
  FOREIGN KEY (tenant_id, property_id, draw_run_id) REFERENCES property_registry.parking_allotment_run (tenant_id, property_id, id) NOT VALID;

ALTER TABLE property_registry.structure_node VALIDATE CONSTRAINT structure_node_parent_same_property;
ALTER TABLE property_registry.unit VALIDATE CONSTRAINT unit_structure_node_same_property;
ALTER TABLE property_registry.unit VALIDATE CONSTRAINT unit_unit_type_same_property;
ALTER TABLE property_registry.unit VALIDATE CONSTRAINT unit_parent_unit_same_property;
ALTER TABLE property_registry.parking_space VALIDATE CONSTRAINT parking_space_unit_same_property;
ALTER TABLE property_registry.parking_space VALIDATE CONSTRAINT parking_space_location_same_property;
ALTER TABLE property_registry.parking_serving_tag VALIDATE CONSTRAINT parking_serving_tag_space_same_property;
ALTER TABLE property_registry.parking_serving_tag VALIDATE CONSTRAINT parking_serving_tag_tower_same_property;
ALTER TABLE property_registry.parking_allotment VALIDATE CONSTRAINT parking_allotment_space_same_property;
ALTER TABLE property_registry.parking_allotment VALIDATE CONSTRAINT parking_allotment_unit_same_property;
ALTER TABLE property_registry.parking_allotment VALIDATE CONSTRAINT parking_allotment_run_same_property;
