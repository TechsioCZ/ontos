CREATE OR REPLACE FUNCTION core.search_structured_staff_change_epoch(
  p_tenant_id uuid,
  p_scope_id bigint,
  p_source_module_key text,
  p_source_resource_type text,
  p_writer_module_key text,
  p_registration_fingerprint text,
  p_command text,
  p_epoch bigint,
  p_expected_epoch bigint
) RETURNS TABLE(serving_epoch bigint, building_epoch bigint) LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_admitted_legal_entity_id uuid;
  v_unit core.search_structured_units%ROWTYPE;
BEGIN
  SELECT a.legal_entity_id INTO v_admitted_legal_entity_id
    FROM core.search_structured_staff_admit(p_tenant_id, p_writer_module_key) AS a;
  IF v_admitted_legal_entity_id IS NOT NULL THEN
    RAISE EXCEPTION 'staff search epoch change requires a tenant-wide session' USING ERRCODE = '42501';
  END IF;
  IF p_registration_fingerprint IS NULL THEN
    RAISE EXCEPTION 'staff search epoch change names no registration' USING ERRCODE = '22023';
  END IF;
  SELECT u.* INTO v_unit FROM core.search_structured_units AS u
   WHERE u.tenant_id = p_tenant_id AND u.scope_id = p_scope_id AND u.source_module_key = p_source_module_key
     AND u.source_resource_type = p_source_resource_type AND u.writer_module_key = p_writer_module_key
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'staff search unit is not provisioned' USING ERRCODE = 'P7S01';
  END IF;
  IF p_registration_fingerprint <> v_unit.registration_fingerprint THEN
    RAISE EXCEPTION 'staff search writer expects another registration than its unit' USING ERRCODE = '55000';
  END IF;
  IF p_command = 'begin' THEN
    IF p_epoch IS NOT NULL OR (p_expected_epoch IS NOT NULL AND p_expected_epoch <> 0) THEN
      RAISE EXCEPTION 'staff search begin takes no epoch' USING ERRCODE = '22023';
    END IF;
    -- Resume an interrupted first build, but never rebuild a unit that has already served.
    IF p_expected_epoch IS NOT NULL AND (v_unit.serving_epoch <> 0 OR v_unit.building_epoch IS NOT NULL) THEN
      RETURN QUERY SELECT v_unit.serving_epoch, CASE WHEN v_unit.serving_epoch = 0 THEN v_unit.building_epoch END;
      RETURN;
    END IF;
    UPDATE core.search_structured_units AS u
       SET building_epoch = pg_catalog.nextval('core.search_structured_staff_epoch_seq')
     WHERE u.tenant_id = v_unit.tenant_id AND u.scope_id = v_unit.scope_id AND u.unit_id = v_unit.unit_id;
  ELSIF p_command = 'flip' THEN
    IF p_epoch IS NULL OR p_expected_epoch IS DISTINCT FROM v_unit.serving_epoch OR p_epoch IS DISTINCT FROM v_unit.building_epoch THEN
      RAISE EXCEPTION 'staff search unit epoch changed' USING ERRCODE = '55000';
    END IF;
    UPDATE core.search_structured_units AS u SET serving_epoch = p_epoch, building_epoch = NULL
     WHERE u.tenant_id = v_unit.tenant_id AND u.scope_id = v_unit.scope_id AND u.unit_id = v_unit.unit_id;
  ELSE
    RAISE EXCEPTION 'staff search epoch command is unknown' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY SELECT u.serving_epoch, u.building_epoch FROM core.search_structured_units AS u
   WHERE u.tenant_id = v_unit.tenant_id AND u.scope_id = v_unit.scope_id AND u.unit_id = v_unit.unit_id;
END $$;
