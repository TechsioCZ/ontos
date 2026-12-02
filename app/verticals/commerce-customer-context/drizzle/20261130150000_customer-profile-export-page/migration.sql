-- One canonical owner predicate for BOTH page scan and the private fresh profile callback.
-- Current company CUSTOMER membership remains a separate fresh Party-owner proof.
CREATE FUNCTION commerce_customer_context.read_customer_profile_export_eligibility(
  p_tenant_id uuid, p_legal_entity_id uuid, p_profile_id uuid, p_profile_kind text
) RETURNS TABLE(eligible boolean)
LANGUAGE plpgsql SECURITY DEFINER
SET row_security = on
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $eligibility$
DECLARE v_current record; v_attribution text;
BEGIN
  PERFORM commerce_customer_context.assert_profile_operation_scope(p_tenant_id, p_legal_entity_id);
  SELECT * INTO v_current FROM commerce_customer_context.read_customer_profile(p_tenant_id,p_legal_entity_id,p_profile_id,p_profile_kind);
  IF v_current.outcome IS DISTINCT FROM 'PROFILE_AVAILABLE' OR v_current.payload->>'state' IS DISTINCT FROM 'ACTIVE' THEN
    RETURN QUERY SELECT false; RETURN;
  END IF;
  IF p_profile_kind='RETAIL' THEN
    SELECT r.attribution_kind INTO v_attribution FROM commerce_customer_context.retail_customer_profiles r
     WHERE r.tenant_id=p_tenant_id AND r.legal_entity_id=p_legal_entity_id AND r.retail_customer_profile_id=p_profile_id;
    RETURN QUERY SELECT coalesce(v_attribution IN ('AUTHENTICATED','RECONCILED') OR EXISTS (
      SELECT 1 FROM commerce_customer_context.retail_portal_profile_bindings pb
       WHERE pb.tenant_id=p_tenant_id AND pb.legal_entity_id=p_legal_entity_id
         AND pb.retail_customer_profile_id=p_profile_id AND pb.lifecycle='ACTIVE'
         AND pb.authorization_state='ACTIVE' AND pb.authorization_operation='grant'
    ), false);
  ELSE
    RETURN QUERY SELECT p_profile_kind='COUNTERPARTY';
  END IF;
END;
$eligibility$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_customer_context.read_customer_profile_export_eligibility(uuid,uuid,uuid,text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_customer_context.read_customer_profile_export_eligibility(uuid,uuid,uuid,text) TO ontos_runtime;
--> statement-breakpoint
-- Canonical customer candidates are owner profiles, NEVER source bindings. All Party/company/Privacy
-- decisions precede externally visible search, deduplication, ordering and pagination in the staged read.
CREATE FUNCTION commerce_customer_context.read_customer_profile_export_candidates(
  p_tenant_id uuid, p_legal_entity_id uuid, p_input jsonb
) RETURNS TABLE(profile_kind text, profile_id uuid, candidate jsonb)
LANGUAGE plpgsql SECURITY DEFINER
SET row_security = on
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $routine$
DECLARE
  v_limit integer;
  v_ids uuid[];
  v_after_kind text := p_input->'after'->>'kind';
  v_after_id uuid := (p_input->'after'->>'resourceId')::uuid;
BEGIN
  PERFORM commerce_customer_context.assert_profile_operation_scope(p_tenant_id, p_legal_entity_id);
  IF p_input ? 'profileIds' THEN
    -- Final disclosure re-reads only the inspected profiles, in a single owner statement.
    v_ids := ARRAY(SELECT jsonb_array_elements_text(p_input->'profileIds')::uuid);
    v_limit := cardinality(v_ids);
  ELSE
    v_limit := (p_input->>'limit')::integer;
    IF v_limit IS NULL OR v_limit NOT BETWEEN 1 AND 32 OR
       (p_input ? 'after' AND (v_after_kind IS NULL OR v_after_kind NOT IN ('RETAIL','COUNTERPARTY') OR v_after_id IS NULL)) THEN
      RAISE EXCEPTION 'Invalid export scan window';
    END IF;
  END IF;

  RETURN QUERY WITH window_profiles AS MATERIALIZED (
    SELECT p.profile_kind AS kind, p.customer_profile_id AS id, r.party_resource_id, c.counterparty_resource_id,
           CASE WHEN p.profile_kind='RETAIL' THEN 0 ELSE 1 END AS rank
    FROM commerce_customer_context.customer_profiles p
    LEFT JOIN commerce_customer_context.retail_customer_profiles r
      ON r.tenant_id=p.tenant_id AND r.retail_customer_profile_id=p.customer_profile_id
    LEFT JOIN commerce_customer_context.counterparty_purchasing_profiles c
      ON c.tenant_id=p.tenant_id AND c.counterparty_purchasing_profile_id=p.customer_profile_id
    WHERE p.tenant_id=p_tenant_id AND p.lifecycle='ACTIVE'
      AND ((p.profile_kind='RETAIL' AND r.legal_entity_id=p_legal_entity_id)
        OR (p.profile_kind='COUNTERPARTY' AND c.counterparty_purchasing_profile_id IS NOT NULL))
      AND (v_ids IS NULL OR p.customer_profile_id=ANY(v_ids))
      AND (v_after_id IS NULL OR (CASE WHEN p.profile_kind='RETAIL' THEN 0 ELSE 1 END,p.customer_profile_id) >
          (CASE WHEN v_after_kind='RETAIL' THEN 0 ELSE 1 END,v_after_id))
    ORDER BY rank,p.customer_profile_id LIMIT v_limit
  )
  SELECT w.kind,w.id, CASE WHEN (SELECT e.eligible FROM commerce_customer_context.read_customer_profile_export_eligibility(
        p_tenant_id,p_legal_entity_id,w.id,w.kind) e) THEN jsonb_build_object(
    'profileRef',jsonb_build_object('moduleId','commerce.customer-context','resourceId',w.id,'tenantId',p_tenant_id,'kind',w.kind,
      'resourceType',CASE WHEN w.kind='RETAIL' THEN 'commerce.customer-context.retail-customer-profile' ELSE 'commerce.customer-context.counterparty-purchasing-profile' END),
    'authorizationSubject',jsonb_build_object('kind',w.kind,'sellingLegalEntityRef',jsonb_build_object(
      'moduleId','core.identity','resourceType','core.identity.legal-entity','tenantId',p_tenant_id,'resourceId',p_legal_entity_id)) ||
      CASE WHEN w.kind='RETAIL' THEN jsonb_build_object('partyRef',jsonb_build_object(
        'moduleId','party.registry','resourceType','party.registry.party','tenantId',p_tenant_id,'resourceId',w.party_resource_id))
      ELSE jsonb_build_object('counterpartyRef',jsonb_build_object(
        'moduleId','party.registry','resourceType','party.registry.counterparty','tenantId',p_tenant_id,'resourceId',w.counterparty_resource_id)) END
    ) END
  FROM window_profiles w ORDER BY w.rank,w.id;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_customer_context.read_customer_profile_export_candidates(uuid,uuid,jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_customer_context.read_customer_profile_export_candidates(uuid,uuid,jsonb) TO ontos_runtime;
--> statement-breakpoint
-- Bounded metadata selector under the EXISTING import-source reader, independently admitted by Shell.
-- The principal is supplied by the verified owner factory; Core installs Tenant/company scope.
CREATE FUNCTION commerce_customer_context.read_customer_profile_source_associations(
  p_tenant_id uuid, p_legal_entity_id uuid, p_principal_id uuid, p_input jsonb
) RETURNS TABLE(outcome text, result jsonb)
LANGUAGE plpgsql SECURITY DEFINER
SET row_security = on
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $associations$
DECLARE
  v_route record; v_target jsonb; v_binding commerce_customer_context.customer_profile_source_bindings%ROWTYPE;
  v_count integer; v_binding_json jsonb; v_item jsonb; v_items jsonb := '[]'::jsonb;
BEGIN
  PERFORM commerce_customer_context.assert_profile_operation_scope(p_tenant_id,p_legal_entity_id);
  SELECT * INTO v_route FROM commerce_customer_context.customer_profile_source_routes r
   WHERE r.tenant_id=p_tenant_id AND r.legal_entity_id=p_legal_entity_id AND r.active
     AND r.issuer=p_input->>'issuer' AND r.namespace=p_input->>'namespace' AND r.record_type=p_input->>'recordType'
     AND r.route_id=p_input->'route'->>'id' AND r.route_revision=p_input->'route'->>'revision'
     AND r.mapping_revision=p_input->>'mappingRevision'
     AND (r.principal_id=p_principal_id OR p_principal_id=ANY(r.source_reader_principal_ids)) FOR SHARE;
  IF NOT FOUND THEN RETURN QUERY SELECT 'SOURCE_AUTHORITY_DENIED',NULL::jsonb; RETURN; END IF;
  IF jsonb_typeof(p_input->'targets') IS DISTINCT FROM 'array'
     OR jsonb_array_length(p_input->'targets') NOT BETWEEN 1 AND 100 THEN
    RETURN QUERY SELECT 'UNAVAILABLE',NULL::jsonb; RETURN;
  END IF;
  FOR v_target IN SELECT value FROM jsonb_array_elements(p_input->'targets') LOOP
    IF v_target->'profileRef'->>'tenantId' IS DISTINCT FROM p_tenant_id::text
       OR v_target->'partyRef'->>'tenantId' IS DISTINCT FROM p_tenant_id::text
       OR v_target->'profileRef'->>'moduleId' IS DISTINCT FROM 'commerce.customer-context'
       OR v_target->'partyRef'->>'moduleId' IS DISTINCT FROM 'party.registry'
       OR v_target->'partyRef'->>'resourceType' IS DISTINCT FROM 'party.registry.party' THEN
      RETURN QUERY SELECT 'UNAVAILABLE',NULL::jsonb; RETURN;
    END IF;
    -- Count and capture share one statement snapshot; a separate count then row read can race.
    SELECT count(*),jsonb_agg(candidate.binding)->0 INTO v_count,v_binding_json FROM (
      SELECT to_jsonb(b) AS binding FROM commerce_customer_context.customer_profile_source_bindings b
       WHERE b.tenant_id=p_tenant_id AND b.legal_entity_id=p_legal_entity_id
         AND b.issuer=v_route.issuer AND b.namespace=v_route.namespace AND b.record_type=v_route.record_type
         AND (b.customer_profile_id=(v_target->'profileRef'->>'resourceId')::uuid OR b.party_resource_id=v_target->'partyRef'->>'resourceId')
       LIMIT 2
    ) candidate;
    IF v_count>1 THEN RETURN QUERY SELECT 'AMBIGUOUS',NULL::jsonb; RETURN; END IF;
    IF v_count=0 THEN CONTINUE; END IF;
    SELECT * INTO v_binding FROM jsonb_populate_record(NULL::commerce_customer_context.customer_profile_source_bindings,v_binding_json);
    IF NOT (SELECT e.eligible FROM commerce_customer_context.read_customer_profile_export_eligibility(
         p_tenant_id,p_legal_entity_id,(v_target->'profileRef'->>'resourceId')::uuid,v_target->'profileRef'->>'kind') e)
       OR v_binding.customer_profile_id IS DISTINCT FROM (v_target->'profileRef'->>'resourceId')::uuid
       OR v_binding.profile_kind IS DISTINCT FROM v_target->'profileRef'->>'kind'
       OR v_binding.party_resource_id IS DISTINCT FROM v_target->'partyRef'->>'resourceId'
       OR v_binding.source_intent->'source'->'route'->>'id' IS DISTINCT FROM v_route.route_id
       OR v_binding.source_intent->'source'->'route'->>'revision' IS DISTINCT FROM v_route.route_revision
       OR v_binding.source_intent->'source'->>'mappingRevision' IS DISTINCT FROM v_route.mapping_revision THEN
      RETURN QUERY SELECT 'UNAVAILABLE',NULL::jsonb; RETURN;
    END IF;
    v_item := commerce_customer_context.customer_profile_source_item(p_tenant_id,p_legal_entity_id,to_jsonb(v_binding));
    IF v_item IS NULL OR v_item->'profile'->>'state' IS DISTINCT FROM 'ACTIVE'
       OR v_item->'partyRef'->>'resourceId' IS DISTINCT FROM v_target->'partyRef'->>'resourceId' THEN
      RETURN QUERY SELECT 'UNAVAILABLE',NULL::jsonb; RETURN;
    END IF;
    v_items := v_items || jsonb_build_array(v_item);
  END LOOP;
  SELECT coalesce(jsonb_agg(value ORDER BY (value->'source'->>'recordId') COLLATE "C"), '[]'::jsonb)
    INTO v_items FROM jsonb_array_elements(v_items);
  RETURN QUERY SELECT 'AVAILABLE',v_items;
END;
$associations$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_customer_context.read_customer_profile_source_associations(uuid,uuid,uuid,jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_customer_context.read_customer_profile_source_associations(uuid,uuid,uuid,jsonb) TO ontos_runtime;
