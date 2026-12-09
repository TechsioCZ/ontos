-- The first build of a provisioned staff unit (begin with expected serving epoch 0): it opens a building
-- epoch only while the unit has never served and builds nothing, otherwise it changes nothing and
-- answers the serving epoch without a building epoch. Owners ask it on every pass of their first-build
-- sweep, so a unit provisioned by an activation, an install or a registration change is built once.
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
END $$;--> statement-breakpoint
-- The Party Registry worker runs the Party unit's first build tenant-wide under its session scope;
-- core.search_structured_staff_admit already binds that identity to party.registry.
GRANT EXECUTE ON FUNCTION core.search_structured_staff_scope(uuid, text, text, text), core.search_structured_staff_prepare(uuid, bigint, text, text, text, text, text, bigint, text, bigint, text, uuid), core.search_structured_staff_write(uuid, bigint, text, text, text, text, bigint, text, bigint, uuid, jsonb), core.search_structured_staff_change_epoch(uuid, bigint, text, text, text, text, text, bigint, bigint), core.search_structured_staff_keys(uuid, bigint, text, text, text, text, jsonb) TO party_registry_worker;
--> statement-breakpoint
-- normalize(text, NFKD) is SQL syntax whose form keyword only the unqualified call accepts: the qualified
-- pg_catalog.normalize(…, NFKD) of search-foundation-storage parsed NFKD as a column (42703), so every
-- staff write with a typo term failed. The routine's search_path is pg_catalog, so the call stays pinned.
CREATE OR REPLACE FUNCTION core.search_structured_staff_write(
  p_tenant_id uuid,
  p_scope_id bigint,
  p_source_module_key text,
  p_source_resource_type text,
  p_writer_module_key text,
  p_registration_fingerprint text,
  p_rebuild_epoch bigint,
  p_resource_id text,
  p_version bigint,
  p_legal_entity_id uuid,
  p_entry jsonb
) RETURNS TABLE(applied boolean, revision bigint) LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_doc record;
  v_live boolean := p_entry IS NOT NULL AND pg_catalog.jsonb_typeof(p_entry) <> 'null';
  v_fingerprint text;
  v_target record;
  v_taken boolean := false;
  v_entry_id uuid;
  v_term_ids integer[];
  v_term_found integer;
  v_term_count integer;
  v_revision bigint;
BEGIN
  IF v_live THEN
    IF pg_catalog.jsonb_typeof(p_entry) <> 'object'
      OR pg_catalog.jsonb_typeof(p_entry -> 'summaries') IS DISTINCT FROM 'array'
      OR pg_catalog.jsonb_typeof(p_entry -> 'typo_terms') IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION 'staff search write is malformed' USING ERRCODE = '22023';
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_catalog.jsonb_array_elements(p_entry -> 'typo_terms') AS t(item)
       WHERE CASE WHEN pg_catalog.jsonb_typeof(t.item) <> 'object'
                    OR pg_catalog.jsonb_typeof(t.item -> 'term') IS DISTINCT FROM 'string' THEN true
                  ELSE (t.item - 'term') <> '{}'::jsonb
                    OR pg_catalog.char_length(t.item ->> 'term') NOT BETWEEN 5 AND 32
                    OR (t.item ->> 'term') IS NOT NFKC NORMALIZED
                    OR (t.item ->> 'term') COLLATE "C" ~ '[A-Z]'
                    OR normalize(t.item ->> 'term', NFKD)
                       ~ '[\u0300-\u036F\u0483-\u0489\u1AB0-\u1AFF\u1DC0-\u1DFF\u20D0-\u20FF\uFE20-\uFE2F]' END) THEN
      RAISE EXCEPTION 'staff search typo term is outside the vocabulary domain' USING ERRCODE = '22023';
    END IF;
    SELECT * INTO v_doc FROM pg_catalog.jsonb_to_record(p_entry) AS d(
      member_count integer, title_sort text, title_key text, segmented boolean, lex_short tsvector, lex_full tsvector,
      role_spans integer[], has_member_text boolean, product_value_ids integer[], product_num_ids integer[],
      product_num_values numeric[], values_segmented boolean, product_metrics numeric[], structured_fingerprint text,
      source_revision text, record_key text, assigned jsonb, entrusted jsonb, team_ids uuid[],
      amount jsonb, typo_terms jsonb, members jsonb, codes jsonb, segments jsonb, summaries jsonb, value_segments jsonb,
      keyed_sets jsonb, keyed_set_segments jsonb, occurrences jsonb);
    v_fingerprint := v_doc.structured_fingerprint;
    IF v_fingerprint IS NULL THEN
      RAISE EXCEPTION 'staff search write is malformed' USING ERRCODE = '22023';
    END IF;
  END IF;
  FOR v_target IN
    SELECT j.target_unit_id, j.target_epoch, j.target_entry_id
      FROM core.search_structured_staff_judge(p_tenant_id, p_scope_id, p_source_module_key, p_source_resource_type,
        p_writer_module_key, p_registration_fingerprint, NULL, p_rebuild_epoch, p_resource_id, p_version, v_fingerprint,
        p_legal_entity_id) AS j
     ORDER BY j.target_epoch
  LOOP
    IF v_live AND NOT v_taken THEN
      INSERT INTO core.search_structured_typo_terms (tenant_id, scope_id, term_id, term, doc_frequency, delete_keys)
      SELECT p_tenant_id, p_scope_id, pg_catalog.nextval('core.search_structured_staff_id_seq')::integer, w.term, 1,
             core.search_structured_typo_index_keys(p_scope_id, w.term)
        FROM (SELECT DISTINCT x.term FROM pg_catalog.jsonb_to_recordset(v_doc.typo_terms) AS x(term text)) AS w
       WHERE NOT EXISTS (SELECT 1 FROM core.search_structured_typo_terms AS t
                          WHERE t.tenant_id = p_tenant_id AND t.scope_id = p_scope_id AND t.term = w.term)
       ORDER BY w.term COLLATE "C"
      ON CONFLICT (tenant_id, scope_id, term) DO NOTHING;
      SELECT coalesce(pg_catalog.array_agg(t.term_id ORDER BY t.term_id), '{}'), count(*)::integer
        INTO v_term_ids, v_term_found
        FROM core.search_structured_typo_terms AS t
       WHERE t.tenant_id = p_tenant_id AND t.scope_id = p_scope_id
         AND t.term IN (SELECT w.term FROM pg_catalog.jsonb_to_recordset(v_doc.typo_terms) AS w(term text));
      SELECT count(DISTINCT w.term)::integer INTO v_term_count
        FROM pg_catalog.jsonb_to_recordset(v_doc.typo_terms) AS w(term text);
      IF v_term_found <> v_term_count THEN
        RAISE EXCEPTION 'staff search typo terms changed concurrently' USING ERRCODE = '40001';
      END IF;
    END IF;
    v_taken := true;
    v_entry_id := v_target.target_entry_id;
    v_revision := pg_catalog.nextval('core.search_structured_staff_revision_seq');
    IF v_entry_id IS NULL THEN
      v_entry_id := pg_catalog.gen_random_uuid();
      INSERT INTO core.search_structured_staff_versions
        (tenant_id, scope_id, unit_id, unit_epoch, resource_id, entry_id, version, revision, live, fingerprint,
         legal_entity_id)
      VALUES (p_tenant_id, p_scope_id, v_target.target_unit_id, v_target.target_epoch, p_resource_id, v_entry_id,
        p_version, v_revision, v_live, v_fingerprint, p_legal_entity_id)
      ON CONFLICT (tenant_id, scope_id, unit_id, unit_epoch, resource_id) DO NOTHING;
      -- Under the resource lock only a snapshot taken before the lock (repeatable read or
      -- serializable) can miss the row a concurrent write committed: the caller retries.
      IF NOT FOUND THEN
        RAISE EXCEPTION 'staff search write read a snapshot older than a concurrent write of the resource' USING ERRCODE = '40001';
      END IF;
    ELSE
      UPDATE core.search_structured_staff_versions AS l
         SET version = p_version, revision = v_revision, live = v_live, fingerprint = v_fingerprint,
             legal_entity_id = p_legal_entity_id
       WHERE l.entry_id = v_entry_id;
      DELETE FROM core.search_structured_entries AS e WHERE e.entry_id = v_entry_id;
    END IF;
    IF v_live THEN
      INSERT INTO core.search_structured_entries (
        entry_id, tenant_id, scope_id, resource_id, entry_ordinal, member_count, title_sort, title_key, segmented,
        lex_short, lex_full, role_spans, has_member_text, product_value_ids, product_num_ids, product_num_values,
        values_segmented, product_metrics, typo_term_ids, structured_fingerprint, source_revision, unit_id, unit_epoch,
        legal_entity_id, record_key, assigned_kind, assigned_id, entrusted_kind, entrusted_id, team_ids, amount_currency,
        amount_minor)
      VALUES (
        v_entry_id, p_tenant_id, p_scope_id, p_resource_id, NULL, v_doc.member_count, v_doc.title_sort,
        v_doc.title_key, v_doc.segmented, v_doc.lex_short, v_doc.lex_full, v_doc.role_spans, v_doc.has_member_text,
        v_doc.product_value_ids, v_doc.product_num_ids, v_doc.product_num_values, v_doc.values_segmented,
        v_doc.product_metrics, v_term_ids, v_fingerprint, v_doc.source_revision, v_target.target_unit_id,
        v_target.target_epoch, p_legal_entity_id, v_doc.record_key, v_doc.assigned ->> 'kind',
        (v_doc.assigned ->> 'id')::uuid, v_doc.entrusted ->> 'kind', (v_doc.entrusted ->> 'id')::uuid, v_doc.team_ids,
        v_doc.amount ->> 'currency', (v_doc.amount ->> 'minor')::bigint);
      INSERT INTO core.search_structured_members (
        entry_id, ordinal, tenant_id, scope_id, member_key, segmented, lexemes, role_spans, value_ids, num_ids,
        num_values, values_segmented, metrics)
      SELECT v_entry_id, m.ordinal, p_tenant_id, p_scope_id, m.member_key, m.segmented, m.lexemes, m.role_spans,
             m.value_ids, m.num_ids, m.num_values, m.values_segmented, m.metrics
        FROM pg_catalog.jsonb_to_recordset(v_doc.members) AS m(
          ordinal integer, member_key text, segmented boolean, lexemes tsvector, role_spans integer[],
          value_ids integer[], num_ids integer[], num_values numeric[], values_segmented boolean, metrics numeric[]);
      INSERT INTO core.search_structured_codes (
        entry_id, code_ordinal, tenant_id, scope_id, code_kind, code_value, state, member_ordinal, target)
      SELECT v_entry_id, c.ordinal, p_tenant_id, p_scope_id, c.kind, c.value, c.state, c.member_ordinal, c.target
        FROM pg_catalog.jsonb_to_recordset(v_doc.codes) AS c(
          ordinal integer, kind text, value text, state text, member_ordinal integer, target text);
      INSERT INTO core.search_structured_text_segments (
        entry_id, vector_kind, member_ordinal, segment_ordinal, tenant_id, scope_id, base_position, lexemes)
      SELECT v_entry_id, g.vector_kind, g.member_ordinal, g.ordinal, p_tenant_id, p_scope_id, g.base_position, g.lexemes
        FROM pg_catalog.jsonb_to_recordset(v_doc.segments) AS g(
          vector_kind smallint, member_ordinal integer, ordinal integer, base_position integer, lexemes tsvector);
      INSERT INTO core.search_structured_value_summaries (
        entry_id, summary_kind, summary_key, tenant_id, scope_id, state, value_count, metric_value)
      SELECT v_entry_id, y.kind, y.key, p_tenant_id, p_scope_id, y.state, y.value_count, y.metric
        FROM pg_catalog.jsonb_to_recordset(v_doc.summaries) AS y(
          kind text, key text, state text, value_count integer, metric numeric);
      INSERT INTO core.search_structured_value_segments (
        entry_id, value_level, member_ordinal, value_kind, facet_key, first_slot, tenant_id, scope_id, key_ids, num_values)
      SELECT v_entry_id, s.value_level, s.member_ordinal, s.value_kind, s.facet_key, s.first_slot, p_tenant_id,
             p_scope_id, s.key_ids, s.num_values
        FROM pg_catalog.jsonb_to_recordset(v_doc.value_segments) AS s(
          value_level smallint, member_ordinal integer, value_kind smallint, facet_key text, first_slot integer,
          key_ids integer[], num_values numeric[]);
      INSERT INTO core.search_structured_keyed_sets (entry_id, set_key, tenant_id, scope_id, basis, value_count)
      SELECT v_entry_id, k.key, p_tenant_id, p_scope_id, k.basis, k.value_count
        FROM pg_catalog.jsonb_to_recordset(v_doc.keyed_sets) AS k(key text, basis text, value_count integer);
      INSERT INTO core.search_structured_keyed_set_segments (entry_id, set_key, first_slot, tenant_id, scope_id, set_values)
      SELECT v_entry_id, k.key, k.first_slot, p_tenant_id, p_scope_id, k."values"
        FROM pg_catalog.jsonb_to_recordset(v_doc.keyed_set_segments) AS k(key text, first_slot integer, "values" text[]);
      INSERT INTO core.search_structured_occurrences (
        entry_id, occurrence_ordinal, tenant_id, scope_id, member_from, member_to, target_kind, field_level, field_role,
        field_slot, position_from, position_to, code_ordinal, fact, fact_revision, locale, locus, match_granted,
        display_granted)
      SELECT v_entry_id, o.ordinal, p_tenant_id, p_scope_id, o.member_from, o.member_to, o.target_kind, o.field_level,
             o.field_role, o.field_slot, o.position_from, o.position_to, o.code_ordinal, o.fact, o.fact_revision,
             o.locale, o.locus, o.match_granted, o.display_granted
        FROM pg_catalog.jsonb_to_recordset(v_doc.occurrences) AS o(
          ordinal integer, member_from integer, member_to integer, target_kind text, field_level text, field_role text,
          field_slot integer, position_from integer, position_to integer, code_ordinal integer, fact text,
          fact_revision text, locale text, locus text, match_granted boolean, display_granted boolean);
    END IF;
  END LOOP;
  IF NOT v_taken THEN
    RETURN QUERY SELECT false, NULL::bigint;
    RETURN;
  END IF;
  RETURN QUERY SELECT true, v_revision;
END $$;
