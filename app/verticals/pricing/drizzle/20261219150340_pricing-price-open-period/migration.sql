-- A source that is master of its Prices must be able to state an amount for a Price that holds nothing at that
-- instant: one retired since, or one that only starts later. Neither a value-only edit (it needs a Current
-- Revision) nor a scheduled change (it starts after the operation) can. OPEN_PERIOD appends an immutable Revision
-- from the stated instant to the next scheduled one. Patch the deployed routine without rewriting the historical
-- migration that owns it.
DO $migration$
DECLARE
  v_definition text;
  v_replacement text[];
  v_match_at integer;
BEGIN
  SELECT pg_catalog.pg_get_functiondef(
           'pricing.revise_price_v1(uuid,uuid,jsonb)'::pg_catalog.regprocedure
         )
    INTO v_definition;

  FOREACH v_replacement SLICE 1 IN ARRAY ARRAY[
    ARRAY[
      'OR v_intent NOT IN (''VALUE_ONLY_CURRENT'', ''SCHEDULE_REVISION'', ''CORRECT_REVISION'', ''RETIRE_CURRENT'')',
      'OR v_intent NOT IN (''VALUE_ONLY_CURRENT'', ''SCHEDULE_REVISION'', ''CORRECT_REVISION'', ''RETIRE_CURRENT'', ''OPEN_PERIOD'')'
    ],
    ARRAY[
      'IF v_intent IN (''SCHEDULE_REVISION'', ''CORRECT_REVISION'') THEN',
      'IF v_intent IN (''SCHEDULE_REVISION'', ''CORRECT_REVISION'', ''OPEN_PERIOD'') THEN'
    ],
    ARRAY[
      'ELSIF v_intent = ''CORRECT_REVISION'' THEN',
      'ELSIF v_intent = ''OPEN_PERIOD'' THEN
    BEGIN
      v_new_from := (p_input ->> ''effectiveFrom'')::timestamptz;
    EXCEPTION WHEN invalid_text_representation OR datetime_field_overflow THEN
      RAISE EXCEPTION ''Pricing Price revision input is invalid'' USING ERRCODE = ''22023'';
    END;
    IF v_new_from IS NULL THEN
      RAISE EXCEPTION ''Pricing Price revision input is invalid'' USING ERRCODE = ''22023'';
    END IF;
    IF EXISTS (
      SELECT 1 FROM pricing.price_schedule_entries AS entry
       WHERE entry.tenant_id = p_tenant_id AND entry.legal_entity_id = p_legal_entity_id
         AND entry.price_id = v_price_id AND entry.price_schedule_revision_id = v_head_id
         AND entry.effective_from <= v_new_from
         AND (entry.effective_to IS NULL OR v_new_from < entry.effective_to)
    ) THEN
      RETURN QUERY SELECT jsonb_build_object(''outcome'', ''CONFLICT'', ''reason'', ''OVERLAPPING_SCHEDULE'');
      RETURN;
    END IF;
    SELECT min(entry.effective_from) INTO v_new_to
      FROM pricing.price_schedule_entries AS entry
     WHERE entry.tenant_id = p_tenant_id AND entry.legal_entity_id = p_legal_entity_id
       AND entry.price_id = v_price_id AND entry.price_schedule_revision_id = v_head_id
       AND entry.effective_from > v_new_from;
    -- A period stated from a past instant must still hold now, or the amount would never be in force.
    IF v_new_from <= v_trusted_at AND v_new_to <= v_trusted_at THEN
      RETURN QUERY SELECT jsonb_build_object(''outcome'', ''CONFLICT'', ''reason'', ''BOUNDARY_CROSSED'');
      RETURN;
    END IF;
    -- The predecessor is what held last before the instant; a Price that only starts later has its first
    -- scheduled Revision as the one the new amount precedes.
    SELECT entry.price_revision_id INTO v_previous_revision_id
      FROM pricing.price_schedule_entries AS entry
     WHERE entry.tenant_id = p_tenant_id AND entry.legal_entity_id = p_legal_entity_id
       AND entry.price_id = v_price_id AND entry.price_schedule_revision_id = v_head_id
     ORDER BY (entry.effective_from < v_new_from) DESC,
       CASE WHEN entry.effective_from < v_new_from THEN entry.effective_from END DESC,
       entry.effective_from
     LIMIT 1;
    IF v_previous_revision_id IS NULL THEN
      RETURN QUERY SELECT jsonb_build_object(''outcome'', ''CONFLICT'', ''reason'', ''TARGET_REVISION_NOT_FOUND'');
      RETURN;
    END IF;
    v_target_count := 0;
    v_transition := ''SCHEDULED'';
  ELSIF v_intent = ''CORRECT_REVISION'' THEN'
    ]
  ]
  LOOP
    v_match_at := pg_catalog.strpos(v_definition, v_replacement[1]);
    IF v_match_at = 0
      OR pg_catalog.strpos(
           pg_catalog.substr(v_definition, v_match_at + pg_catalog.length(v_replacement[1])), v_replacement[1]
         ) > 0
    THEN
      RAISE EXCEPTION 'Pricing revise_price_v1 does not match the expected deployed contract at %', v_replacement[1]
        USING ERRCODE = '55000';
    END IF;
    v_definition := pg_catalog.replace(v_definition, v_replacement[1], v_replacement[2]);
  END LOOP;

  EXECUTE v_definition;
END;
$migration$;
