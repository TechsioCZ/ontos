-- A staff unit provisioned under another registration fingerprint is another incarnation of the unit: for
-- the writer deployed with the old registration it is not provisioned. The key allocation, the write
-- judgement (behind prepare and write) and the epoch change now refuse it with the not-provisioned
-- SQLSTATE (P7S01, CoreSearchStaffNotProvisioned) instead of 55000, so the owner reports an unprovisioned
-- unit to the operator rather than a refused write. Bodies are otherwise unchanged.
CREATE OR REPLACE FUNCTION core.search_structured_staff_keys(
  p_tenant_id uuid,
  p_scope_id bigint,
  p_source_module_key text,
  p_source_resource_type text,
  p_writer_module_key text,
  p_registration_fingerprint text,
  p_keys jsonb
) RETURNS TABLE(key_ordinal integer, key_id integer) LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_found integer;
  v_registration_fingerprint text;
BEGIN
  PERFORM 1 FROM core.search_structured_staff_admit(p_tenant_id, p_writer_module_key);
  IF p_scope_id IS NULL OR p_registration_fingerprint IS NULL OR p_keys IS NULL
    OR pg_catalog.jsonb_typeof(p_keys) <> 'array' THEN
    RAISE EXCEPTION 'staff search key request is malformed' USING ERRCODE = '22023';
  END IF;
  SELECT u.registration_fingerprint INTO v_registration_fingerprint FROM core.search_structured_units AS u
   WHERE u.tenant_id = p_tenant_id AND u.scope_id = p_scope_id AND u.source_module_key = p_source_module_key
     AND u.source_resource_type = p_source_resource_type AND u.writer_module_key = p_writer_module_key
   FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'staff search unit is not provisioned' USING ERRCODE = 'P7S01';
  END IF;
  IF p_registration_fingerprint <> v_registration_fingerprint THEN
    RAISE EXCEPTION 'staff search unit is provisioned under another registration' USING ERRCODE = 'P7S01';
  END IF;
  INSERT INTO core.search_structured_keys (tenant_id, scope_id, key_id, kind, facet_key, value_key, unit_key)
  SELECT p_tenant_id, p_scope_id, pg_catalog.nextval('core.search_structured_staff_id_seq')::integer, w.kind, w.facet_key,
         w.value_key, w.unit_key
    FROM (SELECT DISTINCT (k.item ->> 'kind')::smallint AS kind, k.item ->> 'facet_key' AS facet_key,
                 coalesce(k.item ->> 'value_key', '') AS value_key, coalesce(k.item ->> 'unit_key', '') AS unit_key
            FROM pg_catalog.jsonb_array_elements(p_keys) AS k(item)) AS w
   WHERE NOT EXISTS (SELECT 1 FROM core.search_structured_keys AS e
                      WHERE e.tenant_id = p_tenant_id AND e.scope_id = p_scope_id AND e.kind = w.kind
                        AND e.facet_key = w.facet_key AND e.value_key = w.value_key AND e.unit_key = w.unit_key)
   ORDER BY w.kind, w.facet_key COLLATE "C", w.value_key COLLATE "C", w.unit_key COLLATE "C"
  ON CONFLICT (tenant_id, scope_id, kind, facet_key, value_key, unit_key) DO NOTHING;
  RETURN QUERY
  SELECT (k.ordinality - 1)::integer, e.key_id
    FROM pg_catalog.jsonb_array_elements(p_keys) WITH ORDINALITY AS k(item, ordinality)
    JOIN core.search_structured_keys AS e
      ON e.tenant_id = p_tenant_id AND e.scope_id = p_scope_id AND e.kind = (k.item ->> 'kind')::smallint
     AND e.facet_key = k.item ->> 'facet_key' AND e.value_key = coalesce(k.item ->> 'value_key', '')
     AND e.unit_key = coalesce(k.item ->> 'unit_key', '')
   ORDER BY k.ordinality;
  GET DIAGNOSTICS v_found = ROW_COUNT;
  IF v_found <> pg_catalog.jsonb_array_length(p_keys) THEN
    RAISE EXCEPTION 'staff search keys changed concurrently' USING ERRCODE = '40001';
  END IF;
END $$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION core.search_structured_staff_judge(
  p_tenant_id uuid,
  p_scope_id bigint,
  p_source_module_key text,
  p_source_resource_type text,
  p_writer_module_key text,
  p_registration_fingerprint text,
  p_expected_profile_fingerprint text,
  p_rebuild_epoch bigint,
  p_resource_id text,
  p_version bigint,
  p_fingerprint text,
  p_legal_entity_id uuid
) RETURNS TABLE(target_unit_id integer, target_epoch bigint, target_entry_id uuid)
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_admitted_legal_entity_id uuid;
  v_live boolean := p_fingerprint IS NOT NULL;
  v_unit core.search_structured_units%ROWTYPE;
  v_ledger core.search_structured_staff_versions%ROWTYPE;
  v_targets bigint[];
  v_epoch bigint;
BEGIN
  SELECT a.legal_entity_id INTO v_admitted_legal_entity_id
    FROM core.search_structured_staff_admit(p_tenant_id, p_writer_module_key) AS a;
  IF v_admitted_legal_entity_id IS NOT NULL AND p_rebuild_epoch IS NOT NULL THEN
    RAISE EXCEPTION 'staff search backfill requires a tenant-wide session' USING ERRCODE = '42501';
  END IF;
  IF v_admitted_legal_entity_id IS NOT NULL AND p_legal_entity_id IS NOT NULL
    AND v_admitted_legal_entity_id <> p_legal_entity_id THEN
    RAISE EXCEPTION 'staff search entry is outside the established legal entity' USING ERRCODE = '42501';
  END IF;
  IF p_scope_id IS NULL OR p_registration_fingerprint IS NULL OR p_resource_id IS NULL OR p_version IS NULL
    OR p_version < 1 OR (p_rebuild_epoch IS NOT NULL AND (p_rebuild_epoch < 1 OR NOT v_live)) THEN
    RAISE EXCEPTION 'staff search write is malformed' USING ERRCODE = '22023';
  END IF;
  SELECT u.* INTO v_unit FROM core.search_structured_units AS u
   WHERE u.tenant_id = p_tenant_id AND u.scope_id = p_scope_id AND u.source_module_key = p_source_module_key
     AND u.source_resource_type = p_source_resource_type AND u.writer_module_key = p_writer_module_key
   FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'staff search unit is not provisioned' USING ERRCODE = 'P7S01';
  END IF;
  IF p_registration_fingerprint <> v_unit.registration_fingerprint THEN
    RAISE EXCEPTION 'staff search unit is provisioned under another registration' USING ERRCODE = 'P7S01';
  END IF;
  IF v_unit.legal_entity_scope <> 'optional'
    AND (v_unit.legal_entity_scope = 'required') <> (p_legal_entity_id IS NOT NULL) THEN
    RAISE EXCEPTION 'staff search write contradicts the company scope of its unit' USING ERRCODE = '22023';
  END IF;
  IF p_expected_profile_fingerprint IS NOT NULL AND p_expected_profile_fingerprint <> v_unit.profile_fingerprint THEN
    RAISE EXCEPTION 'staff search writer expects another index profile than its scope' USING ERRCODE = '55000';
  END IF;
  IF p_rebuild_epoch IS NOT NULL THEN
    IF p_rebuild_epoch IS DISTINCT FROM v_unit.building_epoch THEN
      RAISE EXCEPTION 'staff search backfill names an epoch its unit is not building' USING ERRCODE = '55000';
    END IF;
    v_targets := ARRAY[p_rebuild_epoch];
  ELSE
    v_targets := CASE WHEN v_unit.serving_epoch > 0 THEN ARRAY[v_unit.serving_epoch] ELSE '{}'::bigint[] END
      || CASE WHEN v_unit.building_epoch IS NULL THEN '{}'::bigint[] ELSE ARRAY[v_unit.building_epoch] END;
  END IF;
  -- One resource of one unit is written by one transaction at a time, so a missing ledger row
  -- stays missing until this write commits.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    'ontos.search-structured-staff-resource:' || p_tenant_id::text || ':' || p_scope_id::text || ':'
      || v_unit.unit_id::text || ':' || p_resource_id, 0));
  -- Ownership of every target before any version.
  FOREACH v_epoch IN ARRAY v_targets LOOP
    SELECT l.* INTO v_ledger FROM core.search_structured_staff_versions AS l
     WHERE l.tenant_id = p_tenant_id AND l.scope_id = p_scope_id AND l.unit_id = v_unit.unit_id
       AND l.unit_epoch = v_epoch AND l.resource_id = p_resource_id
     FOR UPDATE;
    IF FOUND THEN
      IF v_admitted_legal_entity_id IS NOT NULL AND v_ledger.legal_entity_id IS NOT NULL
        AND v_ledger.legal_entity_id <> v_admitted_legal_entity_id THEN
        RAISE EXCEPTION 'staff search entry is outside the established legal entity' USING ERRCODE = '42501';
      END IF;
      IF NOT v_live AND v_ledger.legal_entity_id IS DISTINCT FROM p_legal_entity_id THEN
        RAISE EXCEPTION 'staff search tombstone names another owner than the stored one of its resource'
          USING ERRCODE = '22023';
      END IF;
      IF v_admitted_legal_entity_id IS NOT NULL AND v_ledger.legal_entity_id IS DISTINCT FROM p_legal_entity_id THEN
        RAISE EXCEPTION 'staff search write of a company-selected session changes the owner of its resource'
          USING ERRCODE = '42501';
      END IF;
    END IF;
  END LOOP;
  -- Then the version of every target; the rows are locked above.
  FOREACH v_epoch IN ARRAY v_targets LOOP
    SELECT l.* INTO v_ledger FROM core.search_structured_staff_versions AS l
     WHERE l.tenant_id = p_tenant_id AND l.scope_id = p_scope_id AND l.unit_id = v_unit.unit_id
       AND l.unit_epoch = v_epoch AND l.resource_id = p_resource_id;
    IF NOT FOUND THEN
      target_unit_id := v_unit.unit_id;
      target_epoch := v_epoch;
      target_entry_id := NULL;
      RETURN NEXT;
    ELSIF v_ledger.version < p_version THEN
      target_unit_id := v_unit.unit_id;
      target_epoch := v_epoch;
      target_entry_id := v_ledger.entry_id;
      RETURN NEXT;
    ELSIF v_ledger.version = p_version THEN
      IF v_ledger.live IS DISTINCT FROM v_live OR v_ledger.fingerprint IS DISTINCT FROM p_fingerprint
        OR v_ledger.legal_entity_id IS DISTINCT FROM p_legal_entity_id THEN
        RAISE EXCEPTION 'staff search write repeats a stored version with other content' USING ERRCODE = '22023';
      END IF;
    ELSIF p_rebuild_epoch IS NULL THEN
      RAISE EXCEPTION 'staff search write is older than the stored version of the resource' USING ERRCODE = '22023';
    END IF;
  END LOOP;
END $$;--> statement-breakpoint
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
    RAISE EXCEPTION 'staff search unit is provisioned under another registration' USING ERRCODE = 'P7S01';
  END IF;
  IF p_command = 'begin' THEN
    IF p_epoch IS NOT NULL OR (p_expected_epoch IS NOT NULL AND p_expected_epoch <> 0) THEN
      RAISE EXCEPTION 'staff search begin takes no epoch' USING ERRCODE = '22023';
    END IF;
    -- A first build (expected serving epoch 0) opens only while the unit never served and builds nothing.
    IF p_expected_epoch IS NOT NULL AND (v_unit.serving_epoch <> 0 OR v_unit.building_epoch IS NOT NULL) THEN
      RETURN QUERY SELECT v_unit.serving_epoch, NULL::bigint;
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
