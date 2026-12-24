-- A CURRENT source read answers a set of records in the one statement of a single record.
--
-- Both readers keep their signature, grants, route check and every other mode. A request without furtherRecordIds is
-- answered as before. Each record is found by the primary key of its bindings table, so no index is added; the LIMIT 1
-- of a unique row keeps the planner on that key instead of one read of every binding the source has.
--
-- CREATE OR REPLACE FUNCTION locks no table: it takes a row lock on each routine's own catalog entry until commit, and
-- calls already running finish on the previous body.
CREATE OR REPLACE FUNCTION commerce_customer_context.read_customer_group_definition_source(
  p_tenant_id uuid, p_legal_entity_id uuid, p_actor_principal_id uuid, p_original_invocation_id uuid, p_input jsonb
) RETURNS TABLE (outcome text, result jsonb)
LANGUAGE plpgsql SECURITY DEFINER STABLE
SET search_path = pg_catalog, commerce_customer_context, pg_temp SET row_security = on AS $$
DECLARE
  v_answers jsonb;
  v_receipt commerce_customer_context.customer_group_definition_source_receipts%ROWTYPE;
  v_reader boolean;
BEGIN
  IF p_tenant_id IS NULL OR p_legal_entity_id IS NULL
    OR p_tenant_id IS DISTINCT FROM nullif(current_setting('ontos.tenant_id',true),'')::uuid
    OR p_legal_entity_id IS DISTINCT FROM nullif(current_setting('ontos.legal_entity_id',true),'')::uuid
  THEN RAISE EXCEPTION 'Commerce scope mismatch' USING ERRCODE = '42501'; END IF;
  IF p_original_invocation_id IS NOT NULL AND p_input->>'mode' IS DISTINCT FROM 'RECEIPT' THEN
    RETURN QUERY SELECT 'SOURCE_AUTHORITY_DENIED'::text,NULL::jsonb; RETURN;
  END IF;
  -- The route's writer reads in every mode, as on main; a reader it names reads current definitions only, never a receipt.
  SELECT r.principal_id IS DISTINCT FROM p_actor_principal_id INTO v_reader
    FROM commerce_customer_context.customer_group_definition_source_routes r
    WHERE r.tenant_id=p_tenant_id AND r.legal_entity_id=p_legal_entity_id AND r.active
      AND r.route_id=p_input->'route'->>'id' AND r.route_revision=p_input->'route'->>'revision'
      AND (r.principal_id=p_actor_principal_id OR (p_input->>'mode'='CURRENT' AND p_actor_principal_id=ANY(r.source_reader_principal_ids)))
      AND r.issuer=p_input->>'issuer' AND r.namespace=p_input->>'namespace'
      AND r.mapping_revision=p_input->>'mappingRevision';
  IF NOT FOUND THEN RETURN QUERY SELECT 'SOURCE_AUTHORITY_DENIED'::text,NULL::jsonb; RETURN; END IF;
  IF p_input->>'mode'='CURRENT' THEN
    -- Every record of the request in one statement, in the request's order, the request's own first. A record without a
    -- binding is ABSENT. A reader reads only a definition last stored through the route that names it: one another route
    -- of the same issuer and namespace stored is DENIED.
    SELECT jsonb_agg(CASE
        WHEN b.record_id IS NULL THEN jsonb_build_object('_tag','ABSENT')
        WHEN v_reader AND b.source_intent->'payload'->'source'->'route'->>'id' IS DISTINCT FROM p_input->'route'->>'id'
          THEN jsonb_build_object('_tag','DENIED')
        ELSE jsonb_build_object('_tag','CURRENT',
          'group',commerce_customer_context.customer_group_document(p_tenant_id,p_legal_entity_id,b.customer_group_id),
          'source',b.source_intent->'payload'->'source') END ORDER BY k.position)
      INTO v_answers
      FROM (SELECT p_input->>'recordId' AS record_id,0::bigint AS position
        UNION ALL SELECT f.record_id,f.position
          FROM jsonb_array_elements_text(p_input->'furtherRecordIds') WITH ORDINALITY AS f(record_id,position)) k
      LEFT JOIN LATERAL (SELECT * FROM commerce_customer_context.customer_group_definition_source_bindings s
        WHERE s.tenant_id=p_tenant_id AND s.legal_entity_id=p_legal_entity_id AND s.issuer=p_input->>'issuer'
          AND s.namespace=p_input->>'namespace' AND s.record_id=k.record_id LIMIT 1) b ON true;
    IF v_answers->0->>'_tag'='DENIED' THEN RETURN QUERY SELECT 'SOURCE_AUTHORITY_DENIED'::text,NULL::jsonb; RETURN; END IF;
    RETURN QUERY SELECT 'FOUND'::text,CASE WHEN p_input ? 'furtherRecordIds'
      THEN v_answers->0 || jsonb_build_object('furtherResults',v_answers-0) ELSE v_answers->0 END; RETURN;
  ELSIF p_input->>'mode'='RECEIPT' THEN
    SELECT * INTO v_receipt FROM commerce_customer_context.customer_group_definition_source_receipts r
      WHERE r.tenant_id=p_tenant_id AND r.legal_entity_id=p_legal_entity_id AND r.issuer=p_input->>'issuer'
        AND r.namespace=p_input->>'namespace' AND r.effect_id=p_input->>'effectId' AND r.actor_principal_id=p_actor_principal_id
        AND (p_original_invocation_id IS NULL OR r.action_invocation_id=p_original_invocation_id);
    IF NOT FOUND THEN RETURN QUERY SELECT 'NOT_FOUND'::text,NULL::jsonb; RETURN; END IF;
    IF p_original_invocation_id IS NOT NULL AND (
      v_receipt.intent #> '{payload,source,route}' IS DISTINCT FROM p_input->'route'
      OR v_receipt.intent #>> '{payload,source,mappingRevision}' IS DISTINCT FROM p_input->>'mappingRevision'
    ) THEN RETURN QUERY SELECT 'SOURCE_AUTHORITY_DENIED'::text,NULL::jsonb; RETURN; END IF;
    IF v_receipt.intent->>'operation' IS DISTINCT FROM p_input->>'expectedOperation'
      OR v_receipt.intent->'payload' IS DISTINCT FROM p_input->'expectedIntent'
    THEN RETURN QUERY SELECT 'SOURCE_CONFLICT'::text,NULL::jsonb; RETURN; END IF;
    RETURN QUERY SELECT 'FOUND'::text,jsonb_build_object('_tag','RECEIPT','group',v_receipt.result->'group',
      'operation',v_receipt.intent->>'operation','source',v_receipt.intent->'payload'->'source',
      'originalIntent',v_receipt.intent->'payload') || CASE WHEN v_receipt.intent->>'operation'='CREATE'
        THEN jsonb_build_object('created',v_receipt.result->'created') ELSE jsonb_build_object('changed',v_receipt.result->'changed') END; RETURN;
  END IF;
  RETURN QUERY SELECT 'NOT_FOUND'::text,NULL::jsonb;
END; $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION commerce_customer_context.read_customer_profile_source(p_tenant_id uuid,p_legal_entity_id uuid,p_principal_id uuid,p_input jsonb)
RETURNS TABLE(outcome text,result jsonb) LANGUAGE plpgsql SECURITY DEFINER
SET row_security = on
SET search_path=pg_catalog,commerce_customer_context,pg_temp
AS $$
DECLARE v_route record;v_binding commerce_customer_context.customer_profile_source_bindings%ROWTYPE;v_receipt commerce_customer_context.customer_profile_source_receipts%ROWTYPE;v_item jsonb;v_items jsonb:='[]'::jsonb;v_count integer:=0;v_limit integer;v_cursor text:=NULL;v_answers jsonb;
BEGIN
  PERFORM commerce_customer_context.assert_profile_operation_scope(p_tenant_id,p_legal_entity_id);
  SELECT * INTO v_route FROM commerce_customer_context.customer_profile_source_routes r WHERE r.tenant_id=p_tenant_id AND r.legal_entity_id=p_legal_entity_id AND r.route_id=p_input->'route'->>'id' AND r.route_revision=p_input->'route'->>'revision' AND r.mapping_revision=p_input->>'mappingRevision' AND r.issuer=p_input->>'issuer' AND r.namespace=p_input->>'namespace' AND r.record_type=p_input->>'recordType' AND (r.principal_id=p_principal_id OR p_principal_id=ANY(r.source_reader_principal_ids)) AND r.active FOR SHARE;
  IF NOT FOUND THEN RETURN QUERY SELECT 'SOURCE_AUTHORITY_DENIED',NULL::jsonb;RETURN;END IF;
  IF p_input->>'mode'='RECEIPT' THEN
    SELECT * INTO v_receipt FROM commerce_customer_context.customer_profile_source_receipts r WHERE r.tenant_id=p_tenant_id AND r.issuer=p_input->>'issuer' AND r.namespace=p_input->>'namespace' AND r.record_type=p_input->>'recordType' AND r.effect_id=p_input->>'effectId';
    IF NOT FOUND OR (v_receipt.profile_kind='RETAIL' AND v_receipt.legal_entity_id<>p_legal_entity_id) THEN RETURN QUERY SELECT 'NOT_FOUND',NULL::jsonb;RETURN;END IF;
    IF v_receipt.owner_evidence IS NULL THEN RETURN QUERY SELECT 'UNAVAILABLE',NULL::jsonb;RETURN;END IF;
    SELECT * INTO v_binding FROM commerce_customer_context.customer_profile_source_bindings b WHERE b.tenant_id=p_tenant_id AND b.issuer=v_receipt.issuer AND b.namespace=v_receipt.namespace AND b.record_type=v_receipt.record_type AND b.record_id=v_receipt.record_id AND b.customer_profile_id=v_receipt.customer_profile_id;
    IF NOT FOUND THEN RETURN QUERY SELECT 'UNAVAILABLE',NULL::jsonb;RETURN;END IF;
    v_item:=commerce_customer_context.customer_profile_source_item(p_tenant_id,p_legal_entity_id,to_jsonb(v_binding));
    IF v_item IS NULL THEN RETURN QUERY SELECT 'UNAVAILABLE',NULL::jsonb;RETURN;END IF;
    RETURN QUERY SELECT 'AVAILABLE',jsonb_build_object('_tag','RECEIPT','current',v_item,'receipt',jsonb_build_object('profileKind',v_receipt.profile_kind,'intent',v_receipt.intent,'result',v_receipt.result,'actionInvocationId',v_receipt.action_invocation_id::text,'actorPrincipalId',v_receipt.actor_principal_id::text,'recordedAt',to_char(v_receipt.recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')));RETURN;
  END IF;
  IF p_input->>'mode'='CURRENT' THEN
    -- Every record of the request in one statement, in the request's order, the request's own first. A record without a
    -- binding is ABSENT, and one whose profile this company cannot prove current is UNAVAILABLE.
    SELECT jsonb_agg(CASE
        WHEN k.record_type IS NULL THEN jsonb_build_object('_tag','ABSENT')
        WHEN k.item IS NULL THEN jsonb_build_object('_tag','UNAVAILABLE')
        ELSE jsonb_build_object('_tag','CURRENT','item',k.item) END ORDER BY k.position)
      INTO v_answers
      FROM (SELECT r.position,b.record_type,CASE WHEN b.record_type IS NOT NULL
            THEN commerce_customer_context.customer_profile_source_item(p_tenant_id,p_legal_entity_id,to_jsonb(b)) END AS item
          FROM (SELECT p_input->>'recordId' AS record_id,0::bigint AS position
            UNION ALL SELECT f.record_id,f.position
              FROM jsonb_array_elements_text(p_input->'furtherRecordIds') WITH ORDINALITY AS f(record_id,position)) r
          LEFT JOIN LATERAL (SELECT * FROM commerce_customer_context.customer_profile_source_bindings s
            WHERE s.tenant_id=p_tenant_id AND s.issuer=p_input->>'issuer' AND s.namespace=p_input->>'namespace'
              AND s.record_type=p_input->>'recordType' AND s.record_id=r.record_id LIMIT 1) b ON true
          OFFSET 0) k;
    IF v_answers->0->>'_tag'='UNAVAILABLE' THEN RETURN QUERY SELECT 'UNAVAILABLE',NULL::jsonb;RETURN;END IF;
    RETURN QUERY SELECT 'AVAILABLE',CASE WHEN p_input ? 'furtherRecordIds'
      THEN v_answers->0||jsonb_build_object('furtherResults',v_answers-0) ELSE v_answers->0 END;RETURN;
  END IF;
  v_limit:=(p_input->>'limit')::integer;
  IF p_input->>'mode'<>'LIST' OR v_limit NOT BETWEEN 1 AND 100 THEN RETURN QUERY SELECT 'UNAVAILABLE',NULL::jsonb;RETURN;END IF;
  FOR v_binding IN SELECT * FROM commerce_customer_context.customer_profile_source_bindings b WHERE b.tenant_id=p_tenant_id AND b.issuer=p_input->>'issuer' AND b.namespace=p_input->>'namespace' AND b.record_type=p_input->>'recordType' AND (b.profile_kind='COUNTERPARTY' OR b.legal_entity_id=p_legal_entity_id) AND (p_input->>'cursor' IS NULL OR b.record_id COLLATE "C">(p_input->>'cursor') COLLATE "C") ORDER BY b.record_id COLLATE "C" LIMIT v_limit+1 LOOP
    IF v_count=v_limit THEN v_cursor:=v_items->-1->'source'->>'recordId';EXIT;END IF;
    v_item:=commerce_customer_context.customer_profile_source_item(p_tenant_id,p_legal_entity_id,to_jsonb(v_binding));
    IF v_item IS NULL THEN RETURN QUERY SELECT 'UNAVAILABLE',NULL::jsonb;RETURN;END IF;
    v_items:=v_items||jsonb_build_array(v_item);v_count:=v_count+1;
  END LOOP;
  RETURN QUERY SELECT 'AVAILABLE',jsonb_build_object('_tag','PAGE','items',v_items,'nextCursor',v_cursor);
END;$$;
